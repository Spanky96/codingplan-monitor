'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const base = '/api/relay/subscriptions';
const start = Date.parse('2026-12-01T12:00:00.000Z');
const soon = '2026-12-01T12:00:10.000Z';
const tomorrow = '2026-12-02T00:00:00.000Z';
const sample = (key, windows, extra = {}) => ({
    key, windows, source: 'relay', name: 'Shared label', platform: 'openai',
    state: 'ok', isPublic: true, fetchedAt: start, ...extra
});
const window = (key, usedPercent, resetsAt = tomorrow, extra = {}) => ({ key, usedPercent, resetsAt, ...extra });
const local = { index: 7, name: 'Shared label', platform: 'glm', success: true, data: { limits: [{ unit: 3, percentage: 60 }] } };
const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function harness({ admin = true, enabled = true, subscriptions = [], localItems = [], routes = {} } = {}) {
    let now = start, nextTimer = 0;
    const elements = new Map(), events = new Map(), timers = new Map(), intervals = new Map(), calls = [];
    const storage = new Map(admin ? [['glm_pwd', 'test-auth']] : []);
    const el = id => {
        if (!elements.has(id)) {
            const classes = new Set();
            elements.set(id, { id, style: {}, dataset: {}, innerHTML: '', textContent: '', addEventListener() {},
                classList: { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x), toggle() {} },
                setAttribute() {}, focus() {}, appendChild() {}, querySelectorAll: () => [],
                insertAdjacentHTML(where, html) { assert.equal(where, 'beforeend'); this.innerHTML += html; } });
        }
        return elements.get(id);
    };
    const document = { hidden: false, body: el('body'), createElement: () => el('created'), getElementById: el,
        querySelectorAll: () => [], addEventListener: (event, listener) => events.set(event, listener) };
    const ui = vm.createContext({
        Date: class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } },
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
        document, window: { addEventListener: (event, listener) => events.set(event, listener) },
        API_PREFIX: '', FEATURES: { relayEnabled: false }, _usageCharts: {},
        setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimeout(id) { timers.delete(id); }, setInterval(fn, ms) { intervals.set(ms, fn); }, clearInterval() {},
        isGlmPeakNow: () => false, canViewRelayActivity: () => false, activityApplyVisibility() {},
        loadWeights() {}, resetSchedulerView() {}, resetRelayChart() {}, resetTelecomLogin() {},
        relayChartOnClose() {}, stopBatchIpPoll() {}, stopTelecomLogin() {}, invalidateRelayMgmt() {}, exitMgmtIpSelect() {},
        fmtTokensMB: n => String(n),
        fetch: async (url, options) => {
            calls.push({ url, ...options });
            if (routes[url]) return routes[url](options);
            if (url === '/api/features') return response({ relaySubscriptionUsageEnabled: true, relaySubscriptionTelemetryEnabled: enabled });
            if (url === '/api/usage') return response(localItems);
            if (url === base + '/usage') return response({ items: subscriptions });
            if (url === base + '/telemetry') return response({ items: [] });
            return response([]);
        }
    });
    const dir = join(__dirname, '../public/js/app');
    for (const name of ['core', 'glm-model', 'platform-helpers', 'relay-subscriptions', 'cards', 'modals', 'capacity', 'account-tokens', 'data']) {
        const filename = join(dir, name + '.js');
        vm.runInContext(readFileSync(filename, 'utf8'), ui, { filename });
    }
    ui.renderCardHTML = ui.renderListRowHTML = (index, item) => `<article id="local-${index}">${item.name}</article>`;
    function advance(time) {
        now = time;
        for (const [id, timer] of timers) {
            if (timer.at > now) continue;
            timers.delete(id);
            timer.fn();
        }
    }
    return { ui, el, calls, document, advance, events, intervals, storage, html: () => el('cardGrid').innerHTML };
}

function card(html, key) {
    return html().match(new RegExp('data-relay-key="' + key + '"[^]*?</article>'))?.[0] || '';
}

function keyOrder(html) {
    return Array.from(html().matchAll(/id="local-(\d+)"|data-relay-key="([^"\s]+)"/g), match => match[1] || match[2]);
}

test('relay cards use measured zero, unknown or expired windows, segmented overage, and exact list rings', async () => {
    const active = sample('r_active', [window('five_hour', 0), window('seven_day', 142.5),
        window('gemini_flash_daily', 5, null, { usedRequests: 0, limitRequests: 40 })]);
    const expired = sample('r_expired', [window('five_hour', 99, '2026-12-01T11:00:00Z', { usedRequests: 22 }),
        window('seven_day', 42.5)], { state: 'stale' });
    const missing = sample('r_missing', [window('five_hour', 0, null)]);
    const { ui, html } = harness({ subscriptions: [active, expired, missing] });
    await turn();
    assert.match(card(html, 'r_active'), /5 小时[^]*?已用 0%[^]*?7 天[^]*?已用 142\.5%/);
    assert.match(card(html, 'r_active'), /class="limit-bar-seg"/);
    assert.equal((card(html, 'r_active').match(/fill-exhausted" style="width:100%/g) || []).length, 5);
    assert.match(card(html, 'r_active'), /Flash · 每日[^]*?5%[^]*?调用 0 \/ 40/);
    assert.match(card(html, 'r_expired'), /5 小时[^]*?—[^]*?已到重置时间[^]*?7 天[^]*?42\.5%/);
    assert.match(card(html, 'r_missing'), /5 小时[^]*?—[^]*?7 天[^]*?—/);
    assert.doesNotMatch(html(), /99%|调用 22|缓存|续期/);
    ui.setViewMode('list');
    assert.match(card(html, 'r_active'), /class="list-rings"[^]*?--pct:100[^]*?142\.5%/);
    assert.match(card(html, 'r_expired'), /class="rc-pct">—/);
});

test('OpenAI logo, capacity and refresh share native card positions, with a 7-day reference line', async () => {
    const valid = sample('r_native', [window('five_hour', 10), window('seven_day', 40)], { planLabel: 'Pro $100' });
    const elapsed = sample('r_expired', [window('seven_day', 88, '2026-12-01T11:00:00Z')]);
    const { ui, html } = harness({ subscriptions: [valid, elapsed], routes: {
        [base + '/telemetry']: () => response({ items: [{ key: valid.key, capacity: { current: 1, total: 10, enabled: true }, weight: 2, priority: 3 }] })
    } });
    await turn();
    const block = card(html, valid.key);
    assert.match(block, /card-header-left[^]*\/logo\/openai\.svg[^]*cap-pill[^]*card-header-right[^]*relay-usage-refresh[^]*card-status-stack[^]*card-status/);
    assert.doesNotMatch(block.split('card-footer')[1], /cap-pill|relay-usage-refresh/);
    assert.match(block, /class="card-footer-left"><span class="plan-badge"[^>]*>Pro \$100/);
    const reference = ui.glmTheoPct(tomorrow, 7 * 86400000);
    assert.equal((block.match(/class="theo-marker"/g) || []).length, 1);
    assert.ok(block.includes('left:' + reference + '%'));
    assert.match(block, /理论 \d+%/);
    assert.doesNotMatch(card(html, elapsed.key), /theo-marker|理论/);
    ui.setViewMode('list');
    const list = card(html, valid.key);
    assert.match(list, /ring-theo/);
    assert.match(list, /list-row-right[^]*cap-pill[^]*<\/div><button[^>]+list-row-refresh/);
});

test('scoped refresh spins only the target, posts its opaque key, and rejects mismatched items', async () => {
    const rows = [sample('r_one', [window('five_hour', 1)]), sample('r_two', [window('five_hour', 2)])];
    const wait = deferred();
    let bad = false;
    const { ui, html, calls } = harness({ subscriptions: rows,
        routes: { [base + '/refresh']: () => bad ? response({ item: rows[1] }) : wait.promise } });
    await turn();
    const refreshing = ui.refreshRelaySubscription('r_one');
    ui.refreshRelaySubscription('r_one');
    assert.match(card(html, 'r_one'), /relay-usage-refresh spinning/);
    assert.doesNotMatch(card(html, 'r_two'), /spinning/);
    const requests = calls.filter(call => call.url === base + '/refresh');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.deepEqual(JSON.parse(requests[0].body), { key: 'r_one' });
    wait.resolve(response({ item: sample('r_one', [window('five_hour', 61)]) }));
    await refreshing;
    assert.match(card(html, 'r_one'), /61%/);
    assert.match(card(html, 'r_two'), /2%/);
    assert.equal(calls.filter(call => call.url.startsWith(base + '/usage')).length, 1);
    bad = true;
    await ui.refreshRelaySubscription('r_one');
    assert.match(card(html, 'r_one'), /61%/);
    assert.doesNotMatch(card(html, 'r_one'), /spinning/);
});

test('membership refresh supersedes a pending single refresh and closes removed read-only detail', async () => {
    const item = sample('r_one', [window('five_hour', 1)]);
    let rows = [item];
    const wait = deferred();
    const { ui, html, el, calls } = harness({ routes: {
        [base + '/usage']: () => response({ items: rows }), [base + '/refresh']: () => wait.promise
    } });
    await turn();
    ui.openRelaySubscriptionDetail('r_one');
    assert.match(el('modalBody').innerHTML, /5 小时[^]*?1%/);
    assert.equal(el('modalTitle').textContent, 'Shared label');
    const pending = ui.refreshRelaySubscription('r_one');
    rows = [];
    await ui.loadRelayUsage();
    wait.resolve(response({ item }));
    await pending;
    assert.doesNotMatch(html(), /r_one/);
    assert.equal(el('modalOverlay').classList.contains('active'), false);
    assert.equal(el('modalBody').innerHTML, '');
    assert.ok(!calls.some(call => /\/api\/(usage|keys|accounts)\/\d/.test(call.url)));
});

test('a visible reset boundary clears old values and is rechecked once; hidden boundaries wait for return', async () => {
    const item = sample('r_one', [window('five_hour', 99, soon), window('seven_day', 58)]);
    let reads = 0;
    const { html, advance, events, document } = harness({ admin: false, routes: {
        [base + '/usage']: () => { reads++; return response({ items: [item] }); }
    } });
    await turn();
    document.hidden = true;
    advance(start + 10_001);
    await turn();
    assert.equal(reads, 1);
    document.hidden = false;
    events.get('visibilitychange')();
    await turn();
    assert.equal(reads, 2);
    assert.match(card(html, 'r_one'), /5 小时[^]*?—[^]*?7 天[^]*?58%/);
    assert.doesNotMatch(html(), /99%/);
    advance(start + 12_000);
    events.get('visibilitychange')();
    await turn();
    assert.equal(reads, 2);
    advance(start + 10_001 + 5 * 60_000);
    await turn();
    assert.equal(reads, 3);
});

test('telemetry is keyed across mixed sorting and distinguishes actual zero, stopped, missing, and token expiry', async () => {
    const rows = [sample('r_zero', [window('five_hour', 0)]), sample('r_busy', [window('five_hour', 80)]),
        sample('r_unknown', [])];
    const snapshot = [
        { key: 'r_zero', capacity: { current: 0, total: 5, enabled: true }, weight: 10, priority: 3,
            tokens: { total: 0, models: [], dayEnd: soon } },
        { key: 'r_busy', capacity: { current: 4, total: 4, enabled: false }, weight: 3, priority: 100,
            tokens: { total: 13, models: [{ model: '<name>', total: 13 }], dayEnd: tomorrow } },
        { key: 'r_unknown', capacity: { current: null, total: 2, enabled: true } },
        { key: 'r_outside', weight: 999, priority: 777 }
    ];
    const { ui, html, el, calls, advance, intervals } = harness({ subscriptions: rows, localItems: [local], routes: {
        [base + '/telemetry']: () => response({ items: snapshot })
    } });
    await turn();
    assert.match(card(html, 'r_zero'), />0\|5<[^]*?今日Token 0[^]*?>0</);
    assert.match(card(html, 'r_zero'), /权重 10[^]*?优先级 3/);
    assert.match(card(html, 'r_busy'), /已停调度[^]*?4\|4/);
    assert.match(card(html, 'r_unknown'), /—\|2/);
    assert.doesNotMatch(html(), /999|777|<name>/);
    ui.capacityMap = { [local.name]: { current: 2, total: 6 } };
    ui.weightsMap = { [local.name]: 8 };
    ui.setSort('dispatch');
    assert.deepEqual(keyOrder(html), ['r_busy', '7', 'r_zero', 'r_unknown']);
    ui.setSort('tension');
    assert.deepEqual(keyOrder(html), ['r_busy', '7', 'r_zero', 'r_unknown']);
    ui.setSort('weight');
    assert.deepEqual(keyOrder(html), ['r_zero', '7', 'r_busy', 'r_unknown']);
    ui.setSort('weight');
    assert.deepEqual(keyOrder(html), ['r_busy', '7', 'r_zero', 'r_unknown']);
    ui.openRelaySubscriptionDetail('r_busy');
    assert.match(el('modalBody').innerHTML, /OpenAI[^]*?权重[^]*?优先级[^]*?&lt;name&gt;/);
    advance(start + 30_001);
    intervals.get(30_000)();
    await turn();
    assert.ok(calls.filter(call => call.url === base + '/telemetry').length >= 2);
    assert.equal(calls.filter(call => call.url === base + '/usage').length, 1);
    assert.match(card(html, 'r_zero'), /今日Token[^>]*>—</);
});

test('telemetry gates guests and disabled installs and discards a late response after logout', async () => {
    const rows = [sample('r_one', [])];
    for (const options of [{ admin: false }, { enabled: false }]) {
        const { html, calls } = harness({ subscriptions: rows, ...options });
        await turn();
        assert.doesNotMatch(html(), /cap-pill|account-token|优先级/);
        assert.ok(!calls.some(call => call.url === base + '/telemetry'));
    }
    const wait = deferred();
    const { ui, html, calls, el } = harness({ subscriptions: rows, routes: { [base + '/telemetry']: () => wait.promise } });
    await turn();
    assert.equal(calls.filter(call => call.url === base + '/telemetry').length, 1);
    const badge = el('badgeTooltip'), capacity = el('capTip');
    badge.classList.add('visible');
    capacity.style.display = 'block';
    badge.textContent = capacity.textContent = 'Private telemetry';
    ui.logoutAdmin();
    assert.equal(badge.classList.contains('visible'), false);
    assert.equal(capacity.style.display, 'none');
    assert.equal(badge.textContent + capacity.textContent, '');
    wait.resolve(response({ items: [{ key: 'r_one', weight: 881, priority: 882 }] }));
    await turn();
    assert.match(html(), /r_one/);
    assert.doesNotMatch(html(), /881|882|cap-pill|account-token|relay-usage-refresh/);
});

test('guest local public weight sorting is preserved alongside imported rows', async () => {
    const other = { ...local, index: 2, name: 'Other local account' };
    const { ui, html } = harness({ admin: false, localItems: [other, local], subscriptions: [sample('r_one', [])] });
    await turn();
    ui.weightsMap = { [other.name]: 3, [local.name]: 5 };
    ui.setSort('weight');
    assert.deepEqual(keyOrder(html), ['7', '2', 'r_one']);
});

test('an older in-flight list cannot overwrite a successful manual reading', async () => {
    const old = sample('r_one', [window('five_hour', 5)]);
    const wait = deferred();
    let reads = 0;
    const { ui, html } = harness({ routes: {
        [base + '/usage']: () => ++reads === 1 ? response({ items: [old] }) : wait.promise,
        [base + '/refresh']: () => response({ item: sample('r_one', [window('five_hour', 60)]) })
    } });
    await turn();
    const refreshingList = ui.loadRelayUsage();
    await ui.refreshRelaySubscription('r_one');
    wait.resolve(response({ items: [old] }));
    await refreshingList;
    assert.match(card(html, 'r_one'), /60%/);
});

test('a stalled admin feed cannot hold expired or untimed quota on screen', async () => {
    const old = sample('r_one', [window('five_hour', 99, soon), window('seven_day', 34), window('thirty_day', 71, null)]);
    let reads = 0;
    const wait = deferred();
    const { ui, html, advance } = harness({ routes: {
        [base + '/usage']: () => ++reads === 1 ? response({ items: [old] }) : wait.promise
    } });
    await turn();
    const pending = ui.loadRelayUsage();
    advance(start + 10_000);
    assert.doesNotMatch(card(html, 'r_one'), /99%/);
    advance(start + 30_000);
    await turn();
    assert.match(html(), /中转站用量加载失败/);
    assert.doesNotMatch(card(html, 'r_one'), /71%/);
    assert.match(card(html, 'r_one'), /34%/);
    wait.resolve(response({ items: [] }));
    await pending;
    assert.match(html(), /r_one/);
});

test('a failed guest membership check clears cards and open modal', async () => {
    let failed = false;
    const { ui, html, el } = harness({ admin: false, routes: { [base + '/usage']: () => failed
        ? response({}, 502) : response({ items: [sample('r_one', [window('five_hour', 1)])] }) } });
    await turn();
    ui.openRelaySubscriptionDetail('r_one');
    failed = true;
    await ui.loadRelayUsage();
    assert.doesNotMatch(html(), /r_one/);
    assert.match(html(), /中转站用量加载失败/);
    assert.equal(el('modalOverlay').classList.contains('active'), false);
    assert.equal(el('modalBody').innerHTML, '');
});
