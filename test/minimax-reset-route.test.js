'use strict';

// MiniMax 重置卡路由集成测试:
// - GET /api/reset-cards/:index 返回归一化的完全重置卡并落 accounts.json
// - POST /api/reset-cards/:index/use 以最新列表的 source_type/out_biz_no 调官方 use
// - 官方 outcome 语义:REPLAYED 视为已生效;LOCK_BUSY 本轮未执行,清理 journal 允许重试

var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var os = require('os');
var path = require('path');
var https = require('https');

var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-reset-route-'));
process.env.ACCOUNTS_FILE = path.join(tmpDir, 'accounts.json');
process.env.USAGE_CACHE_FILE = path.join(tmpDir, 'usage-cache.json');
process.env.SCHEDULER_STATE_FILE = path.join(tmpDir, 'scheduler.json');
process.env.ADMIN_PASSWORD = 'test-pwd';

fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: [
    { platform: 'glm', name: 'G', authorization: 'TOK', organization: 'o', project: 'p' },
    { platform: 'minimax', name: 'MM1', cookie: 'session=abc', group_id: '208' }
] }));
fs.writeFileSync(process.env.USAGE_CACHE_FILE, '{}');

var EXPIRES_LATER = Date.now() + 30 * 86400000;
var OFFICIAL_LIST = {
    cards: [{ card_id: 990555, source_type: 'mcode_inner_privilege', expire_time: EXPIRES_LATER,
        create_time: Date.now() - 86400000, extra: 'MCode 全员重置卡发放',
        out_biz_no: '55eea2f8-16f6-4e0a-91bb-505601d76a83:group:208:1' }],
    total: 1, base_resp: { status_code: 0, status_msg: 'success' }
};
var useOutcome = 'SUCCESS';
var useCalls = [];

function respond(body) {
    var listeners = { data: [], end: [] };
    var res = {
        statusCode: 200,
        on: function(ev, cb) {
            if (ev === 'data') listeners.data.push(cb);
            if (ev === 'end') listeners.end.push(cb);
            return res;
        }
    };
    process.nextTick(function() {
        var chunk = JSON.stringify(body);
        listeners.data.forEach(function(cb) { cb(chunk); });
        listeners.end.forEach(function(cb) { cb(); });
    });
    return res;
}

function fakeRequest(opts, cb) {
    var method = (opts.method || 'GET').toUpperCase();
    var pathName = opts.path || '/';
    var written = '';
    var req = {
        on: function() { return req; },
        write: function(chunk) { written += chunk; },
        end: function() {
            if (pathName.indexOf('/backend/account/reset_card/list') >= 0) {
                return cb(respond(OFFICIAL_LIST));
            }
            if (pathName.indexOf('/backend/account/reset_card/use') >= 0) {
                var body = {};
                try { body = JSON.parse(written || '{}'); } catch (e) { body = {}; }
                useCalls.push(body);
                return cb(respond({ outcome: useOutcome, base_resp: { status_code: 0, status_msg: 'success' } }));
            }
            // 其余(message box / 订阅 / 用量)统一按无数据软失败
            return cb(respond({ base_resp: { status_code: 0 }, template_infos: [] }));
        }
    };
    return req;
}

https.request = fakeRequest;
https.get = function(urlOrOpts, optionsOrCb, maybeCb) {
    var opts, cb;
    if (typeof urlOrOpts === 'string') {
        var u = new URL(urlOrOpts);
        cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
        opts = { hostname: u.hostname, path: u.pathname + u.search, method: 'GET' };
    } else {
        opts = Object.assign({}, urlOrOpts, { method: 'GET' });
        cb = optionsOrCb;
    }
    var req = fakeRequest(opts, cb);
    process.nextTick(function() { req.end(); });
    return req;
};

var express = require('express');
var api = require('../src/api');
var app = express();
api(app);
var server = app.listen(0);
var base = 'http://127.0.0.1:' + server.address().port;
var headers = { 'x-auth-password': 'test-pwd' };

test('GET reset-cards returns normalized minimax cards and persists inventory', async function() {
    var r = await fetch(base + '/api/reset-cards/1', { headers: headers });
    assert.equal(r.status, 200);
    var j = await r.json();
    assert.equal(j.cards.length, 1);
    assert.equal(j.cards[0].type, 'week');
    assert.equal(j.cards[0].recordId, 990555);
    assert.equal(j.cards[0].sourceType, 'mcode_inner_privilege');
    assert.ok(j.checkedAt > 0);
    var stored = JSON.parse(fs.readFileSync(process.env.ACCOUNTS_FILE, 'utf8')).accounts[1];
    assert.equal(stored.resetCards.count, 1);
    assert.equal(stored.resetCards.cards[0].outBizNo, OFFICIAL_LIST.cards[0].out_biz_no);
});

test('manual use posts source_type/out_biz_no from the freshest list', async function() {
    useCalls = []; useOutcome = 'SUCCESS';
    var r = await fetch(base + '/api/reset-cards/1/use', {
        method: 'POST', headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
        body: JSON.stringify({ type: 'week', recordId: 990555 })
    });
    assert.equal(r.status, 200);
    var j = await r.json();
    assert.equal(j.success, true);
    assert.equal(useCalls.length, 1);
    assert.equal(useCalls[0].source_type, 'mcode_inner_privilege');
    assert.equal(useCalls[0].out_biz_no, OFFICIAL_LIST.cards[0].out_biz_no);
    var state = JSON.parse(fs.readFileSync(process.env.SCHEDULER_STATE_FILE, 'utf8'));
    var entry = Object.values(state.journal)[0];
    assert.equal(entry.status, 'used');
    assert.equal(entry.platform, 'minimax');
});

test('fiveHour type is rejected for minimax accounts', async function() {
    useCalls = [];
    var r = await fetch(base + '/api/reset-cards/1/use', {
        method: 'POST', headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
        body: JSON.stringify({ type: 'fiveHour', recordId: 990555 })
    });
    assert.equal(r.status, 400);
    assert.equal(useCalls.length, 0);
});

test('REPLAYED outcome counts as used without a second official submission', async function() {
    // 换一张卡(不同 recordId)避开 journal 去重
    OFFICIAL_LIST.cards[0].card_id = 990556;
    useCalls = []; useOutcome = 'REPLAYED';
    var r = await fetch(base + '/api/reset-cards/1/use', {
        method: 'POST', headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
        body: JSON.stringify({ type: 'week', recordId: 990556 })
    });
    assert.equal(r.status, 200);
    var state = JSON.parse(fs.readFileSync(process.env.SCHEDULER_STATE_FILE, 'utf8'));
    var entry = Object.values(state.journal).find(e => e.recordId === 990556);
    assert.equal(entry.status, 'used');
});

test('LOCK_BUSY leaves no journal entry so the next cycle may retry', async function() {
    OFFICIAL_LIST.cards[0].card_id = 990557;
    useCalls = []; useOutcome = 'LOCK_BUSY';
    var r = await fetch(base + '/api/reset-cards/1/use', {
        method: 'POST', headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
        body: JSON.stringify({ type: 'week', recordId: 990557 })
    });
    assert.equal(r.status, 500);
    assert.match((await r.json()).error, /LOCK_BUSY/);
    var state = JSON.parse(fs.readFileSync(process.env.SCHEDULER_STATE_FILE, 'utf8'));
    assert.equal(Object.values(state.journal).find(e => e.recordId === 990557), undefined);
    assert.equal(Object.keys(state.pendingResets || {}).length, 0);
    // 稍后重试同一张卡不被 journal 阻挡
    useOutcome = 'SUCCESS';
    var retry = await fetch(base + '/api/reset-cards/1/use', {
        method: 'POST', headers: Object.assign({}, headers, { 'content-type': 'application/json' }),
        body: JSON.stringify({ type: 'week', recordId: 990557 })
    });
    assert.equal(retry.status, 200);
});

test.after(function() {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
});
