'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-staff-'));
Object.assign(process.env, {
    ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
    USAGE_CACHE_FILE: path.join(dir, 'usage.json'),
    SCHEDULER_STATE_FILE: path.join(dir, 'scheduler-state.json'),
    ADMIN_PASSWORD: 'test',
    SUB2API_BASE_URL: 'http://127.0.0.1:9999',
    SCHEDULER_SYNC_TOKEN: 'sync',
    AFFINITY_COMPANY_IP_PREFIXES: '10.',
    AFFINITY_MAX_COHORT: '5',
    AFFINITY_FALLBACKS: '2'
});
const now = Date.now();
const accounts = ['a', 'b', 'c', 'd'].map(name => ({ name }));
const user = (id, daily, today = 0, requests = 70) => ({
    user_id: id,
    username: 'staff' + id,
    tokens: daily * 7,
    today_tokens: today,
    requests,
    today_requests: 0,
    first_seen: new Date(now - 7 * 86400000).toISOString(),
    last_seen: new Date(now).toISOString()
});
const site = (ip, ...users) => ({
    ip,
    users,
    requests: users.reduce((n, u) => n + u.requests, 0),
    total_tokens: users.reduce((n, u) => n + u.tokens, 0),
    today_tokens: users.reduce((n, u) => n + u.today_tokens, 0),
    first_seen: users[0].first_seen
});
const snapshot = {
    employee_usage: true,
    ips: [
        site('10.0.0.1', user(1, 400000), user(2, 200000), user(3, 120000), user(4, 100000)),
        site('10.0.0.2', user(1, 100000, 111)),
        site('192.0.2.1', user(1, 900000, 999))
    ]
};
let data = snapshot;
let sent, url;
require('../src/lib/http').httpGetJSON = async u => {
    url = u;
    return { code: 0, data };
};
global.fetch = async (u, init) => {
    if (init.body) sent = JSON.parse(init.body).bindings;
    return { ok: true, json: async () => ({ code: 0, data: { todayPriority: null } }) };
};
let telemetry = true;
const scheduler = require('../src/scheduler/service');
scheduler.aggregate = () =>
    telemetry
        ? Object.fromEntries(accounts.map((a, i) => [a.name, { channels: [{ id: i + 1, enabled: true, capacity: 3 }] }]))
        : {};
const { computeAssignment, recompute, setPin, liveOverview, collectWaterlines } = require('../src/api/affinity');
const planOf = params => computeAssignment({ now, snapshot, accounts, ...params });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('同一出口拆员工，跨出口合并同一员工，网段外用量不混入', () => {
    const plan = planOf();
    assert.equal(plan.summary.bound, 4);
    assert.equal(new Set(plan.details.map(d => d.account)).size, 4);
    const v = plan.details.find(d => d.key === 'user:1');
    assert.equal(v.dailyTokens, 500000);
    assert.equal(v.todayTokens, 111);
    assert.deepEqual(v.ips, ['10.0.0.1', '10.0.0.2']);
    assert.ok(!plan.bindings['10.0.0.1']);
});

test('员工今日突增及高频小请求参与主位排序，备选分散，不按 IP 汇总', () => {
    const users = Array.from({ length: 16 }, (_, i) => user(i + 1, 90000 - i * 2000));
    users[14] = user(15, 80000, 480000);
    users[15] = user(16, 50000, 0, 40000);
    const plan = planOf({ snapshot: { employee_usage: true, ips: [site('10.0.0.1', ...users)] } });
    for (const id of [15, 16]) assert.equal(plan.details.find(v => v.key === 'user:' + id).role, 'high');
    assert.equal(plan.summary.bound, 16);
    assert.ok(new Set(plan.details.map(v => v.fallbacks[0])).size >= 3);
    for (const list of Object.values(plan.bindings)) assert.equal(new Set(list).size, 3);
});

test('并发、5h、周工作水位和套餐系数决定自动名额，旧绑定和当日锁不能突破', () => {
    const users = Array.from({ length: 15 }, (_, i) => user(i + 1, 300000 - i * 18000));
    const waterlines = new Map([
        ['a', { concurrency: 1, weeklyUsed: 45, aheadPct: 13, shortUsed: 92 }],
        ['b', { concurrency: 2, weeklyUsed: 30, aheadPct: -8, quotaScale: 2 }],
        ['c', { concurrency: 2, weeklyUsed: 30, aheadPct: -8 }],
        ['d', { concurrency: 0, weeklyUsed: 20, aheadPct: -10 }]
    ]);
    const previousBindings = Object.fromEntries(users.map(u => ['user:' + u.user_id, ['a']]));
    const plan = planOf({
        snapshot: { employee_usage: true, ips: [site('10.0.0.1', ...users)] },
        waterlines,
        previousBindings,
        keepLists: { 'user:14': ['a'], 'user:15': ['a'], 'user:2': ['d'] }
    });
    assert.equal(plan.bindings['user:1'][0], 'b');
    assert.ok(plan.details.filter(d => d.account === 'a').length <= 2);
    assert.ok(Object.values(plan.bindings).every(list => !list.includes('d')));
    for (const { name } of accounts) {
        const members = plan.details.filter(d => d.account === name);
        assert.ok(members.length <= 5);
        assert.ok(members.filter(d => d.highUsage).length <= 1);
    }
});

test('员工手动固定、跨 IP 限定下发及实时预览不串人，保留旧 IP 固定', async () => {
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts }));
    await recompute();
    assert.match(url, /by_user=1/);
    assert.match(url, /account_ids=1,2,3,4/);
    assert.deepEqual(sent['user:1@10.0.0.1'], sent['user:1@10.0.0.2']);
    assert.ok(sent['user:1@10.0.0.1']);
    assert.ok(!sent['user:1'] && !sent['user:1@192.0.2.1']);
    await setPin('user:1', 'd');
    assert.equal(sent['user:1@10.0.0.1'][0], 'd');
    data = structuredClone(snapshot);
    data.ips[0].users[1].today_tokens = 77;
    const view = await liveOverview();
    assert.equal(view.current.details.find(d => d.key === 'user:2').todayTokens, 77);
    assert.equal(view.current.details.find(d => d.key === 'user:1').todayTokens, 111);
    await assert.rejects(() => setPin('10.0.0.1', 'b', true), /选择具体员工/);
    assert.equal((await liveOverview()).pins['user:1'], 'd');
    await setPin('user:1', null);
    const plan = planOf({ pins: { '10.0.0.1': 'c' } });
    assert.deepEqual(
        plan.details.filter(d => d.ip === '10.0.0.1').map(d => d.role),
        ['pinned']
    );
    await assert.rejects(
        () => setPin('user:0', 'a'),
        e => e.statusCode === 400
    );
});

test('采集画像优先使用监控工作水位，保留并发、5h 和套餐系数', async () => {
    fs.writeFileSync(
        process.env.SCHEDULER_STATE_FILE,
        JSON.stringify({
            config: { enabled: true, accounts: [{ name: 'a', quotaScale: 2 }] },
            plan: {
                rows: [
                    {
                        name: 'a',
                        weeklyUsed: 36,
                        shortUsed: 55,
                        concurrency: 3,
                        weeklyPace: { aheadPct: 18, workAheadPct: -10 }
                    }
                ]
            }
        })
    );
    const wl = (await collectWaterlines([accounts[0]])).get('a');
    assert.equal(wl.aheadPct, -10);
    assert.equal(wl.concurrency, 3);
    assert.equal(wl.shortUsed, 55);
    assert.equal(wl.quotaScale, 2);
});

test('失效 IP 固定被清理后不再合并同出口员工', () => {
    const plan = planOf({ pins: { '10.0.0.1': 'removed', 'user:2': 'd' } });
    assert.equal(plan.droppedPins.length, 1);
    assert.equal(plan.details.length, 4);
    assert.equal(plan.bindings['user:2'][0], 'd');
    assert.ok(!plan.bindings['10.0.0.1']);
});

test('没有渠道范围或快照降级时保留原有员工分组', async () => {
    const previous = sent;
    telemetry = false;
    await assert.rejects(() => recompute(), /渠道 ID/);
    telemetry = true;
    data = { ...snapshot, employee_usage: false };
    await assert.rejects(() => recompute(), /缺少员工用量/);
    assert.equal(sent, previous);
    data = snapshot;
});

test('巡检及时修复今日新增主用户冲突，保留员工固定并过滤暂停账号', async () => {
    fs.rmSync(process.env.SCHEDULER_STATE_FILE, { force: true });
    data = {
        employee_usage: true,
        ips: [site('10.0.0.1', ...Array.from({ length: 12 }, (_, i) => user(i + 1, 400000 - 15000 * i)))]
    };
    const { plan } = await recompute({ force: true });
    const low = plan.details.find(d => !d.highUsage);
    const high = plan.details.find(d => d.highUsage && d.account === low.account);
    const lowId = Number(low.key.slice(5));
    await setPin(high.key, high.account);
    data.ips[0].users[lowId - 1].today_tokens = 10000000;
    data.ips[0].users[Number(high.key.slice(5)) - 1].today_tokens = 10000000;
    const affinity = require('../src/api/affinity');
    const checked = await affinity.switchCheck();
    assert.equal(checked.changed, true);
    const current = affinity.overview().current;
    assert.equal(current.bindings[high.key][0], high.account);
    assert.notEqual(current.bindings[low.key][0], high.account);
    const paused = accounts.find(a => a.name !== high.account).name;
    fs.writeFileSync(
        process.env.SCHEDULER_STATE_FILE,
        JSON.stringify({ plan: { rows: [{ name: paused, quotaPaced: true }] } })
    );
    await affinity.switchCheck();
    assert.ok(Object.values(sent).every(list => !list.includes(paused)));
});

test('同出口主用户员工路由没有网段限制时只下发一次', () => {
    const { relayBindings } = require('../src/api/affinity-balance');
    const plan = planOf();
    const wire = relayBindings({ ...plan, companyPrefixes: [] });
    assert.deepEqual(Object.keys(wire).sort(), ['user:1', 'user:2', 'user:3', 'user:4']);
});

test('共享出口 33 人与 13 人不会挤在两组，调度稳定且首选和备选都能分散', () => {
    const roster = Array.from({ length: 55 }, (_, i) => user(i + 1, 3000000 - i * 50000, 800000 - i * 14000, 3000 - i * 50));
    const sites = [
        site('10.0.0.1', ...roster.slice(0, 33)),
        site('10.0.0.2', ...roster.slice(33, 46)),
        ...roster.slice(46).map((u, i) => site('10.0.1.' + (i + 1), u))
    ];
    const pool = Array.from({ length: 14 }, (_, i) => ({ name: 'acc' + i }));
    const waterlines = new Map(
        pool.map((a, i) => [
            a.name,
            { weeklyUsed: 40, shortUsed: 20, concurrency: i >= 12 ? 3 : 2, aheadPct: i >= 12 ? 12 : -5 }
        ])
    );
    const params = { accounts: pool, waterlines, snapshot: { employee_usage: true, ips: sites } };
    const plan = planOf(params);
    assert.equal(plan.summary.bound, 55);
    assert.equal(plan.summary.high, 14);
    for (const t of plan.targets) {
        const group = plan.details.filter(d => d.account === t.name);
        assert.equal(group.filter(d => d.highUsage).length, 1);
        assert.ok(group.length <= t.cohortLimit);
        assert.ok(group.reduce((sum, d) => sum + d.demand, 0) < 0.13);
    }
    assert.ok(new Set(plan.details.map(d => d.fallbacks[0])).size >= 10);
    assert.deepEqual(planOf({ ...params, previousBindings: plan.bindings }).bindings, plan.bindings);
});
