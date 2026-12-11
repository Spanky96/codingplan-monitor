'use strict';

// GLM 凭证兜底(网页 JWT → API Key):网页登录态失效且无账密时,把鉴权头换成
// usageApiKey 重试同一请求。覆盖:用量兜底/兜底失败合并报错/网页正常不走兜底/
// 信封 code 401 优先自动重登/到期与通用接口(glmApiJson)兜底/非认证错误不重试。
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

// 鉴权值语义:DEAD_WEB_TOKEN → HTTP 401;ENVELOPE_DEAD_TOKEN → HTTP 200 + 业务 code 401;
// GOOD_KEY_123(以 API Key 作 authorization)→ 正常数据;BAD_KEY_456 → HTTP 401;其余同 GOOD。
function authRespond(pathName, auth) {
    if (auth === 'DEAD_WEB_TOKEN') return respond(401, { msg: 'unauthorized' });
    if (auth === 'ENVELOPE_DEAD_TOKEN') return respond(200, { code: 401, msg: '登录状态已过期', success: false });
    if (auth === 'BAD_KEY_456') return respond(401, { msg: 'invalid api key' });
    if (pathName.indexOf('/api/monitor/usage/quota/limit') >= 0) {
        return respond(200, { code: 200, data: { limits: [], level: 'lite' } });
    }
    if (pathName.indexOf('/api/biz/trial-cards/current-user') >= 0) {
        return respond(200, { code: 200, data: { expireTime: '2027-06-14 10:00:00', inviteCode: 'X' } });
    }
    if (pathName.indexOf('/api/biz/subscription/list') >= 0) {
        return respond(200, { code: 200, data: [{ status: 'VALID', valid: '2026-12-01 10:00:00-2027-03-01 10:00:00', autoRenew: 1 }] });
    }
    if (pathName.indexOf('/api/biz/customer/risk/info') >= 0) {
        return respond(200, { code: 200, data: 0, success: true });
    }
    return respond(200, { code: 200, data: { ok: true } });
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

            return cb(authRespond(pathName, auth));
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

test('glmEnvelopeAuthFailed:仅业务 code 401/403 判认证失败', function() {
    assert.equal(api._glmEnvelopeAuthFailed({ code: 401, msg: '登录状态已过期' }), true);
    assert.equal(api._glmEnvelopeAuthFailed({ code: 403 }), true);
    assert.equal(api._glmEnvelopeAuthFailed({ code: 200, data: 0 }), false);
    assert.equal(api._glmEnvelopeAuthFailed({ total: 0, rows: [], code: 200 }), false);
    assert.equal(api._glmEnvelopeAuthFailed(null), false);
});

test('业务 code 401(HTTP 200 信封)命中认证失败判定', function() {
    assert.equal(api._isGlmAuthError(new Error('智谱认证失败(code 401): 登录状态已过期')), true);
    assert.equal(api._isGlmAuthError(new Error('登录状态已过期')), true);
    assert.equal(api._isGlmAuthError(new Error('智谱用量接口: 系统繁忙')), false);
});

test('网页 token 失效时用 usageApiKey 兜底成功(同 URL 换鉴权头)', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'GOOD_KEY_123' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, true);
    assert.equal(result.data.level, 'lite');
    var quotaCalls = callLog.filter(function(c) { return c.url.indexOf('/api/monitor/usage/quota/limit') >= 0; });
    assert.equal(quotaCalls.length, 2);
    assert.equal(quotaCalls[1].headers.authorization, 'GOOD_KEY_123');
});

test('网页 token 失效且 Key 兜底也失败时,错误同时包含两端原因', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'BAD_KEY_456' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, false);
    assert.match(result.error, /HTTP 401/);
    assert.match(result.error, /Key 兜底失败/);
});

test('网页接口正常时不调用 Key 兜底', async function() {
    callLog = [];
    var account = baseAccount({ authorization: 'ALIVE_WEB_TOKEN', usageApiKey: 'GOOD_KEY_123' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, undefined);
    var quotaCalls = callLog.filter(function(c) { return c.url.indexOf('/api/monitor/usage/quota/limit') >= 0; });
    assert.equal(quotaCalls.length, 1);
});

test('有账密且配了 Key 的账号,业务 code 401 时先重登而非直接 Key 兜底', async function() {
    callLog = [];
    var account = baseAccount({
        authorization: 'ENVELOPE_DEAD_TOKEN',
        glm_username: 'user1', glm_password: 'good-pass', usageApiKey: 'GOOD_KEY_123'
    });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, undefined);
    var loginCalls = callLog.filter(function(c) { return c.url.indexOf('/api/auth/login') >= 0; });
    assert.equal(loginCalls.length, 1);
    assert.equal(callLog.filter(function(c) { return c.url.indexOf('/api/monitor/usage/quota/limit') >= 0; }).length, 2);
});

test('fetchGLMExpire 走 Key 兜底:到期时间与自动续费均可用', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'GOOD_KEY_123' });
    var result = await api._fetchGLMExpire(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.expireTime, '2027-06-14 10:00:00');
    assert.equal(result.autoRenew, true);
    // trial-cards 与 subscription/list 各自:web 失败一次 + key 成功一次
    assert.equal(callLog.filter(function(c) { return c.url.indexOf('/api/biz/trial-cards/current-user') >= 0; }).length, 2);
    assert.equal(callLog.filter(function(c) { return c.url.indexOf('/api/biz/subscription/list') >= 0; }).length, 2);
});

test('glmApiJson 通用接口(如风控)同样支持 Key 兜底', async function() {
    callLog = [];
    var { httpsGet } = require('../src/lib/http');
    var account = baseAccount({ usageApiKey: 'GOOD_KEY_123' });
    var json = await api._glmApiJson(account, 0, function(acc) {
        return httpsGet('https://bigmodel.cn/api/biz/customer/risk/info', {
            accept: 'application/json, text/plain, */*',
            authorization: acc.authorization,
            'bigmodel-organization': acc.organization,
            'bigmodel-project': acc.project
        });
    });
    assert.equal(json.code, 200);
    assert.equal(json.data, 0);
    var riskCalls = callLog.filter(function(c) { return c.url.indexOf('/api/biz/customer/risk/info') >= 0; });
    assert.equal(riskCalls.length, 2);
    assert.equal(riskCalls[1].headers.authorization, 'GOOD_KEY_123');
});

test('非认证类错误(HTTP 500)不触发 Key 兜底', async function() {
    callLog = [];
    // 临时把 500 注入 stub:DEAD_500_TOKEN → HTTP 500
    var account = baseAccount({ authorization: 'DEAD_500_TOKEN', usageApiKey: 'GOOD_KEY_123' });
    await assert.rejects(function() {
        return api._glmApiJson(account, 0, function(acc) {
            // 直接抛出网络层错误形态
            return Promise.reject(new Error('HTTP 500: server error'));
        });
    }, function(err) {
        return /HTTP 500/.test(err.message) && !/Key 兜底/.test(err.message);
    });
});

test('仅 Key 接入(无网页 Token)直接走 Key,不发起网页请求', async function() {
    callLog = [];
    var account = baseAccount({ authorization: '', usageApiKey: 'GOOD_KEY_123' });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, true);
    assert.equal(result.data.level, 'lite');
    var quotaCalls = callLog.filter(function(c) { return c.url.indexOf('/api/monitor/usage/quota/limit') >= 0; });
    assert.equal(quotaCalls.length, 1);
    assert.equal(quotaCalls[0].headers.authorization, 'GOOD_KEY_123');
});

test('团队版账号的 Key 兜底请求保持 ?type=2 与组织/项目头', async function() {
    callLog = [];
    var account = baseAccount({ usageApiKey: 'GOOD_KEY_123', teamEdition: true });
    var result = await api._fetchGLMUsage(account, 0);
    assert.equal(result.success, true);
    assert.equal(result.viaApiKey, true);
    var quotaCalls = callLog.filter(function(c) { return c.url.indexOf('/api/monitor/usage/quota/limit') >= 0; });
    assert.equal(quotaCalls.length, 2);
    assert.match(quotaCalls[1].url, /quota\/limit\?type=2$/);
    assert.equal(quotaCalls[1].headers['bigmodel-organization'], 'org-1');
    assert.equal(quotaCalls[1].headers['bigmodel-project'], 'proj-1');
});

test.after(function() {
    https.request = originalRequest;
    https.get = originalGet;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
