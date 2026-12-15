// 即梦额度是当前积分余额，无法推算套餐总量或百分比。会员与积分有各自的到期时间。
function jimengCredits(value) {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN') + ' 积分' : '未提供';
}

function jimengTime(value) {
  return value ? fmtYesCodeDate(value) : '未提供';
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
  return '<span class="card-status ' + state + '">' + text + '</span>';
}

function jimengNextExpiry(data) {
  var next = data.creditExpirations.find(function(batch) { return Date.parse(batch.expiresAt) > Date.now(); });
  return next ? jimengCredits(next.credits) + ' · ' + jimengTime(next.expiresAt) : '未提供';
}

function jimengListSummary(data) {
  return '<span class="ring-value" style="text-align:left">可用积分 ' + esc(jimengCredits(data.credits))
    + '　最近到期 ' + esc(jimengNextExpiry(data)) + '</span>';
}

function renderJimengCard(index, acc, headerLeft, btn, cache) {
  var data = acc.data;
  function row(label, value) {
    return '<div class="limit-row"><div class="limit-label"><span class="limit-name">' + label
      + '</span><span class="limit-value">' + esc(value) + '</span></div></div>';
  }
  var expiresSoon = data.membershipExpiresAt && Date.parse(data.membershipExpiresAt) - Date.now() <= 10 * 86400000;
  return '<div class="card" id="card-' + index + '"><div class="card-header">' + headerLeft
    + cardHeaderStatus(btn, acc.name, jimengStatus(data)) + '</div><div class="card-body">'
    + row('可用积分', jimengCredits(data.credits))
    + row('最近到期积分', jimengNextExpiry(data))
    + row('数据时间', jimengTime(data.updatedAt)) + '</div>'
    + '<div class="expire-row"><span class="expire-label">会员到期</span><span class="expire-value '
    + (expiresSoon ? 'expire-danger' : '') + '">' + esc(jimengTime(data.membershipExpiresAt)) + '</span></div>'
    + '<div class="card-footer"><div class="card-footer-left">' + getListBadges(acc) + cache + '</div>'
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
    html += '<div class="info-grid">';
    if (isAdmin() && !_privacyMode) {
      html += field('昵称', data.displayName) + field('账号 ID', data.accountId);
    }
    html += field('会员', data.membership) + field('会员到期', jimengTime(data.membershipExpiresAt))
      + field('可用积分', jimengCredits(data.credits)) + field('数据时间', jimengTime(data.updatedAt))
      + '</div></div><div class="info-section"><div class="info-section-title">积分到期明细</div><div class="info-grid">';
    html += data.creditExpirations.length
      ? data.creditExpirations.map(function(batch) {
          return field(jimengCredits(batch.credits), jimengTime(batch.expiresAt));
        }).join('')
      : field('到期明细', '未提供');
    html += '</div></div>';
  }
  if (isAdmin()) html += '<button class="btn-primary" onclick="refreshCard(' + index + ')">刷新用量</button>';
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
