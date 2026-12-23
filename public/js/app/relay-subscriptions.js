// Imported subscriptions never enter the local account/index or scheduling paths.
var RELAY_SUBSCRIPTIONS_PATH = '/api/relay/subscriptions';
var RELAY_USAGE_INTERVAL_MS = 5 * 60 * 1000;
var RELAY_TELEMETRY_INTERVAL_MS = 30 * 1000;
var RELAY_TIMER_MAX_MS = 2147483647;
var RELAY_BROWSER_TIMEOUT_MS = 30 * 1000;
var RELAY_BAR_SEGMENTS = 5;
var relayUsageItems = [];
var relayUsageState = 'idle';
var relayUsageRequest = 0, relayUsagePending = false, relayUsageStartedAt = null;
var relayUsageTimer = null, relayCardRefreshes = new Map(), relayManualReadings = new Map();
var relayTelemetry = new Map(), relayTelemetrySession = null;
var relayTelemetryRequest = 0, relayTelemetryPending = false, relayTelemetryStartedAt = null;
var relayTelemetryExpiry = null, relayDetailKey = null;
var relayUserUsageView = null;
var _relayWeightEditKey = null;
// Read once per page load. A failed request or expired session can retry, but
// closing the detail must not make the next background poll reopen it.
var relayRequestedDetail = (function() {
  if (typeof location === 'undefined' || !location.search) return '';
  var ids = new URLSearchParams(location.search).getAll('detail');
  return ids.length === 1 && /^[1-9]\d*$/.test(ids[0]) && Number.isSafeInteger(Number(ids[0])) ? ids[0] : '';
})();

function resetRelayTelemetry() {
  relayTelemetryRequest++;
  relayTelemetryPending = false;
  relayTelemetryStartedAt = null;
  relayTelemetrySession = null;
  relayTelemetry = new Map();
  clearTimeout(relayTelemetryExpiry);
  relayTelemetryExpiry = null;
}

function resetRelayUsage() {
  relayUsageRequest++;
  relayUsagePending = false;
  relayUsageStartedAt = null;
  relayUsageItems = [];
  relayUsageState = 'idle';
  relayCardRefreshes = new Map();
  relayManualReadings = new Map();
  clearTimeout(relayUsageTimer);
  relayUsageTimer = null;
  resetRelayTelemetry();
}

function validRelayUsageItem(item) {
  return item && item.source === 'relay' && typeof item.key === 'string' && /^[\w-]+$/.test(item.key);
}

function relayHasTelemetryScope(item) {
  return item && ['permission', 'not_found', 'scope_unconfirmed'].indexOf(item.reason) < 0;
}

function applyRelayMembership(items) {
  function scope(rows) {
    return new Map(rows.filter(relayHasTelemetryScope).map(function(item) { return [item.key, item.isPublic]; }));
  }
  var previous = scope(relayUsageItems), current = scope(items);
  function sameScope(key) { return current.has(key) && previous.has(key) && current.get(key) === previous.get(key); }
  if (previous.size !== current.size || Array.from(current.keys()).some(function(key) { return !sameScope(key); })) {
    // Discard telemetry that crossed a list/permission change while in flight.
    relayTelemetryRequest++;
    relayTelemetryPending = false;
    relayTelemetryStartedAt = null;
    relayTelemetry = new Map(Array.from(relayTelemetry).filter(function(entry) { return sameScope(entry[0]); }));
    scheduleRelayTelemetryExpiry();
  }
  relayUsageItems = items;
}

async function fetchRelayDashboard(path, options, read) {
  var ctrl = typeof AbortController === 'undefined' ? null : new AbortController();
  var timer;
  try {
    return await Promise.race([
      fetch(API_PREFIX + RELAY_SUBSCRIPTIONS_PATH + path, { ...options, headers: authHeaders(), cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }).then(read),
      new Promise(function(resolve, reject) {
        timer = setTimeout(function() {
          reject(new Error('Relay dashboard request timed out'));
          if (ctrl) ctrl.abort();
        }, RELAY_BROWSER_TIMEOUT_MS);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function readRelayResponse(response) {
  return response.ok ? response.json().then(function(data) { return { status: response.status, ok: true, data: data }; })
    : { status: response.status, ok: false };
}

function mergeRelayManualReading(item, fresh) {
  if (!fresh || !relayHasTelemetryScope(item) || item.platform !== fresh.platform || item.isPublic !== fresh.isPublic) return item;
  return { ...item, windows: fresh.windows, state: fresh.state, reason: fresh.reason };
}

async function loadRelayUsage(force) {
  if (FEATURES.relaySubscriptionUsageEnabled !== true) {
    resetRelayUsage();
    relayUsageState = FEATURES.relaySubscriptionUsageEnabled === false ? 'disabled' : 'unknown';
    renderCards(accountsData);
    return;
  }
  var request = ++relayUsageRequest;
  relayManualReadings = new Map();
  var session = captureAdminSession();
  var admin = isAdmin();
  relayUsageStartedAt = Date.now();
  relayUsagePending = true;
  if (!relayUsageItems.length) relayUsageState = 'loading';
  renderCards(accountsData);
  scheduleRelayUsageBoundary();
  function current() { return request === relayUsageRequest && isCurrentAdminSession(session); }
  try {
    var query = force && admin ? '?force=1' : '';
    if (relayRequestedDetail) query += (query ? '&' : '?') + 'detail=' + relayRequestedDetail;
    var response = await fetchRelayDashboard('/usage' + query, {}, readRelayResponse);
    if (!current()) return;
    if ((response.status === 401 || response.status === 429) && admin) { logoutAdmin(); return; }
    if (response.status === 403 || response.status === 503) applyRelayMembership([]);
    var data = response.data;
    if (!response.ok || !Array.isArray(data && data.items)) throw new Error('Relay usage unavailable');
    var items = data.items.filter(function(item) { return validRelayUsageItem(item) && (admin || item.isPublic !== false); });
    applyRelayMembership(items.map(function(item) { return mergeRelayManualReading(item, relayManualReadings.get(item.key)); }));
    relayUsageState = 'ready';
  } catch (error) {
    if (!current()) return;
    // A guest cannot keep showing a previously public item without confirming membership.
    if (!admin) applyRelayMembership([]);
    relayUsageState = 'error';
  } finally {
    if (current()) {
      relayUsagePending = false;
      relayManualReadings = new Map();
      renderCards(accountsData);
      scheduleRelayUsageBoundary();
      pollRelayTelemetry();
      if (relayRequestedDetail && relayUsageState === 'ready') {
        relayRequestedDetail = '';
        if (data.detailKey && !document.querySelector('.modal-overlay.active') &&
            relayVisibleUsage().some(function(item) { return item.key === data.detailKey && item.hasUserUsage === true; })) {
          openRelaySubscriptionDetail(data.detailKey);
        }
      }
    }
  }
}

async function refreshRelaySubscription(key) {
  if (FEATURES.relaySubscriptionUsageEnabled !== true || !isAdmin() || relayCardRefreshes.has(key)
    || !relayVisibleUsage().some(function(item) { return item.key === key; })) return;
  var session = captureAdminSession();
  var listRequest = relayUsageRequest;
  relayCardRefreshes = new Map([...relayCardRefreshes, [key, session]]);
  renderCards(accountsData);
  try {
    var response = await fetchRelayDashboard('/refresh', { method: 'POST', body: JSON.stringify({ key: key }) }, readRelayResponse);
    if (!isCurrentAdminSession(session)) return;
    if (response.status === 401) { logoutAdmin(); return; }
    if (response.status === 404 && listRequest === relayUsageRequest) { await loadRelayUsage(); return; }
    var data = response.data;
    if (!response.ok || listRequest !== relayUsageRequest || !validRelayUsageItem(data && data.item) || data.item.key !== key) return;
    // The list controls membership and visibility. Keep this reading if an older list arrives later for the same scope.
    var updated = relayUsageItems.map(function(item) {
      return item.key === key ? { ...item, windows: data.item.windows, state: data.item.state, reason: data.item.reason } : item;
    });
    if (relayUsagePending) relayManualReadings = new Map([...relayManualReadings, [key, updated.find(function(item) { return item.key === key; })]]);
    applyRelayMembership(updated);
    scheduleRelayUsageBoundary();
    pollRelayTelemetry();
  } catch (error) {
    // A network failure leaves other cards and any still-valid readings unchanged.
  } finally {
    if (isCurrentAdminSession(session) && relayCardRefreshes.get(key) === session) {
      relayCardRefreshes = new Map(Array.from(relayCardRefreshes).filter(function(entry) { return entry[0] !== key; }));
      renderCards(accountsData);
    }
  }
}

function relayWindowReset(windowData) {
  return typeof windowData.resetsAt === 'string' ? Date.parse(windowData.resetsAt) : NaN;
}

function relayWindows(item) {
  return Array.isArray(item.windows) ? item.windows.filter(function(w) { return w && typeof w.key === 'string'; }) : [];
}

function nextRelayUsageBoundary() {
  if (relayUsageStartedAt === null) return Infinity;
  return relayVisibleUsage().reduce(function(next, item) {
    return relayWindows(item).reduce(function(soonest, windowData) {
      var reset = relayWindowReset(windowData);
      return reset > relayUsageStartedAt ? Math.min(soonest, reset) : soonest;
    }, next);
  }, Infinity);
}

function scheduleRelayUsageBoundary() {
  clearTimeout(relayUsageTimer);
  relayUsageTimer = null;
  if (document.hidden || relayUsageStartedAt === null) return;
  var next = nextRelayUsageBoundary();
  if (!relayUsagePending) next = Math.min(next, relayUsageStartedAt + RELAY_USAGE_INTERVAL_MS);
  if (relayUsagePending && next <= Date.now()) return;
  if (Number.isFinite(next)) relayUsageTimer = setTimeout(pollRelayUsage, Math.min(RELAY_TIMER_MAX_MS, Math.max(0, next - Date.now())));
}

function pollRelayUsage() {
  if (document.hidden || FEATURES.relaySubscriptionUsageEnabled !== true) return;
  if (relayUsagePending) { renderCards(accountsData); return; }
  var now = Date.now();
  // Any GET started at/after the boundary counts as that boundary's single recheck.
  if (relayUsageStartedAt === null || now - relayUsageStartedAt >= RELAY_USAGE_INTERVAL_MS || nextRelayUsageBoundary() <= now) {
    return loadRelayUsage();
  }
  scheduleRelayUsageBoundary();
}

function canViewRelaySubscriptionTelemetry() {
  return isAdmin() && FEATURES.relaySubscriptionUsageEnabled === true && FEATURES.relaySubscriptionTelemetryEnabled === true;
}

function relayTelemetryFor(key) {
  if (!canViewRelaySubscriptionTelemetry() || !relayTelemetrySession || !isCurrentAdminSession(relayTelemetrySession)) return null;
  return relayTelemetry.get(key) || null;
}

function relayTelemetryRow(item) {
  var cap = item.capacity, tokens = item.tokens;
  var validCap = cap && Number.isSafeInteger(cap.total) && cap.total >= 0 && typeof cap.enabled === 'boolean';
  var validTokens = tokens && Number.isFinite(tokens.total) && tokens.total >= 0 && Number.isFinite(Date.parse(tokens.dayEnd));
  return {
    autoFast: item.autoFast === true,
    capacity: validCap ? { total: cap.total, enabled: cap.enabled,
      current: Number.isSafeInteger(cap.current) && cap.current >= 0 ? cap.current : null } : null,
    weight: Number.isFinite(item.weight) && item.weight >= 0 ? item.weight : null,
    priority: Number.isSafeInteger(item.priority) ? item.priority : null,
    tokens: validTokens ? { total: tokens.total, dayEnd: tokens.dayEnd, models: Array.isArray(tokens.models) ? tokens.models.filter(function(row) {
      return row && typeof row.model === 'string' && row.model && Number.isFinite(row.total) && row.total >= 0;
    }) : [] } : null
  };
}

function scheduleRelayTelemetryExpiry() {
  clearTimeout(relayTelemetryExpiry);
  relayTelemetryExpiry = null;
  var now = Date.now();
  var next = Array.from(relayTelemetry.values()).reduce(function(soonest, item) {
    var end = item.tokens ? Date.parse(item.tokens.dayEnd) : NaN;
    return end > now ? Math.min(soonest, end) : soonest;
  }, Infinity);
  if (Number.isFinite(next)) relayTelemetryExpiry = setTimeout(function() {
    renderCards(accountsData);
    scheduleRelayTelemetryExpiry();
  }, Math.min(RELAY_TIMER_MAX_MS, next - now));
}

async function pollRelayTelemetry() {
  if (!canViewRelaySubscriptionTelemetry()) { resetRelayTelemetry(); return; }
  if (document.hidden || !relayUsageItems.some(relayHasTelemetryScope) || relayTelemetryPending) return;
  if (relayTelemetryStartedAt !== null && Date.now() - relayTelemetryStartedAt < RELAY_TELEMETRY_INTERVAL_MS) return;
  relayTelemetryStartedAt = Date.now();
  relayTelemetryPending = true;
  var request = ++relayTelemetryRequest, session = captureAdminSession();
  function current() { return request === relayTelemetryRequest && isCurrentAdminSession(session) && canViewRelaySubscriptionTelemetry(); }
  try {
    var response = await fetchRelayDashboard('/telemetry', {}, readRelayResponse);
    if (!current()) return;
    if (response.status === 401) { logoutAdmin(); return; }
    var data = response.data;
    if (!response.ok || !Array.isArray(data && data.items)) throw new Error('Relay telemetry unavailable');
    var visibleKeys = new Set(relayUsageItems.filter(relayHasTelemetryScope).map(function(item) { return item.key; }));
    relayTelemetry = new Map(data.items.filter(function(item) { return item && visibleKeys.has(item.key); })
      .map(function(item) { return [item.key, relayTelemetryRow(item)]; }));
    relayTelemetrySession = session;
  } catch (error) {
    if (!current()) return;
    relayTelemetry = new Map();
    relayTelemetrySession = null;
  } finally {
    if (current()) {
      relayTelemetryPending = false;
      renderCards(accountsData);
      scheduleRelayTelemetryExpiry();
    }
  }
}

function relayPlatform(item) {
  return typeof item.platform === 'string' && item.platform ? item.platform : 'unknown';
}

function relayPlatformLabel(platform) {
  if (platform === 'openai') return 'OpenAI';
  if (platform === 'anthropic') return 'Anthropic';
  if (platform === 'gemini') return 'Gemini';
  if (platform === 'antigravity') return 'Antigravity';
  if (platform === 'grok') return 'Grok';
  if (platform === 'zhipu') return '智谱';
  var label = platformLabel(platform);
  if (platform === 'glm' || label !== '智谱') return label;
  return platform === 'unknown' ? '未知平台' : platform;
}

function relayVisibleUsage() {
  var mask = _privacyMode || _privacyForced;
  return relayUsageItems.filter(function(item) {
    return item.isPublic !== false || (isAdmin() && !mask);
  });
}

function relayDashboardRows(items, allPlatforms) {
  var counts = new Map();
  return items.map(function(item) {
    var platform = relayPlatform(item);
    var ordinal = (counts.get(platform) || 0) + 1;
    counts.set(platform, ordinal);
    var mask = (_privacyMode || _privacyForced) && item.privacyMasked !== true;
    var name = mask ? relayPlatformLabel(platform) + ordinal : item.name;
    return { item: item, platform: platform, name: typeof name === 'string' && name ? name : '未命名订阅' };
  }).filter(function(row) {
    return allPlatforms || !_filterPlatforms.length || _filterPlatforms.indexOf(row.platform) >= 0;
  });
}

var RELAY_WINDOW_LABELS = Object.freeze({
  five_hour: '5 小时', seven_day: '7 天', seven_day_sonnet: '7 天 · Sonnet',
  seven_day_fable: '7 天 · Fable', thirty_day: '30 天',
  gemini_shared_daily: '共享 · 每日', gemini_pro_daily: 'Pro · 每日', gemini_flash_daily: 'Flash · 每日',
  gemini_shared_minute: '共享 · 每分钟', gemini_pro_minute: 'Pro · 每分钟', gemini_flash_minute: 'Flash · 每分钟'
});
var RELAY_PRIMARY_WINDOWS = ['five_hour', 'seven_day'];

function relayDate(value) {
  return value && Number.isFinite(new Date(value).getTime()) ? formatTime(value) : '';
}

function relayOpenAIWeek(windowData) {
  var day = windowData.today, now = Date.now(), offset = 8 * 3600000;
  var midnight = Math.floor((now + offset) / 86400000) * 86400000 - offset;
  if (!day || !Number.isFinite(day.since) || day.since < midnight || day.since > now
    || day.to !== Math.min(100, windowData.usedPercent) || !Number.isFinite(day.from) || day.from < 0 || day.from > day.to
    || !['midnight', 'reset', 'sample'].includes(day.source)) return null;
  var time = new Date(day.since + offset).toISOString().slice(11, 16);
  var partial = day.source === 'sample';
  var label = partial ? time + ' 起' : day.source === 'reset' ? '重置后' : '今日';
  var delta = +((day.to - day.from).toFixed(2));
  var change = label + '新增 ' + delta + ' 个百分点（' + day.from + '% → ' + day.to + '%）。';
  return {
    from: day.from, to: day.to, partial: partial, label: label + ' +' + delta + '%',
    change: change,
    tip: change + (partial ? '缺少零点读数，无法区分此前用量。' : day.from > 0 ? '斜纹为今日之前累计，实色为今日新增。' : '')
  };
}

function relayWindowReading(windowData, platform) {
  var key = windowData.key, resetMs = relayWindowReset(windowData);
  var label = Object.hasOwn(RELAY_WINDOW_LABELS, key) ? RELAY_WINDOW_LABELS[key] : key;
  // OpenAI Pro 等登记套餐无 5 小时限制 → 无限额度
  if (windowData.unlimited === true) {
    return { label: label, unlimited: true, pct: null, requests: '', reset: '', today: null };
  }
  var past = windowData.expired === true || (Number.isFinite(resetMs) && resetMs <= Date.now());
  var used = windowData.usedPercent;
  var invalidUntimed = !Number.isFinite(resetMs) && (relayUsageState === 'error' || (platform === 'openai' && used === 0));
  var pct = !past && !invalidUntimed && Number.isFinite(used) && used >= 0 ? used : null;
  var requests = !past && !invalidUntimed && Number.isSafeInteger(windowData.usedRequests) && windowData.usedRequests >= 0
    ? '调用 ' + windowData.usedRequests + (Number.isSafeInteger(windowData.limitRequests) && windowData.limitRequests > 0 ? ' / ' + windowData.limitRequests : '') : '';
  var reset = relayDate(windowData.resetsAt);
  return {
    label: label,
    pct: pct, requests: requests, reset: reset ? (past ? '已到重置时间 ' : '重置 ') + reset : '',
    today: past || pct === null ? null : platform === 'openai' && key === 'seven_day'
      ? relayOpenAIWeek(windowData) : windowsContractDay(windowData)
  };
}

// 理论水位线:5 小时窗与 7 天窗都按各自重置时刻推进(与智谱 5h/每周同款)
function relayWindowWaterline(windowData) {
  var periodMs = windowData.key === 'five_hour' ? GLM_PERIOD_5H_MS
    : windowData.key === 'seven_day' ? GLM_PERIOD_WEEK_MS : 0;
  var reset = relayWindowReset(windowData);
  if (!periodMs || windowData.expired === true || windowData.unlimited === true
    || !Number.isFinite(reset) || reset <= Date.now()) return -1;
  return glmTheoPct(reset, periodMs);
}

function relayMaxPct(item) {
  return relayWindows(item).reduce(function(max, windowData) {
    var pct = relayWindowReading(windowData, relayPlatform(item)).pct;
    return pct === null ? max : (max === null ? pct : Math.max(max, pct));
  }, null);
}

function relayQuotaHTML(item, isList) {
  var windows = relayWindows(item), platform = relayPlatform(item);
  var primary = RELAY_PRIMARY_WINDOWS.map(function(key) {
    return windows.find(function(windowData) { return windowData.key === key; }) || { key: key };
  });
  if (platform !== 'openai' && platform !== 'anthropic') primary = primary.filter(function(windowData) { return windows.includes(windowData); });
  function primaryHTML(windowData) {
    var reading = relayWindowReading(windowData, platform);
    if (reading.unlimited) {
      if (isList) return renderRing({ label: reading.label, unlimited: true, title: reading.label + ' 无限额度' });
      return renderUnlimitedRow(esc(reading.label));
    }
    var value = reading.pct === null ? '—' : '已用 ' + reading.pct + '%';
    var theoPct = relayWindowWaterline(windowData);
    var today = reading.today;
    if (isList) {
      var ringTitle = [reading.label, value, reading.requests, reading.reset].filter(Boolean).join(' · ');
      if (today) ringTitle += ' · ' + (today.change || today.label + ' · ' + today.tip);
      return renderRing({ ...reading, exactPercent: true, segments: RELAY_BAR_SEGMENTS, theoPct: theoPct, today: today?.partial ? null : today,
        title: ringTitle, caption: reading.reset, value: reading.requests });
    }
    if (today?.change) value = '<small style="color:var(--text-soft);font-weight:500">' + esc(today.label) + '</small> · ' + value;
    // 日间才开始观测时，仅显示增量提示，不把首次观测的全部用量画成昨天的斜纹。
    var barDay = today?.partial ? { ...today, from: 0 } : today;
    var caption = [reading.reset, reading.requests].filter(Boolean).join(' · ');
    var tension = theoPct >= 0 ? renderUsageTension(reading.pct, theoPct) : '';
    return '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + esc(reading.label)
      + '</span><span class="limit-value">' + value + '</span></div>' + renderSegmentedUsageBar(reading.pct, RELAY_BAR_SEGMENTS, { theoPct: theoPct, today: barDay, charge: !today?.partial })
      + tension + (caption ? '<div class="relay-quota-caption">' + esc(caption) + '</div>' : '') + '</div>';
  }
  var extra = windows.filter(function(windowData) { return RELAY_PRIMARY_WINDOWS.indexOf(windowData.key) < 0; }).map(function(windowData) {
    var reading = relayWindowReading(windowData, platform);
    return '<li><span>' + esc(reading.label) + '</span> <strong>' + (reading.pct === null ? '—' : reading.pct + '%') + '</strong>'
      + (reading.requests ? ' · ' + esc(reading.requests) : '') + (reading.reset ? ' · ' + esc(reading.reset) : '') + '</li>';
  }).join('');
  var main = primary.map(primaryHTML).join('');
  return (isList && main ? '<div class="list-rings">' + main + '</div>' : main)
    + (extra ? '<ul class="relay-window-list">' + extra + '</ul>' : '')
    + (!main && !extra ? '<p class="relay-quota-caption">暂无用量窗口</p>' : '');
}

function relayUsageStatus(item) {
  var pct = relayMaxPct(item);
  if (pct !== null) return { label: getStatusText(pct), css: getStatusClass(pct) };
  if (item.reason === 'permission') return { label: '无用量读取权限', css: 'status-error' };
  if (item.reason === 'not_found') return { label: '中转站账号不可用', css: 'status-error' };
  if (item.reason === 'scope_unconfirmed') return { label: '暂无法验证读取权限', css: 'status-warn' };
  if (item.state === 'error') return { label: '获取失败', css: 'status-error' };
  return { label: '暂无用量', css: 'status-warn' };
}

function relayPlatformTag(platform) {
  return platform === 'openai' ? platformTag(platform)
    : '<span class="platform-tag relay-platform">' + esc(relayPlatformLabel(platform)) + '</span>';
}

// 权重胶囊(管理员,可点击配置):与智谱等本地账号同款徽标;
// 数值 = 后端按导入订阅自身窗口评分 + weightConfig 计算的最终权重,与 /api/weights 导出一致
function relayWeightBadgeHTML(item) {
  if (!isAdmin() || !Number.isFinite(item.weight)) return '';
  var w = item.weight;
  var cls = 'weight-badge ' + (w === 0 ? 'w-0' : w <= 3 ? 'w-low' : w <= 7 ? 'w-mid' : 'w-high');
  return '<span class="' + cls + '" onclick="event.stopPropagation();openRelayWeightConfig(\'' + esc(item.key)
    + '\')" title="点击查看权重与调度策略" style="cursor:pointer">' + w.toFixed(1) + '</span>';
}

// 中转站侧当前生效的权重:与 Usage 的计算值不一致时才显示,用来发现「尚未同步 / 账号名未匹配 /
// 中转站侧被手动改过」——徽标只代表 Usage 打算下发的权重。
function relaySyncedWeightHTML(item, synced) {
  if (!Number.isFinite(item.weight) || !Number.isFinite(synced) || synced === item.weight) return '';
  return '<span class="relay-metric" title="中转站当前生效的权重：按账号名同步、略有延迟；与此处不一致说明尚未同步、名称未匹配或中转站侧被改过">中转站权重 ' + synced + '</span>';
}

function relayTelemetryBadges(item) {
  var weightBadge = relayWeightBadgeHTML(item);
  if (!canViewRelaySubscriptionTelemetry()) return { dispatch: weightBadge, tokens: '' };
  var snapshot = relayTelemetryFor(item.key) || {};
  var priority = snapshot.priority == null ? '—' : snapshot.priority;
  return {
    dispatch: weightBadge + renderRelayCapacityBadge(snapshot.capacity) + relaySyncedWeightHTML(item, snapshot.weight)
      + (snapshot.autoFast && item.platform === 'openai' ? '<span class="plan-badge" title="未选档位时默认申请 Fast，实际档位取决于模型和网关策略">默认 Fast</span>' : '')
      + '<span class="relay-metric" title="数字越小越优先">优先级 ' + priority + '</span>',
    tokens: relayAccountTokenBadgeHTML(snapshot.tokens)
  };
}

function renderRelayPlanBadge(item) {
  return isAdmin() && item.platform === 'openai' && typeof item.planLabel === 'string' && item.planLabel
    ? '<span class="plan-badge" title="登记的订阅档位">' + esc(item.planLabel) + '</span>' : '';
}

function renderRelayUsageRow(row, isList) {
  var item = row.item;
  var name = '<h3>' + esc(row.name) + '</h3>';
  var platform = relayPlatformTag(row.platform);
  var status = relayUsageStatus(item);
  var statusHTML = '<span class="card-status ' + status.css + '">' + status.label + '</span>';
  var source = renderRelayPlanBadge(item) + '<span class="relay-quota-caption">Sub2API</span>';
  var body = relayQuotaHTML(item, isList);
  var observedAt = relayWindows(item).reduce(function(latest, windowData) {
    return Number.isFinite(windowData.observedAt) ? Math.max(latest, windowData.observedAt) : latest;
  }, 0);
  var observed = relayDate(observedAt);
  var time = observed ? '<span class="relay-quota-caption">观测于 ' + esc(observed) + '</span>' : '';
  var badges = relayTelemetryBadges(item);
  var key = ' data-relay-key="' + esc(item.key) + '"';
  var pending = relayCardRefreshes.has(item.key);
  var refresh = isAdmin() ? '<button type="button" class="card-refresh relay-usage-refresh' + (pending ? ' spinning' : '')
    + (isList ? ' list-row-refresh' : '') + '" aria-label="刷新中转站订阅" title="刷新" onclick="refreshRelaySubscription(this.dataset.key)" data-key="' + esc(item.key)
    + '"' + (pending ? ' disabled aria-busy="true"' : '') + '>&#x21bb;</button>' : '';
  var detail = '<button type="button" class="detail-btn" onclick="openRelaySubscriptionDetail(this.dataset.key)" data-key="' + esc(item.key) + '">详情</button>';
  if (isList) {
    return '<article class="list-row relay-usage"' + key + '><div class="list-row-left"><div class="list-row-title">' + platform + name
      + '</div><div class="list-row-status">' + statusHTML + badges.tokens + '</div></div><div class="relay-list-body">' + body + '</div>'
      + '<div class="list-row-right"><div class="list-row-meta">' + badges.dispatch + '</div>'
      + '<div class="relay-row-actions">' + source + time + detail + '</div></div>' + refresh + '</article>';
  }
  var meta = badges.dispatch ? '<div class="card-title-row relay-telemetry">' + badges.dispatch + '</div>' : '';
  return '<article class="card relay-usage"' + key + '><div class="card-header"><div class="card-header-left"><div class="card-title-row">'
    + platform + name + '</div>' + meta + '</div>' + renderCardStatusStack(refresh, statusHTML, badges.tokens) + '</div>'
    + '<div class="card-body">' + body + '</div><div class="card-footer"><div class="card-footer-left">' + source + time + '</div>' + detail + '</div></article>';
}

function openRelaySubscriptionDetail(key) {
  if (!relayVisibleUsage().some(function(item) { return item.key === key; })) return;
  closeModal('modalOverlay');
  _detailIndex = -1;
  relayDetailKey = key;
  document.getElementById('modalOverlay').classList.add('active');
  syncRelaySubscriptionDetail();
  document.getElementById('modalBody').scrollTop = 0;
}

function resetRelayUserUsage() {
  if (!relayUserUsageView) return;
  relayUserUsageView.destroy();
  relayUserUsageView = null;
  document.getElementById('modalOverlay').classList.remove('has-user-usage');
}

function syncRelaySubscriptionDetail() {
  if (!relayDetailKey) return;
  if (_detailIndex >= 0) { resetRelayUserUsage(); relayDetailKey = null; return; }
  var overlay = document.getElementById('modalOverlay');
  var row = relayDashboardRows(relayVisibleUsage(), true).find(function(candidate) { return candidate.item.key === relayDetailKey; });
  var title = document.getElementById('modalTitle'), body = document.getElementById('modalBody');
  if (!row || !overlay.classList.contains('active')) {
    resetRelayUserUsage();
    relayDetailKey = null;
    overlay.classList.remove('active');
    title.textContent = '账号详情';
    body.innerHTML = '';
    return;
  }
  var status = relayUsageStatus(row.item);
  title.textContent = row.name;
  var platform = relayPlatformTag(row.platform);
  var badges = relayTelemetryBadges(row.item);
  var telemetry = canViewRelaySubscriptionTelemetry();
  var showDispatch = telemetry || (isAdmin() && Number.isFinite(row.item.weight));
  var summary = '<div class="relay-detail"><div class="relay-detail-source">' + platform
    + '<span class="relay-quota-caption">Sub2API · 只读监控</span><span class="card-status ' + status.css + '">' + status.label + '</span></div>'
    + '<section class="info-section"><h3 class="info-section-title">额度与重置</h3>' + relayQuotaHTML(row.item, false) + '</section>'
    + (showDispatch ? '<section class="info-section"><h3 class="info-section-title">' + (telemetry ? '调度与今日 Token' : '调度') + '</h3>'
      + '<div class="relay-telemetry">' + badges.dispatch + (telemetry ? badges.tokens : '') + '</div>'
      + (telemetry ? relayAccountTokenDetailHTML((relayTelemetryFor(row.item.key) || {}).tokens) : '') + '</section>' : '') + '</div>';
  if (row.platform !== 'openai' || row.item.hasUserUsage !== true) {
    resetRelayUserUsage();
    body.innerHTML = summary;
    return;
  }
  // 调度和额度轮询只替换本区，避免打断用户的历史选择或销毁图表。
  if (!relayUserUsageView) {
    overlay.classList.add('has-user-usage');
    body.innerHTML = '<section id="relayUserUsage" aria-label="用户用量"></section><div id="relayQuotaSummary"></div>';
    relayUserUsageView = createRelayUserUsageView(row.item.key, document.getElementById('relayUserUsage'));
  }
  document.getElementById('relayQuotaSummary').innerHTML = summary;
  relayUserUsageView.sync(row.item.privacyMasked === true);
}

// ============ 导入订阅权重配置(管理员):复用本地账号的弹窗模板与策略预览 ============
var RELAY_WEIGHT_DIALOG = Object.freeze({
  prefix: 'rw_', preview: 'updateRelayWeightPreview', save: 'saveRelayWeightConfig',
  defaultLabel: '默认权重(无用量读数时使用,0~10)', note: '(钳制到 0~10，中转站按账号名同步)'
});

function relaySubscriptionByKey(key) {
  return relayVisibleUsage().find(function(item) { return item.key === key; }) || null;
}

function updateRelayWeightPreview() {
  var item = relaySubscriptionByKey(_relayWeightEditKey);
  if (!item) return;
  var base = Number.isFinite(item.weightBase) ? item.weightBase : null;
  var values = weightConfigFormValues(RELAY_WEIGHT_DIALOG.prefix, item.weightConfig || {});
  var raw = (base == null) ? values.defaultWeight : applyStrategyFE(base, values.strategy, values.value);
  document.getElementById('rw_preview').textContent = clamp10FE(raw).toFixed(1);
  // 与后端一致:任一额度窗口耗尽时权重恒为 0,预览值仅供参考
  var exhausted = item.weightExhausted === true ? '；有额度窗口已耗尽，最终权重恒为 0' : '';
  document.getElementById('rw_base_info').textContent = (base == null
    ? '暂无用量读数 → 使用默认权重 ' + clamp10FE(values.defaultWeight).toFixed(1)
    : '当前权重(base)= ' + base + '，按所选策略计算(默认权重仅兜底)') + exhausted;
}

function openRelayWeightConfig(key) {
  var item = relaySubscriptionByKey(key);
  if (!item || !isAdmin()) return;
  _relayWeightEditKey = key;
  showWeightConfigDialog(Object.assign({}, RELAY_WEIGHT_DIALOG, { name: item.name, config: item.weightConfig || {},
    updatePreview: updateRelayWeightPreview }));
}

function saveRelayWeightConfig() {
  var item = relaySubscriptionByKey(_relayWeightEditKey);
  if (!item) return;
  var body = { weightConfig: weightConfigFormValues(RELAY_WEIGHT_DIALOG.prefix, item.weightConfig || {}) };
  var session = captureAdminSession();
  // 看板项只带不透明 key(不暴露中转站账号 ID),权重配置按 key 保存
  fetch(API_PREFIX + RELAY_SUBSCRIPTIONS_PATH + '/weight/' + encodeURIComponent(item.key), { method: 'PUT', headers: authHeaders(), body: JSON.stringify(body) })
    .then(function(r) {
      if (r.status === 401) { logoutAdmin(); return null; }
      if (r.ok) return r.json();
      return r.json().then(function(d) { throw new Error(d && d.error ? d.error : ('HTTP ' + r.status)); },
        function() { throw new Error('HTTP ' + r.status); });
    })
    .then(function(d) {
      if (!d || !isCurrentAdminSession(session)) return;
      closeModal('weightOverlay');
      loadRelayUsage();   // 刷新徽标(权重在 /usage 响应里重算)
    })
    .catch(function(e) { if (isCurrentAdminSession(session)) alert('保存失败: ' + e.message); });
}
