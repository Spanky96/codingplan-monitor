'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const base = '/api/relay/subscriptions';
const start = Date.parse('2026-12-01T12:00:00.000Z');
const midnight = Date.parse('2026-12-01T00:00:00+08:00');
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

function harness({ admin = true, enabled = true, subscriptions = [], localItems = [], routes = {}, search = '' } = {}) {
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
        querySelectorAll: () => [], querySelector: () => [...elements.values()].find(e => e.id.endsWith('Overlay') && e.classList.contains('active')),
        addEventListener: (event, listener) => events.set(event, listener) };
    const ui = vm.createContext({
        Date: class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } },
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
        document, window: { addEventListener: (event, listener) => events.set(event, listener) },
        API_PREFIX: '', FEATURES: { relayEnabled: false }, _usageCharts: {}, location: { search }, URLSearchParams,
        setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimeout(id) { timers.delete(id); }, setInterval(fn, ms) { intervals.set(ms, fn); }, clearInterval() {},
        isGlmPeakNow: () => false, canViewRelayActivity: () => false, activityApplyVisibility() {},
        loadWeights() {}, resetSchedulerView() {}, resetAffinityView() {}, resetRelayChart() {}, resetTelecomLogin() {},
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
    for (const name of ['core', 'glm-model', 'platform-helpers', 'relay-subscriptions', 'cards', 'modals', 'weights', 'capacity', 'account-tokens', 'data']) {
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
    const rows = [sample('r_zero', [window('five_hour', 0)], { weight: 10, weightBase: 10 }),
        sample('r_busy', [window('five_hour', 80)], { weight: 3, weightBase: 3 }), sample('r_unknown', [])];
    const snapshot = [
        { key: 'r_zero', autoFast: true, capacity: { current: 0, total: 5, enabled: true }, weight: 7, priority: 3,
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
    // 权重胶囊取 /usage 下发的最终权重(与 /api/weights 同源);
    // 中转站侧实际生效值(7)与之不一致时单独提示,便于发现尚未同步或账号名未匹配
    assert.match(card(html, 'r_zero'), /weight-badge w-high"[^>]*>10\.0<\/span>[^]*?cap-pill[^]*?中转站权重 7<[^]*?优先级 3/);
    assert.doesNotMatch(card(html, 'r_zero'), /权重 10|>7</);
    assert.match(card(html, 'r_zero'), />默认 Fast</);
    assert.doesNotMatch(card(html, 'r_busy'), /默认 Fast/);
    assert.match(card(html, 'r_busy'), /weight-badge w-low"[^>]*>3\.0<\/span>[^]*?已停调度[^]*?4\|4/);
    assert.doesNotMatch(card(html, 'r_busy'), /中转站权重/, 'an agreed synced weight adds no noise');
    assert.doesNotMatch(card(html, 'r_unknown'), /weight-badge|中转站权重/);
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

test('an OpenAI Pro subscription shows the five-hour window as unlimited in cards and rings', async () => {
    const pro = sample('r_pro', [{ key: 'five_hour', unlimited: true }, window('seven_day', 40)], { planLabel: 'Pro $100' });
    const { ui, html } = harness({ subscriptions: [pro] });
    await turn();
    const block = card(html, pro.key);
    assert.match(block, /<span class="limit-name">5 小时<\/span><span class="limit-value limit-infinite">∞<\/span><\/div><\/div><div class="limit-row"><div class="limit-label"><span class="limit-name">7 天/);
    assert.equal((block.match(/class="limit-bar-seg"/g) || []).length, 1, 'only the weekly window draws a bar');
    assert.doesNotMatch(block, /5 小时[^]*?—|已到重置时间 12\/01 08:00/);
    ui.setViewMode('list');
    assert.match(card(html, pro.key), /ring-center"><span class="rc-label" style="visibility:hidden">\.<\/span><span class="rc-pct" style="color:#52c41a">∞<\/span><span class="rc-label">无限</);
    assert.match(card(html, pro.key), /rc-label">7 天<\/span><span class="rc-pct">40%/);
    assert.equal((card(html, pro.key).match(/ring-fill/g) || []).length, 1, 'the unlimited ring has no fill arc');
});

test('both relay windows carry a reset-based waterline and the weekly bar marks today’s increment', async () => {
    const fiveHourReset = new Date(start + 4 * 3600000).toISOString();
    const item = sample('r_one', [window('five_hour', 40, fiveHourReset), window('seven_day', 45, tomorrow,
        { today: { from: 25, to: 45, since: midnight, source: 'midnight' } })]);
    const { ui, html } = harness({ subscriptions: [item] });
    await turn();
    const block = card(html, item.key);
    assert.equal((block.match(/class="theo-marker"/g) || []).length, 2);
    const fiveHourRow = block.slice(block.indexOf('5 小时'), block.indexOf('7 天'));
    assert.match(fiveHourRow, /class="theo-marker" style="left:20%"/);
    assert.match(fiveHourRow, /理论 20%/);
    assert.doesNotMatch(fiveHourRow, /seg-past/, 'the short window has no today stripes, like GLM');
    assert.match(fiveHourRow, /seg-charge/, 'the short window keeps the charging sweep, like GLM');
    const weekRow = block.slice(block.indexOf('7 天'));
    // 分段条内按段计算:0–20% 整段斜纹,20–40% 段内 25% 斜纹 + 75% 今日实色,40–60% 段全部今日
    assert.match(weekRow, /<i class="seg-past" style="left:0;width:100%"><\/i><\/div><div class="seg"><div class="seg-fill fill-green" style="width:100%"><\/div><i class="seg-past" style="left:0;width:25%"><\/i><i class="seg-charge" style="left:25%;width:75%"><\/i><\/div><div class="seg"><div class="seg-fill fill-green" style="width:25%"><\/div><i class="seg-charge" style="left:0%;width:25%"><\/i>/);
    assert.match(weekRow, /今日新增 20 个百分点.*25% → 45%.*斜纹/);
    ui.setViewMode('list');
    const list = card(html, item.key);
    assert.equal((list.match(/class="ring-theo"/g) || []).length, 2);
    assert.match(list, /class="ring-day"[^>]*stroke-dasharray="20 80" stroke-dashoffset="-25"/);
    assert.match(list, /今日新增 20 个百分点/);
});

test('OpenAI weekly quota shows 53% striped and today’s 17% solid across two segments', async () => {
    const item = sample('r_pro', [{ key: 'five_hour', unlimited: true }, window('seven_day', 70, tomorrow,
        { today: { from: 53, to: 70, since: midnight, source: 'midnight' } })]);
    const { ui, html, advance } = harness({ subscriptions: [item] });
    await turn();
    const block = card(html, item.key);
    assert.match(block, /今日 \+17%.*已用 70%/);
    assert.match(block, /今日新增 17 个百分点.*53% → 70%/);
    assert.deepEqual(Array.from(block.matchAll(/class="seg-past" style="left:0;width:(\d+)%"/g), m => +m[1]), [100, 100, 65]);
    assert.deepEqual(Array.from(block.matchAll(/class="seg-charge" style="left:(\d+)%;width:(\d+)%"/g), m => [+m[1], +m[2]]), [[65, 35], [0, 50]]);
    ui.setViewMode('list');
    assert.match(card(html, item.key), /今日新增 17 个百分点.*ring-day[^>]*stroke-dasharray="17 83" stroke-dashoffset="-53"/);
    advance(midnight + 86400000);
    assert.doesNotMatch(ui.relayQuotaHTML(item, false), /seg-past|今日新增|今日 \+/);
    assert.doesNotMatch(ui.relayQuotaHTML(item, true), /ring-day|今日新增/);
});

test('an OpenAI sample taken after midnight cannot identify yesterday’s total', async () => {
    const { ui } = harness();
    await turn();
    const item = sample('r_one', [window('seven_day', 70, tomorrow,
        { today: { from: 68, to: 70, since: start - 3600000, source: 'sample' } })]);
    const block = ui.relayQuotaHTML(item, false), list = ui.relayQuotaHTML(item, true);
    assert.match(block, /19:00 起 \+2%.*已用 70%/);
    assert.match(list, /19:00 起新增 2 个百分点/);
    assert.doesNotMatch(block + list, /seg-past|ring-day|今日新增|今日 \+|斜纹/);
    item.windows[0].today = { from: 70, to: 70, since: start, source: 'sample' };
    assert.doesNotMatch(ui.relayQuotaHTML(item, false), /seg-past|今日 \+0%/);
    item.windows[0].today = { from: 0, to: 70, since: start - 3600000, source: 'reset' };
    const reset = ui.relayQuotaHTML(item, false);
    assert.match(reset, /重置后 \+70%.*已用 70%/);
    assert.doesNotMatch(reset, /seg-past/);
});

test('an incomplete or mismatched today baseline never draws stripes', async () => {
    const broken = [undefined, { from: 30, to: 45, since: 'bad', source: 'sample' }, { from: 50, to: 45, since: start, source: 'sample' },
        { from: 25, to: 40, since: midnight, source: 'midnight' }, { from: 20, to: 45, since: midnight - 1, source: 'midnight' }];
    const { ui } = harness();
    await turn();
    for (const today of broken) {
        const item = sample('r_one', [window('seven_day', 45, tomorrow, { today })]);
        assert.doesNotMatch(ui.relayQuotaHTML(item, false), /seg-past|斜纹|今日 \+/);
    }
});

test('the relay weight badge opens a config dialog that saves by opaque key and refreshes the badge', async () => {
    const initial = sample('r_one', [window('five_hour', 10), window('seven_day', 40)],
        { weight: 4, weightBase: 4, weightConfig: { defaultWeight: 1, strategy: 'B', value: 1 } });
    const savedItem = { ...initial, weight: 2.5, weightConfig: { defaultWeight: 1, strategy: 'A', value: 2.5 } };
    let current = initial;
    const { ui, html, el, calls } = harness({ subscriptions: [initial], routes: {
        [base + '/usage']: () => response({ items: [current] }),
        [base + '/weight/' + initial.key]: () => { current = savedItem; return response({ success: true }); }
    } });
    await turn();
    assert.match(card(html, initial.key), /class="weight-badge w-mid" onclick="event\.stopPropagation\(\);openRelayWeightConfig\('r_one'\)"[^>]*>4\.0</);
    ui.openRelayWeightConfig(initial.key);
    assert.equal(el('weightOverlay').classList.contains('active'), true);
    assert.match(el('weightBody').innerHTML, /id="rw_base_info"/);
    assert.equal(el('rw_base_info').textContent, '当前权重(base)= 4，按所选策略计算(默认权重仅兜底)');
    assert.equal(el('rw_preview').textContent, '4.0');
    el('rw_default').value = '1';
    el('rw_strategy').value = 'A';
    el('rw_value').value = '2.5';
    ui.updateRelayWeightPreview();
    assert.equal(el('rw_preview').textContent, '2.5');
    ui.saveRelayWeightConfig();
    for (let i = 0; i < 6; i++) await turn();
    const [save] = calls.filter(call => call.url === base + '/weight/' + initial.key);
    assert.equal(save.method, 'PUT');
    assert.deepEqual(JSON.parse(save.body), { weightConfig: { defaultWeight: 1, strategy: 'A', value: 2.5 } });
    assert.equal(el('weightOverlay').classList.contains('active'), false);
    assert.match(card(html, initial.key), /weight-badge w-low"[^>]*>2\.5</);
    assert.ok(calls.filter(call => call.url === base + '/usage').length >= 2, 'the badge reloads the usage list');
    assert.ok(!calls.some(call => call.method === 'PUT' && /\/api\/weights\/config\//.test(call.url)), 'relay keys never hit the local account config');
});

test('a failed relay weight save keeps the dialog and the previous badge', async () => {
    const initial = sample('r_one', [window('five_hour', 10)], { weight: 4, weightBase: 4 });
    const { ui, html, el } = harness({ subscriptions: [initial], routes: {
        [base + '/weight/' + initial.key]: () => response({ error: '权重配置无效' }, 400)
    } });
    const alerts = [];
    ui.alert = message => alerts.push(message);
    await turn();
    ui.openRelayWeightConfig(initial.key);
    ui.saveRelayWeightConfig();
    for (let i = 0; i < 4; i++) await turn();
    assert.deepEqual(alerts, ['保存失败: 权重配置无效']);
    assert.equal(el('weightOverlay').classList.contains('active'), true);
    assert.match(card(html, initial.key), /weight-badge w-mid"[^>]*>4\.0</);
});

test('relay weight badges are admin-only and appear without telemetry', async () => {
    const item = sample('r_one', [window('five_hour', 10)], { weight: 4, weightBase: 4 });
    const guest = harness({ admin: false, subscriptions: [item] });
    await turn();
    assert.doesNotMatch(guest.html(), /weight-badge|cap-pill|优先级/);
    const offline = harness({ enabled: false, subscriptions: [item] });
    await turn();
    assert.match(card(offline.html, item.key), /weight-badge w-mid"[^>]*>4\.0</);
    assert.doesNotMatch(card(offline.html, item.key), /cap-pill|优先级/);
});

test('MiniMax weekly windows with a today baseline render stripes, charge glow and a ring day arc', async () => {
    const { ui } = harness({});
    const five = { label: '5h 限额', usedPct: 10, resetMs: Date.parse(tomorrow), periodMs: 5 * 3600000, segments: 5 };
    const weekly = { label: '周限额', usedPct: 45, resetMs: Date.parse(tomorrow), periodMs: 7 * 86400000, segments: 5,
        today: { from: 25, to: 45, since: start - 3600000, source: 'sample' } };
    const rows = ui.minimaxUsageRows({ windows: [five, weekly] });
    assert.doesNotMatch(rows.slice(0, rows.indexOf('周限额')), /seg-past|seg-charge/, 'the short window keeps its plain bar');
    const weekRow = rows.slice(rows.indexOf('周限额'));
    assert.match(weekRow, /<i class="seg-past" style="left:0;width:100%"><\/i><\/div><div class="seg"><div class="seg-fill fill-green" style="width:100%"><\/div><i class="seg-past" style="left:0;width:25%"><\/i><i class="seg-charge" style="left:25%;width:75%"><\/i><\/div><div class="seg"><div class="seg-fill fill-green" style="width:25%"><\/div><i class="seg-charge" style="left:0%;width:25%"><\/i>/);
    assert.match(weekRow, /class="theo-marker"/);
    assert.match(weekRow, /已用 45%/);
    assert.match(weekRow, /重置 12\/02 08:00/);
    assert.match(weekRow, /今日 19:00 起 \+1 格：25% → 45%。斜纹为今日之前累计。/);
    const rings = ui.getRings({ success: true, platform: 'minimax', data: { usage: { windows: [five, weekly] } } });
    assert.equal(rings[0].today, null);
    assert.equal(rings[1].today.from, 25);
    assert.match(rings[1].title, /重置后|\d\d:\d\d 起 1 格/);
    // 无今日基线(或数据不完整)时保持原渲染
    const plain = ui.minimaxUsageRows({ windows: [{ ...weekly, today: undefined }, { ...weekly, label: '周限额 2', today: { from: 50, to: 45 } }] });
    assert.doesNotMatch(plain, /seg-past|seg-charge/);
    assert.match(plain, /class="theo-marker"/);
});

test('local accounts and imported subscriptions share one weight dialog whose preview always matches what is saved', async () => {
    const localOnly = harness({ localItems: [local] });
    await turn();
    // 本地账号:控件前缀 w_,沿用原有文案与回调
    localOnly.ui.weightsDetail = { [local.name]: { defaultWeight: 2, strategy: 'B', value: 1, configValue: 1, base: 3 } };
    localOnly.ui.openWeightConfig(local.index);
    const localBody = localOnly.el('weightBody').innerHTML;
    assert.match(localBody, /id="w_default" value="2" oninput="updateWeightPreview\(\)"/);
    assert.match(localBody, /onchange="updateWeightPreview\(\)"/);
    assert.match(localBody, /默认权重\(token 失效 \/ 无缓存时使用,0~10\)/);
    assert.match(localBody, /onclick="saveWeightConfig\(\)"/);
    assert.equal(localOnly.el('w_preview').textContent, '3.0');
    assert.match(localOnly.el('w_base_info').textContent, /^当前权重\(base\)= 3/);
    localOnly.el('w_strategy').value = 'A';
    localOnly.el('w_value').value = '';
    localOnly.ui.updateWeightPreview();
    assert.equal(localOnly.el('w_preview').textContent, '1.0', 'a blank strategy value previews as the 1 that is saved');

    // 导入订阅:同一模板,控件前缀 rw_
    const unread = sample('r_unread', [], { weight: 3, weightConfig: { defaultWeight: 3, strategy: 'B', value: 1 } });
    const saves = [];
    const relay = harness({ subscriptions: [unread], routes: {
        [base + '/weight/' + unread.key]: options => { saves.push(options); return response({ success: true }); }
    } });
    await turn();
    relay.ui.openRelayWeightConfig(unread.key);
    const relayBody = relay.el('weightBody').innerHTML;
    assert.match(relayBody, /id="rw_default" value="3" oninput="updateRelayWeightPreview\(\)"/);
    assert.match(relayBody, /onclick="saveRelayWeightConfig\(\)"/);
    assert.equal(relay.el('rw_preview').textContent, '3.0');
    assert.match(relay.el('rw_base_info').textContent, /^暂无用量读数 → 使用默认权重 3\.0$/);
    // 默认权重留空:预览与保存都沿用当前配置的 3(此前预览按 1、保存却按 5)
    relay.el('rw_default').value = '';
    relay.el('rw_strategy').value = 'B';   // 桩元素不会解析 innerHTML,需显式赋值
    relay.ui.updateRelayWeightPreview();
    assert.equal(relay.el('rw_preview').textContent, '3.0');
    relay.ui.saveRelayWeightConfig();
    for (let i = 0; i < 4; i++) await turn();
    assert.deepEqual(JSON.parse(saves[0].body), { weightConfig: { defaultWeight: 3, strategy: 'B', value: 1 } });

    // 耗尽订阅:预览旁注明最终权重恒为 0
    const spent = sample('r_spent', [window('five_hour', 100)], { weight: 0, weightBase: 0, weightExhausted: true });
    const exhausted = harness({ subscriptions: [spent] });
    await turn();
    exhausted.ui.openRelayWeightConfig(spent.key);
    assert.match(exhausted.el('rw_base_info').textContent, /有额度窗口已耗尽，最终权重恒为 0$/);
});

test('a shortcut opens the matching guest detail once after a successful list, independent of filters', async () => {
    const target = sample('r_yym', [], { hasUserUsage: true, privacyMasked: true, name: 'OpenAI2' });
    const items = [sample('r_other', [], { hasUserUsage: true }), target];
    const wait = deferred();
    const { ui, el, calls } = harness({ admin: false, search: '?foo=x&detail=106', subscriptions: items,
        routes: { [base + '/usage?detail=106']: () => wait.promise } });
    const opened = [];
    ui.createRelayUserUsageView = key => ({ sync(masked) { opened.push({ key, masked }); }, destroy() {} });
    ui._filterPlatforms = ['glm'];
    await turn();
    assert.equal(ui.relayDetailKey, null);
    wait.resolve(response({ items, detailKey: target.key }));
    await turn();
    assert.equal(ui.relayDetailKey, target.key);
    assert.equal(el('modalTitle').textContent, 'OpenAI2');
    assert.ok(opened.length && opened.every(r => r.key === target.key && r.masked));
    ui.closeModal('modalOverlay');
    await ui.loadRelayUsage();
    assert.equal(ui.relayDetailKey, null);
    assert.equal(el('modalOverlay').classList.contains('active'), false);
    assert.equal(calls.filter(r => r.url.startsWith(base + '/usage?') && r.url.includes('detail=')).length, 1);
});

test('shortcut ignores malformed, inaccessible and superseded targets and never replaces an active dialog', async () => {
    const row = sample('r_target', [], { hasUserUsage: true });
    for (const search of ['?detail=0106', '?detail=106&detail=107', '?detail=106%26force%3D1', '?detail=9007199254740992']) {
        const { ui, calls } = harness({ search });
        await turn();
        assert.equal(ui.relayDetailKey, null);
        assert.ok(!calls.some(r => r.url.startsWith(base + '/usage?') && r.url.includes('detail=')));
    }
    for (const change of [{ isPublic: false }, { hasUserUsage: false }, { key: 'other' }, { busy: true }]) {
        const { ui, el } = harness({ search: '?detail=106', admin: false,
            routes: { [base + '/usage?detail=106']: () => response({ items: [{ ...row, ...change }], detailKey: row.key }) } });
        if (change.busy) el('modalOverlay').classList.add('active');
        await turn();
        assert.equal(ui.relayDetailKey, null);
        assert.equal(el('modalOverlay').classList.contains('active'), !!change.busy);
    }
    const wait = deferred();
    const { ui } = harness({ search: '?detail=106', routes: {
        [base + '/usage?detail=106']: () => wait.promise,
        [base + '/usage?force=1&detail=106']: () => response({ items: [] })
    } });
    await turn();
    await ui.loadRelayUsage(true);
    wait.resolve(response({ items: [row], detailKey: row.key }));
    await turn();
    assert.equal(ui.relayDetailKey, null);
    assert.equal(ui.relayRequestedDetail, '');
});
