// 即梦积分没有固定的套餐总量。实色和斜纹分别表示当前余额和今日观测消耗。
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

// 从开始观测时的余额出发，每个截止时间之前都要用完累计到期量。
// 取其中要求最高的速度，避免遗漏紧接着到期的大额批次。
function jimengPace(data, now, today) {
  var batches = (data.creditExpirations || []).filter(function(b) {
    return b.credits > 0 && Date.parse(b.expiresAt) > now;
  }).sort(function(a, b) { return Date.parse(a.expiresAt) - Date.parse(b.expiresAt); });
  if (!batches.length || data.credits === 0) return null;
  var day = 86400000, start = today ? today.since : now, elapsed = today ? today.end - start : 0;
  var used = today ? today.used : 0, first = batches[0].expiresAt, nextCredits = 0;
  var due = 0, rate = 0, horizon = 0;
  batches.forEach(function(b) {
    if (b.expiresAt === first) nextCredits += b.credits;
    due += b.credits;
    var span = Date.parse(b.expiresAt) - start;
    if ((due + used) / span > rate) {
      rate = (due + used) / span;
      horizon = span;
    }
  });
  var expected = rate * elapsed, scale = Math.max(rate * Math.min(day, horizon), used);
  var label = '观察中', tone = 'muted';
  if (today && elapsed >= Math.min(15 * 60000, horizon / 10)) {
    if (used < expected * 0.8) { label = '建议加快'; tone = 'slow'; }
    else if (used > expected * 1.2) { label = '可适当收紧'; tone = 'fast'; }
    else { label = '节奏适中'; tone = 'steady'; }
  }
  var hourly = horizon < day;
  return {
    expiresAt: first, nextCredits: nextCredits, expected: Math.round(expected),
    target: Math.ceil(rate * (hourly ? 3600000 : day)), unit: hourly ? '小时' : '天',
    actualPct: used / scale * 100, markerPct: expected / scale * 100, tone: tone, label: label
  };
}

function jimengBalance(data, today) {
  var known = Number.isFinite(data.credits), used = today ? today.used : 0;
  var total = known ? data.credits + used : 0;
  var tip = today ? '从北京时间 ' + jimengTime(data.todaySince).slice(11, 16) + ' 起，按积分余额变化估算，已扣除可识别的自然到期。'
    : '等待今日的两次有效余额记录，按北京时间每日重新统计。';
  var legend = '实色为可用余额，斜纹为今日估算消耗。\n' + tip;
  return '<div class="jm-balance" tabindex="0"' + jimengTip(legend) + '>'
    + '<div class="limit-label"><span class="limit-name">可用积分 <b class="limit-value">'
    + (known ? data.credits.toLocaleString('zh-CN') : '未提供') + '</b></span>'
    + '<span class="jm-today">' + (today ? '今日约用 ' + used.toLocaleString('zh-CN') : '今日待统计') + '</span></div>'
    + '<div class="limit-bar jm-track" role="img" aria-label="可用 ' + jimengCredits(data.credits) + '，'
    + (today ? '今日估算消耗 ' + jimengCredits(used) : '今日待统计') + '">'
    + (total && data.credits ? '<i class="jm-available" style="width:' + (100 * data.credits / total) + '%"></i>' : '')
    + (total && used ? '<i class="jm-used" style="width:' + (100 * used / total) + '%"></i>' : '')
    + '</div></div>';
}

function jimengExpiry(pace, today, now) {
  if (!pace) return '<div class="limit-label"><span class="limit-name">最近到期</span><span class="limit-name">暂无到期积分</span></div>';
  var stamp = jimengTime(pace.expiresAt), left = Date.parse(pace.expiresAt) - now;
  var time = stamp.slice(0, 4) === jimengTime(now).slice(0, 4) ? stamp.slice(5, 16) : stamp.slice(0, 16);
  var leftText = left < 3600000 ? '不足 1 小时' : left < 86400000
    ? '约 ' + Math.floor(left / 3600000) + ' 小时' : '约 ' + Math.round(left / 86400000) + ' 天';
  var hint = jimengCredits(pace.nextCredits) + ' 将于北京时间 ' + stamp + ' 到期，剩余' + leftText + '。\n'
    + '按各批次到期时间估算均衡用量。' + (today ? '实色为今日估算消耗，竖线为当前进度目标 ' + jimengCredits(pace.expected) + '。'
      : '有足够记录后显示今日消耗与目标水位。');
  return '<div class="jm-expiry jm-' + pace.tone + '" tabindex="0"' + jimengTip(hint) + '>'
    + '<div class="limit-label"><span class="limit-name">最近到期 <b class="limit-value">' + jimengCredits(pace.nextCredits) + '</b></span>'
    + '<time class="' + (left < 86400000 ? 'expire-danger' : '') + '">' + time + '</time></div>'
    + '<div class="limit-bar-wrap"><div class="limit-bar jm-meter"><i style="width:' + pace.actualPct + '%"></i></div>'
    + (today ? '<i class="theo-marker" style="left:' + pace.markerPct + '%"></i>' : '') + '</div>'
    + '<div class="tension-row"><span>均衡用量 ' + jimengCredits(pace.target) + '/' + pace.unit + '</span>'
    + '<b>' + pace.label + '</b></div></div>';
}

function jimengMeters(data) {
  var now = Date.now(), today = jimengToday(data, now);
  return '<div class="jm-meters">' + jimengBalance(data, today)
    + jimengExpiry(jimengPace(data, now, today), today, now) + '</div>';
}

function renderJimengCard(index, acc, headerLeft, btn) {
  var data = acc.data;
  var expiresSoon = data.membershipExpiresAt && Date.parse(data.membershipExpiresAt) - Date.now() <= 10 * 86400000;
  return '<div class="card" id="card-' + index + '"><div class="card-header">' + headerLeft
    + cardHeaderStatus(btn, acc.name, jimengStatus(data)) + '</div><div class="card-body">'
    + jimengMeters(data) + '</div>'
    + '<div class="expire-row"><span class="expire-label">会员到期</span><span class="expire-value '
    + (expiresSoon ? 'expire-danger' : '') + '">' + esc(jimengTime(data.membershipExpiresAt).slice(0, 16)) + '</span></div>'
    + '<div class="card-footer"><div class="card-footer-left">' + getListBadges(acc) + '</div>'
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
    html += data.creditExpirations.length
      ? data.creditExpirations.map(function(batch) {
          return field(jimengCredits(batch.credits), jimengTime(batch.expiresAt));
        }).join('')
      : field('到期明细', '未提供');
    html += '</div></div>';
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
