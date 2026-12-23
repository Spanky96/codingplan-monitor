'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const periods = [
    { id: '2', start: '2026-12-18T01:01:00Z', end: '2026-12-25T01:01:00Z', closed: false },
    { id: '1', start: '2026-12-11T01:01:00Z', end: '2026-12-18T01:01:00Z', closed: true, inferred: true }
];
const data = {
    cycles: ['seven_day', 'month'], cycle: 'seven_day', periods, period: periods[0], asOf: '2026-12-18T05:30:00Z',
    users: [
        { name: '<Alice>', cost: 3, charged: 0.6, tokens: 1500000, images: 5, imageRequests: 2, requests: 7 },
        { name: 'Bob', cost: 1, charged: 1, tokens: 32000000, images: 4, imageRequests: 3, requests: 9 }
    ],
    quotaUsed: 3, monthlyFee: null, other: { cost: 8, charged: 1.6, percent: 5 }
};
const turn = () => new Promise(resolve => setImmediate(resolve));

function setup() {
    const elements = new Map(), calls = [], charts = [];
    function el(id) {
        if (!elements.has(id)) {
            const classes = new Set();
            elements.set(id, {
                id, innerHTML: '', textContent: '', style: {}, isConnected: true, classList: {
                    add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c)
                },
                querySelector: el, querySelectorAll: () => [], setAttribute() {}, focus() {},
                addEventListener(event, handler) { this[event] = handler; }
            });
        }
        return elements.get(id);
    }
    const ui = vm.createContext({
        document: { getElementById: el, addEventListener() {} }, window: { matchMedia: () => ({ matches: false }) },
        _privacyMode: false, _privacyForced: false, _detailIndex: -1, _usageCharts: {}, URLSearchParams,
        isAdmin: () => false, captureAdminSession: () => 1, isCurrentAdminSession: () => true,
        currentTheme: () => 'light', platformTag: () => 'OpenAI', activityPalette: () => ['red', 'blue'],
        esc: value => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;'), fmtTokensMB: String,
        relayChartInk: (_, fallback) => fallback, ResizeObserver: class { observe() {} disconnect() {} },
        echarts: { init() {
            const chart = { setOption(config) { this.config = config; }, dispose() { this.closed = true; } };
            charts.push(chart);
            return chart;
        } }
    });
    for (const file of ['relay-subscriptions', 'relay-user-usage', 'modals']) {
        vm.runInContext(readFileSync(join(__dirname, '../public/js/app', file + '.js'), 'utf8'), ui);
    }
    ui.relayQuotaHTML = () => '额度';
    ui.relayUsageItems = [{ key: 'r', name: 'Example', platform: 'openai', hasUserUsage: true }];
    ui.fetchRelayDashboard = path => new Promise(resolve => {
        calls.push({ path, respond: (body, status = 200) => resolve({ status, ok: status === 200, data: body }) });
    });
    function click(dataset) {
        el('relayUserUsage').click({ target: { closest: () => ({ dataset, getAttribute: () => null, setAttribute() {}, title: '' }) } });
    }
    return { ui, calls, el, charts, click, result: () => el('.ru-result').innerHTML };
}

test('the full pie shows labels and all hover details, the bar view contains only a charge-sorted share table', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    assert.equal(calls[0].path, '/r/user-usage');
    calls[0].respond(data);
    await turn();
    assert.match(el('.ru-info').textContent, /站内 2 项 · 16 次请求 · 截至 2026\/12\/18 13:30/);
    assert.doesNotMatch(el('.rc-seg').innerHTML, /five_hour/);
    assert.match(el('select').innerHTML, /进行中.*已截止/);
    assert.match(result(), /本期已用额度.*3%.*100%.*站内实扣 \$1\.60.*\$3\.20.*33\.5M/s);
    assert.doesNotMatch(result(), /<Alice>|标价|\$8\.00|约占|≈|<table|data-metric/);
    assert.match(result(), /其他（站外估算）<\/span><b>50\.0%/);
    assert.match(result(), /Bob<\/span><b>31\.3%/);
    assert.match(result(), /&lt;Alice&gt;<\/span><b>18\.8%/);
    const chart = charts[0].config;
    assert.equal(chart.series[0].type, 'pie');
    assert.equal(chart.title.text, '3%');
    assert.equal(chart.title.subtext, '本期已用额度');
    assert.deepEqual(Array.from(chart.series[0].data, row => row.value), [1.6, 1, 0.6]);
    assert.match(chart.tooltip.formatter({ dataIndex: 0 }), /其他（站外估算）.*50\.0%.*占整期额度.*1\.50%.*折合 \$1\.60/);
    assert.match(chart.tooltip.formatter({ dataIndex: 2 }), /&lt;Alice&gt;.*18\.8%.*0\.56%.*\$0\.60.*1\.5M.*2 次 \/ 5 张/);
    click({ chart: 'bar' });
    assert.equal(charts.length, 1);
    assert.ok(charts[0].closed);
    assert.doesNotMatch(result(), /ru-chart"|ru-pie|data-slice|≈|data-metric/);
    assert.match(result(), /<th aria-sort="descending">扣费占比<\/th><th>用户<\/th>.*占整期额度.*扣费金额.*Token.*生图/);
    assert.match(result(), /ru-track.*width:50%.*50\.0%.*其他（站外估算）.*1\.50%.*折合 \$1\.60.*31\.3%.*Bob.*0\.94%.*32M.*3 次 \/ 4 张.*18\.8%.*&lt;Alice&gt;/);
    assert.equal(calls.length, 1);
});

test('history survives dashboard refresh and rapid period changes ignore older replies', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond(data);
    await turn();
    click({ chart: 'bar' });
    click({ cycle: 'month' });
    click({ cycle: 'seven_day' });
    assert.equal(calls[1].path, '/r/user-usage?cycle=month');
    calls[2].respond(data);
    await turn();
    calls[1].respond({ ...data, users: [] });
    await turn();
    assert.match(result(), /<table/);
    const select = el('select');
    select.value = '1';
    select.selectedOptions = [{ dataset: { closed: '1' } }];
    select.change();
    assert.equal(calls[3].path, '/r/user-usage?cycle=seven_day&period=1');
    const historical = { ...data, period: periods[1], partial: true };
    calls[3].respond(historical);
    await turn();
    assert.equal(el('select').title, '周期时间为推算值');
    ui.syncRelaySubscriptionDetail();
    assert.equal(calls.length, 4, 'telemetry alone never reloads the report');
    ui.relayUsageRequest++;
    ui.syncRelaySubscriptionDetail();
    assert.equal(calls[4].path, calls[3].path);
    calls[4].respond(historical);
    await turn();
    assert.match(result(), /<table/);
    assert.ok(charts.every(chart => chart.closed));
});

test('guest gating, privacy, close and permission revocation also apply to pending reports', async () => {
    const { ui, calls, charts, click, result } = setup();
    const item = ui.relayUsageItems[0];
    delete item.hasUserUsage;
    ui.openRelaySubscriptionDetail('r');
    assert.equal(calls.length, 0);
    item.hasUserUsage = true;
    ui.syncRelaySubscriptionDetail();
    calls[0].respond(data);
    await turn();
    ui._privacyMode = true;
    ui.syncRelaySubscriptionDetail();
    assert.match(result(), /用户1/);
    assert.match(result(), /用户2/);
    assert.doesNotMatch(result(), /Alice|Bob/);
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, d => d.name), ['其他（站外估算）', '用户2', '用户1']);
    click({ reload: '' });
    item.hasUserUsage = false;
    ui.syncRelaySubscriptionDetail();
    calls[1].respond(data);
    await turn();
    assert.equal(ui.relayUserUsageView, null);
    assert.ok(charts.every(chart => chart.closed));
    item.hasUserUsage = true;
    ui.openRelaySubscriptionDetail('r');
    ui.closeModal('modalOverlay');
    calls[2].respond(data);
    await turn();
    assert.equal(ui.relayDetailKey, null);
    assert.ok(charts.every(chart => chart.closed));
});

test('billing-month fees follow each period, with the current split a trial and the previous one settled', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    const month = { id: '30', start: '2026-12-18T05:30:00Z', end: '2027-01-18T05:30:00Z', closed: false };
    const report = { ...data, period: month, periods: [month, periods[1]], cycle: 'month', quotaUsed: null, monthlyFee: 200,
        other: { charged: 2.4, tokens: 1500000000, note: '隐藏的说明文字' } };
    calls[0].respond(report);
    await turn();
    assert.match(el('select').innerHTML, /2026\/12\/18 13:30 – 2027\/01\/18 13:30/);
    assert.match(result(), /订阅月费.*\$200\.00.*\$4\.00.*1\.53B.*月费试算/s);
    assert.doesNotMatch(result(), /隐藏的说明文字|NaN|null|标价|≈/);
    assert.equal(charts[0].config.title.text, '$200.00');
    assert.match(charts[0].config.tooltip.formatter({ dataIndex: 0 }), /60\.0%.*月费试算.*\$120\.00.*折合 \$2\.40.*1\.5B/);
    const select = el('select');
    select.value = '1';
    select.selectedOptions = [{ dataset: { closed: '1' } }];
    select.change();
    assert.equal(calls[1].path, '/r/user-usage?cycle=month&period=1');
    calls[1].respond({ ...report, period: periods[1], monthlyFee: 100 });
    await turn();
    assert.equal(charts[1].config.title.text, '$100.00');
    click({ chart: 'bar' });
    assert.match(result(), /订阅月费.*\$100\.00.*月费分摊.*其他（站外估算）.*\$60\.00.*1\.5B.*Bob.*\$25\.00.*&lt;Alice&gt;.*\$15\.00/);
    assert.doesNotMatch(result(), /试算|≈|\$200\.00/);
});

test('a single outside reading uses a horizontal right hand leader and never increases station user count', async () => {
    const { ui, calls, charts, result, el } = setup();
    const only = { ...data, users: [], other: { charged: 120, percent: null } };
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond(only);
    await turn();
    assert.match(el('.ru-info').textContent, /站内 0 项 · 0 次请求/);
    const point = ui.relayPieLayout(ui.relayReportStats(only, false)).labels[0];
    assert.equal(point.x, 1);
    assert.ok(Math.abs(point.y) < 1e-10);
    assert.match(result(), /\$120\.00.*其他（站外估算）.*100\.0%/s);
    assert.match(charts[0].config.tooltip.formatter({ dataIndex: 0 }), /3\.00%.*折合 \$120\.00/);
});

test('all small slices and long names remain reachable and labeled in charge order', async () => {
    const { ui, calls, charts, click, result } = setup();
    const charges = [30.72, 27.36, 18.93, 7.63, 5.45, 4.58, 4.17, 0.45, 0.38, 0.34];
    const users = charges.map((charged, index) => ({ ...data.users[0], name: '用户' + index + '值班员'.repeat(20), charged })).reverse();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, users, other: null });
    await turn();
    assert.equal((result().match(/data-slice=/g) || []).length, 10);
    for (const value of ['0.45%', '0.38%', '0.34%']) assert.ok(result().includes(value));
    for (const user of users) assert.ok(result().includes(user.name));
    assert.deepEqual(Array.from(charts[0].config.series[0].data, row => row.value), charges);
    click({ chart: 'bar' });
    assert.equal((result().match(/ru-track/g) || []).length, 10);
    assert.match(result(), /用户0.*用户9/s);
    assert.equal(ui.relayReportTokens(10), '0.00001M');
    assert.equal(ui.relayReportTokens(0), '0M');
    assert.equal(ui.relayReportTokens(12345678), '12.35M');
    assert.equal(ui.relayReportTokens(1000000000), '1B');
});

test('observed zeroes, absent quotas and absent monthly fees never create a fictitious allocation', async () => {
    const { ui, calls, charts, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, quotaUsed: 0, other: null });
    await turn();
    assert.equal(charts[0].config.title.text, '0%');
    click({ chart: 'bar' });
    assert.match(result(), /本期已用额度.*0%.*实际扣费.*占整期额度.*62\.5%.*0\.00%/s);
    click({ reload: '' });
    calls[1].respond({ ...data, quotaUsed: null, period: periods[1], other: null });
    await turn();
    assert.match(result(), /扣费占比/);
    assert.doesNotMatch(result(), /本期已用额度|占整期额度|月费/);
    click({ cycle: 'month' });
    calls[2].respond({ ...data, cycle: 'month', quotaUsed: null, monthlyFee: null });
    await turn();
    assert.doesNotMatch(result(), /本期已用额度|占整期额度|月费|\$200/);
});

test('absent charges do not create a misleading pie or allocate an official quota by Tokens', async () => {
    const { ui, calls, charts, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, users: [{ ...data.users[0], charged: 0 }],
        other: { cost: 80, charged: null, tokens: 1000000 } });
    await turn();
    assert.equal(charts.length, 0);
    assert.match(result(), /本期暂无扣费记录/);
    click({ chart: 'bar' });
    assert.match(result(), /占整期额度">—.*其他（站外估算）.*1M/);
    assert.doesNotMatch(result(), /标价|\$80|NaN|Infinity|100\.0%/);
    click({ reload: '' });
    calls[1].respond({ ...data, users: [], other: null });
    await turn();
    assert.match(result(), /本期暂无用量/);
});

test('guest views keep server aggregates without exposing members or counting outside twice', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, other: null, includesOutside: true,
        users: [{ name: '合并组', charged: 3.2, tokens: 33500000, mergedFrom: 'Alice、Bob' }] });
    await turn();
    assert.doesNotMatch(el('relayUserUsage').innerHTML, /data-split|data-merges/);
    assert.deepEqual(Array.from(charts[0].config.series[0].data, row => row.value), [3.2]);
    assert.match(result(), /含站外折算.*\$3\.20.*含站外估算.*33\.5M.*合并组.*100\.0%/s);
    assert.doesNotMatch(result() + el('.ru-info').textContent, /站内|NaN|Alice|Bob|合并自|其他（站外估算）/);
    click({ split: '' });
    click({ merges: '' });
    assert.ok(!el('ruMergeOverlay').classList.contains('active'));
    click({ chart: 'bar' });
    assert.match(result(), /合并组.*扣费金额.*\$3\.20/);
    assert.doesNotMatch(result(), /NaN|Alice|Bob|合并自|其他（站外估算）/);
    ui._privacyForced = true;
    ui.syncRelaySubscriptionDetail();
    assert.match(result(), /用户1.*\$3\.20/);
    assert.doesNotMatch(result(), /用户2|合并组|Alice|Bob/);
    click({ reload: '' });
    calls[1].respond({ ...data, other: null, includesOutside: true,
        users: [{ name: '用户1', charged: null, tokens: 1000000 }] });
    await turn();
    assert.match(result(), /用户1.*扣费金额">—.*1M.*生图">—/);
    assert.doesNotMatch(result() + el('.ru-info').textContent, /NaN|Infinity|null/);
});

test('admin merge config groups rows before masking and saves via the key endpoint', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.isAdmin = () => true;
    ui.FEATURES = { relayEnabled: false, relaySubscriptionUsageEnabled: false, relaySubscriptionTelemetryEnabled: false };
    ui.API_PREFIX = '';
    ui.authHeaders = () => ({ 'x-test': '1' });
    const puts = [];
    ui.fetch = (url, init) => new Promise(resolve => {
        puts.push({ url, body: JSON.parse(init.body) });
        resolve({ status: 200, ok: true, json: () => Promise.resolve({ success: true }) });
    });
    const merged = { ...data, userMerges: [{ users: ['Bob', '其他（站外估算）'], showname: '合并组' }] };
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond(merged);
    await turn();
    // Bob($1) + 站外折算($1.6) → 合并组 $2.6,占比 81.3%;站外行不再单独出现
    const slice = charts[0].config.series[0].data.find(row => row.name === '合并组');
    assert.equal(slice.value, 2.6);
    assert.doesNotMatch(charts[0].config.series[0].data.map(row => row.name).join(), /其他（站外估算）/);
    assert.match(charts[0].config.tooltip.formatter({ dataIndex: 0 }), /合并组.*81\.3%.*\$2\.60/);
    // 编辑器入口存在,打开后按当前配置回显
    assert.match(el('relayUserUsage').innerHTML, /data-merges/);
    assert.match(el('relayUserUsage').innerHTML, /data-split/);
    // 「拆开」开关:配置了合并才出现;切到原始明细再切回合并视图
    assert.equal(el('[data-split]').hidden, false);
    click({ split: '' });
    assert.match(result(), /其他（站外估算）/);
    assert.doesNotMatch(result(), /合并组/);
    assert.equal(charts.at(-1).config.series[0].data.some(row => row.name === '其他（站外估算）'), true);
    click({ split: '' });
    assert.match(result(), /合并组/);
    assert.equal(charts.at(-1).config.series[0].data.some(row => row.name === '其他（站外估算）'), false);
    click({ merges: '' });
    assert.equal(el('ruMergeInput').value, '合并组 = Bob, 其他（站外估算）');
    // 改配置保存:PUT 按不透明 key 发送,成功后当前视图自动重载
    el('ruMergeInput').value = '新组 = Bob，其他（站外估算）, <Alice>';
    ui.saveRelayUserMerges();
    await turn(); await turn();
    assert.deepEqual(puts, [{ url: '/api/relay/subscriptions/user-merges/r',
        body: { userMerges: [{ users: ['Bob', '其他（站外估算）', '<Alice>'], showname: '新组' }] } }]);
    assert.equal(calls.length, 2, 'saving reloads the report with the new merges');
    calls[1].respond(merged);
    await turn();
    // 隐私模式保留合计，成员、组名和编辑器均不可见。
    click({ merges: '' });
    ui._privacyMode = true;
    ui.syncRelaySubscriptionDetail();
    await turn();
    assert.doesNotMatch(result(), /合并组|新组|Bob|Alice|合并自|其他（站外估算）/);
    assert.match(result(), /用户1/);
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, row => row.value), [2.6, 0.6]);
    assert.equal(el('ruMergeInput').value, '');
    assert.ok(!el('ruMergeOverlay').classList.contains('active'));
    ui._privacyMode = false;
    ui.syncRelaySubscriptionDetail();
    assert.match(result(), /合并组/);
    click({ split: '' });
    assert.match(result(), /Bob/);
    click({ reload: '' });
    calls[2].respond({ ...data, userMerges: [] });
    await turn();
    assert.equal(el('[data-split]').hidden, true);
    click({ reload: '' });
    calls[3].respond(merged);
    await turn();
    assert.equal(el('[data-split]').textContent, '拆开');
    assert.match(result(), /合并组/);
});

test('logout clears the editor and ignores a pending admin report and save after reopening as guest', async () => {
    const { ui, calls, el, click, result } = setup();
    ui.isAdmin = () => true;
    ui.FEATURES = { relayEnabled: false, relaySubscriptionUsageEnabled: false, relaySubscriptionTelemetryEnabled: false };
    ui.API_PREFIX = '';
    ui.authHeaders = () => ({});
    let respondSave, logouts = 0;
    ui.logoutAdmin = () => logouts++;
    ui.fetch = () => new Promise(resolve => { respondSave = resolve; });
    const merged = { ...data, userMerges: [{ users: ['Bob', '<Alice>'], showname: '合并组' }] };
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond(merged);
    await turn();
    click({ split: '' });
    click({ merges: '' });
    assert.match(el('ruMergeInput').value, /Bob/);
    ui.saveRelayUserMerges();
    click({ reload: '' });
    ui.isAdmin = () => false;
    ui.captureAdminSession = () => 2;
    ui.isCurrentAdminSession = session => session === 2;
    ui.closeModal('modalOverlay');
    assert.equal(el('ruMergeInput').value, '');
    assert.ok(!el('ruMergeOverlay').classList.contains('active'));
    assert.ok(!ui._ruMergeConfigs?.r);
    ui.openRelaySubscriptionDetail('r');
    calls[2].respond({ ...data, users: [{ ...data.users[0], name: '合并组' }], other: null });
    await turn();
    calls[1].respond(merged);
    respondSave({ status: 401 });
    await turn();
    assert.equal(logouts, 0);
    assert.match(result(), /合并组/);
    assert.doesNotMatch(result(), /Bob|Alice|合并自/);
});
