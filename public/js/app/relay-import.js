// Management UI is separate from the local account forms, drag sorting and credentials.
var relayMgmtView = 0;
var relayDirectoryRequest = 0;
var relayMutation = null;
var RELAY_KEY_MISSING = '需配置中转站 HTTPS 账号地址和只读密钥（SUB2API_ADMIN_API_KEY），仍可手动添加。';
var RELAY_SEARCH_MAX_LENGTH = 100;

function canManageRelaySubscriptions() {
  return isAdmin() && FEATURES.relayEnabled === true && FEATURES.relaySubscriptionUsageEnabled === true;
}

function relayAddSourceHTML(importing) {
  if (!isAdmin() || FEATURES.relayEnabled !== true) return '';
  var enabled = canManageRelaySubscriptions();
  return '<div class="relay-source-options" role="group" aria-label="添加来源">'
    + '<button type="button" class="toolbar-btn' + (importing ? '' : ' active') + '" aria-pressed="' + !importing
    + '"' + (importing ? ' onclick="showForm(-1)"' : '') + '>手动添加</button>'
    + '<button type="button" class="toolbar-btn' + (importing ? ' active' : '') + '" aria-pressed="' + importing + '"'
    + (!enabled ? ' disabled' : importing ? '' : ' onclick="openRelayImport()"') + '>从中转站添加</button></div>'
    + (!enabled ? '<p class="relay-mgmt-note">' + RELAY_KEY_MISSING + '</p>' : '');
}

function relayMgmtContext() {
  return { view: relayMgmtView, session: captureAdminSession() };
}

function isCurrentRelayMgmt(context) {
  return context.view === relayMgmtView && isCurrentAdminSession(context.session) && isAdmin();
}

function invalidateRelayMgmt() {
  relayMgmtView++;
}

class RelayMgmtError extends Error {
  constructor(status) {
    super('Relay management request failed: HTTP ' + status);
    this.status = status;
  }
}

async function relayAdminRequest(path, session, options) {
  var response = await fetch(API_PREFIX + path, { ...options, headers: authHeaders(), cache: 'no-store' });
  if (!isCurrentAdminSession(session)) return null;
  if (response.status === 401 || response.status === 429) {
    logoutAdmin();
    alert(response.status === 429 ? '登录尝试过多，请稍后再试' : '密码已失效，请重新登录');
    return null;
  }
  if (!response.ok) throw new RelayMgmtError(response.status);
  if (options && options.method === 'DELETE') return {};
  return response.json();
}

function relayMgmtError(error, fallback) {
  if (error.status === 503) return RELAY_KEY_MISSING;
  if (error.status === 403) return '没有权限读取此中转站账号。';
  if (error.status === 404) return '中转站账号或监控不存在，请刷新列表。';
  return fallback;
}

function validRelayAccount(item) {
  return item && Number.isSafeInteger(item.id) && item.id > 0;
}

function relayMgmtRow(item, metadata, action) {
  var name = esc(typeof item.name === 'string' && item.name ? item.name : '未命名订阅');
  var platform = relayPlatformTag(relayPlatform(item));
  return '<div class="acct-item"><div class="acct-info"><div class="acct-name">'
    + platform + ' ' + name
    + '</div><div class="acct-meta">' + metadata + '</div></div>'
    + '<div class="acct-actions">' + action + '</div></div>';
}

function relayPlanSelect(item, options) {
  if (item.platform !== 'openai' || item.type !== 'oauth' || !Array.isArray(options) || !options.length) return '';
  var label = '登记套餐';
  var choices = options.map(function(plan) {
    return '<option value="' + esc(plan.value) + '"' + (item.planType === plan.value ? ' selected' : '') + '>' + esc(plan.label) + '</option>';
  }).join('');
  return '<select class="form-input relay-plan-select" aria-label="' + label + '" title="' + label
    + '（仅记录在 Usage）" data-saved="' + esc(item.planType || '') + '" onchange="setRelaySubscriptionPlan(' + item.id + ',this)">'
    + '<option value="">未登记套餐</option>' + choices + '</select>';
}

async function loadRelayManagement() {
  var list = document.getElementById('relayMgmtList');
  if (!list || !canManageRelaySubscriptions()) return;
  var context = relayMgmtContext();
  try {
    var data = await relayAdminRequest(RELAY_SUBSCRIPTIONS_PATH, context.session);
    if (!isCurrentRelayMgmt(context)) return;
    if (!Array.isArray(data && data.items)) throw new Error('Invalid relay subscriptions response');
    list.innerHTML = data.items.filter(validRelayAccount).map(function(item) {
      var open = item.isPublic === true;
      var toggle = '<button type="button" class="btn-sm" onclick="setRelaySubscriptionPublic(' + item.id + ',' + !open + ')">'
        + (open ? '设为私有' : '设为公开') + '</button>';
      return relayMgmtRow(item, 'Sub2API · ' + (open ? '公开' : '仅管理员可见'), relayPlanSelect(item, data.planOptions) + toggle
        + '<button type="button" class="btn-sm danger" onclick="removeRelaySubscription(' + item.id + ')">移除监控</button>');
    }).join('') || '暂无中转站订阅';
  } catch (error) {
    if (isCurrentRelayMgmt(context)) list.textContent = relayMgmtError(error, '无法加载中转站监控，请稍后重试。');
  }
}

function openRelayImport() {
  if (!canManageRelaySubscriptions()) return;
  invalidateRelayMgmt();
  document.getElementById('mgmtTitle').textContent = '从中转站添加';
  document.getElementById('mgmtBody').innerHTML = relayAddSourceHTML(true)
    + '<p class="relay-mgmt-note">只添加用量监控，不会修改中转站账号。</p>'
    + '<form class="relay-directory-search" onsubmit="event.preventDefault();loadRelayDirectory(1)">'
    + '<input class="form-input" id="relaySearch" type="search" maxlength="' + RELAY_SEARCH_MAX_LENGTH
    + '" aria-label="搜索中转站账号" placeholder="搜索中转站账号">'
    + '<button type="submit" class="btn-default">搜索</button></form>'
    + '<div class="form-group"><label class="form-label"><input type="checkbox" id="relayImportPublic"> 公开（未登录管理员时可见）</label></div>'
    + '<p id="relayImportMessage" class="relay-mgmt-note" role="status"></p><div id="relayDirectory" aria-live="polite"></div>'
    + '<div class="form-actions"><button type="button" class="btn-default" onclick="renderMgmtList()">返回账号管理</button></div>';
  return loadRelayDirectory(1, '');
}

function renderRelayDirectory(data, search, list) {
  var page = Number.isSafeInteger(data.page) && data.page > 0 ? data.page : 1;
  var pages = Number.isSafeInteger(data.pages) && data.pages >= page ? data.pages : page;
  var total = Number.isSafeInteger(data.total) && data.total >= 0 ? ' · 共 ' + data.total + ' 个账号' : '';
  var rows = data.items.filter(validRelayAccount).map(function(item) {
    var meta = [item.type, item.status].filter(function(s) { return typeof s === 'string' && s; }).map(esc).join(' · ');
    var add = item.imported === true ? ' disabled>已添加' : ' onclick="importRelaySubscription(' + item.id + ')">添加监控';
    return relayMgmtRow(item, meta, '<button type="button" class="btn-sm"' + add + '</button>');
  }).join('');
  list.innerHTML = (rows || '<p class="relay-mgmt-note">没有找到中转站账号。</p>')
    + '<div class="relay-directory-pages"><button type="button" class="btn-sm" data-page="' + (page - 1) + '"'
    + (page <= 1 ? ' disabled' : '') + '>上一页</button><span>' + page + ' / ' + pages + total + '</span>'
    + '<button type="button" class="btn-sm" data-page="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页</button></div>';
  list.querySelectorAll('[data-page]:not([disabled])').forEach(function(button) {
    button.addEventListener('click', function() { loadRelayDirectory(Number(button.dataset.page), search); });
  });
}

async function loadRelayDirectory(page, search) {
  var list = document.getElementById('relayDirectory');
  if (!list || !canManageRelaySubscriptions() || !Number.isSafeInteger(page) || page < 1) return;
  var context = relayMgmtContext();
  var request = ++relayDirectoryRequest;
  var term = (search === undefined ? document.getElementById('relaySearch').value : search) || '';
  var query = new URLSearchParams({ page: String(page) });
  if (typeof term === 'string' && term.trim()) query.set('search', term.trim().slice(0, RELAY_SEARCH_MAX_LENGTH));
  list.textContent = '正在加载中转站账号…';
  try {
    var data = await relayAdminRequest('/api/relay/accounts?' + query, context.session);
    if (!isCurrentRelayMgmt(context) || request !== relayDirectoryRequest) return;
    if (!Array.isArray(data && data.items)) throw new Error('Invalid relay directory response');
    renderRelayDirectory(data, query.get('search') || '', list);
  } catch (error) {
    if (isCurrentRelayMgmt(context) && request === relayDirectoryRequest) {
      list.textContent = relayMgmtError(error, '无法加载中转站账号，请重试搜索。');
    }
  }
}

async function changeRelaySubscription(id, changes, method, description) {
  if (!canManageRelaySubscriptions() || !validRelayAccount({ id })) return;
  if (relayMutation && isCurrentAdminSession(relayMutation.session)) return;
  var context = relayMgmtContext();
  var adding = method === 'POST';
  var action = description || (adding ? '添加监控' : method === 'DELETE' ? '移除监控' : '修改可见性');
  var message = document.getElementById(adding ? 'relayImportMessage' : 'relayMgmtMessage');
  if (!message) return;
  relayMutation = context;
  message.textContent = '正在' + action + '…';
  var path = RELAY_SUBSCRIPTIONS_PATH + (adding ? '' : '/' + id);
  var body = adding ? { id, ...changes } : changes;
  var options = method === 'DELETE' ? { method } : { method, body: JSON.stringify(body) };
  try {
    var data = await relayAdminRequest(path, context.session, options);
    if (!data || !isCurrentAdminSession(context.session)) return;
    if (isCurrentRelayMgmt(context)) renderMgmtList();
    loadRelayUsage();
    return true;
  } catch (error) {
    if (isCurrentRelayMgmt(context)) {
      message.textContent = relayMgmtError(error, '无法' + action + '，请稍后重试。');
    }
  } finally {
    if (relayMutation === context) relayMutation = null;
  }
}

function importRelaySubscription(id) {
  var publicChoice = document.getElementById('relayImportPublic');
  if (publicChoice) return changeRelaySubscription(id, { isPublic: publicChoice.checked === true }, 'POST');
}

function removeRelaySubscription(id) {
  if (!canManageRelaySubscriptions() || !validRelayAccount({ id })) return;
  if (confirm('移除此订阅的用量监控？不会删除中转站账号。')) return changeRelaySubscription(id, null, 'DELETE');
}

function setRelaySubscriptionPublic(id, isPublic) {
  if (!canManageRelaySubscriptions() || !validRelayAccount({ id }) || typeof isPublic !== 'boolean') return;
  if (isPublic && !confirm('公开此订阅的监控？未登录的访客也可以查看用量。')) return;
  return changeRelaySubscription(id, { isPublic }, 'PATCH');
}

async function setRelaySubscriptionPlan(id, select) {
  if (!select || typeof select.value !== 'string') return;
  var value = select.value;
  select.disabled = true;
  try {
    var saved = await changeRelaySubscription(id, { planType: value || null }, 'PATCH', '登记套餐');
    if (saved) select.dataset.saved = value;
    else select.value = select.dataset.saved;
  } finally {
    select.disabled = false;
  }
}
