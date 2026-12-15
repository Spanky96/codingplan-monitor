// 画布 CLI 提供各批积分余额与到期时间，原始额度按会员月额或观测记录估算。
function jimengCredits(value) {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN') + ' 积分' : '未提供';
}

function jimengTime(value) {
  var ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ') : '未提供';
}

function jimengTip(text) {
  return ' title="" data-tooltip="' + esc(text) + '" aria-label="' + esc(text) + '"';
}

function jimengRefreshAttrs(data) {
  return data && data.updatedAt ? jimengTip('刷新用量 · 上次刷新 ' + jimengTime(data.updatedAt) + '（北京时间）') : ' title="刷新"';
}

function jimengStatus(data) {
  var state = 'status-ok', text = '已同步';
  if (data.membershipExpiresAt && Date.parse(data.membershipExpiresAt) <= Date.now()) {
    state = 'status-danger'; text = '会员已到期';
  } else if (data.credits === 0) {
    state = 'status-warn'; text = '积分为零';
  } else if (data.credits == null) {
    state = 'status-warn'; text = '积分未知';
  }
  var info = data.updatedAt && !isAdmin() ? ' tabindex="0"' + jimengTip('上次刷新 ' + jimengTime(data.updatedAt) + '（北京时间）') : '';
  return '<span class="card-status ' + state + '"' + info + '>' + text + '</span>';
}

function jimengToday(data, now) {
  var since = Date.parse(data.todaySince), end = Math.min(Date.parse(data.updatedAt), now);
  var date = jimengTime(now).slice(0, 10);
  if (data.todayDate !== date || jimengTime(data.todaySince).slice(0, 10) !== date ||
      !(end > since) || !Number.isFinite(data.todayUsed) || data.todayUsed < 0) return null;
  return { used: data.todayUsed, since: since, end: end };
}

// 以今日首条读数为起点，把截至各到期日必须用掉的积分排成一条时间线。
// 只按先到期顺序分配目标水位，实际消耗由每批余额独立计算。
function jimengPace(batches, today) {
  if (!today || today.end <= today.since) return null;
  var opening = 0, rate = 0;
  batches.forEach(function(b) {
    var span = Date.parse(b.expiresAt) - today.since;
    opening += b.credits + (b.todayUsed || 0);
    if (span > 0) rate = Math.max(rate, opening / span);
  });
  return { expected: rate * (today.end - today.since), daily: Math.ceil(rate * 86400000) };
}

function jimengNum(n) {
  return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
}

function jimengApiToday(data) {
  var report = data && data.apiCredits;
  return report && isAdmin() && !_privacyMode && report.date === jimengTime(Date.now()).slice(0, 10) ? report : null;
}

function jimengApiSummary(report) {
  var successes = report.items.filter(function(row) { return row.status === 'succeeded'; });
  var known = report.successCount - report.missingCount;
  var text = '成功 ' + report.successCount + ' 笔';
  if (known && !report.missingCount && successes.length === known &&
      successes.every(function(row) { return row.precharged === successes[0].precharged; }) &&
      successes[0].precharged * known === report.successCredits) {
    text += ' × ' + jimengNum(successes[0].precharged) + ' 分';
  }
  if (known) text += '，' + (report.missingCount ? '已查到预扣 ' : '预扣 ') + jimengCredits(report.successCredits);
  if (report.missingCount) text += '，' + report.missingCount + ' 笔待核对';
  if (report.failedCount) {
    text += '\n失败或取消 ' + report.failedCount + ' 笔';
    if (report.failedCredits !== null) text += '，已查到预扣 ' + jimengCredits(report.failedCredits);
    text += '，未计入成功合计';
  }
  if (report.pendingCount) text += '\n进行中 ' + report.pendingCount + ' 笔';
  return text;
}

function jimengApiBadgeHTML(data) {
  var report = jimengApiToday(data);
  if (!report) return '';
  var text = '预扣 ' + jimengCredits(report.successCredits);
  if (report.missingCount) text = report.successCredits ? '预扣 ≥' + jimengCredits(report.successCredits) : '积分待核对';
  var tip = '今日 API · 本账号全部 Key（北京时间）\n' + jimengApiSummary(report)
    + '\n详情可逐笔核对。最终实扣和退款以即梦积分明细为准。';
  return renderAccountTokenBadge(text, tip, report.missingCount > 0);
}

function jimengApiDetailHTML(data) {
  var report = jimengApiToday(data);
  if (!report) return '';
  var total = report.successCount + report.failedCount + report.pendingCount;
  var html = '<div class="info-section"><div class="info-section-title">今日 API 任务 · ' + total + ' 笔</div>'
    + '<div class="info-value jm-api-summary">' + esc(jimengApiSummary(report)) + '</div>'
    + '<p class="jm-api-note">按北京时间汇总本账号全部 Key。预扣为提交时的记录，最终实扣和退款以即梦积分明细为准。</p>';
  if (report.items.length) {
    var states = { succeeded: '成功', failed: '失败', cancelled: '取消', queued: '排队', running: '生成中' };
    html += '<table class="jm-tasks"><thead><tr><th>提交时间</th><th>模型 / 任务尾号</th><th>状态</th><th>预扣积分</th></tr></thead><tbody>';
    report.items.forEach(function(row) {
      var ok = row.status === 'succeeded', failed = row.status === 'failed' || row.status === 'cancelled';
      html += '<tr><td>' + jimengTime(row.createdAt).slice(11) + '</td><td>' + esc(row.model)
        + (row.taskSuffix ? '<small>…' + esc(row.taskSuffix) + '</small>' : '') + '</td>'
        + '<td class="' + (ok ? 'jm-success' : failed ? 'jm-failed' : '') + '">' + esc(states[row.status]) + '</td>'
        + '<td>' + jimengNum(row.precharged) + '</td></tr>';
    });
    html += '</tbody></table>';
    if (total > report.items.length) html += '<p class="jm-api-note">仅列最近 ' + report.items.length + ' 笔，合计包含当日全部任务。</p>';
  }
  return html + '</div>';
}

function jimengSummary(data, today) {
  return '<div class="limit-label jm-summary"><span class="limit-name">可用 <span class="limit-value">'
    + jimengCredits(data.credits) + '</span></span><span class="limit-name" tabindex="0"'
    + jimengTip('按整个账号的积分余额变化估算，包含网页、CLI 和 API 用量。无需再加上 API 预扣。') + '>'
    + (today ? '今日约用 ' + jimengNum(today.used) : '今日待统计') + '</span></div>';
}

function jimengRows(data, now, today) {
  var source = data.creditBatches && data.creditBatches.length ? data.creditBatches : data.creditExpirations || [];
  var batches = source.filter(function(b) {
    return Date.parse(b.expiresAt) > now && Number.isFinite(b.credits) && b.credits >= 0;
  }).sort(function(a, b) { return Date.parse(a.expiresAt) - Date.parse(b.expiresAt); });
  var pace = jimengPace(batches, today), prior = 0;
  return batches.map(function(b) {
    var known = Number.isFinite(b.total) && b.total > 0 && b.total >= b.credits;
    var used = known ? b.total - b.credits : null;
    var pct = known ? 100 * used / b.total : null;
    var daily = today && Number.isFinite(b.todayUsed) && b.todayUsed >= 0 ? b.todayUsed : null;
    var delta = !known || daily == null ? 0 : Math.min(used, daily);
    var from = known ? 100 * (used - delta) / b.total : null;
    var opening = b.credits + (daily || 0);
    var expected = pace ? Math.min(opening, Math.max(0, pace.expected - prior)) : 0;
    prior += opening;
    var marker = known && expected > 0 && daily != null ? Math.min(100, from + 100 * expected / b.total) : -1;
    var stamp = jimengTime(b.expiresAt), short = stamp.slice(5, 10).replace('-', '/');
    var estimate = b.source === 'ultra' ? '按 Ultra 月额估算' : '按已观测到的最高余额估算';
    var label = '', color = 'var(--text-mute)';
    if (known && !b.credits) { label = '已用完'; color = 'var(--exh)'; }
    else if (daily == null) label = '待统计';
    else if (!expected && !used) label = b.source === 'ultra' ? '待使用' : '暂无消耗';
    else if (marker >= 0 && today.end - today.since >= 900000) {
      if (daily < expected * 0.8) { label = '建议加快'; color = 'var(--ok)'; }
      else if (daily > expected * 1.2) { label = '偏快'; color = 'var(--warn)'; }
      else label = '正常';
    }
    var dayText = daily == null ? '今日待统计' : '今日 +' + jimengNum(daily);
    var tip = stamp + ' 到期（北京时间）\n剩余 ' + jimengCredits(b.credits);
    if (known) tip += '，已用 ' + jimengNum(used) + ' / ' + jimengNum(b.total) + '（' + estimate + '）。';
    if (daily != null) tip += '\n今日 ' + jimengTime(b.todaySince || data.todaySince).slice(11, 16) + ' 起约用 ' + jimengCredits(daily) + '，已计入累计用量。';
    if (marker >= 0) tip += '\n目标水位 ' + marker.toFixed(1) + '%，按到期顺序估算，建议日均约用 ' + jimengCredits(pace.daily) + '。';
    return { short: short, time: stamp.slice(11, 16), stamp: stamp, expiresAt: b.expiresAt,
      total: b.total, used: used, credits: b.credits, pct: pct, dayText: dayText, estimate: estimate,
      label: label, color: color, tip: tip, theoPct: marker,
      today: known ? { from: from, to: pct, tip: tip + '\n斜纹为此前已用，实色为今日新增，空白为剩余。' } : null };
  });
}

function jimengBatchHTML(row, now) {
  var title = row.short + '<span class="jm-clock"> ' + row.time + '</span> 到期';
  var expiry = Date.parse(row.expiresAt) - now < 86400000 ? 'expire-danger' : 'limit-name';
  if (row.pct == null) {
    return '<div class="limit-row"><div class="limit-label"><span class="' + expiry + '">' + title
      + '</span><span class="limit-value">剩余 ' + jimengCredits(row.credits) + '</span></div></div>';
  }
  var pct = +row.pct.toFixed(1) + '%';
  return '<div class="limit-row"><div class="limit-label"><span class="' + expiry + '">' + title + '</span>'
    + '<span class="limit-value">已用 ' + jimengNum(row.used) + ' / ' + jimengNum(row.total) + '</span></div>'
    + renderSegmentedUsageBar(row.pct, GLM_BAR_SEGMENTS, { today: row.today, charge: true, theoPct: row.theoPct })
    + '<div class="tension-row"><span><span style="color:' + row.color + ';font-weight:500">' + (row.label ? row.label + ' · ' : '')
    + '</span>剩余 ' + jimengNum(row.credits) + '</span><span>已用 ' + pct + ' · ' + row.dayText + '</span></div></div>';
}

function jimengMeters(data, list) {
  var now = Date.now(), today = jimengToday(data, now), rows = jimengRows(data, now, today);
  var summary = jimengSummary(data, today);
  if (!rows.length) return summary;
  if (list && rows.every(function(row) { return row.pct != null; })) {
    return rows.map(function(row) {
      return renderRing({ label: row.short + ' 到期', pct: +row.pct.toFixed(1), exactPercent: true,
        segments: GLM_BAR_SEGMENTS, theoPct: row.theoPct, today: row.today, title: row.tip,
        value: row.used + '/' + row.total, caption: row.dayText });
    }).join('') + '<div class="jm-list-summary">' + summary + '</div>';
  }
  return '<div class="jm-meters">' + summary + rows.map(function(row) { return jimengBatchHTML(row, now); }).join('') + '</div>';
}

function renderJimengCard(index, acc, headerLeft, btn) {
  var data = acc.data;
  var estimate = (data.creditBatches || []).length ? '<span class="cache-time">'
    + (data.creditBatches.every(function(b) { return b.source === 'ultra'; }) ? '按月度额度估算' : '总额为估算值') + '</span>' : '';
  var expiresSoon = data.membershipExpiresAt && Date.parse(data.membershipExpiresAt) - Date.now() <= 10 * 86400000;
  return '<div class="card" id="card-' + index + '"><div class="card-header">' + headerLeft
    + cardHeaderStatus(btn, acc, jimengStatus(data)) + '</div><div class="card-body">'
    + jimengMeters(data) + '</div>'
    + '<div class="expire-row"><span class="expire-label">会员到期</span><span class="expire-value '
    + (expiresSoon ? 'expire-danger' : '') + '">' + esc(jimengTime(data.membershipExpiresAt).slice(0, 16)) + '</span></div>'
    + '<div class="card-footer"><div class="card-footer-left">' + getListBadges(acc) + estimate + '</div>'
    + '<button class="detail-btn" onclick="showDetail(' + index + ')">详情</button></div></div>';
}

function renderJimengDetail(index, acc) {
  var data = acc.data || {};
  function field(label, value) {
    return '<span class="info-label">' + label + '</span><span class="info-value">' + esc(value || '未提供') + '</span>';
  }
  var html = _privacyMode ? '' : ownerInfoSectionHTML(acc);
  html += '<div class="info-section"><div class="info-section-title">即梦账号</div>';
  if (!acc.success) {
    html += '<p class="error-text">' + esc(acc.error || '正在获取即梦用量…') + '</p>' + jimengLoginButton(acc) + '</div>';
  } else {
    var today = jimengToday(data, Date.now());
    html += '<div class="info-grid">';
    if (isAdmin() && !_privacyMode) {
      html += field('昵称', data.displayName) + field('账号 ID', data.accountId);
    }
    html += field('会员', data.membership) + field('会员到期', jimengTime(data.membershipExpiresAt))
      + field('可用积分', jimengCredits(data.credits)) + field('今日约用', today ? jimengCredits(today.used) + '（自 ' + jimengTime(data.todaySince).slice(11, 16) + ' 起）' : '待统计')
      + '</div></div><div class="info-section"><div class="info-section-title">积分到期明细</div><div class="info-grid">';
    var rows = jimengRows(data, Date.now(), today);
    html += rows.length ? rows.map(function(r, i) {
      var summary = '剩余 ' + jimengCredits(r.credits) + ' · ' + r.dayText;
      if (r.pct != null) summary += ' · 已用 ' + jimengNum(r.used) + ' / ' + jimengNum(r.total) + '（' + r.estimate + '）';
      return field('第 ' + (i + 1) + ' 批', r.stamp + ' 到期') + field('用量', summary);
    }).join('') : field('到期明细', '未提供');
    html += '</div></div>' + jimengApiDetailHTML(data);
  }
  if (isAdmin()) html += '<button class="btn-primary"' + jimengRefreshAttrs(data) + ' onclick="refreshCard(' + index + ')">刷新用量</button>';
  document.getElementById('modalBody').innerHTML = html;
}

function jimengLoginButton(acc) {
  if (acc.platform !== 'jimeng' || acc.errorCode !== 'login_required' || !isAdmin()) return '';
  return '<span onclick="event.stopPropagation()"><button class="btn-primary" onclick="startJimengLogin(this)">去即梦授权</button>'
    + '<span role="status" class="cache-time"></span></span>';
}

async function startJimengLogin(button) {
  if (!isAdmin() || button.disabled) return;
  var session = captureAdminSession(), hint = button.nextElementSibling;
  button.disabled = true;
  hint.textContent = ' 正在获取授权链接…';
  try {
    var response = await fetch(API_PREFIX + '/api/jimeng/login', {
      method: 'POST', headers: authHeaders(), cache: 'no-store'
    });
    if (!response.ok) {
      if (!isCurrentAdminSession(session) || !button.isConnected) return;
      hint.textContent = response.status === 409 ? ' 已登录，请刷新用量。' : ' 请检查网桥授权配置后重试。';
      return;
    }
    var result = await response.json();
    if (!isCurrentAdminSession(session) || !button.isConnected) return;
    var link = document.createElement('a');
    link.href = result.verificationUrl;
    link.rel = 'noopener noreferrer';
    link.target = '_blank';
    link.className = 'detail-btn';
    link.textContent = '打开即梦授权页';
    link.title = '链接有效至 ' + jimengTime(result.expiresAt);
    hint.textContent = ' 完成后请刷新用量。';
    button.replaceWith(link);
  } catch {
    if (isCurrentAdminSession(session) && button.isConnected) hint.textContent = ' 暂时无法获取链接，请重试。';
  } finally {
    button.disabled = false;
  }
}
