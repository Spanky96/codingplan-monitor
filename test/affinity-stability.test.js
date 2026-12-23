'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-stable-'));
Object.assign(process.env, {
    ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
    SCHEDULER_STATE_FILE: path.join(dir, 'scheduler.json'),
    USAGE_CACHE_FILE: path.join(dir, 'usage.json'),
    SUB2API_BASE_URL: 'http://127.0.0.1:9999', SCHEDULER_SYNC_TOKEN: 'test',
    AFFINITY_MAX_COHORT: '5', AFFINITY_FALLBACKS: '2', AFFINITY_MAX_AUTO_MOVES: '3',
    AFFINITY_MIN_VISITS: '5', AFFINITY_COMPANY_IP_PREFIXES: ''
});
const names = Array.from('abcdefgh');
const accounts = names.map(name => ({ name }));
const stateFile = path.join(dir, 'affinity-state.json');
let snapshot, calls, failed;
const original = global.fetch;
global.fetch = async (_, init) => {
    calls.push(JSON.parse(init.body).bindings);
    return { ok: !failed, json: async () => ({ code: 0 }) };
};
require('../src/lib/http').httpGetJSON = async () => ({ code: 0, data: snapshot });
require('../src/scheduler/service').aggregate = () => Object.fromEntries(names.map((name, i) =>
    [name, { channels: [{ id: i + 1, enabled: true, capacity: 2 }] }]));
const affinity = require('../src/api/affinity');
function water(override = {}) {
    const rows = names.map(name => ({ name, weeklyUsed: 42, shortUsed: 15,
        weeklyPace: { workAheadPct: 0 }, ...override[name] }));
    fs.writeFileSync(process.env.SCHEDULER_STATE_FILE, JSON.stringify({ plan: { rows } }));
}
test.beforeEach(() => {
    fs.rmSync(stateFile, { force: true });
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts }));
    water();
    calls = [];
    failed = false;
    const time = new Date(Date.now() - 5 * 86400000).toISOString();
    snapshot = { employee_usage: true, ips: [{ ip: '10.0.0.1', users: Array.from({ length: 24 }, (_, i) => ({
        user_id: i + 1, tokens: (30 - i) * 100000, requests: 500, first_seen: time, last_seen: time
    })) }] };
});
test.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    global.fetch = original;
});
const moves = (a, b) => Object.keys(a).filter(k => a[k][0] !== b[k]?.[0]);

test('短时并发和名额变化保留已有成员与有效备选，不把整组打散', async () => {
    const { plan } = await affinity.recompute();
    const full = plan.targets.find(t => plan.details.filter(d => d.account === t.name).length >= 3);
    water({ [full.name]: { shortUsed: 92 } });
    const result = await affinity.switchCheck();
    assert.equal(result.changed, false);
    const refreshed = await affinity.recompute();
    assert.deepEqual(refreshed.plan.bindings, plan.bindings);
    assert.equal(calls.length, 1);
});

test('巡检修正、周期重排和水位切换共用员工限次，失败的推送不占次数', async () => {
    const { plan } = await affinity.recompute();
    const member = plan.details.find(d => !d.highUsage);
    const old = member.account;
    const people = snapshot.ips[0].users;
    people[Number(member.key.slice(5)) - 1].today_tokens = 50000000;
    const before = fs.readFileSync(stateFile, 'utf8');
    failed = true;
    await assert.rejects(affinity.switchCheck(), /推送失败/);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
    failed = false;
    await affinity.switchCheck();
    const view = affinity.overview();
    const changed = moves(plan.bindings, view.current.bindings);
    assert.ok(changed.length > 0 && changed.length <= 3);
    const key = changed[0], now = view.current.bindings[key][0];
    assert.equal(view.switches[key].from, old);
    assert.equal(view.switches[key].to, now);
    assert.ok(view.current.details.find(d => d.key === key).switchedToday);
    assert.equal(view.config.maxAutoMoves, 3);
    water({ [now]: { shortUsed: 95, weeklyPace: { workAheadPct: 30 } } });
    await affinity.recompute();
    await affinity.switchCheck();
    assert.equal(affinity.overview().current.bindings[key][0], now);
});

test('多组同时出现冲突，自动调整总数受限，冻结失效优先退出', async () => {
    const { plan } = await affinity.recompute();
    const people = snapshot.ips[0].users;
    const chosen = new Set();
    for (const d of plan.details) {
        if (d.highUsage || chosen.has(d.account)) continue;
        if (chosen.size === 4) break;
        chosen.add(d.account);
        people[Number(d.key.slice(5)) - 1].today_tokens = 50000000;
    }
    const next = (await affinity.recompute()).plan;
    const changed = moves(plan.bindings, next.bindings);
    assert.equal(changed.length, 3);
    const key = changed[0], locked = next.bindings[key][0];
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: accounts.filter(a => a.name !== locked) }));
    const protectedPlan = (await affinity.recompute()).plan;
    assert.ok(!Object.values(protectedPlan.bindings).flat().includes(locked));
    assert.equal(protectedPlan.bindings[key], undefined);
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts }));
    assert.equal((await affinity.recompute()).plan.bindings[key], undefined, '不能通过共享池绕过当天限次');
});

test('水位切换限制整轮总数，对调两个人必须同时有名额', () => {
    const waterlines = new Map(names.map((k, i) => [k, { aheadPct: i < 4 ? 18 : -5 }]));
    const bindings = { a: ['a','e'], b: ['b','f'], c: ['c','g'], d: ['d','h'] };
    assert.equal(affinity.computeSwitches({ bindings, waterlines }).changes.length, 3);
    const details = [{ key: 'a', highUsage: true, demand: 9 }, { key: 'b', highUsage: true, demand: 1 }];
    assert.equal(affinity.computeSwitches({ bindings: { a: ['a','e'], b: ['e','a'] },
        waterlines, details, maxMoves: 1 }).changes.length, 0);
});
