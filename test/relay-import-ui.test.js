'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const publicDir = join(__dirname, '../public');
const index = readFileSync(join(publicDir, 'index.html'), 'utf8');
const subscriptions = '/api/relay/subscriptions';
const management = subscriptions + '?fast=1';
const usage = subscriptions + '/usage';
const directory = '/api/relay/accounts';
const reset = new Date(Date.now() + 5 * 60 * 60_000).toISOString();
const local = { index: 7, platform: 'glm', name: 'Same name', isPublic: true };
const remote = {
    key: 'r_opaque', source: 'relay', platform: 'openai', name: local.name,
    windows: [{ key: 'five_hour', usedPercent: 0, resetsAt: reset },
        { key: 'seven_day', usedPercent: 42.5, resetsAt: reset, usedRequests: 0, limitRequests: 80 }],
    state: 'ok', fetchedAt: Date.parse(reset), isPublic: true
};
const ok = data => ({ ok: true, status: 200, json: async () => data });
const error = status => ({ ok: false, status, json: async () => ({ error: 'Do not display upstream details' }) });
const turn = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
    let resolve;
    const response = new Promise(done => { resolve = done; });
    return { response, resolve };
}

function harness({ admin = false, filters = [], routes = {} } = {}) {
    const storage = new Map([['usage_platform_filters', JSON.stringify(filters)], ...(admin ? [['glm_pwd', 'test-password']] : [])]);
    const elements = new Map();
    const eventHandlers = new Map();
    const calls = [];
    const el = id => {
        if (!elements.has(id)) {
            const classes = new Set();
            elements.set(id, { id, style: {}, innerHTML: '', textContent: '', dataset: {},
                classList: { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x), toggle() {} },
                addEventListener() {}, setAttribute() {}, removeAttribute(name) { delete this[name]; }, focus() {}, querySelector: el, querySelectorAll: () => [],
                insertAdjacentHTML(position, html) { assert.equal(position, 'beforeend'); this.innerHTML += html; } });
        }
        return elements.get(id);
    };
    const ui = vm.createContext({
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
        document: { getElementById: el, querySelectorAll: () => [], addEventListener() {} },
        window: { addEventListener: (event, cb) => eventHandlers.set(event, cb) },
        API_PREFIX: '', FEATURES: { relayEnabled: false }, URLSearchParams,
        setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
        alert() {}, confirm: () => true,
        loadCapacity() {}, loadWeights() {}, loadAccountTokens() {}, rebuildAccountTokens() {}, _capacitySnapshot: null,
        capacityFromScheduler() {}, isGlmPeakNow: () => false, _usageCharts: {},
        activityApplyVisibility() {}, canViewRelayActivity: () => false,
        fetch: async (url, options) => {
            calls.push({ url, ...options });
            const get = routes[url];
            if (get) return typeof get === 'function' ? get(options) : get;
            if (url === '/api/features') return ok({ relayEnabled: true, relaySubscriptionUsageEnabled: true });
            if (url === '/api/usage' || url === '/api/usage?force=1') return ok([local]);
            if (url === '/api/expire' || url === '/api/accounts') return ok([]);
            if (url === usage || url === management || url === subscriptions) return ok({ items: [] });
            throw new Error('Unexpected request: ' + url);
        }
    });
    const keep = new Set(['core', 'cards', 'accounts', 'data', 'modals', 'glm-model', 'platform-helpers', 'relay-subscriptions',
        'relay-import', 'scheduler', 'affinity', 'relay-chart', 'batch-ip', 'telecom-login']);
    for (const [, name] of index.matchAll(/<script src="js\/app\/([^.?]+)\.js[^\"]*"/g)) {
        const filename = join(publicDir, 'js/app', name + '.js');
        if (keep.has(name)) vm.runInContext(readFileSync(filename, 'utf8'), ui, { filename });
    }
    ui.renderCardHTML = (idx, acc) => `<article id="card-${idx}">${acc.name}</article>`;
    ui.renderListRowHTML = (idx, acc) => `<article class="local-list" id="card-${idx}">${acc.name}</article>`;
    return { ui, el, calls, storage, eventHandlers };
}

test('logout immediately clears privileged relay activity before guest features resolve', async () => {
    const { ui, el } = harness({ admin: true });
    await turn();
    ui.FEATURES.relayViewerAllowed = true;
    const activity = ['activityDispatchList', 'activityRankList', 'activityLegend', 'activityTime', 'activityDispatchSummary', 'activityTokenSummary'];
    activity.forEach(id => { el(id).innerHTML = 'private view'; });
    ui.logoutAdmin();
    assert.equal(ui.FEATURES.relayViewerAllowed, false);
    for (const id of activity) assert.equal(el(id).innerHTML, '');
});

test('persisted remote filter waits for both feeds and does not alter local indexes', async () => {
    const slow = deferred();
    const { ui, el, calls } = harness({ filters: ['openai'], routes: { [usage]: slow.response } });
    await turn();
    assert.ok(calls.some(call => call.url === usage));
    assert.deepEqual(Array.from(ui._filterPlatforms), ['openai']);
    assert.doesNotMatch(el('cardGrid').innerHTML, /id="card-7"/);
    slow.resolve(ok({ items: [remote] }));
    await turn();
    assert.match(el('platformFilters').innerHTML, /data-filter="glm"/);
    assert.match(el('platformFilters').innerHTML, /data-filter="openai"[^>]*>OpenAI/);
    assert.match(el('cardGrid').innerHTML, /data-relay-key="r_opaque"/);
    assert.match(el('cardGrid').innerHTML, /Sub2API/);
    assert.match(el('cardGrid').innerHTML, /5 小时[^]*?0%[^]*?7 天[^]*?42\.5%/);
    assert.match(el('cardGrid').innerHTML, /重置/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /showDetail|refreshCard|card-7/);
    assert.equal(ui.accountsData.length, 1);
    assert.equal(ui.accAt(7), local);
    ui.setFilter('all');
    ui.setViewMode('list');
    assert.match(el('cardGrid').innerHTML, /class="local-list" id="card-7"/);
    assert.match(el('cardGrid').innerHTML, /class="list-row relay-usage"[^>]*data-relay-key="r_opaque"/);
});

test('remote-first rendering preserves a saved local filter and safely labels unknown platforms', async () => {
    const slow = deferred();
    const unsafe = { ...remote, platform: 'x\'"<future>', name: '<new>', key: 'r_2', state: 'unavailable', windows: [] };
    const { ui, el } = harness({ filters: ['glm'], routes: { '/api/usage': slow.response, [usage]: ok({ items: [unsafe] }) } });
    await turn();
    assert.deepEqual(Array.from(ui._filterPlatforms), ['glm']);
    assert.doesNotMatch(el('platformFilters').innerHTML, /<future>|onclick=/);
    slow.resolve(ok([local]));
    await turn();
    ui.setFilter('all');
    assert.match(el('cardGrid').innerHTML, /&lt;new&gt;/);
    assert.match(el('cardGrid').innerHTML, /x'&quot;&lt;future&gt;/);
    assert.match(el('cardGrid').innerHTML, /暂无用量/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /0%/);
});

test('relay-only dashboard supports privacy, stale states and manual refresh', async () => {
    const items = [{ ...remote, name: 'Server alias', privacyMasked: true, state: 'stale' },
        { ...remote, name: 'Raw private', key: 'r_private', isPublic: false },
        { ...remote, name: 'Raw public', key: 'r_public', state: 'error', windows: [] }];
    const { ui, el, calls } = harness({ routes: { '/api/usage': ok([]), [usage]: ok({ items }) } });
    await turn();
    assert.match(el('cardGrid').innerHTML, /Server alias/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /缓存/);
    assert.match(el('cardGrid').innerHTML, /42\.5%/);
    assert.match(el('cardGrid').innerHTML, /获取失败/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /Raw private/);
    ui.applyPrivacyForced(true);
    assert.match(el('cardGrid').innerHTML, /Server alias/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /Raw public/);
    ui.applyPrivacyForced(false);
    assert.match(el('cardGrid').innerHTML, /Server alias/);
    await ui.loadData(true);
    assert.ok(!calls.some(call => call.url === usage + '?force=1'));
    ui.setFilter('openai');
    assert.match(el('cardGrid').innerHTML, /r_opaque/);
    ui.setViewMode('list');
    assert.match(el('cardGrid').innerHTML, /class="list-row relay-usage"/);
});

test('management offers manual and relay sources; search, import, refresh, and removal are independent of local accounts', async () => {
    const account = { id: 23, name: '<Team>', platform: 'openai', type: 'oauth', status: 'active' };
    let imported = false;
    const page = () => ok({ items: [{ ...account, imported }], page: 2, pages: 3, total: 22 });
    const { ui, el, calls } = harness({ admin: true, routes: {
        [directory + '?page=1']: page,
        [directory + '?page=2&search=Open%26AI']: page,
        [subscriptions]: options => { assert.equal(options.method, 'POST'); imported = true; return ok({}); },
        [management]: () => ok({ items: imported ? [{ ...account, isPublic: true }] : [] }),
        [subscriptions + '/23']: () => { imported = false; return ok({}); },
        [usage]: () => ok({ items: imported ? [remote] : [] })
    } });
    await turn();
    ui.openMgmtInner();
    await turn();
    ui.showForm(-1);
    assert.match(el('mgmtBody').innerHTML, /手动添加/);
    assert.match(el('mgmtBody').innerHTML, /从中转站添加/);
    assert.match(el('mgmtBody').innerHTML, /f_platform/);
    await ui.openRelayImport();
    assert.match(el('relayDirectory').innerHTML, /&lt;Team&gt;/);
    assert.match(el('relayDirectory').innerHTML, /2\s*\/\s*3/);
    assert.doesNotMatch(el('mgmtBody').innerHTML, /id="relayImportPublic"[^>]*checked/);
    assert.doesNotMatch(el('mgmtBody').innerHTML, /f_platform|f_sub2api_auth/);
    await ui.loadRelayDirectory(2, ' Open&AI ');
    assert.ok(calls.some(call => call.url === directory + '?page=2&search=Open%26AI'));
    el('relayImportPublic').checked = true;
    await ui.importRelaySubscription(23);
    await turn();
    assert.deepEqual(JSON.parse(calls.find(call => call.method === 'POST').body), { id: 23, isPublic: true });
    assert.match(el('relayMgmtList').innerHTML, /移除监控/);
    assert.doesNotMatch(el('relayMgmtList').innerHTML, /draggable|editAccount|deleteAccount/);
    assert.match(el('cardGrid').innerHTML, /r_opaque/);
    await ui.openRelayImport();
    assert.match(el('relayDirectory').innerHTML, /已添加/);
    ui.renderMgmtList();
    await turn();
    await ui.removeRelaySubscription(23);
    await turn();
    assert.equal(calls.find(call => call.url === subscriptions + '/23').method, 'DELETE');
    assert.doesNotMatch(el('cardGrid').innerHTML, /r_opaque/);
});

test('plan selector rolls back an unsuccessful save and can retry', async () => {
    let planType, accept = false;
    const account = { id: 23, name: 'Test account', platform: 'openai', type: 'oauth' };
    const planOptions = [{ value: 'prolite', label: 'Pro $100' }];
    const { ui, el, calls } = harness({ admin: true, routes: {
        [management]: () => ok({ items: [{ ...account, planType }], planOptions }),
        [subscriptions + '/23']: options => {
            if (!accept) return error(500);
            planType = JSON.parse(options.body).planType;
            return ok({ success: true });
        }
    } });
    await turn();
    ui.openMgmtInner();
    await turn();
    assert.match(el('relayMgmtList').innerHTML, /登记套餐[^]*Pro \$100/);
    const select = { value: 'prolite', dataset: { saved: '' } };
    await ui.setRelaySubscriptionPlan(23, select);
    assert.equal(select.value, '');
    assert.equal(select.disabled, false);
    assert.match(el('relayMgmtMessage').textContent, /无法登记套餐/);
    accept = true;
    select.value = 'prolite';
    await ui.setRelaySubscriptionPlan(23, select);
    await turn();
    assert.equal(select.dataset.saved, 'prolite');
    assert.match(el('relayMgmtList').innerHTML, /value="prolite" selected/);
    assert.equal(calls.filter(call => call.method === 'PATCH').length, 2);
});

const fastPath = subscriptions + '/23/fast';
const fastAccount = { id: 23, platform: 'openai', type: 'oauth', name: 'A <team> "B"', autoFast: false, canWriteAutoFast: true };

function fastButton(enabled = false) {
    return {
        dataset: { name: fastAccount.name }, 'aria-checked': String(enabled), disabled: false,
        getAttribute(key) { return this[key]; },
        setAttribute(key, value) { this[key] = value; },
        removeAttribute(key) { delete this[key]; }
    };
}

test('only supported OpenAI subscriptions show automatic Fast and missing capability is never displayed as off', async () => {
    const items = [fastAccount, { ...fastAccount, id: 24, type: 'apikey', autoFast: true, canWriteAutoFast: false },
        { ...fastAccount, id: 25, type: 'setup-token', autoFast: undefined },
        { ...fastAccount, id: 26, canWriteAutoFast: 'yes' },
        { ...fastAccount, id: 27, platform: 'anthropic' }, { ...fastAccount, id: 28, type: 'upstream' }];
    const { ui, el } = harness({ admin: true, routes: { [management]: ok({ items }) } });
    await turn();
    ui.openMgmtInner();
    await turn();
    const rows = el('relayMgmtList').innerHTML;
    assert.match(rows, /role="switch" aria-checked="false"[^>]*data-name="A &lt;team&gt; &quot;B&quot;"[^>]*onclick="setRelayAutoFast\(23,this\)"/);
    assert.match(rows, /role="switch" aria-checked="true"[^>]* disabled/);
    assert.equal((rows.match(/onclick="setRelayAutoFast/g) || []).length, 1);
    assert.equal((rows.match(/disabled>自动 Fast · 未知/g) || []).length, 2);
    assert.equal((rows.match(/class="btn-sm relay-fast"/g) || []).length, 4);
    assert.match(rows, /accounts\.fast\.write/);
    assert.match(rows, />跟随用户</);
    assert.match(rows, />默认 Fast · 只读</);
    assert.match(rows, /中转站版本/);
    assert.doesNotMatch(rows, /<team>/);
});

test('Fast changes require confirmation on enable, wait for a matching acknowledgment and refresh telemetry', async () => {
    const wait = deferred();
    const { ui, calls } = harness({ admin: true, routes: { [management]: ok({ items: [fastAccount] }),
        [fastPath]: ({ body }) => JSON.parse(body).enabled ? wait.response : ok({ enabled: false }) } });
    await turn();
    ui.openMgmtInner();
    await turn();
    ui.FEATURES.relaySubscriptionTelemetryEnabled = true;
    let polls = 0;
    ui.pollRelayTelemetry = () => { polls++; };
    const prompts = [];
    let accept = false;
    ui.confirm = msg => { prompts.push(msg); return accept; };
    const button = fastButton();
    await ui.setRelayAutoFast(23, button);
    assert.match(prompts[0], /A <team> "B".*#23.*自动 Fast[^]*分组和全局策略/);
    assert.match(prompts[0], /额度消耗或费用/);
    assert.match(prompts[0], /仅未指定档位.*标准档会保留/);
    assert.ok(!calls.some(c => c.url === fastPath));
    accept = true;
    const saving = ui.setRelayAutoFast(23, button);
    assert.equal(button.disabled, true);
    assert.equal(button['aria-checked'], 'false');
    await ui.setRelayAutoFast(23, button);
    await ui.setRelayAutoFast(24, fastButton());
    assert.equal(calls.filter(c => c.method === 'PUT').length, 1);
    assert.equal(polls, 0);
    wait.resolve(ok({ enabled: true }));
    await saving;
    assert.equal(button['aria-checked'], 'true');
    assert.equal(button.textContent, '默认 Fast');
    assert.equal(button.disabled, false);
    assert.equal(polls, 1);
    accept = false;
    await ui.removeRelaySubscription(23, true);
    assert.match(prompts.at(-1), /保留中转站的自动 Fast 设置/);
    await ui.setRelayAutoFast(23, button);
    assert.equal(button['aria-checked'], 'false');
    assert.equal(button.textContent, '跟随用户');
    assert.equal(polls, 2);
    const writes = calls.filter(c => c.method === 'PUT');
    assert.deepEqual(writes.map(c => JSON.parse(c.body)), [{ enabled: true }, { enabled: false }]);
    assert.ok(writes.every(c => c.url === fastPath && c.headers['X-Auth-Password'] === 'test-password'));
});

test('Fast write failures show safe recovery hints and never claim an unconfirmed setting', async () => {
    for (const [reply, hint] of [[error(403), /accounts\.fast\.write/], [error(409), /不匹配/],
        [error(502), /无法确认/], [ok({ enabled: false }), /无法确认/], [ok({ enabled: 1 }), /无法确认/]]) {
        const { ui, el } = harness({ admin: true, routes: { [fastPath]: reply } });
        await turn();
        const button = fastButton();
        await ui.setRelayAutoFast(23, button);
        assert.equal(button.disabled, true);
        assert.equal(button['aria-checked'], undefined);
        assert.match(button.textContent, /未知/);
        const notice = el('relayFastStatus-23').innerHTML;
        assert.match(notice, hint);
        assert.match(notice, /重新读取/);
        assert.doesNotMatch(notice, /upstream/);
    }
});

test('Fast writes ignore guests and discard acknowledgments received after logout', async () => {
    const wait = deferred();
    const { ui, calls } = harness({ admin: true, routes: { [fastPath]: wait.response } });
    await turn();
    const button = fastButton();
    const pending = ui.setRelayAutoFast(23, button);
    ui.logoutAdmin();
    wait.resolve(ok({ enabled: true }));
    await pending;
    assert.equal(button['aria-checked'], 'false');
    await ui.setRelayAutoFast(23, fastButton());
    assert.equal(calls.filter(c => c.url === fastPath).length, 1);
});

test('disabled features never call relay endpoints; missing admin key leaves the manual form usable', async () => {
    for (const relayEnabled of [false, true]) {
        const { ui, el, calls } = harness({ admin: true, routes: {
            '/api/features': ok({ relayEnabled, relaySubscriptionUsageEnabled: false })
        } });
        await turn();
        ui.openMgmtInner();
        await turn();
        ui.showForm(-1);
        assert.match(el('mgmtBody').innerHTML, /f_platform/);
        assert.doesNotMatch(el('mgmtBody').innerHTML, /onclick="openRelayImport\(/);
        assert.equal(/只读密钥/.test(el('mgmtBody').innerHTML), relayEnabled);
        assert.ok(!calls.some(call => call.url === management || call.url === subscriptions || call.url.startsWith(directory)));
        assert.equal(calls.some(call => call.url === usage), false);
    }
});

test('admin 503 and feed failures show safe errors and do not erase persisted filters', async () => {
    const { ui, el } = harness({ admin: true, filters: ['openai'], routes: {
        [usage]: error(502), [management]: error(503), [directory + '?page=1']: error(503)
    } });
    await turn();
    assert.match(el('cardGrid').innerHTML, /用量加载失败/);
    assert.deepEqual(Array.from(ui._filterPlatforms), ['openai']);
    ui.openMgmtInner();
    await turn();
    assert.match(el('relayMgmtList').textContent, /只读密钥/);
    await ui.openRelayImport();
    assert.match(el('relayDirectory').textContent, /只读密钥/);
    assert.doesNotMatch(el('relayDirectory').textContent, /upstream/);
});

test('logout clears rendered admin data and discards late responses from the previous session', async () => {
    const delayedUsage = deferred(), delayedAccounts = deferred();
    const privateRow = { ...remote, name: 'Admin-only name', isPublic: false };
    const { ui, el, calls, storage } = harness({ admin: true, routes: {
        [usage]: ({ headers }) => ok({ items: headers['X-Auth-Password'] ? [privateRow] : [] }),
        [usage + '?force=1']: delayedUsage.response,
        [directory + '?page=1']: delayedAccounts.response
    } });
    await turn();
    assert.match(el('cardGrid').innerHTML, /Admin-only name/);
    ui.loadData(true);
    const pendingDirectory = ui.openRelayImport();
    ui.logoutAdmin();
    assert.equal(storage.has('glm_pwd'), false);
    assert.doesNotMatch(el('cardGrid').innerHTML, /Admin-only name/);
    assert.equal(el('mgmtBody').innerHTML, '');
    delayedUsage.resolve(ok({ items: [privateRow] }));
    delayedAccounts.resolve(ok({ items: [{ id: 1, name: 'Admin-only directory' }] }));
    await pendingDirectory;
    await turn();
    assert.doesNotMatch(el('cardGrid').innerHTML, /Admin-only name/);
    assert.doesNotMatch(el('relayDirectory').innerHTML, /Admin-only directory/);
    assert.ok(calls.some(call => call.url === usage && !call.headers['X-Auth-Password']));
});

test('logout and cross-tab session changes synchronously clear all account overlays and modal state', async () => {
    for (const change of ['logout', 'storage removal', 'storage replacement']) {
        const { ui, el, storage, eventHandlers } = harness({ admin: true });
        await turn();
        const bodies = ['modal', 'mgmt', 'scheduler', 'affinity', 'batchIp', 'weight', 'relayChart'];
        for (const name of [...bodies, 'telecomLogin']) el(name + 'Overlay').classList.add('active');
        for (const name of bodies) el(name + 'Body').innerHTML = 'Private account';
        ui.schedulerState = { config: { enabled: false, accounts: [] }, candidates: [] };
        ui.schedulerDraft = { privateDraft: true };
        ui.schedulerCandidates = [{ name: 'Private account' }];
        ui.glmPolicyDraft = { privatePolicy: true };
        ui.schedulerBusy = true;
        ui._batchIpTaskId = 'old-task';
        ui._batchIpSelectedIndexes = [7];
        ui._weightEditName = 'Private account';
        ui._telecomLoginPollTimer = 1;
        el('telecomAccountPhone').value = '13800000000';
        el('telecomLoginStatus').textContent = 'Private login status';
        el('telecomQrImage').src = 'blob:private-qr';
        let disposals = 0;
        ui._relayChartState = { ...ui._relayChartState, data: { rows: ['private'] }, focusUser: 12,
            loading: true, chart: { dispose() { disposals++; } } };

        if (change === 'logout') ui.logoutAdmin();
        else {
            if (change === 'storage replacement') storage.set('glm_pwd', 'new-password');
            else storage.delete('glm_pwd');
            eventHandlers.get('storage')({ key: 'glm_pwd' });
        }

        for (const name of [...bodies, 'telecomLogin']) assert.equal(el(name + 'Overlay').classList.contains('active'), false, change + ': ' + name);
        for (const name of bodies) assert.equal(el(name + 'Body').innerHTML, '', change + ': ' + name);
        for (const state of ['schedulerState', 'schedulerDraft', 'glmPolicyDraft', '_batchIpTaskId', '_weightEditName', '_telecomLoginPollTimer']) {
            assert.equal(ui[state], null, change + ': ' + state);
        }
        assert.equal(ui.schedulerCandidates.length, 0);
        assert.equal(ui._batchIpSelectedIndexes.length, 0);
        assert.equal(ui.schedulerBusy, false);
        assert.equal(el('telecomAccountPhone').value, '');
        assert.equal(el('telecomLoginStatus').textContent, '');
        assert.equal(el('telecomQrImage').src, undefined);
        assert.equal(ui._relayChartState.data, null);
        assert.equal(ui._relayChartState.focusUser, null);
        assert.equal(ui._relayChartState.loading, false);
        assert.equal(disposals, 1);
    }
});

test('a late affinity response cannot restore visitor IPs after logout', async () => {
    const slow = deferred();
    const { ui, el } = harness({ admin: true, routes: { '/api/affinity': slow.response } });
    await turn();
    const opening = ui.openAffinity();
    assert.ok(el('affinityOverlay').classList.contains('active'));
    el('affinityEditor').innerHTML = 'private IP';
    ui.logoutAdmin();
    slow.resolve(ok({ success: true, targets: [], current: { details: [{ ip: '192.0.2.5' }] } }));
    await opening;
    assert.equal(el('affinityOverlay').classList.contains('active'), false);
    assert.equal(el('affinityBody').innerHTML, '');
    assert.equal(el('affinityEditor').innerHTML, '');
});

test('late scheduler, relay chart and batch IP responses cannot restore the previous session', async () => {
    const scheduler = deferred(), chart = deferred(), guestChart = deferred(), batch = deferred();
    const { ui, el } = harness({ admin: true, routes: {
        '/api/scheduler': scheduler.response,
        '/api/relay/usage-hourly': ({ headers }) => headers['X-Auth-Password'] ? chart.response : guestChart.response,
        '/api/ip-whitelist-batch/old-task': batch.response
    } });
    await turn();
    ui.canViewRelayActivity = () => true; // Guests on the LAN can open a fresh chart.
    const schedulerOpen = ui.openScheduler();
    ui.openRelayChart(12);
    ui._batchIpTaskId = 'old-task';
    ui.openBatchIpInner([7]);
    ui.logoutAdmin();
    ui.openRelayChart();
    assert.equal(ui._relayChartState.loading, true);
    const guestLoading = el('relayChartBody').innerHTML;

    scheduler.resolve(ok({ config: { enabled: true, accounts: [] }, candidates: [], glmModelPolicy: {}, events: [] }));
    chart.resolve(ok({ rows: [] }));
    batch.resolve(ok({ status: 'done', results: [{ name: 'Private account', status: 'ok' }] }));
    await schedulerOpen;
    await turn();
    assert.equal(ui.schedulerState, null);
    assert.equal(ui._relayChartState.data, null);
    assert.equal(el('schedulerBody').innerHTML, '');
    assert.equal(el('relayChartBody').innerHTML, guestLoading);
    assert.equal(ui._relayChartState.loading, true);
    assert.equal(el('batchIpBody').innerHTML, '');
    assert.equal(el('batchIpOverlay').classList.contains('active'), false);

    const freshChart = { rows: [], generated_at: reset };
    guestChart.resolve(ok(freshChart));
    await turn();
    assert.equal(ui._relayChartState.data, freshChart);
    assert.match(el('relayChartBody').innerHTML, /relay-chart/);
});

test('only admins can refresh subscriptions and an invalid cached admin session reloads as a guest', async () => {
    const { el, ui, calls, storage } = harness({ admin: true, routes: {
        [usage]: ({ headers }) => ok({ items: headers['X-Auth-Password']
            ? [{ ...remote, name: 'Private relay', isPublic: false }]
            : [{ ...remote, name: 'Public alias', isPublic: undefined, privacyMasked: true }] }),
        [subscriptions + '/refresh']: () => error(401)
    } });
    await turn();
    assert.match(el('cardGrid').innerHTML, /relay-usage-refresh[^>]*onclick="refreshRelaySubscription\(this\.dataset\.key\)"/);
    await ui.refreshRelaySubscription('r_opaque');
    await turn();
    assert.equal(storage.has('glm_pwd'), false);
    assert.match(el('cardGrid').innerHTML, /Public alias/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /Private relay|relay-usage-refresh/);
    ui.openRelayImport();
    assert.ok(!calls.some(call => call.url.startsWith(directory)));
});

test('a stale local per-account response cannot repopulate the dashboard after logout', async () => {
    const wait = deferred();
    const { ui, el, calls } = harness({ admin: true, routes: {
        '/api/usage': ({ headers }) => ok(headers['X-Auth-Password'] ? [{ ...local, loading: true }] : []),
        '/api/usage/7': wait.response
    } });
    await turn();
    assert.ok(calls.some(call => call.url === '/api/usage/7'));
    ui.logoutAdmin();
    await turn();
    wait.resolve(ok({ ...local, name: 'Stale private local data', isPublic: false }));
    await turn();
    assert.equal(ui.accountsData.length, 0);
    assert.doesNotMatch(el('cardGrid').innerHTML, /Stale private local data/);
});

test('new directory searches supersede old ones and failed mutations retain the current form', async () => {
    const old = deferred();
    const entry = { id: 3, name: 'Newest match', platform: 'gemini', status: 'active' };
    const { ui, el, calls } = harness({ admin: true, routes: {
        [directory + '?page=1']: old.response,
        [directory + '?page=1&search=new']: ok({ items: [entry], page: 1, pages: 1, total: 1 }),
        [subscriptions]: error(403),
        [subscriptions + '/3']: error(404)
    } });
    await turn();
    const older = ui.openRelayImport();
    await ui.loadRelayDirectory(1, 'new');
    old.resolve(ok({ items: [{ ...entry, name: 'Older match' }] }));
    await older;
    assert.match(el('relayDirectory').innerHTML, /Newest match/);
    assert.doesNotMatch(el('relayDirectory').innerHTML, /Older match/);
    await ui.importRelaySubscription(-1);
    await ui.importRelaySubscription(3);
    assert.deepEqual(JSON.parse(calls.find(call => call.method === 'POST').body), { id: 3, isPublic: false });
    assert.match(el('relayImportMessage').textContent, /没有权限/);
    await ui.removeRelaySubscription(3);
    assert.match(el('relayMgmtMessage').textContent, /不存在/);
});

test('nullable windows and safe server reason labels are distinct from real usage', async () => {
    const samples = [{ ...remote, key: 'r_missing', platform: 'antigravity', state: 'unavailable', reason: 'not_found', windows: [], fetchedAt: null },
        { ...remote, key: 'r_permission', platform: 'grok', state: 'error', reason: 'permission', windows: [], fetchedAt: null },
        { ...remote, key: 'r_scope', state: 'unavailable', reason: 'scope_unconfirmed', windows: [], fetchedAt: null },
        { ...remote, key: 'r_gemini', platform: 'gemini', fetchedAt: null,
            windows: [{ key: 'gemini_flash_daily', usedPercent: 5, resetsAt: null, usedRequests: 4 },
                { key: 'five_hour', usedPercent: 99, resetsAt: '2026-01-01T05:00:00Z', expired: true }] }];
    const { el } = harness({ routes: { [usage]: ok({ items: samples }) } });
    await turn();
    assert.match(el('cardGrid').innerHTML, /Antigravity[^]*中转站账号不可用/);
    assert.match(el('cardGrid').innerHTML, /Grok[^]*无用量读取权限/);
    assert.match(el('cardGrid').innerHTML, /暂无法验证读取权限/);
    assert.match(el('cardGrid').innerHTML, /5 小时[^]*—[^]*已到重置时间/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /99%/);
    assert.match(el('cardGrid').innerHTML, /Flash · 每日[^]*5%[^]*调用 4/);
    assert.doesNotMatch(el('cardGrid').innerHTML, /Invalid Date/);
});
