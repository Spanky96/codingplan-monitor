'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-admin-'));
const stateFile = path.join(dir, 'affinity-state.json');
Object.assign(process.env, {
    ACCOUNTS_FILE: path.join(dir, 'accounts.json'), ADMIN_PASSWORD: 'test-pin',
    SUB2API_BASE_URL: 'http://127.0.0.1:9999', SCHEDULER_SYNC_TOKEN: 'sync',
    AFFINITY_COMPANY_IP_PREFIXES: '10.', AFFINITY_MAX_COHORT: '3', AFFINITY_FALLBACKS: '0',
    AFFINITY_HIGH_DAILY_TOKENS: '20000', AFFINITY_MIN_VISITS: '5', AFFINITY_WINDOW_DAYS: '7'
});
const localFetch = global.fetch;
let ips, pushes, fail;
require('../src/lib/http').httpGetJSON = async () => ({ code: 0, data: { ips } });
global.fetch = async (_, init) => {
    pushes.push(JSON.parse(init.body).bindings);
    return { ok: !fail, status: fail ? 503 : 200, json: async () => ({ code: 0 }) };
};
const affinity = require('../src/api/affinity');
const app = express();
require('../src/api/routes/affinity')(app);
let server;
test.before(() => new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); }));
test.after(() => {
    server.close();
    global.fetch = localFetch;
    fs.rmSync(dir, { recursive: true, force: true });
});
const pin = (ip, account, confirmRisk) => localFetch('http://127.0.0.1:' + server.address().port + '/api/affinity/pin', {
    method: 'POST', headers: { 'X-Auth-Password': 'test-pin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ip, account, confirmRisk })
});
const A = 'glm-A', B = 'glm-B', C = 'glm-C';
const accounts = names => fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: names.map(name =>
    typeof name === 'string' ? { name } : name) }));
const guest = n => ({
    ip: '10.0.0.' + n, requests: 40, first_seen: new Date(Date.now() - 7 * 86400000).toISOString(),
    total_tokens: (10 - n) * 700000, today_tokens: n
});
test.beforeEach(() => {
    fs.rmSync(stateFile, { force: true });
    accounts([A, B]);
    // 所有 IP 均超过日均用量地板，只有前两名占主位。
    ips = [1, 2, 3, 4, 5, 6, 7].map(guest);
    pushes = [];
    fail = false;
});

test('overview includes empty valid targets and distinguishes pool overflow from ineligible visitors', async () => {
    accounts([A, B, A, ' ' + C + ' ', { name: C, risk: { level: 3, checkedAt: Date.now() } },
        { name: 'team', teamEdition: true }, { name: 'other', platform: 'qwen' },
        { name: 'frozen', risk: { level: 4 } }, 'frozen']);
    assert.deepEqual(affinity.overview().targets, [
        { name: A, tier: 'clean', quotaPaced: false }, { name: B, tier: 'clean', quotaPaced: false },
        { name: C, tier: 'calm', quotaPaced: false }
    ]);
    accounts([A, B]);
    ips.push({ ...guest(8), requests: 1 }, { ...guest(9), ip: '10.bad.ip' });
    await affinity.recompute();
    const view = affinity.overview();
    assert.ok(view.lastPushedAt > 0);
    assert.deepEqual(view.current.unassigned.map(d => d.eligible), [true, false, false]);
    assert.deepEqual(view.current.details.filter(d => d.highUsage).map(d => d.ip), ['10.0.0.1', '10.0.0.2'],
        '两个开放账号,前两大用量各占一位主位');
    assert.equal((await pin('10.0.0.7', A)).status, 200);
    assert.equal(affinity.overview().pins['10.0.0.7'], A);
});

test('admin overview upgrades older plans in memory without exposing them to guests or changing disk state', async () => {
    const legacy = JSON.stringify({ current: {
        details: [{ ip: '10.0.0.1', account: A, role: 'pinned', dailyTokens: 25000 }],
        unassigned: [{ ip: '10.0.0.2', reason: '编组已满,走共享池', dailyTokens: 15000 },
            { ip: '10.0.0.3', reason: '访问次数过少,走共享池', dailyTokens: 90000 }]
    } });
    fs.writeFileSync(stateFile, legacy);
    const url = 'http://127.0.0.1:' + server.address().port + '/api/affinity';
    assert.equal((await localFetch(url)).status, 401);
    const response = await localFetch(url, { headers: { 'X-Auth-Password': 'test-pin' } });
    assert.match(response.headers.get('cache-control'), /no-store/);
    const view = await response.json();
    assert.equal(view.current.details[0].highUsage, true);
    assert.deepEqual(view.current.unassigned.map(v => v.eligible), [true, false]);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), legacy);
    assert.equal(pushes.length, 0);
});

test('pinning in place or releasing keeps neighbours; moving to a full group displaces only one automatic visitor', async () => {
    const { plan } = await affinity.recompute();
    const source = plan.details.find(d => d.account === B && d.role === 'low').ip;
    const fixed = await affinity.setPin(source, B);
    assert.deepEqual(fixed.plan.bindings, plan.bindings);
    const free = await affinity.setPin(source, null);
    assert.deepEqual(free.plan.bindings, plan.bindings);
    assert.equal(free.plan.details.find(d => d.ip === source).role, 'low');
    const moved = await affinity.setPin(source, A);
    assert.equal(moved.plan.details.filter(d => d.account === A).length, 3);
    assert.equal(moved.plan.bindings[source][0], A);
    assert.equal(plan.details.filter(d => moved.plan.bindings[d.ip]?.[0] !== d.account).length, 2);
    assert.deepEqual(pushes.at(-1), moved.plan.bindings);
});

test('a move across tiers keeps most groups unchanged', async () => {
    accounts([A, { name: B, risk: { level: 9, checkedAt: Date.now() } },
        { name: C, risk: { level: 3, checkedAt: Date.now() } }]);
    ips.push(guest(8), guest(9));
    const before = await affinity.recompute();
    // 主位名额覆盖冷静账号后,跨档固定高用量访客需显式确认风险。
    const moved = await affinity.setPin('10.0.0.2', C, true);
    const changes = before.plan.details.filter(d => moved.plan.bindings[d.ip]?.[0] !== d.account);
    // 固定占满一组后,满组的让位按全局最轻负载顺延,只波及受影响的低位访客。
    assert.ok(changes.length <= 3, `跨档固定只引起小范围让位,实际 ${changes.length} 处`);
    assert.ok(changes.some(d => d.ip === '10.0.0.2'));
    assert.deepEqual(moved.plan.bindings['10.0.0.2'], [C]);
});

test('manual moves enforce activity, target, risk, primary and pinned capacity checks before pushing', async () => {
    accounts([A, B, { name: C, risk: { level: 9, checkedAt: Date.now() } }, { name: 'frozen', risk: { level: 5 } }]);
    ips.push({ ...guest(8), requests: 1 });
    for (const [ip, target, status] of [
        ['__proto__', A, 400], ['10.0.0.1', '', 400], ['10.0.0.1', 'frozen', 409],
        ['10.0.0.2', 'missing', 409], ['10.0.0.8', A, 409], ['10.0.0.1', C, 409]
    ]) assert.equal((await pin(ip, target)).status, status);
    assert.equal(pushes.length, 0);
    await affinity.setPin('10.0.0.2', A);
    assert.deepEqual(affinity.overview().current.bindings['10.0.0.1'], [B]);
    assert.equal((await pin('10.0.0.1', A)).status, 409);
    await affinity.setPin('10.0.0.3', B);
    await affinity.setPin('10.0.0.4', A);
    await affinity.setPin('10.0.0.5', A);
    const before = affinity.overview().pins;
    assert.equal((await pin('10.0.0.3', A)).status, 409);
    assert.deepEqual(affinity.overview().pins, before);
    assert.equal(pushes.length, 4);
});

test('admins can confirm high usage on a calm or watch account and keep the pin across rebalancing', async () => {
    const target = 'glm12-包子强';
    accounts([A, B, { name: target, risk: { level: 3, checkedAt: Date.now() } },
        { name: C, risk: { level: 9, checkedAt: Date.now() } }]);
    const first = ips[0].ip;
    for (const flag of [undefined, false, 'true', 1]) {
        const response = await pin(first, target, flag);
        assert.equal(response.status, 409);
        const body = await response.json();
        assert.equal(body.requiresRiskConfirmation, true);
        assert.match(body.error, /冷静/);
    }
    assert.equal(pushes.length, 0);
    assert.equal((await pin(first, target, true)).status, 200);
    assert.deepEqual(pushes.at(-1)[first], [target]);
    const { plan } = await affinity.recompute();
    assert.deepEqual(plan.bindings[first], [target]);
    assert.equal(plan.details.find(d => d.ip === first).role, 'pinned');
    assert.equal((await pin(first, C)).status, 409);
    assert.equal((await pin(first, C, true)).status, 200);
    assert.deepEqual(affinity.overview().pins, { [first]: C });
    assert.equal((await pin(first, null)).status, 200);
    assert.deepEqual(affinity.overview().pins, {});
    // 解除固定后保留原组直到下一次全面重排(界面同口径),回到任一开放账号即正常。
    assert.ok([A, B, C, target].includes(pushes.at(-1)[first][0]));
    const rebalanced = await affinity.recompute({ force: true });
    assert.ok([A, B].includes(rebalanced.plan.bindings[first][0]), '全面重排后高用量主用户回到干净账号');
});

test('confirmed high users may share a group with other pins, replacing automatic visitors only', async () => {
    const [first, second, third] = ips.map(v => v.ip);
    await affinity.setPin(first, A);
    const denied = await pin(second, A);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).requiresRiskConfirmation, true);
    assert.equal((await pin(second, A, true)).status, 200);
    const { plan } = await affinity.recompute();
    assert.equal(plan.details.filter(v => v.account === A).length, 3);
    assert.deepEqual(plan.details.filter(v => v.account === A && v.highUsage).map(v => v.ip), [first, second]);
    assert.equal((await pin(third, A)).status, 200);
    const before = fs.readFileSync(stateFile, 'utf8');
    const sent = pushes.length;
    accounts([A, B, { name: 'frozen', risk: { level: 4 } }]);
    ips.push({ ...guest(8), ip: '192.168.0.8' });
    for (const [ip, account] of [
        [first, 'frozen'], [first, 'missing'], ['10.0.0.8', B], ['192.168.0.8', B], ['10.0.0.4', A]
    ]) {
        const invalid = await pin(ip, account, true);
        assert.equal(invalid.status, 409);
        assert.equal((await invalid.json()).requiresRiskConfirmation, undefined);
    }
    assert.equal(pushes.length, sent);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
});

test('new and low-activity visitors stay in the pool unless explicitly pinned from a valid snapshot', async () => {
    const newcomer = { ...guest(1), first_seen: new Date(Date.now() - 60000).toISOString() };
    const occasional = { ...guest(2), requests: 1 };
    ips = [newcomer, occasional, { ...guest(3), ip: '192.168.0.3' }, { ...guest(4), ip: '10.invalid' }];
    const { plan } = await affinity.recompute();
    assert.deepEqual(plan.bindings, {});
    assert.deepEqual(plan.unassigned.map(v => v.eligible), [false, false, false, false]);
    assert.deepEqual(plan.unassigned.map(v => v.manualEligible), [true, true, false, false]);
    const denied = await pin(newcomer.ip, A);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).requiresRiskConfirmation, true);
    assert.equal((await pin(occasional.ip, B, 'true')).status, 409);
    assert.equal((await pin(newcomer.ip, A, true)).status, 200);
    assert.equal((await pin(occasional.ip, B, true)).status, 200);
    const rebalanced = await affinity.recompute();
    assert.deepEqual(rebalanced.plan.bindings, { [newcomer.ip]: [A], [occasional.ip]: [B] });
    assert.ok(rebalanced.plan.details.every(d => d.role === 'pinned' && d.highUsage && !d.eligible));
    assert.equal((await pin(occasional.ip, null)).status, 200);
    assert.deepEqual(pushes.at(-1), { [newcomer.ip]: [A] });
    ips.shift();
    assert.equal((await pin(newcomer.ip, B, true)).status, 409);
    await affinity.recompute();
    assert.deepEqual(affinity.overview().pins, {});
    ips.unshift(newcomer);
    assert.deepEqual((await affinity.recompute()).plan.bindings, {});
});

test('a failed push leaves the last working preferences intact and queued moves use the latest state', async () => {
    await affinity.setPin('10.0.0.3', B);
    const before = fs.readFileSync(stateFile, 'utf8');
    fail = true;
    assert.equal((await pin('10.0.0.3', A)).status, 500);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
    fail = false;
    await Promise.all([affinity.recompute(), affinity.setPin('10.0.0.4', A), affinity.setPin('10.0.0.5', A)]);
    const view = affinity.overview();
    assert.deepEqual(view.pins, { '10.0.0.3': B, '10.0.0.4': A, '10.0.0.5': A });
    assert.deepEqual(pushes.at(-1), view.current.bindings);
    assert.equal(view.lastError, '');
});

test('unchanged bindings still refresh usage and invalidated pins cannot reappear', async () => {
    await affinity.setPin('10.0.0.1', A);
    const pushed = affinity.overview().lastPushedAt;
    ips[0].today_tokens = 999;
    assert.equal((await affinity.recompute()).pushed, false);
    assert.equal(affinity.overview().lastPushedAt, pushed);
    assert.equal(affinity.overview().current.details.find(d => d.ip === ips[0].ip).todayTokens, 999);
    accounts([B]);
    await affinity.recompute();
    assert.deepEqual(affinity.overview().pins, {});
    assert.match(affinity.overview().current.droppedPins[0].reason, /冻结|移除/);
    accounts([A, B]);
    assert.equal((await affinity.recompute()).plan.summary.pinned, 0);
});

test('background refresh keeps eligible groups, explicit rebalance can reorder them', async () => {
    const { plan } = await affinity.recompute();
    const original = plan.bindings;
    [ips[0].total_tokens, ips[1].total_tokens] = [ips[1].total_tokens, ips[0].total_tokens];
    const refreshed = await affinity.recompute();
    assert.deepEqual(refreshed.plan.bindings, original);
    assert.equal(refreshed.pushed, false);
    const rebuilt = await affinity.recompute({ force: true });
    assert.deepEqual(rebuilt.plan.bindings[ips[0].ip], original[ips[1].ip]);
    assert.deepEqual(rebuilt.plan.bindings[ips[1].ip], original[ips[0].ip]);
});
