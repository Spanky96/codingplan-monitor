'use strict';
// 亲和多级候选与水位切换:每个访客拿到 [首选, 备选…] 有序列表;首选账号周用量超出
// 水位线阈值且备选有余量时自动切换,当天已切换的访客锁定到次日。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-sw-'));
process.env.ACCOUNTS_FILE = path.join(tmp, 'accounts.json');
process.env.SCHEDULER_STATE_FILE = path.join(tmp, 'scheduler-state.json');
process.env.USAGE_CACHE_FILE = path.join(tmp, 'usage.json');
process.env.ADMIN_PASSWORD = 'test-affinity-switch';
process.env.SUB2API_BASE_URL = 'http://127.0.0.1:9999';
process.env.SCHEDULER_SYNC_TOKEN = 'sync-token';
process.env.AFFINITY_COMPANY_IP_PREFIXES = '192.168.';
// AFFINITY_FALLBACKS 走默认值 2,本文件显式依赖该默认。

const http = require('../src/lib/http');
let snapshotPayload = { ips: [] };
http.httpGetJSON = async () => ({ code: 0, data: snapshotPayload });
let pushedBodies = [];
globalThis.fetch = async (url, init) => {
    pushedBodies.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { status: 'ok' } }) };
};

const affinity = require('../src/api/affinity');
const NOW = Date.UTC(2026, 11, 22, 6);
const DAY = 86400000;
const HOUR = 3600000;
const stateFile = path.join(tmp, 'affinity-state.json');

// 账号矩阵:两干净 + 一冷静 + 一冻结;重排语义下每个开放账号各带一位主用户。
const accounts = () => [
    { name: 'glm4-徐松健', platform: 'glm' },
    { name: 'glm6-冯磊', platform: 'glm' },
    { name: 'glm9-张军2', platform: 'glm', risk: { level: 3, text: '(3)x', checkedAt: NOW } },
    { name: 'glm1-仰一鸣', platform: 'glm', risk: { level: 4, text: '(4)x', checkedAt: NOW } }
];
const ipEntry = (name, ipAddr, dailyTokens, requests = 50) => ({
    ip: ipAddr, requests, total_tokens: dailyTokens * 7, today_tokens: Math.round(dailyTokens / 3),
    first_seen: new Date(NOW - 7 * DAY).toISOString(), last_seen: new Date(NOW - HOUR).toISOString(),
    users: [{ user_id: 1, username: name, email: name + '@company.com', requests, tokens: dailyTokens * 7, primary: true }]
});
const snapshot = () => ({ ips: [
    ipEntry('高用量甲', '192.168.0.11', 2 * 1000 * 1000),
    ipEntry('高用量乙', '192.168.0.12', 1.5 * 1000 * 1000),
    ipEntry('中用量丙', '192.168.0.13', 80 * 1000),
    ipEntry('低用量丁', '192.168.0.14', 50 * 1000)
] });

test('heavy anchors spread across every open account by usage profile', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const high = plan.details.filter(d => d.role === 'high');
    assert.deepEqual(high.map(d => d.account), ['glm4-徐松健', 'glm6-冯磊', 'glm9-张军2'],
        '画像未知时按名称稳定排序,三个开放账号各带一位主用户');
    assert.equal(high[0].ip, '192.168.0.11');
    const frozen = plan.details.filter(d => d.account === 'glm1-仰一鸣');
    assert.equal(frozen.length, 0, '冻结账号不参与');
});

test('lows join the least-loaded group regardless of tier instead of piling onto clean accounts', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const ding = plan.details.find(d => d.ip === '192.168.0.14');
    assert.equal(ding.account, 'glm9-张军2', '低用量访客去负载最轻的组(80K),而不是凑到 2M/1.5M 的干净号');
    const cohort = {};
    plan.details.forEach(d => { cohort[d.account] = (cohort[d.account] || 0) + 1; });
    assert.equal(cohort['glm4-徐松健'], 1, '大用量主用户独占自己的主位,不再叠加别的大用量');
});

test('bindings carry ordered fallbacks by usage headroom; paced accounts are excluded', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    assert.deepEqual(plan.bindings['192.168.0.11'], ['glm4-徐松健', 'glm9-张军2', 'glm6-冯磊'],
        '容量相同时首个备选优先选择主位实际负载更低的组');
    const paced = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        pacedNames: new Set(['glm4-徐松健']) });
    assert.equal(paced.bindings['192.168.0.11'][0], 'glm6-冯磊', '配速账号让出主位');
    assert.ok(!paced.bindings['192.168.0.11'].includes('glm4-徐松健'), '配速账号不出现在备选');
});

test('满主位时轻重对调，不将两个主用户合到同一账号', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: 15, weeklyUsed: 60 }],
        ['glm6-冯磊', { aheadPct: -5, weeklyUsed: 42 }],
        ['glm9-张军2', { aheadPct: -2, weeklyUsed: 30 }]
    ]);
    const result = affinity.computeSwitches({ ...plan, waterlines, now: NOW });
    assert.deepEqual(result.changes, [
        { ip: '192.168.0.13', from: 'glm9-张军2', to: 'glm4-徐松健' },
        { ip: '192.168.0.11', from: 'glm4-徐松健', to: 'glm9-张军2' }
    ]);
    assert.deepEqual(result.bindings['192.168.0.11'], ['glm9-张军2', 'glm4-徐松健', 'glm6-冯磊']);
    const high = plan.details.filter(d => d.highUsage);
    assert.equal(new Set(high.map(d => result.bindings[d.ip][0])).size, 3);
    assert.equal(affinity.computeSwitches({ ...plan, waterlines, now: NOW,
        pins: { '192.168.0.13': 'glm9-张军2', '192.168.0.12': 'glm6-冯磊' } }).changes.length, 0);
});

test('a switch locks the visitor for the rest of the day and unlocks next day', () => {
    const bindings = { '192.168.0.11': ['a', 'b', 'c'], '192.168.0.12': ['d', 'e'] };
    const over = new Map([['a', { aheadPct: 15 }], ['b', { aheadPct: -5 }], ['c', { aheadPct: -2 }]]);
    const first = affinity.computeSwitches({ bindings, waterlines: over, now: NOW });
    assert.equal(first.bindings['192.168.0.11'][0], 'b');
    const worse = new Map([...over, ['b', { aheadPct: 12 }], ['d', { aheadPct: 14 }], ['e', { aheadPct: -3 }]]);
    const sameDay = affinity.computeSwitches({ ...first, waterlines: worse, now: NOW + 3 * HOUR });
    assert.deepEqual(sameDay.changes.map(c => c.ip), ['192.168.0.12']);
    const nextDay = affinity.computeSwitches({ ...sameDay, waterlines: worse, now: NOW + DAY });
    assert.deepEqual(nextDay.changes.map(c => c.ip), ['192.168.0.11']);
    assert.equal(nextDay.bindings['192.168.0.11'][0], 'c');
});

test('no switch when fallbacks are over water, unknown, or the primary waterline is unknown', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const noHeadroom = new Map([['glm4-徐松健', { aheadPct: 15 }], ['glm6-冯磊', { aheadPct: 3 }], ['glm9-张军2', { aheadPct: 1 }]]);
    const blocked = affinity.computeSwitches({ bindings: plan.bindings, details: plan.details, waterlines: noHeadroom,
        switches: {}, pins: {}, pacedNames: new Set(), marginPP: 10, now: NOW });
    assert.equal(blocked.changes.length, 0, '备选全部不空余时保持原状');
    const unknown = new Map([['glm6-冯磊', { aheadPct: -5 }]]);
    const blind = affinity.computeSwitches({ bindings: plan.bindings, details: plan.details, waterlines: unknown,
        switches: {}, pins: {}, pacedNames: new Set(), marginPP: 10, now: NOW });
    assert.equal(blind.changes.length, 0, '主位水位未知时不切换');
});

test('pinned visitors never auto-switch; paced fallbacks are skipped', () => {
    const plan = { bindings: { '192.168.0.11': ['glm4-徐松健', 'glm6-冯磊', 'glm9-张军2'] } };
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: 15 }], ['glm6-冯磊', { aheadPct: -5 }], ['glm9-张军2', { aheadPct: -2 }]
    ]);
    const pinned = affinity.computeSwitches({ bindings: plan.bindings, details: plan.details, waterlines,
        switches: {}, pins: { '192.168.0.11': 'glm4-徐松健' }, pacedNames: new Set(), marginPP: 10, now: NOW });
    assert.equal(pinned.changes.length, 0, '管理员固定不自动切换');
    const paced = affinity.computeSwitches({ bindings: plan.bindings, details: plan.details, waterlines,
        switches: {}, pins: {}, pacedNames: new Set(['glm6-冯磊']), marginPP: 10, now: NOW });
    assert.deepEqual(paced.changes.map(c => c.to), ['glm9-张军2'], '配速中的备选被跳过,顺延到下一候选');
});

test('stale switch stamps are pruned on the next run', () => {
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW });
    const stale = { '192.168.0.99': { day: '2026-12-19', from: 'a', to: 'b', at: NOW - 3 * DAY } };
    const result = affinity.computeSwitches({ bindings: plan.bindings, details: plan.details,
        waterlines: new Map(), switches: stale, pins: {}, pacedNames: new Set(), marginPP: 10, now: NOW });
    assert.equal(result.switches['192.168.0.99'], undefined, '超过两天的切换记录被清理');
});

test('keepLists preserve same-day switched primaries through a rebalance', () => {
    const kept = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        keepLists: { '192.168.0.11': ['glm9-张军2'] } });
    assert.equal(kept.bindings['192.168.0.11'][0], 'glm9-张军2', '当日已切换的首选在重排时保留');
    const jia = kept.details.find(d => d.ip === '192.168.0.11');
    assert.equal(jia.account, 'glm9-张军2');
    assert.equal(jia.role, 'high', '主用户身份随保留关系延续');
    const dropped = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        keepLists: { '192.168.0.12': ['glm1-仰一鸣'] } });
    assert.equal(dropped.bindings['192.168.0.12'][0], 'glm6-冯磊', '指向冻结账号的保留被丢弃,回到算法分配');
});

test('anchor placement prefers accounts with more weekly headroom', () => {
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: 15, weeklyUsed: 85 }],
        ['glm6-冯磊', { aheadPct: -10, weeklyUsed: 20 }],
        ['glm9-张军2', { aheadPct: -5, weeklyUsed: 30 }]
    ]);
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW, waterlines });
    assert.equal(plan.bindings['192.168.0.11'][0], 'glm6-冯磊', '最重的主用户落到周余量最大的账号');
    assert.equal(plan.bindings['192.168.0.12'][0], 'glm9-张军2', '次重落到余量第二的账号');
});

test('anchor placement demotes over-water accounts even with lower weekly usage', () => {
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: 15, weeklyUsed: 40 }],
        ['glm6-冯磊', { aheadPct: -5, weeklyUsed: 60 }],
        ['glm9-张军2', { aheadPct: -5, weeklyUsed: 30 }]
    ]);
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        waterlines, marginPP: 10 });
    assert.equal(plan.bindings['192.168.0.11'][0], 'glm9-张军2',
        'glm4 周用量更低但已超水位(本周余量是虚的),主位让给未超水位、余量最大的账号');
});

test('anchor placement ignores risk tiers and follows usage headroom only', () => {
    // 冷静号 glm9 余量最大:最重的甲应优先落它,而不是干净但快耗尽的 glm4。
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: -5, weeklyUsed: 60 }],
        ['glm6-冯磊', { aheadPct: -5, weeklyUsed: 40 }],
        ['glm9-张军2', { aheadPct: -10, weeklyUsed: 5 }]
    ]);
    const plan = affinity.computeAssignment({ snapshot: snapshot(), accounts: accounts(), now: NOW,
        waterlines, marginPP: 10 });
    assert.equal(plan.bindings['192.168.0.11'][0], 'glm9-张军2', '最重的甲落在余量最大的冷静号');
    assert.equal(plan.bindings['192.168.0.12'][0], 'glm6-冯磊', '次重的乙落在余量第二的账号');
    assert.equal(plan.bindings['192.168.0.13'][0], 'glm4-徐松健');
});

test('one switch-in per account per day prevents convergence onto a single spare', () => {
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: 15, weeklyUsed: 70 }],
        ['glm6-冯磊', { aheadPct: -5, weeklyUsed: 30 }],
        ['glm9-张军2', { aheadPct: 13, weeklyUsed: 60 }]
    ]);
    // 甲乙的主位都超水位,唯一的空余备选都是 glm6:只有先到的甲切入,乙保持原位。
    const bindings = {
        '192.168.0.11': ['glm4-徐松健', 'glm6-冯磊', 'glm9-张军2'],
        '192.168.0.12': ['glm9-张军2', 'glm6-冯磊', 'glm4-徐松健']
    };
    const result = affinity.computeSwitches({ bindings, waterlines,
        switches: {}, pins: {}, pacedNames: new Set(), marginPP: 10, now: NOW });
    assert.deepEqual(result.changes, [{ ip: '192.168.0.11', from: 'glm4-徐松健', to: 'glm6-冯磊' }],
        'glm6 当天只接收一次切入,乙不再涌向同一账号');
});

test('nearly exhausted accounts do not count as spare switch targets', () => {
    const waterlines = new Map([
        ['glm4-徐松健', { aheadPct: 15, weeklyUsed: 70 }],
        ['glm6-冯磊', { aheadPct: -9, weeklyUsed: 88 }]
    ]);
    const result = affinity.computeSwitches({ bindings: { '192.168.0.11': ['glm4-徐松健', 'glm6-冯磊'] },
        waterlines, switches: {}, pins: {}, pacedNames: new Set(), marginPP: 10, now: NOW });
    assert.equal(result.changes.length, 0, 'glm6 虽未超前但周用量 88%,余量是虚的,不作为切换目标');
});

test('重排保留各自主位，不把超水位账号的轻主用户切入重负载组', async () => {
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: accounts() }));
    snapshotPayload = snapshot();
    fs.writeFileSync(process.env.SCHEDULER_STATE_FILE, JSON.stringify({ plan: { rows: [
        { name: 'glm4-徐松健', weeklyUsed: 70, weeklyPace: { workAheadPct: 15 } },
        { name: 'glm6-冯磊', weeklyUsed: 40, weeklyPace: { workAheadPct: -5 } },
        { name: 'glm9-张军2', weeklyUsed: 30, weeklyPace: { workAheadPct: -8 } }
    ] } }));
    pushedBodies = [];
    const { plan } = await affinity.recompute({ force: true });
    assert.equal(plan.bindings['192.168.0.11'][0], 'glm9-张军2');
    assert.equal(plan.bindings['192.168.0.12'][0], 'glm6-冯磊');
    assert.equal(plan.bindings['192.168.0.13'][0], 'glm4-徐松健');
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)).switches, {});
    assert.deepEqual(pushedBodies.at(-1).body.bindings, plan.bindings);
});

test('standalone switch check reorders bindings and pushes without a full rebalance', async () => {
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: accounts() }));
    snapshotPayload = snapshot();
    const current = affinity.computeAssignment({ snapshot: snapshotPayload, accounts: accounts(), now: NOW });
    fs.writeFileSync(stateFile, JSON.stringify({ current }));
    fs.writeFileSync(process.env.SCHEDULER_STATE_FILE, JSON.stringify({ plan: { rows: [
        { name: 'glm4-徐松健', weeklyUsed: 70, weeklyPace: { workAheadPct: 15 } },
        { name: 'glm6-冯磊', weeklyUsed: 40, weeklyPace: { workAheadPct: -5 } },
        { name: 'glm9-张军2', weeklyUsed: 30, weeklyPace: { workAheadPct: -8 } }
    ] } }));
    pushedBodies = [];
    const check = await affinity.switchCheck();
    assert.equal(check.changed, true);
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(after.current.bindings['192.168.0.11'][0], 'glm9-张军2');
    assert.equal(after.switches['192.168.0.11'].from, 'glm4-徐松健');
    assert.equal(after.switches['192.168.0.13'].from, 'glm9-张军2');
    for (const d of after.current.details) {
        assert.deepEqual(after.current.bindings[d.ip], [d.account, ...d.fallbacks]);
    }
    assert.ok(after.history.some(h => /水位切换/.test(h.note)));
    assert.deepEqual(pushedBodies.at(-1).body.bindings, after.current.bindings);
    assert.equal((await affinity.switchCheck()).changed, false);
    assert.equal(pushedBodies.length, 1);
    const rebuilt = await affinity.recompute({force:true});
    assert.equal(rebuilt.plan.bindings['192.168.0.11'][0], 'glm9-张军2');
    assert.equal(rebuilt.plan.bindings['192.168.0.13'][0], 'glm4-徐松健');
});

test('巡检不能超过编组上限，跳过无有效水位、5h 紧张或零容量的备选', () => {
    const waterlines = new Map([['a',{aheadPct:12}],['b',{aheadPct:-7}],['c',{aheadPct:NaN}],
        ['d',{aheadPct:-7,shortUsed:90}],['e',{aheadPct:-7,concurrency:0}],['f',{aheadPct:-3}]]);
    const bindings = { first:['a','b','c','d','e','f'] };
    for (let i = 0; i < 5; ++i) bindings['other'+i] = ['b'];
    const result = affinity.computeSwitches({bindings,waterlines,now:NOW});
    assert.deepEqual(result.changes,[{ip:'first',from:'a',to:'f'}]);
});

test('overview exposes switch tunables and stamps', async () => {
    const view = affinity.overview();
    assert.equal(view.config.fallbacks, 2);
    assert.equal(view.config.switchMarginPP, 10);
    assert.ok(view.switches && typeof view.switches === 'object', '切换记录可见');
});
