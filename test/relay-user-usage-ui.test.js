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
        { name: '<Alice>', cost: 3, charged: 0.6, tokens: 100, images: 5, imageRequests: 2, requests: 7 },
        { name: 'Bob', cost: 1, charged: 1, tokens: 400, images: 4, imageRequests: 3, requests: 9 }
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
                querySelector: el, setAttribute() {}, focus() {},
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
        el('relayUserUsage').click({ target: { closest: () => ({ dataset, getAttribute: () => null }) } });
    }
    return { ui, calls, el, charts, click, result: () => el('.ru-result').innerHTML };
}

test('the reset-period share uses actual charges plus outside equivalents and prorates the official reading', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    assert.equal(calls[0].path, '/r/user-usage');
    calls[0].respond(data);
    await turn();
    assert.match(el('.ru-info').textContent, /站内 2 人 · 16 次请求 · 截至 2026\/12\/18 13:30/);
    assert.doesNotMatch(el('.rc-seg').innerHTML, /five_hour/);
    assert.match(el('select').innerHTML, /进行中.*已截止/);
    assert.match(result(), /本期已用额度.*3%.*100%.*≈\$3\.20.*站内实扣 \$1\.60/s);
    assert.match(result(), /占整期额度.*已用中占比.*其他（站外估算）.*≈1\.50%.*折合 \$1\.60.*50\.0%.*Bob.*≈0\.94%.*31\.3%.*&lt;Alice&gt;.*≈0\.56%.*18\.8%/s);
    assert.doesNotMatch(result(), /<Alice>|标价|\$8\.00|约占本期额度 5%/);
    const chart = charts[0].config;
    assert.equal(chart.series[0].type, 'pie');
    assert.equal(chart.title.text, '3%');
    assert.equal(chart.title.subtext, '本期已用额度');
    assert.equal(chart.series[0].data[0].name, '其他（站外估算）');
    assert.equal(chart.series[0].data[0].value, 1.6);
    assert.match(chart.tooltip.formatter({ dataIndex: 0 }), /其他（站外估算）.*站外折算 ≈\$1\.60.*已用中占比 50\.0%.*占整期额度 ≈1\.50%/);
    assert.match(chart.tooltip.formatter({ dataIndex: 2 }), /&lt;Alice&gt;.*实际扣费 \$0\.60.*18\.8%/);
    click({ chart: 'bar' });
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, d => d.value), [1.6, 1, 0.6]);
    click({ metric: 'tokens' });
    assert.equal(charts.at(-1).config.series[0].type, 'bar');
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, d => d.value), [400, 100]);
    assert.match(result(), /Bob.*≈0\.94%.*400.*80\.0%.*&lt;Alice&gt;.*≈0\.56%.*100.*20\.0%/s);
    click({ metric: 'charged' });
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, d => d.value), [1.6, 1, 0.6]);
    click({ metric: 'imageRequests' });
    assert.match(result(), /Bob.*3 次 \/ 4 张.*60\.0%.*&lt;Alice&gt;.*2 次 \/ 5 张.*40\.0%/s);
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, d => d.value), [3, 2]);
    assert.match(result(), /<tr class="ru-estimate">.*折合 \$1\.60.*生图"[^>]*>—<.*生图占比">—</s);
    assert.equal(calls.length, 1);
});

test('history survives dashboard refresh and rapid period changes ignore older replies', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond(data);
    await turn();
    click({ metric: 'tokens' });
    click({ chart: 'bar' });
    click({ cycle: 'month' });
    click({ cycle: 'seven_day' });
    assert.equal(calls[1].path, '/r/user-usage?cycle=month');
    calls[2].respond(data);
    await turn();
    calls[1].respond({ ...data, users: [] });
    await turn();
    assert.match(result(), /Token分布/);
    const select = el('select');
    select.value = '1';
    select.selectedOptions = [{ dataset: { closed: '1' } }];
    select.change();
    assert.equal(calls[3].path, '/r/user-usage?cycle=seven_day&period=1');
    const historical = { ...data, period: periods[1], partial: true };
    calls[3].respond(historical);
    await turn();
    assert.match(result(), /历史重置时间为推算值，本期记录可能不完整/);
    ui.syncRelaySubscriptionDetail();
    assert.equal(calls.length, 4, 'telemetry alone never reloads the report');
    ui.relayUsageRequest++;
    ui.syncRelaySubscriptionDetail();
    assert.equal(calls[4].path, calls[3].path);
    calls[4].respond(historical);
    await turn();
    assert.match(result(), /Token分布/);
    assert.equal(charts.at(-1).config.series[0].type, 'bar');
    assert.ok(charts.slice(0, -1).every(chart => chart.closed));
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
    assert.match(result(), /用户2.*用户1/);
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

test('a subscription-month estimate supports optional Tokens, a null quota and a safely escaped basis', async () => {
    const { ui, calls, charts, el, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    const month = { id: '30', start: '2026-12-18T05:30:00Z', end: '2027-01-18T05:30:00Z', closed: false };
    calls[0].respond({ ...data, period: month, periods: [month], cycle: 'month', quotaUsed: null, monthlyFee: 200,
        other: { charged: 2.4, tokens: 1500, percent: null, note: '<b>按模型历史用量推算</b>' } });
    await turn();
    assert.match(el('select').innerHTML, /2026\/12\/18 13:30 – 2027\/01\/18 13:30/);
    assert.match(result(), /订阅月费.*\$200\.00.*按当前占比试算.*≈\$4\.00.*站内实扣 \$1\.60.*≈2,000.*站内 500/s);
    assert.match(result(), /月费试算.*其他（站外估算）.*≈\$120\.00.*折合 \$2\.40.*60\.0%.*Bob.*≈\$50\.00.*&lt;Alice&gt;.*≈\$30\.00/s);
    assert.match(result(), /本期进行中.*不代表实际扣费.*&lt;b&gt;按模型历史用量推算&lt;\/b&gt;/s);
    assert.doesNotMatch(result(), /<b>按模型|NaN|null|单周额度|本期额度|标价/);
    assert.equal(charts[0].config.title.text, '$200.00');
    assert.equal(charts[0].config.title.subtext, '整月月费');
    click({ metric: 'tokens' });
    assert.equal(charts.at(-1).config.title.subtext, '站外约占 75.0%');
    assert.match(result(), /<tr class="ru-estimate">.*≈1,500.*75\.0%.*Bob.*20\.0%.*&lt;Alice&gt;.*5\.0%/s);
    assert.deepEqual(Array.from(charts.at(-1).config.series[0].data, d => d.value), [1500, 400, 100]);
    click({ metric: 'charged' });
    assert.equal(charts.at(-1).config.title.text, '$200.00');
    assert.match(charts.at(-1).config.tooltip.formatter({ dataIndex: 0 }), /扣费占比 60\.0%.*月费试算 ≈\$120\.00/);
});

test('an outside-only estimate still draws a pie and does not invent an extra station user', async () => {
    const { ui, calls, charts, click, result, el } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, users: [], other: { charged: 120, percent: null } });
    await turn();
    assert.match(el('.ru-info').textContent, /站内 0 人 · 0 次请求/);
    assert.equal(charts[0].config.title.subtext, '本期已用额度');
    assert.match(result(), /≈\$120\.00.*站内实扣 \$0\.00.*其他（站外估算）.*≈3\.00%.*100\.0%/s);
    click({ metric: 'tokens' });
    assert.equal(charts.length, 1);
    assert.ok(charts[0].closed);
    assert.doesNotMatch(result(), /NaN|Infinity/);
});

test('zero metrics and empty periods never imply a measured zero for outside usage', async () => {
    const { ui, calls, charts, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, users: [{ ...data.users[0], imageRequests: 0, images: 0 }], other: null });
    await turn();
    click({ metric: 'imageRequests' });
    assert.match(result(), /0 次 \/ 0 张.*—.*暂无站外扣费估算/);
    assert.doesNotMatch(result(), /NaN|Infinity/);
    assert.ok(charts.every(chart => chart.closed));
    click({ cycle: 'month' });
    calls[1].respond({ ...data, cycle: 'month', users: [], other: { cost: null, percent: 135 } });
    await turn();
    assert.match(result(), /本期暂无站内用量.*暂无站外扣费估算/);
    assert.doesNotMatch(result(), /\$0/);
});

test('zero quota is shown as an observed zero, missing history and unspecified fees have no allocations', async () => {
    const { ui, calls, charts, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, quotaUsed: 0, other: null });
    await turn();
    assert.match(result(), /本期已用额度.*0%.*实际扣费.*占整期额度.*0\.00%.*62\.5%/s);
    assert.doesNotMatch(result(), /已用中占比|NaN|Infinity/);
    assert.equal(charts[0].config.title.text, '$1.60');
    click({ reload: '' });
    calls[1].respond({ ...data, quotaUsed: null, period: periods[1], other: null });
    await turn();
    assert.match(result(), /扣费占比.*缺少本期官方额度读数/s);
    assert.doesNotMatch(result(), /本期已用额度|占整期额度|月费/);
    click({ cycle: 'month' });
    calls[2].respond({ ...data, cycle: 'month', quotaUsed: null, monthlyFee: null });
    await turn();
    assert.doesNotMatch(result(), /本期已用额度|占整期额度|月费|\$200/);
    click({ reload: '' });
    calls[3].respond({ ...data, cycle: 'month', period: periods[1], monthlyFee: 200, quotaUsed: null });
    await turn();
    assert.match(result(), /月费分摊.*≈\$100\.00/s);
    assert.doesNotMatch(result(), /试算|本期进行中/);
});

test('no charged usage leaves the official reading unallocated, even when an unpriced outside Token estimate exists', async () => {
    const { ui, calls, charts, click, result } = setup();
    ui.openRelaySubscriptionDetail('r');
    calls[0].respond({ ...data, users: [{ ...data.users[0], charged: 0 }],
        other: { cost: 80, charged: null, tokens: 100 } });
    await turn();
    assert.equal(charts.length, 0);
    assert.match(result(), /占整期额度">—.*暂无可用于分摊的扣费金额/s);
    assert.doesNotMatch(result(), /≈3\.00%|标价|\$80|NaN|Infinity/);
    click({ metric: 'tokens' });
    assert.equal(charts.at(-1).config.title.subtext, '站外约占 50.0%');
});
