'use strict';

var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

// 未托管账号的 /api/weights 也要感知官方风控等级:冷静/观测封顶,冻结与耗尽同口径清零。
var fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-usage-weights-risk-'));
var accountsFile = path.join(fixtureDir, 'accounts.json');
var cacheFile = path.join(fixtureDir, 'usage-cache.json');
var NOW = Date.now();
var FRESH = NOW - 3600000;
var STALE = NOW - 48 * 3600000;

function account(name, riskLevel, checkedAt) {
    var acc = { name: name, platform: 'glm', isPublic: true,
        weightConfig: { defaultWeight: 1, strategy: 'A', value: 10 } };
    if (riskLevel) acc.risk = { level: riskLevel, text: '(' + riskLevel + ')x', checkedAt: checkedAt || FRESH };
    return acc;
}

fs.writeFileSync(accountsFile, JSON.stringify({ accounts: [
    account('calm-3', 3),
    account('watch-9', 9),
    account('frozen-4', 4),
    account('stale-3', 3, STALE),
    account('clean', null)
] }));
// 健康用量窗口 → 基础分 6,固定权重策略 A 输出 10:封顶效果才可观察
var healthy = {};
[0, 1, 2, 3, 4].forEach(function(i) {
    healthy[i] = { time: NOW, result: {
        name: ['calm-3', 'watch-9', 'frozen-4', 'stale-3', 'clean'][i],
        platform: 'glm', success: true, cachedAt: NOW,
        data: { limits: [{ unit: 3, percentage: 0 }, { unit: 6, percentage: 0 }] }
    } };
});
fs.writeFileSync(cacheFile, JSON.stringify(healthy));

process.env.ACCOUNTS_FILE = accountsFile;
process.env.USAGE_CACHE_FILE = cacheFile;
process.env.ADMIN_PASSWORD = 'test-password';

var registerApi = require('../src/api');

function captureRoutes() {
    var routes = {};
    var app = {};
    ['get', 'post', 'put', 'patch', 'delete'].forEach(function(method) {
        app[method] = function(route) {
            routes[method + ' ' + route] = Array.prototype.slice.call(arguments, 1);
        };
    });
    registerApi(app);
    return routes;
}

function fetchWeights() {
    var handler = captureRoutes()['get /api/weights'][0];
    var response;
    handler({ query: { password: 'test-password' } }, {
        json: function(body) { response = body; },
        status: function() { return this; },
        set: function() { return this; }
    });
    return response;
}

test('risk levels cap unmanaged accounts in the exported weights', function() {
    var weights = fetchWeights();
    assert.equal(weights['calm-3'], 1, '冷静档权重封顶 1,固定权重策略不得复活');
    assert.equal(weights['watch-9'], 2, '观测档权重封顶 2');
    assert.equal(weights['frozen-4'], 0, '冻结/封禁权重恒为 0');
    assert.equal(weights['stale-3'], 10, '过期读数不参与联动,按原权重策略导出');
    assert.equal(weights['clean'], 10, '无风控读数的账号不受影响');
});
