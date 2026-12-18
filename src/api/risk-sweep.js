// 风控批量巡检:后台定时拉取所有智谱个人版账号的官方风控等级
// (bigmodel risk/info,与 /api/risk/:index 完全同口径),回写 accounts.json
// 与内存用量缓存,并按「账号×等级×北京日」去重留存历史趋势。
// 历史与账号文件同目录 risk-history.json;账号删除后历史同步清理。
// RISK_SWEEP_INTERVAL_MINUTES 控制间隔(默认 240 分钟;0 关闭)。
var fs = require('fs');
var path = require('path');
var config = require('../config');
var { httpsGet } = require('../lib/http');
var { readAccounts, writeAccounts } = require('./accounts');
var { patchCachedResult } = require('./cache');
var {
    makeHeaders, riskInfoUrl, glmApiJson, parseGlmRisk, persistGlmRisk
} = require('./platforms/glm');

var historyFile = path.join(path.dirname(config.accountsFile), 'risk-history.json');
var rawInterval = process.env.RISK_SWEEP_INTERVAL_MINUTES;
var minutes = rawInterval != null && String(rawInterval).trim() !== '' ? parseInt(rawInterval, 10) : 240;
var intervalMs = Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 1440) * 60000 : 0;
// 每账号每等级每天一条;上限约覆盖一年的等级轨迹
var MAX_ENTRIES_PER_ACCOUNT = 400;

var status = { intervalMinutes: intervalMs / 60000, lastSweepAt: 0, nextSweepAt: 0, checked: 0, failed: 0, flagged: 0, errors: [] };
var sweeping = null;

// 北京日期(YYYY-MM-DD):与看板的今日切分保持同一口径
function beijingDay(ts) {
    return new Date(ts + 8 * 3600000).toISOString().slice(0, 10);
}

function readHistory() {
    try {
        var data = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (err) {
        return {};
    }
}

function writeHistory(history) {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true });
    var temp = historyFile + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(history, null, 2), { mode: 0o600 });
    fs.renameSync(temp, historyFile);
}

// 同日同等级只刷新时间戳;跨天或等级变化追加一条,便于观察等级升降轨迹
function recordLevel(history, name, level, now) {
    var list = history[name] || (history[name] = []);
    var day = beijingDay(now);
    var last = list[list.length - 1];
    if (last && last.day === day && last.level === level) {
        last.t = now;
        return;
    }
    list.push({ day: day, t: now, level: level });
    if (list.length > MAX_ENTRIES_PER_ACCOUNT) history[name] = list.slice(-MAX_ENTRIES_PER_ACCOUNT);
}

function eligibleForSweep(account) {
    return (account.platform || 'glm') === 'glm' && !account.teamEdition;
}

// 拉一个账号的风控并回写(与 /api/risk/:index 共用 glm.js 的解析与持久化口径)
async function checkOne(account, index, now) {
    var json = await glmApiJson(account, index, function(acc) {
        return httpsGet(riskInfoUrl(), makeHeaders(acc), { timeoutMs: 15000 });
    });
    var parsed = parseGlmRisk(json);
    persistGlmRisk(index, account, parsed, now);
    return { level: parsed.level || null, flagged: !!parsed.text };
}

async function sweepOnce() {
    if (sweeping) return sweeping;
    sweeping = (async function() {
        var jobs = readAccounts().map(function(a, i) { return { a: a, i: i }; })
            .filter(function(j) { return eligibleForSweep(j.a); });
        var history = readHistory();
        var errors = [];
        var flagged = 0;
        var failed = 0;
        // 与调度器的用量刷新一致:最多两个官方请求在途
        var cursor = 0;
        await Promise.all([0, 1].map(async function() {
            while (cursor < jobs.length) {
                var job = jobs[cursor++];
                var now = Date.now();
                try {
                    var result = await checkOne(job.a, job.i, now);
                    if (result.flagged) flagged++;
                    recordLevel(history, job.a.name, result.level, now);
                } catch (err) {
                    failed++;
                    errors.push({ name: job.a.name, error: err.message });
                }
            }
        }));
        // 账号删除/改名后清掉对应历史,避免文件无限膨胀
        var live = {};
        readAccounts().forEach(function(a) { if (eligibleForSweep(a)) live[a.name] = true; });
        Object.keys(history).forEach(function(name) { if (!live[name]) delete history[name]; });
        try { writeHistory(history); } catch (err) { failed++; errors.push({ name: 'risk-history', error: err.message }); }
        status.lastSweepAt = Date.now();
        status.nextSweepAt = intervalMs > 0 ? Date.now() + intervalMs : 0;
        status.checked = jobs.length;
        status.failed = failed;
        status.flagged = flagged;
        status.errors = errors.slice(0, 10);
        return { checked: jobs.length, failed: failed, flagged: flagged, errors: errors };
    })().finally(function() { sweeping = null; });
    return sweeping;
}

function start() {
    if (!(intervalMs > 0)) return;
    var first = setTimeout(function() { sweepOnce().catch(function() {}); }, 30000);
    if (typeof first.unref === 'function') first.unref();
    var timer = setInterval(function() { sweepOnce().catch(function() {}); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    status.nextSweepAt = Date.now() + 30000;
}

function sweepStatus() {
    return {
        intervalMinutes: status.intervalMinutes,
        lastSweepAt: status.lastSweepAt,
        nextSweepAt: status.nextSweepAt,
        checked: status.checked,
        failed: status.failed,
        flagged: status.flagged,
        errors: status.errors
    };
}

module.exports = { start, sweepOnce, sweepStatus };
