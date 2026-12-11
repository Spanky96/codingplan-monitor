'use strict';

// MiniMax 重置卡对接:列表解析 + windowsOf 耗尽标记 + 授权门 + 规划器选卡。
// 官方接口契约取自 2026-12-11 生产探测(reset_card/list,见 docs/platforms.md):
//   GET /backend/account/reset_card/list → { cards:[{card_id,source_type,expire_time,create_time,extra,out_biz_no}], total, base_resp }
//   POST /backend/account/reset_card/use  → { outcome:'SUCCESS'|'REPLAYED'|'EXPIRED'|'NOT_FOUND'|'LOCK_BUSY'|'RETRYABLE_FAIL', ... }

var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var os = require('os');
var path = require('path');

var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-reset-'));
process.env.ACCOUNTS_FILE = path.join(tmpDir, 'accounts.json');
process.env.USAGE_CACHE_FILE = path.join(tmpDir, 'usage-cache.json');
process.env.SCHEDULER_STATE_FILE = path.join(tmpDir, 'scheduler.json');
process.env.ADMIN_PASSWORD = 'test-pwd';
fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: [] }));
fs.writeFileSync(process.env.USAGE_CACHE_FILE, '{}');

var api = require('../src/api');
var minimax = require('../src/api/platforms/minimax');
var planner = require('../src/scheduler/planner');
var adaptation = require('../src/scheduler/adaptation');
var store = require('../src/scheduler/store');

// 与生产响应同构的列表样例(2026-12-11 抓取,仅脱敏无关字段)
function listResponse(cards) {
    return { cards: cards, total: cards.length, base_resp: { status_code: 0, status_msg: 'success' } };
}
var LIVE_CARD = {
    card_id: '990555',
    source_type: 'mcode_inner_privilege',
    expire_time: 1797830629481,
    create_time: 1796534864649,
    extra: 'MCode 全员重置卡发放',
    out_biz_no: '55eea2f8-16f6-4e0a-91bb-505601d76a83:group:2082871950551556306:1'
};

var NOW = 1797000000000;

test('parseMinimaxResetCards normalizes a full-reset card to the shared week-card shape', function() {
    var cards = minimax.parseMinimaxResetCards(listResponse([LIVE_CARD]), NOW);
    assert.equal(cards.length, 1);
    var c = cards[0];
    // 完全重置卡语义等同智谱周卡:重开 5h 与周两个窗口
    assert.equal(c.type, 'week');
    assert.equal(c.recordId, 990555);
    assert.equal(c.sourceType, 'mcode_inner_privilege');
    assert.equal(c.outBizNo, LIVE_CARD.out_biz_no);
    assert.equal(c.platform, 'minimax');
    // expire_time 毫秒时间戳 → 北京墙钟字符串(秒级,planner.timestamp 可解析)
    assert.equal(c.expireTime, '2026-12-21 13:23:49');
    assert.ok(Math.abs(planner.timestamp(c.expireTime) - LIVE_CARD.expire_time) < 1000);
    assert.ok(planner.validCards({ resetCards: { cards: cards } }, NOW).length === 1);
});

test('parseMinimaxResetCards drops expired cards and rejects malformed payloads', function() {
    var expired = Object.assign({}, LIVE_CARD, { expire_time: NOW - 1 });
    assert.deepEqual(minimax.parseMinimaxResetCards(listResponse([expired]), NOW), []);
    assert.equal(minimax.parseMinimaxResetCards({ base_resp: { status_code: 1004, status_msg: 'not login' } }, NOW), null);
    assert.equal(minimax.parseMinimaxResetCards({ cards: 'x' }, NOW), null);
    assert.equal(minimax.parseMinimaxResetCards(null, NOW), null);
    // 缺 use 接口必传字段的卡不可用,直接丢弃
    var noBiz = Object.assign({}, LIVE_CARD, { out_biz_no: '' });
    assert.deepEqual(minimax.parseMinimaxResetCards(listResponse([noBiz]), NOW), []);
});

test('minimax windows carry a depleted flag so exhaustion can release a reset', function() {
    var usage = { name: 'MM', platform: 'minimax', success: true, cachedAt: NOW, data: { usage: { windows: [
        { label: '5h 限额', usedPct: 100, resetMs: NOW + 2 * 3600000, periodMs: 5 * 3600000 },
        { label: '周限额', usedPct: 14, resetMs: NOW + 48 * 3600000, periodMs: 168 * 3600000 }
    ] } } };
    var ws = planner.windowsOf(usage);
    assert.equal(ws.length, 2);
    assert.equal(ws[0].type, 'fiveHour');
    assert.equal(ws[0].depleted, true);
    assert.equal(ws[1].type, 'week');
    assert.equal(ws[1].depleted, false);
    // 计数窗口按 used>=quota 判 depleted
    var counted = planner.windowsOf({ name: 'MM', platform: 'minimax', success: true, cachedAt: NOW,
        data: { usage: { windows: [{ label: 'x', used: 3, quota: 3, resetMs: NOW + 3600000, periodMs: 5 * 3600000 }] } } });
    assert.equal(counted[0].depleted, true);
});

test('resetAllowed admits authorized minimax standard accounts and keeps glm rules unchanged', function() {
    var mm = { platform: 'minimax', name: 'MiniMax1' };
    var policy = { name: 'MiniMax1', role: 'standard', autoReset: true, paused: false, mode: 'auto' };
    assert.equal(adaptation.resetAllowed(policy, mm), true);
    assert.equal(adaptation.resetAllowed(Object.assign({}, policy, { autoReset: false }), mm), false);
    assert.equal(adaptation.resetAllowed(Object.assign({}, policy, { paused: true }), mm), false);
    assert.equal(adaptation.resetAllowed(Object.assign({}, policy, { mode: 'slow' }), mm), false);
    assert.equal(adaptation.resetAllowed(Object.assign({}, policy, { role: 'primary' }), mm), true);
    // GLM 回归:标准角色仍不允许,主力仍需个人版
    var glm = { platform: 'glm', name: 'G' };
    assert.equal(adaptation.resetAllowed({ name: 'G', role: 'standard', autoReset: true }, glm), false);
    assert.equal(adaptation.resetAllowed({ name: 'G', role: 'primary', autoReset: true }, Object.assign({}, glm, { teamEdition: true })), false);
});

test('store validate defaults minimax standard cards on and glm standard cards off', function() {
    // GLM 订阅类型会升级为 primary,故用团队版个人号做「不默认开卡」的对照
    var accounts = [{ name: 'MM', platform: 'minimax' }, { name: 'G', platform: 'glm', teamEdition: true }];
    var saved = store.validate({ enabled: true, accounts: [
        { name: 'MM', role: 'standard', mode: 'auto', maxConcurrency: 4, quotaScale: 1 },
        { name: 'G', role: 'primary', mode: 'auto', maxConcurrency: 4, quotaScale: 1 }
    ], accountTypes: { MM: 'subscription', G: 'subscription' } }, accounts);
    var mm = saved.accounts.find(p => p.name === 'MM');
    var g = saved.accounts.find(p => p.name === 'G');
    assert.equal(mm.role, 'standard');
    assert.equal(mm.autoReset, true);
    assert.equal(g.role, 'primary');
    assert.equal(g.autoReset, false);
    // 勾选「不使用重置卡」后保持关闭
    var optedOut = store.validate({ enabled: true, accounts: [
        { name: 'MM', role: 'standard', mode: 'auto', maxConcurrency: 4, quotaScale: 1, autoReset: false }
    ], accountTypes: { MM: 'subscription' } }, accounts);
    assert.equal(optedOut.accounts[0].autoReset, false);
});

function mmUsage(shortPct, weekPct, shortResetInMs, weekResetInMs) {
    return { name: 'MiniMax1', platform: 'minimax', success: true, cachedAt: NOW,
        data: { usage: { windows: [
            { label: '5h 限额', usedPct: shortPct, resetMs: NOW + shortResetInMs, periodMs: 5 * 3600000 },
            { label: '周限额', usedPct: weekPct, resetMs: NOW + weekResetInMs, periodMs: 168 * 3600000 }
        ] } } };
}
function mmAccount(cardExpireInMs, checkedAt) {
    return { name: 'MiniMax1', platform: 'minimax',
        resetCards: { count: 1, checkedAt: checkedAt == null ? NOW - 60000 : checkedAt,
            cards: [{ type: 'week', recordId: 990555, expireTime: new Date(NOW + cardExpireInMs + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19),
                sourceType: 'mcode_inner_privilege', outBizNo: 'biz-1', platform: 'minimax' }] } };
}
function mmPlan(usage, account, telemetry) {
    return planner.plan({
        config: { accounts: [{ name: 'MiniMax1', role: 'standard', mode: 'auto', autoReset: true, maxConcurrency: 4 }], staleAfterSeconds: 600 },
        accounts: [account], usage: [usage], telemetry: telemetry, previous: {}, pendingResets: {},
        now: NOW
    });
}
var LIVE = { MiniMax1: { count: 1, current: 2, capacity: 4, limited: false, healthy: 1,
    channels: [{ id: 1, suggestedMode: 'native', mode: 'native', current: 2, capacity: 4, weight: 1, enabled: true }], demandAt: NOW } };

test('planner spends the full-reset card when the weekly window is exhausted', function() {
    var result = mmPlan(mmUsage(100, 100, 2 * 3600000, 96 * 3600000), mmAccount(5 * 86400000), LIVE);
    var row = result.rows[0];
    assert.equal(row.state, 'exhausted');
    assert.equal(row.reset.type, 'week');
    assert.equal(row.reset.recordId, 990555);
    assert.equal(row.resetDecision.decision, 'use');
});

test('planner holds the card while only the 5h window is exhausted', function() {
    var result = mmPlan(mmUsage(100, 14, 2 * 3600000, 48 * 3600000), mmAccount(5 * 86400000), LIVE);
    var row = result.rows[0];
    assert.equal(row.state, 'exhausted');
    assert.equal(row.reset, null);
});

test('planner rescues a card that expires before the exhausted 5h window recovers naturally', function() {
    // 卡 10 小时后过期,5h 自然重置还要 2 小时:过期抢救路径应选中该卡
    var result = mmPlan(mmUsage(100, 14, 2 * 3600000, 48 * 3600000), mmAccount(10 * 3600000), LIVE);
    var row = result.rows[0];
    assert.equal(row.reset && row.reset.type, 'week');
    assert.equal(row.resetDecision.decision, 'use');
    // 卡还剩 3 天时不抢救
    var patient = mmPlan(mmUsage(100, 14, 2 * 3600000, 48 * 3600000), mmAccount(3 * 86400000), LIVE);
    assert.equal(patient.rows[0].reset, null);
});

test('a GLM weekly card is never spent to rescue an exhausted 5h window, even when about to expire', function() {
    var glmAccount = { name: 'G', platform: 'glm', resetCards: { count: 1, checkedAt: NOW - 60000,
        cards: [{ type: 'week', recordId: 7, expireTime: new Date(NOW + 10 * 3600000 + 8 * 3600000).toISOString().replace('T', ' ').slice(0, 19) }] } };
    var result = planner.plan({
        config: { accounts: [{ name: 'G', role: 'primary', mode: 'auto', autoReset: true, maxConcurrency: 4 }], staleAfterSeconds: 600 },
        accounts: [glmAccount],
        usage: [{ name: 'G', platform: 'glm', success: true, cachedAt: NOW, data: { limits: [
            { type: 'CREDIT_LIMIT', unit: 3, percentage: 100, usage: 35000, currentValue: 35000, remaining: 0, nextResetTime: new Date(NOW + 2 * 3600000).toISOString().replace('T', ' ').slice(0, 19) },
            { type: 'CREDIT_LIMIT', unit: 6, percentage: 60, usage: 140000, currentValue: 84000, remaining: 56000, nextResetTime: new Date(NOW + 96 * 3600000).toISOString().replace('T', ' ').slice(0, 19) }
        ] } }],
        telemetry: { G: { count: 1, current: 2, capacity: 4, limited: false, healthy: 1,
            channels: [{ id: 1, suggestedMode: 'native', mode: 'native', current: 2, capacity: 4, weight: 1, enabled: true }], demandAt: NOW } },
        previous: {}, pendingResets: {}, now: NOW
    });
    assert.equal(result.rows[0].state, 'exhausted');
    assert.equal(result.rows[0].reset, null);
});

test('planner holds a weekly rescue when natural weekly reset is imminent or demand is absent', function() {
    // 周窗口 20 小时后自然重置(< resetWeekMinHours 24):保留卡
    var soon = mmPlan(mmUsage(100, 90, 2 * 3600000, 20 * 3600000), mmAccount(10 * 3600000), LIVE);
    assert.equal(soon.rows[0].reset, null);
    // 近期无主力请求:等待需求(账号自身也无并发与需求)
    var idle = { MiniMax1: { count: 1, current: 0, capacity: 4, limited: false, healthy: 1,
        channels: [{ id: 1, suggestedMode: 'native', mode: 'native', current: 0, capacity: 4, weight: 1, enabled: true }], demandAt: 0 } };
    var quiet = mmPlan(mmUsage(100, 100, 2 * 3600000, 96 * 3600000), mmAccount(5 * 86400000), idle);
    assert.equal(quiet.rows[0].reset, null);
    assert.match(quiet.rows[0].reasons[0], /暂不用卡/);
});

test('planner never offers a card to an account that opted out', function() {
    var result = planner.plan({
        config: { accounts: [{ name: 'MiniMax1', role: 'standard', mode: 'auto', autoReset: false, maxConcurrency: 4 }], staleAfterSeconds: 600 },
        accounts: [mmAccount(5 * 86400000)], usage: [mmUsage(100, 100, 2 * 3600000, 96 * 3600000)],
        telemetry: LIVE, previous: {}, pendingResets: {}, now: NOW
    });
    assert.equal(result.rows[0].reset, null);
});

test.after(function() { fs.rmSync(tmpDir, { recursive: true, force: true }); });
