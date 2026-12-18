// 账号亲和自动分配:按「公司 IP + 日均用量聚类」为每个访客(来源 IP)指派首选
// 上游账号,落实「一个日均高用量的用户带几个低用量的凑同账号」的分配原则,并定期
// 智能重排。分配大脑在监控端(只有这里知道账号风控状态:冷静/冻结的账号不接收新
// 绑定),执行在中转站——与智能调度同一架构。数据链路:
//   中转站 GET /api/ip-usage-snapshot (ACTIVITY_SNAPSHOT_TOKEN 门禁)
//     → 本模块聚类计算 → POST /api/smart-scheduling/affinity (SCHEDULER_SYNC_TOKEN)
//     → 中转站网关选号 Layer 1.4 按请求来源 IP 亲和路由。
// 管理员固定(pin)的绑定重排时保留;全部规则可在 /api/affinity 查看与手动重算。
'use strict';

var fs = require('fs');
var path = require('path');
var config = require('../config');
var { httpGetJSON } = require('../lib/http');
var { readAccounts } = require('./accounts');
var { riskTier } = require('../scheduler/adaptation');

var stateFile = path.join(path.dirname(config.accountsFile), 'affinity-state.json');

// 可调参数(env 覆盖),与文档保持一致
function intEnv(name, fallback) {
    var parsed = parseInt(process.env[name], 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
var windowDays = Math.max(1, intEnv('AFFINITY_WINDOW_DAYS', 7));
var highDailyTokens = intEnv('AFFINITY_HIGH_DAILY_TOKENS', 20000);
var maxCohort = intEnv('AFFINITY_MAX_COHORT', 5);
var minVisits = intEnv('AFFINITY_MIN_VISITS', 5);
var rebalanceHoursRaw = process.env.AFFINITY_REBALANCE_HOURS;
var rebalanceHours = rebalanceHoursRaw != null && String(rebalanceHoursRaw).trim() !== ''
    ? (parseInt(rebalanceHoursRaw, 10) || 0) : 24;
// 公司内网/出口网段前缀:配置了才做网段过滤(命中才参与绑定)。留空(默认)=
// 不按网段过滤,信任活跃度判定——真实部署里访客多走公网域名,出口是运营商 IP,
// 前缀过滤反而会把所有人挡在外面。
var companyPrefixes = (process.env.AFFINITY_COMPANY_IP_PREFIXES || '')
    .split(',').map(function(p) { return p.trim(); }).filter(Boolean);

var status = { lastRunAt: 0, nextRunAt: 0, lastError: '', lastSummary: null, pushedAt: 0 };
var running = null;
// 无变化也定期重推一次(默认 12 小时):中转站配置被清/重置时,跳过推送的优化
// 不能让亲和路由静默失效——幂等重写无副作用。
var RESYNC_HOURS = 12;

// ============ 状态持久化(历史轨迹 + 管理员固定) ============

function readState() {
    try {
        var data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        return data && typeof data === 'object' ? data : {};
    } catch (err) {
        return {};
    }
}

function writeState(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    var temp = stateFile + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temp, stateFile);
}

function pinsOf(state) {
    return (state && state.pins) || {};
}

// ============ 快照拉取 ============

async function fetchIpUsageSnapshot() {
    if (!config.relayEnabled) throw new Error('未配置 SUB2API_BASE_URL,亲和分配不可用');
    // limit 拉高到 2000;达到上限时 computeAssignment 会标记快照可能被截断
    var url = config.sub2apiBaseUrl + '/api/ip-usage-snapshot?days=' + windowDays + '&limit=2000';
    if (config.relaySnapshotToken) url += '&token=' + encodeURIComponent(config.relaySnapshotToken);
    var envelope = await httpGetJSON(url, 15000);
    if (!envelope || envelope.code !== 0 || !envelope.data || !Array.isArray(envelope.data.ips)) {
        throw new Error('中转站 IP 用量快照无效');
    }
    return envelope.data;
}

// ============ 聚类计算(纯函数,可测) ============

// 每访客的日均用量与身份标签。公司网段 + 达到最小访问次数才参与绑定;
// 一个 IP 通常对应一名员工,主用户取请求最多的中转用户。
function visitorOf(entry, now) {
    var primary = (entry.users || [])[0] || {};
    var label = primary.username || primary.email || '';
    var firstSeen = entry.first_seen ? Date.parse(entry.first_seen) : NaN;
    var seenDays = Math.max(1, Math.min(windowDays, Number.isFinite(firstSeen) ? Math.ceil((now - firstSeen) / 86400000) : windowDays));
    return {
        ip: entry.ip,
        label: label || entry.ip,
        primaryUser: { user_id: primary.user_id || 0, username: primary.username || '', email: primary.email || '' },
        requests: entry.requests || 0,
        todayTokens: entry.today_tokens || 0,
        dailyTokens: Math.round((entry.total_tokens || 0) / seenDays),
        company: !companyPrefixes.length || companyPrefixes.some(function(prefix) { return entry.ip.indexOf(prefix) === 0; }),
        recurring: Number.isFinite(firstSeen) && firstSeen <= now - 24 * 3600000,
        active: (entry.requests || 0) >= minVisits
    };
}

// 目标账号:智谱个人版,按风控档位排序(干净优先;冻结不参与)。冷静/观测账号
// 只接低用量访客,避免给受限账号加压、拖慢官方解除计时。
function targetAccounts(accounts, now) {
    var tierOrder = { clean: 0, watch: 1, calm: 2 };
    return accounts
        .filter(function(a) { return (a.platform || 'glm') === 'glm' && !a.teamEdition; })
        .map(function(a) {
            var tier = riskTier(a, now) || 'clean';
            // 冻结/封禁账号不参与分配(返回 null 后过滤)
            if (tier === 'frozen') return null;
            return { name: a.name, tier: tier, capacity: tier === 'clean' ? 1 : tier === 'watch' ? 0.7 : 0.35 };
        })
        .filter(Boolean)
        .sort(function(a, b) {
            return tierOrder[a.tier] - tierOrder[b.tier] || (a.name < b.name ? -1 : 1);
        });
}

// 聚类:高用量用户优先独占干净账号(每账号至多 1 个高用量主用户),低用量用户
// 按负载/容量比凑进已有账号(凑一起),超过编组上限的访客不绑定(共享池兜底)。
function computeAssignment({ snapshot, accounts, pins = {}, now = Date.now() }) {
    var allVisitors = (snapshot.ips || []).map(function(entry) { return visitorOf(entry, now); })
        .sort(function(a, b) { return b.dailyTokens - a.dailyTokens; });
    var visitors = allVisitors.filter(function(v) { return v.active && v.company && v.recurring; });
    var targets = targetAccounts(accounts, now);
    var byName = {};
    targets.forEach(function(t) { byName[t.name] = t; });

    var assigned = {};      // ip -> {account, role}
    var load = {}, cohort = {}, highs = {};
    targets.forEach(function(t) { load[t.name] = 0; cohort[t.name] = 0; highs[t.name] = 0; });

    // 1. 管理员固定优先;固定到已冻结/移除账号的钉子丢弃并说明
    var droppedPins = [];
    Object.keys(pins).forEach(function(ip) {
        var target = byName[pins[ip]];
        var visitor = visitors.find(function(v) { return v.ip === ip; });
        if (target && visitor) {
            assigned[ip] = { account: target.name, role: 'pinned' };
            load[target.name] += visitor.dailyTokens; cohort[target.name] += 1;
            if (visitor.dailyTokens >= highDailyTokens) highs[target.name] += 1;
        } else if (!target) {
            droppedPins.push({ ip: ip, account: pins[ip], reason: '账号已移除、冻结或不存在' });
        } else {
            droppedPins.push({ ip: ip, account: pins[ip], reason: '该访客已不活跃或离开公司网段' });
        }
    });

    // 2. 高用量主用户:干净账号每账号至多 1 个,按日均用量降序与账号顺序一一配对
    // 「一个日均高用量的带几个用量低的凑一起」。地板阈值只防止把近零用量的访客
    // 推上主用户位;高/低的分位主要由干净账号数决定。
    var highSlots = targets.filter(function(t) { return t.capacity >= 1 && highs[t.name] < 1 && cohort[t.name] < maxCohort; });
    var highPool = visitors.filter(function(v) { return !assigned[v.ip] && v.dailyTokens >= highDailyTokens; });
    highPool.slice(0, highSlots.length).forEach(function(visitor, i) {
        var target = highSlots[i];
        assigned[visitor.ip] = { account: target.name, role: 'high' };
        load[target.name] += visitor.dailyTokens;
        cohort[target.name] += 1; highs[target.name] += 1;
    });
    var lowPool = visitors.filter(function(v) { return !assigned[v.ip]; });

    // 3. 低用量访客:凑进负载/容量最低、编组未满的账号
    lowPool.forEach(function(visitor) {
        var open = targets.filter(function(t) { return cohort[t.name] < maxCohort; })
            // 档位优先(干净 > 观测 > 冷静),再按负载/容量比:冷静账号编组满员前
            // 不承接新访客,给官方「恢复正常使用」计时留出干净的行为窗口
            .sort(function(a, b) {
                var rank = { clean: 0, watch: 1, calm: 2 };
                return rank[a.tier] - rank[b.tier]
                    || (load[a.name] / a.capacity) - (load[b.name] / b.capacity)
                    || (a.name < b.name ? -1 : 1);
            });
        if (!open.length) return;
        var target = open[0];
        assigned[visitor.ip] = { account: target.name, role: 'low' };
        load[target.name] += visitor.dailyTokens;
        cohort[target.name] += 1;
    });

    var bindings = {}, details = [], unassigned = [];
    allVisitors.forEach(function(v) {
        if (!v.active || !v.company || !v.recurring) {
            unassigned.push({ ip: v.ip, label: v.label, dailyTokens: v.dailyTokens, requests: v.requests,
                reason: !v.company ? '非公司网段,走共享池' : !v.recurring ? '访客未满一天,观察后自动绑定' : '访问次数过少,走共享池' });
            return;
        }
        var a = assigned[v.ip];
        if (!a) {
            unassigned.push({ ip: v.ip, label: v.label, dailyTokens: v.dailyTokens, requests: v.requests,
                reason: '编组已满,走共享池' });
            return;
        }
        bindings[v.ip] = [a.account];
        details.push({
            ip: v.ip, account: a.account, role: a.role,
            label: v.label, primaryUser: v.primaryUser,
            dailyTokens: v.dailyTokens, todayTokens: v.todayTokens, requests: v.requests,
            reason: a.role === 'pinned' ? '管理员固定'
                : a.role === 'high' ? '日均 ' + fmtTokens(v.dailyTokens) + ',独占账号(高用量主用户)'
                : '日均 ' + fmtTokens(v.dailyTokens) + ',凑同账号(低用量)'
        });
    });
    details.sort(function(a, b) { return a.account === b.account ? b.dailyTokens - a.dailyTokens : (a.account < b.account ? -1 : 1); });

    return {
        assignedAt: new Date(now).toISOString(),
        windowDays: windowDays, companyPrefixes: companyPrefixes,
        highDailyTokens: highDailyTokens, maxCohort: maxCohort, minVisits: minVisits,
        bindings: bindings, details: details,
        unassigned: unassigned,
        droppedPins: droppedPins,
        summary: { visitors: visitors.length, bound: Object.keys(bindings).length,
            high: details.filter(function(d) { return d.role === 'high'; }).length,
            low: details.filter(function(d) { return d.role === 'low'; }).length,
            pinned: details.filter(function(d) { return d.role === 'pinned'; }).length,
            targets: targets.length,
            snapshotTruncated: (snapshot.ips || []).length >= 2000 }
    };
}

function fmtTokens(n) {
    if (!(n > 0)) return '0';
    if (n >= 1000000000) return (n / 1000000000).toFixed(1) + 'B';
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000) return Math.round(n / 1000) + 'K';
    return String(n);
}

// ============ 推送与重排 ============

async function pushAssignment(bindings) {
    if (!config.schedulerSyncToken) throw new Error('未配置 SCHEDULER_SYNC_TOKEN,无法推送亲和分配');
    var res = await fetch(config.sub2apiBaseUrl + '/api/smart-scheduling/affinity', {
        method: 'POST',
        headers: { 'X-Scheduler-Token': config.schedulerSyncToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: Date.now(), source: 'glm-usage', assigned_at: new Date().toISOString(), bindings: bindings }),
        signal: AbortSignal.timeout(15000)
    });
    var envelope = await res.json().catch(function() { return null; });
    if (!res.ok || !envelope || envelope.code !== 0) {
        throw new Error('中转站亲和推送失败: HTTP ' + res.status + ' ' + ((envelope && envelope.message) || ''));
    }
    return envelope.data || {};
}

// 一轮完整重排:拉快照 → 聚类(尊重固定) → 推送 → 记录历史。
// 分配结果无变化时跳过推送,避免每次都打扰中转站。
async function recompute({ force = false } = {}) {
    if (running) return running;
    running = (async function() {
        var state = readState();
        var snapshot = await fetchIpUsageSnapshot();
        var plan = computeAssignment({ snapshot: snapshot, accounts: readAccounts(), pins: pinsOf(state), now: Date.now() });
        var previous = state.current ? JSON.stringify(state.current.bindings || {}) : '';
        var next = JSON.stringify(plan.bindings);
        var changed = previous !== next;
        // 距上次成功推送超过重推窗口时,即使绑定无变化也重推一次(幂等):
        // 中转站配置被清空/重置时,跳过推送的优化不能让亲和路由静默失效
        var stalePush = !(state.lastPushedAt > 0) || Date.now() - state.lastPushedAt > RESYNC_HOURS * 3600000;
        if (!changed && !force && !stalePush) {
            status.lastRunAt = Date.now();
            status.nextRunAt = rebalanceHours > 0 ? Date.now() + rebalanceHours * 3600000 : 0;
            status.lastSummary = plan.summary;
            status.lastError = '';
            return { changed: false, plan: plan, pushed: false };
        }
        var pushed = await pushAssignment(plan.bindings);
        status.lastRunAt = Date.now();
        status.nextRunAt = rebalanceHours > 0 ? Date.now() + rebalanceHours * 3600000 : 0;
        status.lastSummary = plan.summary;
        status.pushedAt = Date.now();
        status.lastError = '';
        state.current = plan;
        state.lastPushedAt = Date.now();
        state.history = (state.history || []);
        state.history.unshift({ at: Date.now(), summary: plan.summary, changed: changed,
            note: (changed ? '' : '重推同步 · ') + '绑定 ' + plan.summary.bound + '/' + plan.summary.visitors
                + ' · 高 ' + plan.summary.high + ' 低 ' + plan.summary.low + ' 固定 ' + plan.summary.pinned });
        state.history = state.history.slice(0, 50);
        writeState(state);
        return { changed: changed, plan: plan, pushed: true, relay: pushed };
    })().catch(function(err) {
        status.lastError = err.message;
        status.lastRunAt = Date.now();
        throw err;
    }).finally(function() { running = null; });
    return running;
}

// 管理员固定/解除固定后立即重算推送
async function setPin(ip, account) {
    // 先等在途重排结束:并发重排会把启动快照里的旧状态整体写回,覆盖刚写入的固定
    if (running) {
        try { await running; } catch (err) { /* 上一轮失败不阻塞本轮固定 */ }
    }
    var state = readState();
    state.pins = state.pins || {};
    if (account) state.pins[ip] = account;
    else delete state.pins[ip];
    writeState(state);
    var result = await recompute({ force: true });
    return result;
}

function start() {
    // 未配置中转站时不开定时器,避免每轮都记录一次注定失败的「上次运行失败」
    if (!(rebalanceHours > 0) || !config.relayEnabled) return;
    var first = setTimeout(function() { recompute().catch(function() {}); }, 45000);
    if (typeof first.unref === 'function') first.unref();
    var timer = setInterval(function() { recompute().catch(function() {}); }, rebalanceHours * 3600000);
    if (typeof timer.unref === 'function') timer.unref();
    status.nextRunAt = Date.now() + 45000;
}

function overview() {
    var state = readState();
    return {
        autoEnabled: rebalanceHours > 0,
        intervalHours: rebalanceHours,
        lastRunAt: status.lastRunAt || (state.current ? (state.current.assignedAt ? Date.parse(state.current.assignedAt) : 0) : 0),
        nextRunAt: status.nextRunAt,
        lastError: status.lastError,
        relayConfigured: config.relayEnabled && !!config.schedulerSyncToken,
        config: { windowDays: windowDays, companyPrefixes: companyPrefixes, highDailyTokens: highDailyTokens,
            maxCohort: maxCohort, minVisits: minVisits },
        pins: pinsOf(state),
        current: state.current || null,
        history: state.history || []
    };
}

module.exports = { start, recompute, setPin, overview, computeAssignment, fetchIpUsageSnapshot };
