// Imported subscriptions never enter the local account/index or scheduling paths.
var RELAY_SUBSCRIPTIONS_PATH = '/api/relay/subscriptions';
var relayUsageItems = [];
var relayUsageState = 'idle';
var relayUsageRequest = 0;

function resetRelayUsage() {
  relayUsageRequest++;
  relayUsageItems = [];
  relayUsageState = 'idle';
}

async function loadRelayUsage(force) {
  if (FEATURES.relaySubscriptionUsageEnabled !== true) {
    resetRelayUsage();
    relayUsageState = FEATURES.relaySubscriptionUsageEnabled === false ? 'disabled' : 'unknown';
    renderCards(accountsData);
    return;
  }
  var request = ++relayUsageRequest;
  var session = captureAdminSession();
  var admin = isAdmin();
  relayUsageState = 'loading';
  renderCards(accountsData);
  try {
    var response = await fetch(API_PREFIX + RELAY_SUBSCRIPTIONS_PATH + '/usage' + (force && admin ? '?force=1' : ''), {
      headers: authHeaders(), cache: 'no-store'
    });
    if ((response.status === 401 || response.status === 429) && admin && request === relayUsageRequest && isCurrentAdminSession(session)) {
      logoutAdmin();
      return;
    }
    if (!response.ok) throw new Error('Relay usage unavailable');
    var data = await response.json();
    if (!Array.isArray(data && data.items)) throw new Error('Invalid relay usage response');
    if (request !== relayUsageRequest || !isCurrentAdminSession(session)) return;
    relayUsageItems = data.items.filter(function(item) {
      return item && item.source === 'relay' && typeof item.key === 'string' && /^[\w-]+$/.test(item.key)
        && (admin || item.isPublic !== false);
    });
    relayUsageState = 'ready';
  } catch (e) {
    if (request !== relayUsageRequest || !isCurrentAdminSession(session)) return;
    relayUsageState = 'error';
  }
  renderCards(accountsData);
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

function relayText(value, fallback) {
  return esc(typeof value === 'string' && value ? value : (fallback || ''));
}

function relayVisibleUsage() {
  var mask = _privacyMode || _privacyForced;
  return relayUsageItems.filter(function(item) {
    return item.isPublic !== false || (isAdmin() && !mask);
  });
}

function relayDashboardRows(items) {
  var counts = new Map();
  return items.map(function(item) {
    var platform = relayPlatform(item);
    var ordinal = (counts.get(platform) || 0) + 1;
    counts.set(platform, ordinal);
    var mask = (_privacyMode || _privacyForced) && item.privacyMasked !== true;
    var name = mask ? relayPlatformLabel(platform) + ordinal : item.name;
    return { item: item, platform: platform, name: name };
  }).filter(function(row) {
    return !_filterPlatforms.length || _filterPlatforms.indexOf(row.platform) >= 0;
  });
}

var RELAY_WINDOW_LABELS = Object.freeze({
  five_hour: '5 小时', seven_day: '7 天', seven_day_sonnet: '7 天 · Sonnet',
  seven_day_fable: '7 天 · Fable', thirty_day: '30 天',
  gemini_shared_daily: '共享 · 每日', gemini_pro_daily: 'Pro · 每日', gemini_flash_daily: 'Flash · 每日',
  gemini_shared_minute: '共享 · 每分钟', gemini_pro_minute: 'Pro · 每分钟', gemini_flash_minute: 'Flash · 每分钟'
});

function relayDate(value) {
  return value && Number.isFinite(new Date(value).getTime()) ? formatTime(value) : '';
}

function relayWindowHTML(windowData) {
  var key = windowData.key;
  var label = Object.hasOwn(RELAY_WINDOW_LABELS, key) ? RELAY_WINDOW_LABELS[key] : key;
  var percent = Number.isFinite(windowData.usedPercent) ? windowData.usedPercent + '%' : '未报告百分比';
  var requests = Number.isFinite(windowData.usedRequests) ? ' · 调用 ' + windowData.usedRequests
    + (Number.isFinite(windowData.limitRequests) ? ' / ' + windowData.limitRequests : '') : '';
  var reset = relayDate(windowData.resetsAt);
  return '<li><span>' + relayText(label) + '</span> <strong>' + percent + '</strong>' + requests
    + (reset ? ' · ' + esc(reset) + (windowData.expired ? ' 已到重置时间' : ' 重置') : '') + '</li>';
}

function relayUsageStatus(state, reason) {
  if (state === 'ok') return '已更新';
  if (state === 'stale') return '缓存数据';
  if (reason === 'permission') return '无用量读取权限';
  if (reason === 'not_found') return '中转站账号不可用';
  if (reason === 'scope_unconfirmed') return '暂无法验证读取权限';
  return state === 'error' ? '获取失败' : '暂无用量';
}

function renderRelayUsageRow(row, isList) {
  var item = row.item;
  var state = relayUsageState === 'error' && item.state === 'ok' ? 'stale' : item.state;
  var name = '<h3>' + relayText(row.name, '未命名订阅') + '</h3>';
  var platform = '<span class="platform-tag relay-platform">' + esc(relayPlatformLabel(row.platform)) + '</span>';
  var status = '<span class="card-status status-' + (state === 'ok' ? 'ok' : state === 'stale' ? 'warn' : 'error')
    + '">' + relayUsageStatus(state, item.reason) + '</span>';
  var source = '<span class="cache-time">Sub2API</span>';
  var usage = Array.isArray(item.windows) ? item.windows.filter(function(w) { return w && typeof w.key === 'string'; }) : [];
  var body = usage.length ? '<ul class="relay-window-list">' + usage.map(relayWindowHTML).join('') + '</ul>'
    : '<p class="cache-time">暂无用量窗口</p>';
  var fetched = relayDate(item.fetchedAt);
  var time = fetched ? '<p class="cache-time">' + (state === 'stale' ? '缓存于 ' : '更新于 ') + esc(fetched) + '</p>' : '';
  var key = ' data-relay-key="' + esc(item.key) + '"';
  var refresh = isAdmin() ? '<button type="button" class="card-refresh relay-usage-refresh" aria-label="刷新中转站订阅"'
    + ' title="刷新中转站订阅" onclick="loadRelayUsage(true)"' + (relayUsageState === 'loading' ? ' disabled' : '') + '>&#x21bb;</button>' : '';
  if (isList) {
    return '<article class="list-row relay-usage"' + key + '><div class="list-row-left"><div class="list-row-title">' + platform + name
      + '</div><div class="list-row-status">' + status + source + '</div></div><div class="relay-list-body">' + body + '</div>'
      + '<div class="list-row-right">' + time + refresh + '</div></article>';
  }
  return '<article class="card relay-usage"' + key + '><div class="card-header"><div class="card-header-left"><div class="card-title-row">'
    + platform + name + '</div>' + source + '</div><div class="card-header-right">' + status + refresh + '</div></div>'
    + '<div class="card-body">' + body + time + '</div></article>';
}
