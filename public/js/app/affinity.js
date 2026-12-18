// 账号亲和分配(管理员):可视化查看当前「访客 IP → 首选账号」绑定、手动重算、
// 固定/解除固定。分配由监控端按「公司 IP + 日均用量聚类(高用量独占、低用量凑同
// 账号)」定期自动执行;这里的固定会在重排时保留。
'use strict';

var affinityState = null;

function affinityFmtTokens(v) {
  if (!(v > 0)) return '0';
  if (v >= 1000000000) return (v / 1000000000).toFixed(1) + 'B';
  if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
  if (v >= 1000) return Math.round(v / 1000) + 'K';
  return '' + v;
}

// 固定/解除固定按钮走 data 属性 + 事件委托:账号名与 IP 不进入内联 JS 字符串,
// 含引号的名称既不会打断脚本也不会注入。
document.addEventListener('click', function(ev) {
  var target = ev.target && (ev.target.closest && (ev.target.closest('[data-affinity-unpin]') || ev.target.closest('[data-affinity-pin]') || ev.target.closest('[data-affinity-recompute]')));
  if (!target) return;
  if (target.hasAttribute('data-affinity-recompute')) {
    if (window.confirm('按最新用量重算并推送分配?')) {
      affinityRequest('/recompute', 'POST', {}).then(affinityReload, affinityFail);
    }
    return;
  }
  if (target.hasAttribute('data-affinity-unpin')) {
    var ipUnpin = target.getAttribute('data-affinity-unpin');
    if (window.confirm('解除固定 ' + ipUnpin + '?下次重排将按聚类重新分配。')) {
      affinityRequest('/pin', 'POST', { ip: ipUnpin, account: null }).then(affinityReload, affinityFail);
    }
  } else {
    var ipPin = target.getAttribute('data-affinity-pin');
    var account = target.getAttribute('data-affinity-account') || '';
    if (window.confirm('固定 ' + ipPin + ' → ' + account + '?重排时将保留此绑定。')) {
      affinityRequest('/pin', 'POST', { ip: ipPin, account: account }).then(affinityReload, affinityFail);
    }
  }
});

function affinityFail(err) { window.alert('操作失败:' + err.message); }

async function affinityReload() {
  affinityState = await affinityRequest('');
  renderAffinity();
}

async function affinityRequest(path, method, body) {
  var r = await fetch(API_PREFIX + '/api/affinity' + (path || ''), {
    method: method || 'GET', headers: authHeaders(), cache: 'no-store',
    body: body ? JSON.stringify(body) : undefined
  });
  var data = await r.json().catch(function() { return null; });
  if (!r.ok || !data || data.success !== true) throw new Error((data && data.error) || ('HTTP ' + r.status));
  return data;
}

async function openAffinity() {
  if (!isAdmin()) { requireAuth(function() { openAffinity(); }); return; }
  var overlay = document.getElementById('affinityOverlay');
  overlay.classList.add('active');
  document.getElementById('affinityBody').innerHTML = '<div class="schedule-empty">正在读取亲和分配…</div>';
  try {
    affinityState = await affinityRequest('');
    renderAffinity();
  } catch (err) {
    document.getElementById('affinityBody').innerHTML = '<div class="schedule-empty">读取失败:' + esc(err.message) + '</div>';
  }
}

function affinityStatusHTML() {
  var s = affinityState;
  var cfg = s.config || {};
  var fmtTime = function(t) { return t ? new Date(t).toLocaleString() : '—'; };
  return '<div class="schedule-live">'
    + '<div class="schedule-live-stats">'
    + '<div><strong>' + (s.autoEnabled ? '自动重排 · 每 ' + s.intervalHours + ' 小时' : '自动重排已关闭') + '</strong><small>上次 ' + fmtTime(s.lastRunAt) + ' · 下次 ' + fmtTime(s.nextRunAt) + '</small></div>'
    + '<div title="窗口 ' + cfg.windowDays + ' 天 · 高用量阈值 日均 ' + affinityFmtTokens(cfg.highDailyTokens) + ' tokens · 每账号编组上限 ' + cfg.maxCohort + ' · 最小访问 ' + cfg.minVisits + ' 次"><strong>公司网段 ' + esc((cfg.companyPrefixes || []).join(', ')) + '</strong><small>阈值:日均 ' + affinityFmtTokens(cfg.highDailyTokens) + ' / 编组 ' + cfg.maxCohort + ' / 至少 ' + cfg.minVisits + ' 次</small></div>'
    + '<div><strong>' + (s.relayConfigured ? '中转站已连接' : '中转站未配置') + '</strong><small>' + (s.relayConfigured ? '绑定经调度通道推送' : '需配置 SUB2API_BASE_URL 与 SCHEDULER_SYNC_TOKEN') + '</small></div>'
    + '</div>'
    + (s.lastError ? '<div class="schedule-alert" style="grid-column:1/-1"><strong>上次运行失败</strong><small>' + esc(s.lastError) + '</small></div>' : '')
    + (s.current && s.current.summary && s.current.summary.snapshotTruncated ? '<div class="schedule-alert" style="grid-column:1/-1"><strong>快照达到上限</strong><small>访客 IP 超过 2000 条,超出部分未参与分配</small></div>' : '')
    + '</div>';
}

function affinityRoleBadge(role) {
  var map = { high: ['高用量主用户', 'var(--ok)'], low: ['低用量', 'var(--muted-fg, #888)'], pinned: ['固定', 'var(--warn, #b8860b)'] };
  var m = map[role] || [role, ''];
  return '<span style="color:' + m[1] + ';font-weight:700">' + m[0] + '</span>';
}

function affinityGroupsHTML() {
  var cur = affinityState.current;
  if (!cur || !cur.details || !cur.details.length) {
    return '<p class="schedule-help">尚无分配结果:等自动重排跑完,或点击「立即重新分配」。绑定需要中转站有近 ' + ((cur && cur.windowDays) || 7) + ' 天的公司网段访问记录。</p>';
  }
  var byAccount = {};
  cur.details.forEach(function(d) { (byAccount[d.account] = byAccount[d.account] || []).push(d); });
  var html = '';
  Object.keys(byAccount).sort().forEach(function(account) {
    html += '<details class="schedule-channels" open><summary>' + esc(account) + ' · ' + byAccount[account].length + ' 人</summary>'
      + byAccount[account].map(function(d) {
        return '<div class="schedule-account-title" style="padding:4px 0"><label style="flex:1">'
          + affinityRoleBadge(d.role) + ' <code>' + esc(d.ip) + '</code> · ' + esc(d.label || (d.primaryUser && (d.primaryUser.username || d.primaryUser.email)) || '?')
          + ' <span>今日 ' + affinityFmtTokens(d.todayTokens) + ' · 日均 ' + affinityFmtTokens(d.dailyTokens) + '</span></label>'
          + '<span style="display:flex;gap:6px;align-items:center">'
          + '<span title="' + esc(d.reason) + '">' + esc(d.reason) + '</span>'
          + (d.role === 'pinned'
            ? '<button class="schedule-link" type="button" data-affinity-unpin="' + esc(d.ip) + '">解除固定</button>'
            : '<button class="schedule-link" type="button" data-affinity-pin="' + esc(d.ip) + '" data-affinity-account="' + esc(account) + '">固定</button>')
          + '</span></div>';
      }).join('') + '</details>';
  });
  return html;
}

function affinityUnassignedHTML() {
  var cur = affinityState.current;
  if (!cur || !cur.unassigned || !cur.unassigned.length) return '';
  return '<h4 style="margin:10px 0 4px">未绑定(共享池兜底) · ' + cur.unassigned.length + '</h4>'
    + cur.unassigned.map(function(u) {
      return '<div class="schedule-account-title" style="padding:3px 0"><label style="flex:1"><code>' + esc(u.ip) + '</code> · ' + esc(u.label || '?')
        + ' <span>日均 ' + affinityFmtTokens(u.dailyTokens) + '</span></label><span title="' + esc(u.reason) + '">' + esc(u.reason) + '</span></div>';
    }).join('');
}

function affinityHistoryHTML() {
  var history = affinityState.history || [];
  if (!history.length) return '';
  var fmtTime = function(t) { return new Date(t).toLocaleString(); };
  return '<h4 style="margin:10px 0 4px">最近变更</h4>'
    + history.slice(0, 8).map(function(h) {
      return '<div class="schedule-account-title" style="padding:2px 0"><span style="flex:1">' + fmtTime(h.at) + '</span><span>' + esc(h.note || '') + '</span></div>';
    }).join('');
}

function renderAffinity() {
  document.getElementById('affinityBody').innerHTML = ''
    + '<div class="schedule-section-head"><h4>当前分配规则</h4>'
    + '<button class="schedule-link" type="button" data-affinity-recompute>立即重新分配</button></div>'
    + affinityStatusHTML()
    + '<div class="schedule-accounts">' + affinityGroupsHTML() + affinityUnassignedHTML() + affinityHistoryHTML() + '</div>';
}
