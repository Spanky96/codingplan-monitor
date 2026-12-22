'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-'));
process.env.ACCOUNTS_FILE = path.join(tmp, 'accounts.json');
process.env.USAGE_CACHE_FILE = path.join(tmp, 'cache.json');
process.env.ADMIN_PASSWORD = 'test-affinity-pwd';
process.env.SUB2API_BASE_URL = 'http://127.0.0.1:9999';
process.env.SCHEDULER_SYNC_TOKEN = 'sync-token';
process.env.RELAY_SNAPSHOT_TOKEN = 'snap-token';
process.env.AFFINITY_COMPANY_IP_PREFIXES = '192.168.';
process.env.AFFINITY_FALLBACKS = '0';

// 必须先装网络桩再 require:模块加载时解构绑定即固定
const http = require('../src/lib/http');
let snapshotPayload = { ips: [] };
http.httpGetJSON = async () => ({ code: 0, data: snapshotPayload });
let pushedBodies = [];
globalThis.fetch = async (url, init) => {
    pushedBodies.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { status: 'ok' } }) };
};

const affinity = require('../src/api/affinity');
const NOW = Date.UTC(2026, 11, 18, 6);
const H = 3600000;
const DAY = 86400000;

// 账号矩阵:干净/观测/冷静/冻结各一,名称按人命名(中转站按前缀匹配)
const accounts = () => [
    { name: 'glm4-徐松健', platform: 'glm' },
    { name: 'glm6-冯磊', platform: 'glm' },
    { name: 'glm9-张军2', platform: 'glm', risk: { level: 3, text: '(3)x', checkedAt: NOW } },
    { name: 'glm1-仰一鸣', platform: 'glm', risk: { level: 4, text: '(4)x', checkedAt: NOW } },
    { name: 'MiniMax1', platform: 'minimax' }
];

const ip = (name, ip_, dailyTokens, requests = 50) => ({
    ip: ip_, requests, total_tokens: dailyTokens * 7, today_tokens: Math.round(dailyTokens / 3),
    first_seen: new Date(NOW - 7 * DAY).toISOString(), last_seen: new Date(NOW - H).toISOString(),
    users: [{ user_id: 1, username: name, email: name + '@company.com', requests, tokens: dailyTokens * 7, primary: true }]
});

const ipEntry = (name, ipAddr, dailyTokens, requests = 50, firstSeenDaysAgo = 7) => ({
    ip: ipAddr, requests, total_tokens: dailyTokens * 7, today_tokens: Math.round(dailyTokens / 3),
    first_seen: new Date(NOW - firstSeenDaysAgo * DAY).toISOString(), last_seen: new Date(NOW - H).toISOString(),
    users: [{ user_id: 1, username: name, email: name + '@company.com', requests, tokens: dailyTokens * 7, primary: true }]
});
const snapshot = () => ({ ips: [
    ipEntry('高用量甲', '192.168.0.11', 2 * 1000 * 1000),
    ipEntry('高用量乙', '192.168.0.12', 1.5 * 1000 * 1000),
    ipEntry('低用量丙', '192.168.0.13', 80 * 1000),
    ipEntry('低用量丁', '192.168.0.14', 50 * 1000),
    ipEntry('外部访客', '8.8.8.8', 900 * 1000),
    ipEntry('过路访客', '192.168.0.99', 900 * 1000, 2),
    ipEntry('新访客戊', '192.168.0.15', 400 * 1000, 30, 0.02)
] });

test('heavy anchors claim every open account by usage profile; lows cluster beside them', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const high = plan.details.filter(d => d.role === 'high');
    assert.deepEqual(high.map(d => d.account), ['glm4-徐松健', 'glm6-冯磊', 'glm9-张军2'],
        '画像未知时按名称稳定排序,三个开放账号各带一位主用户');
    const highAccounts = new Set(high.map(d => d.account));
    assert.ok(!highAccounts.has('glm1-仰一鸣'), '冻结账号不参与分配');
    const low = plan.details.filter(d => d.role === 'low');
    assert.ok(low.length >= 1, '低用量访客凑进负载最轻的组');
    // 每个账号编组不超过上限
    const cohort = {};
    plan.details.forEach(d => { cohort[d.account] = (cohort[d.account] || 0) + 1; });
    Object.values(cohort).forEach(n => assert.ok(n <= 5, '编组上限 5'));
    assert.ok(plan.bindings['192.168.0.11'][0].startsWith('glm'), '绑定值为账号名前缀');
});

test('lows prefer the globally least-loaded account instead of piling onto clean tiers', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const calmLoad = plan.details.filter(d => d.account === 'glm9-张军2')
        .reduce((n, d) => n + d.dailyTokens, 0);
    const lightestClean = Math.min(
        ...plan.details.filter(d => d.account === 'glm4-徐松健' || d.account === 'glm6-冯磊')
            .reduce((loads, d) => (loads.push(d.dailyTokens), loads), []).concat([Infinity]));
    assert.ok(calmLoad <= lightestClean, '冷静账号若负载最轻应继续吸纳低用量,而非把干净号塞满');
});

test('non-company and barely-active visitors stay on the shared pool', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const unassignedIPs = plan.unassigned.map(u => u.ip);
    assert.ok(unassignedIPs.includes('8.8.8.8'), '非公司网段不绑定');
    assert.ok(unassignedIPs.includes('192.168.0.99'), '访问次数不足不绑定');
    assert.ok(unassignedIPs.includes('192.168.0.15'), '访客未满一天不绑定');
    const newbie = plan.unassigned.find(u => u.ip === '192.168.0.15');
    assert.ok(/未满一天/.test(newbie.reason), '未满一天的未绑定原因可见');
});

test('pins survive rebalancing; stale pins are dropped with reasons', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(),
        pins: { '192.168.0.13': 'glm6-冯磊', '192.168.0.14': 'glm1-仰一鸣', '192.168.0.16': 'glm6-冯磊' }, now: NOW });
    const pinned = plan.details.find(d => d.role === 'pinned');
    assert.ok(pinned, '有效固定保留');
    assert.equal(pinned.account, 'glm6-冯磊');
    assert.ok(plan.droppedPins.some(p => p.ip === '192.168.0.14' && /冻结/.test(p.reason)), '固定到冻结账号被丢弃并说明');
    assert.ok(plan.droppedPins.some(p => p.ip === '192.168.0.16'), '访客消失的固定被丢弃');
    assert.ok(plan.bindings['192.168.0.14'] === undefined || plan.bindings['192.168.0.14'][0] !== 'glm1-仰一鸣', '冻结账号不出现在绑定里');
});

test('quota-paced accounts stop taking auto bindings; high slots shrink', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        pacedNames: new Set(['glm4-徐松健']) });
    assert.ok(!plan.details.some(d => d.account === 'glm4-徐松健' && d.role !== 'pinned'),
        '周额度配速中的账号不接收自动绑定');
    const high = plan.details.filter(d => d.role === 'high');
    assert.equal(high.length, 2, '高用量主位只数未配速的开放账号');
    assert.deepEqual(high.map(d => d.account), ['glm6-冯磊', 'glm9-张军2'],
        '配速让位后,余量画像排前的账号先接最重');
});

test('pins may still target quota-paced accounts without consuming a high slot', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        pins: { '192.168.0.11': 'glm4-徐松健' }, pacedNames: new Set(['glm4-徐松健']) });
    const pinned = plan.details.find(d => d.role === 'pinned');
    assert.ok(pinned && pinned.account === 'glm4-徐松健', '管理员固定到配速账号仍保留');
    assert.equal(plan.details.filter(d => d.role === 'high').length, 1,
        '配速账号上的固定主用户不占高位名额,次重访客占一个开放主位');
});

test('recompute pushes changed bindings and skips identical ones', async () => {
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: accounts() }));
    snapshotPayload = { ips: snapshot().ips };
    pushedBodies = [];
    const first = await affinity.recompute();
    assert.equal(first.changed, true);
    assert.equal(first.pushed, true);
    assert.equal(pushedBodies.length, 1);
    assert.ok(pushedBodies[0].url.endsWith('/api/smart-scheduling/affinity'));
    assert.equal(pushedBodies[0].body.source, 'glm-usage');
    assert.deepEqual(pushedBodies[0].body.bindings, first.plan.bindings);

    const second = await affinity.recompute();
    assert.equal(second.changed, false, '绑定无变化时跳过推送');
    assert.equal(second.pushed, false);
    assert.equal(pushedBodies.length, 1);
});

test('forced recompute pushes even without changes; pin triggers a push', async () => {
    pushedBodies = [];
    const forced = await affinity.recompute({ force: true });
    assert.equal(forced.pushed, true);
    assert.equal(pushedBodies.length, 1);

    const pinned = await affinity.setPin('192.168.0.14', 'glm6-冯磊');
    assert.equal(pinned.pushed, true);
    const bindings = pinned.plan.bindings;
    assert.deepEqual(bindings['192.168.0.14'], ['glm6-冯磊'], '固定立即生效');
    const overview = affinity.overview();
    assert.equal(overview.pins['192.168.0.14'], 'glm6-冯磊');
    assert.ok(Array.isArray(overview.history) && overview.history.length >= 1, '变更历史留存');
});

test('overview exposes tunables for the admin UI', () => {
    const overview = affinity.overview();
    assert.equal(overview.autoEnabled, true);
    assert.equal(overview.config.companyPrefixes[0], '192.168.');
    assert.equal(overview.config.highDailyTokens, 20000);
    assert.equal(overview.config.maxCohort, 5);
    assert.equal(overview.config.minVisits, 5);
    assert.equal(overview.relayConfigured, true);
});

test('pinning to a quota-paced account requires explicit risk confirmation', async () => {
    fs.writeFileSync(path.join(tmp, 'scheduler-state.json'),
        JSON.stringify({ plan: { rows: [{ name: 'glm4-徐松健', quotaPaced: true }] } }));
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: accounts() }));
    snapshotPayload = { ips: snapshot().ips };
    await assert.rejects(() => affinity.setPin('192.168.0.13', 'glm4-徐松健'),
        err => err instanceof affinity.PinError && err.requiresRiskConfirmation === true,
        '固定到配速账号未确认风险时拒绝');
    const confirmed = await affinity.setPin('192.168.0.13', 'glm4-徐松健', true);
    assert.deepEqual(confirmed.plan.bindings['192.168.0.13'], ['glm4-徐松健'], '确认后固定生效');
    const view = affinity.overview();
    const paced = view.targets.find(t => t.name === 'glm4-徐松健');
    assert.ok(paced && paced.quotaPaced === true, 'overview 目标带配速标记');
});
