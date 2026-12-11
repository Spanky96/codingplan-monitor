'use strict';

// GLM 用量 Key 兜底:网页登录态失效且无账密时,用 accounts.usageApiKey 向
// open.bigmodel.cn 反查用量。覆盖:兜底成功/兜底失败/网页正常不走兜底/团队版参数。
var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var os = require('os');
var path = require('path');
var https = require('https');

var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-key-fallback-'));
var accountsFile = path.join(tmpDir, 'accounts.json');
var cacheFile = path.join(tmpDir, 'usage-cache.json');

process.env.ACCOUNTS_FILE = accountsFile;
process.env.USAGE_CACHE_FILE = cacheFile;
process.env.ADMIN_PASSWORD = 'test-pwd';

fs.writeFileSync(accountsFile, JSON.stringify({ accounts: [] }));
fs.writeFileSync(cacheFile, '{}');

// 必须在 require api 前 stub https(api 顶层即引用 https)
var originalRequest = https.request;
var originalGet = https.get;
var callLog = [];

function respond(statusCode, body) {
    var listeners = { data: [], end: [] };
    var res = {
        statusCode: statusCode,
        on: function(ev, cb) {
            if (ev === 'data') listeners.data.push(cb);
            if (ev === 'end') listeners.end.push(cb);
            return res;
        }
    };
    process.nextTick(function() {
        var chunk = typeof body === 'string' ? body : JSON.stringify(body);
        listeners.data.forEach(function(cb) { cb(chunk); });
        listeners.end.forEach(function(cb) { cb(); });
    });
    return res;
}

function fakeRequest(opts, cb) {
    var method = (opts.method || 'GET').toUpperCase();
    var host = opts.hostname || opts.host || '';
    var pathName = opts.path || '/';
    var url = 'https://' + host + pathName;
    var written = '';
    var req = {
        on: function() { return req; },
        write: function(chunk) { written += chunk; },
        end: function() {
            callLog.push({ method: method, url: url, headers: opts.headers || {} });
            var auth = (opts.headers && (opts.headers.authorization || opts.headers.Authorization)) || '';

            if (pathName.indexOf('/api/auth/login') >= 0) {
                var parsed = {};
                try { parsed = JSON.parse(written || '{}'); } catch (e) { parsed = {}; }
                if (parsed.password !== 'good-pass') return cb(respond(200, { code: 401, msg: '密码错误' }));
                return cb(respond(200, { code: 200, data: { access_token: 'NEW_TOKEN_XYZ' } }));
            }

            // 网页端(bigmodel.cn)仅认网页 JWT;两种失效形态:
            // DEAD_WEB_TOKEN → HTTP 层 401;ENVELOPE_DEAD_TOKEN → HTTP 200 信封业务 code 401
            if (host === 'bigmodel.cn' && pathName.indexOf('/api/monitor/usage/quota/limit') >= 0) {
                if (auth === 'DEAD_WEB_TOKEN') return cb(respond(401, { msg: 'unauthorized' }));
                if (auth === 'ENVELOPE_DEAD_TOKEN') {
                    return cb(respond(200, { code: 401, msg: '登录状态已过期', success: false }));
                }
                return cb(respond(200, { code: 200, data: { limits: [], source: 'web' } }));
            }
            // 开放平台 Key 端点:Authorization 直接放裸 Key
            if (host === 'open.bigmodel.cn' && pathName.indexOf('/api/monitor/usage/quota/limit') >= 0) {
                if (auth === 'GOOD_KEY_123') {
                    return cb(respond(200, { code: 200, msg: '操作成功', data: { limits: [], level: 'lite', source: 'key' } }));
                }
                if (auth === 'BAD_KEY_456') return cb(respond(401, { msg: 'invalid api key' }));
                return cb(respond(403, { msg: 'forbidden' }));
            }
            return cb(respond(404, { msg: 'not found' }));
        }
    };
    return req;
}

https.request = fakeRequest;
https.get = function(urlOrOpts, optionsOrCb, maybeCb) {
    var opts;
    var cb;
    if (typeof urlOrOpts === 'string') {
        var u = new URL(urlOrOpts);
        var optionObj = (typeof optionsOrCb === 'object' && optionsOrCb) || {};
        cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
        opts = { hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: optionObj.headers || {} };
    } else {
        opts = Object.assign({}, urlOrOpts, { method: 'GET' });
        cb = optionsOrCb;
    }
    var req = fakeRequest(opts, cb);
    process.nextTick(function() { req.end(); });
    return req;
};

delete require.cache[require.resolve('../src/config')];
delete require.cache[require.resolve('../src/api')];
var api = require('../src/api');

function baseAccount(overrides) {
    return Object.assign({
        platform: 'glm',
        name: '测试',
        authorization: 'DEAD_WEB_TOKEN',
        organization: 'org-1',
        project: 'proj-1'
    }, overrides || {});
}

test('glmKeyUsageUrl:个人版无参数,团队版带 ?type=2', function() {
    assert.equal(api._glmKeyUsageUrl(baseAccount()), 'https://open.bigmodel.cn/api/monitor/usage/quota/limit');
    assert.equal(api._glmKeyUsageUrl(baseAccount({ teamEdition: true })), 'https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2');
});

test('glmKeyUsageHeaders:裸 Key 鉴权,团队版附带组织/项目头', function() {
    var personal = api._glmKeyUsageHeaders(baseAccount({ usageApiKey: 'GOOD_KEY_123' }));
    assert.equal(personal.authorization, 'GOOD_KEY_123');
    assert.equal(personal['bigmodel-organization'], undefined);
    var team = api._glmKeyUsageHeaders(baseAccount({ usageApiKey: 'GOOD_KEY_123', teamEdition: true }));
    assert.equal(team.authorization, 'GOOD_KEY_123');
    assert.equal(team['bigmodel-organization'], 'org-1');
    assert.equal(team['bigmodel-project'], 'proj-1');
});

test('网页 token 失效时用 usageApiKey 兜底成功', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'GOOD_KEY_123' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, true);
    assert.equal(result.data.source, 'key');
    var keyCalls = callLog.filter(function(c) { return c.url.indexOf('open.bigmodel.cn') >= 0; });
    assert.equal(keyCalls.length, 1);
    assert.equal(keyCalls[0].headers.authorization, 'GOOD_KEY_123');
});

test('网页 token 失效且 Key 兜底也失败时,错误同时包含两端原因', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'BAD_KEY_456' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, false);
    assert.match(result.error, /HTTP 401/);
    assert.match(result.error, /Key 兜底查询失败/);
});

test('网页接口正常时不调用 Key 兜底', async function() {
    callLog = [];
    var account = baseAccount({ authorization: 'ALIVE_WEB_TOKEN', usageApiKey: 'GOOD_KEY_123' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, undefined);
    assert.equal(result.data.source, 'web');
    assert.equal(callLog.filter(function(c) { return c.url.indexOf('open.bigmodel.cn') >= 0; }).length, 0);
});

test('团队版兜底走 ?type=2 并携带组织/项目头', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'GOOD_KEY_123', teamEdition: true });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, true);
    var keyCalls = callLog.filter(function(c) { return c.url.indexOf('open.bigmodel.cn') >= 0; });
    assert.equal(keyCalls.length, 1);
    assert.match(keyCalls[0].url, /quota\/limit\?type=2$/);
    assert.equal(keyCalls[0].headers['bigmodel-organization'], 'org-1');
    assert.equal(keyCalls[0].headers['bigmodel-project'], 'proj-1');
});

test('业务 code 401(HTTP 200 信封)同样命中认证失败判定,优先走自动重登', async function() {
    // 网页接口对失效 token 返回 HTTP 200 + {"code":401,"msg":"登录状态已过期"}
    assert.equal(api._isGlmAuthError(new Error('智谱认证失败(code 401): 登录状态已过期')), true);
    assert.equal(api._isGlmAuthError(new Error('登录状态已过期')), true);
    assert.equal(api._isGlmAuthError(new Error('智谱用量接口: 系统繁忙')), false);
});

test('有账密且配了 Key 的账号,业务 code 401 时先重登而非直接 Key 兜底', async function() {
    callLog = [];
    // 网页端对死 token 返回 200 信封业务 401;重登成功后新 token 返回正常数据
    var account = baseAccount({
        authorization: 'ENVELOPE_DEAD_TOKEN',
        glm_username: 'user1', glm_password: 'good-pass', usageApiKey: 'GOOD_KEY_123'
    });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, undefined);
    assert.equal(result.data.source, 'web');
    var loginCalls = callLog.filter(function(c) { return c.url.indexOf('/api/auth/login') >= 0; });
    assert.equal(loginCalls.length, 1);
    assert.equal(callLog.filter(function(c) { return c.url.indexOf('open.bigmodel.cn') >= 0; }).length, 0);
});

test.after(function() {
    https.request = originalRequest;
    https.get = originalGet;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
