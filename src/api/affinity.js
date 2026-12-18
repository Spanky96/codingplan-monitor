// 账号亲和自动分配:按「公司 IP + 日均用量聚类」为每个访客(来源 IP)指派首选
// 上游账号,落实「一个日均高用量的用户带几个低用量的凑同账号」的分配原则,并定期
// 智能重排。监控端根据账号风控状态分配首选账号，中转站执行并在不可用时回退。
//   中转站 GET /api/ip-usage-snapshot (ACTIVITY_SNAPSHOT_TOKEN 门禁)
//     → 本模块聚类计算 → POST /api/smart-scheduling/affinity (SCHEDULER_SYNC_TOKEN)
//     → 中转站网关选号 Layer 1.4 按请求来源 IP 亲和路由。
// 管理员固定(pin)的绑定重排时保留;全部规则可在 /api/affinity 查看与手动重算。
'use strict';

var fs = require('fs');
var path = require('path');
var { isIP } = require('net');
var { isDeepStrictEqual } = require('util');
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

var status = { lastRunAt: 0, nextRunAt: 0, lastError: '' };
var pending = Promise.resolve();
// 无变化也定期重推一次(默认 12 小时):中转站配置被清/重置时,跳过推送的优化
// 不能让亲和路由静默失效——幂等重写无副作用。
var RESYNC_HOURS = 12;

// ============ 状态持久化(历史轨迹 + 管理员固定) ============

function readState() {
    try {
        var data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('亲和状态文件格式错误');
        return data;
    } catch (err) {
        if (err.code === 'ENOENT') return {};
        throw err;
    }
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

function validIp(ip) {
    return typeof ip === 'string' && !ip.includes('%') && isIP(ip) !== 0;
}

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
        ineligible: !validIp(entry.ip) ? 'IP 无效，走共享池'
            : companyPrefixes.length && !companyPrefixes.some(function(p) { return entry.ip.startsWith(p); }) ? '非公司网段，走共享池'
            : !Number.isFinite(firstSeen) || firstSeen > now - 24 * 3600000 ? '访客未满一天，观察后自动绑定'
            : (entry.requests || 0) < minVisits ? '访问次数过少，走共享池' : ''
    };
}

// 目标账号:智谱个人版,按风控档位排序(干净优先;冻结不参与)。冷静/观测账号
// 只接低用量访客,避免给受限账号加压、拖慢官方解除计时。
function targetAccounts(accounts, now) {
    var tierOrder = { clean: 0, watch: 1, calm: 2, frozen: 3 };
    var byName = new Map();
    // 中转站按名称匹配。同名记录共用一个编组，遵守其中最严格的风控档位。
    for (var a of accounts) {
        if (!a || typeof a.name !== 'string' || (a.platform || 'glm') !== 'glm' || a.teamEdition) continue;
        var name = a.name.trim();
        if (!name) continue;
        var tier = riskTier(a, now) || 'clean';
        if (!byName.has(name) || tierOrder[tier] > tierOrder[byName.get(name).tier]) {
            byName.set(name, { name, tier });
        }
    }
    return Array.from(byName.values())
        .filter(function(t) { return t.tier !== 'frozen'; })
        .sort(function(a, b) {
            return tierOrder[a.tier] - tierOrder[b.tier] || (a.name < b.name ? -1 : 1);
        });
}

// 日均阈值只是地板。固定后仍按干净账号数取前 N 名，避免普通访客一固定就抢占主位。
function markHighUsage(visitors, targets) {
    var slots = targets.filter(function(t) { return t.tier === 'clean'; }).length;
    visitors.sort(function(a, b) {
        return b.dailyTokens - a.dailyTokens || a.ip.localeCompare(b.ip);
    }).forEach(function(v, i) {
        v.highUsage = i < slots && v.dailyTokens >= highDailyTokens;
    });
}

function computeAssignment({ snapshot, accounts, pins = {}, now = Date.now(), previousBindings }) {
    var allVisitors = (snapshot.ips || []).map(function(entry) { return visitorOf(entry, now); });
    var visitors = allVisitors.filter(function(v) { return !v.ineligible; });
    var targets = targetAccounts(accounts, now);
    markHighUsage(visitors, targets);
    var byName = new Map();
    targets.forEach(function(t) {
        t.load = 0;
        t.count = 0;
        t.hasHigh = false;
        byName.set(t.name, t);
    });
    var assigned = {};
    function assign(v, target, role) {
        assigned[v.ip] = { account: target.name, role: role };
        target.load += v.dailyTokens;
        target.count += 1;
        if (v.highUsage) target.hasHigh = true;
    }

    // 已有固定先占位。新固定追加在最后，不得挤掉另一位已固定的访客。
    var droppedPins = [];
    Object.keys(pins).forEach(function(ip) {
        var target = byName.get(pins[ip]);
        var visitor = visitors.find(function(v) { return v.ip === ip; });
        var reason = !target ? '账号已移除、冻结或不存在'
            : !visitor ? '访客已不在快照中或不满足亲和条件'
            : target.count >= maxCohort ? '该账号的固定名额已满' : '';
        if (reason) droppedPins.push({ ip: ip, account: pins[ip], reason: reason });
        else assign(visitor, target, 'pinned');
    });

    // 正常重排先排主用户，再按档位和组内总负载分配其余访客。
    function fill(role, tiers) {
        var high = role === 'high';
        var pool = visitors.filter(function(v) { return !assigned[v.ip] && v.highUsage === high; });
        function slots(t) {
            if (t.count >= maxCohort) return 0;
            return high ? (t.hasHigh ? 0 : 1) : maxCohort - t.count;
        }

        // 手动修改才传 previousBindings。先按档位预留原组名额，再分配空位，
        // 避免跨档移动时逐档挤走无关访客。满组由日均较低的自动访客让位。
        if (previousBindings) {
            var remaining = pool.length;
            tiers.forEach(function(tier) {
                var capacity = targets.reduce(function(sum, t) {
                    return sum + (t.tier === tier ? slots(t) : 0);
                }, 0);
                var keep = Math.min(remaining, capacity);
                remaining -= keep;
                for (var v of pool) {
                    if (!keep) break;
                    var previous = previousBindings[v.ip];
                    var target = previous && byName.get(previous[0]);
                    if (target && target.tier === tier && slots(target)) {
                        assign(v, target, role);
                        keep--;
                    }
                }
            });
        }
        tiers.forEach(function(tier) {
            for (var v of pool) {
                if (assigned[v.ip]) continue;
                var open = targets.filter(function(t) { return t.tier === tier && slots(t); });
                if (!open.length) break;
                if (!high) open.sort(function(a, b) { return a.load - b.load; });
                assign(v, open[0], role);
            }
        });
    }
    fill('high', ['clean']);
    fill('low', ['clean', 'watch', 'calm']);

    var bindings = {}, details = [], unassigned = [];
    allVisitors.forEach(function(v) {
        var a = assigned[v.ip];
        if (v.ineligible || !a) {
            unassigned.push({ ip: v.ip, label: v.label, dailyTokens: v.dailyTokens, todayTokens: v.todayTokens,
                requests: v.requests, eligible: !v.ineligible, highUsage: !!v.highUsage,
                reason: v.ineligible || (v.highUsage ? '高用量主位已满，走共享池' : '编组已满，走共享池') });
            return;
        }
        bindings[v.ip] = [a.account];
        details.push({
            ip: v.ip, account: a.account, role: a.role, highUsage: v.highUsage,
            label: v.label, primaryUser: v.primaryUser,
            dailyTokens: v.dailyTokens, todayTokens: v.todayTokens, requests: v.requests,
            reason: a.role === 'pinned' ? '管理员固定'
                : a.role === 'high' ? '高用量主用户 · 日均 ' + fmtTokens(v.dailyTokens)
                : '自动分配 · 日均 ' + fmtTokens(v.dailyTokens)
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

class PinError extends Error {
    constructor(message, statusCode = 409) {
        super(message);
        this.statusCode = statusCode;
    }
}

function checkPin(edit, plan, targets) {
    var dropped = plan.droppedPins.find(function(p) { return p.ip === edit.ip; });
    if (dropped) throw new PinError(dropped.reason);
    var visitor = plan.details.find(function(d) { return d.ip === edit.ip; });
    if (!visitor.highUsage) return;
    var target = targets.find(function(t) { return t.name === edit.account; });
    if (target.tier !== 'clean') throw new PinError('高用量访客只能固定到正常账号');
    if (plan.details.some(function(d) {
        return d.account === edit.account && d.ip !== edit.ip && d.highUsage && d.role === 'pinned';
    })) throw new PinError('该账号已固定其他高用量访客');
}

// 所有改动先写临时文件。只有中转站确认后，固定关系和已生效的分配才一起对外可见。
async function runAssignment(force, edit) {
    var state = readState();
    var pins = pinsOf(state);
    if (edit) {
        if (!edit.account && !pins[edit.ip]) throw new PinError('该访客未固定，请刷新分配');
        delete pins[edit.ip];
        if (edit.account) pins[edit.ip] = edit.account;
    }
    var snapshot = await fetchIpUsageSnapshot();
    var accounts = readAccounts();
    var now = Date.now();
    var previous = state.current && state.current.bindings;
    var plan = computeAssignment({ snapshot, accounts, pins, now, previousBindings: edit && previous });
    if (edit && edit.account) checkPin(edit, plan, targetAccounts(accounts, now));

    var changed = !isDeepStrictEqual(previous, plan.bindings);
    var stale = !state.lastPushedAt || now - state.lastPushedAt > RESYNC_HOURS * 3600000;
    // 上一轮连接超时可能发生在中转站写入之后，下次成功时应重新对齐双方状态。
    var push = force || changed || stale || !!status.lastError;
    // 即使跳过推送也要刷新用量及资格，失效的固定不能在账号重新出现时自动复活。
    plan.droppedPins.forEach(function(p) { delete pins[p.ip]; });
    state.pins = pins;
    state.current = plan;
    if (push) state.lastPushedAt = now;
    if (push || plan.droppedPins.length) {
        var action = edit ? edit.ip + (edit.account ? ' 固定到 ' + edit.account : ' 解除固定')
            : !push ? '清理失效固定' : changed ? '重新分配' : '重推同步';
        state.history = state.history || [];
        state.history.unshift({ at: now, summary: plan.summary, changed: changed,
            note: action + ' · 绑定 ' + plan.summary.bound + '/' + plan.summary.visitors
                + ' · 高 ' + plan.summary.high + ' 低 ' + plan.summary.low + ' 固定 ' + plan.summary.pinned });
        state.history = state.history.slice(0, 50);
    }
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    var temp = stateFile + '.tmp';
    try {
        fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
        var relay = push ? await pushAssignment(plan.bindings) : undefined;
        fs.renameSync(temp, stateFile);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    status.lastRunAt = Date.now();
    status.lastError = '';
    return { changed: changed, plan: plan, pushed: push, relay: relay };
}

// 每次改绑从上一轮已提交的状态开始。多个管理员同时保存时不能合并请求或覆盖别人的更改。
function enqueue(force, edit) {
    var result = pending.then(function() { return runAssignment(force, edit); });
    pending = result.catch(function(err) {
        if (err instanceof PinError) return;
        status.lastError = err.message;
        status.lastRunAt = Date.now();
    });
    return result;
}

function recompute({ force = false } = {}) {
    return enqueue(force);
}

async function setPin(ip, account) {
    if (!validIp(ip)) throw new PinError('访客 IP 无效', 400);
    if (account !== null && (typeof account !== 'string' || !account.trim())) throw new PinError('账号名无效', 400);
    return enqueue(true, { ip, account });
}

function start() {
    // 未配置中转站时不开定时器,避免每轮都记录一次注定失败的「上次运行失败」
    if (!(rebalanceHours > 0) || !config.relayEnabled) return;
    var period = rebalanceHours * 3600000;
    var next = Date.now() + period;
    var first = setTimeout(function() {
        status.nextRunAt = next;
        recompute().catch(function() {});
    }, 45000);
    if (typeof first.unref === 'function') first.unref();
    var timer = setInterval(function() {
        status.nextRunAt = Date.now() + period;
        recompute().catch(function() {});
    }, period);
    if (typeof timer.unref === 'function') timer.unref();
    status.nextRunAt = Date.now() + 45000;
}

function overview() {
    var state = readState();
    var targets = targetAccounts(readAccounts(), Date.now());
    // 兼容升级前的已推送方案。实际保存会再拉最新快照并重新校验。
    if (state.current) {
        var overflow = (state.current.unassigned || []).filter(function(v) {
            if (v.eligible == null) v.eligible = /^编组已满/.test(v.reason);
            return v.eligible;
        });
        markHighUsage((state.current.details || []).concat(overflow), targets);
    }
    return {
        autoEnabled: rebalanceHours > 0,
        intervalHours: rebalanceHours,
        targets: targets,
        lastPushedAt: state.lastPushedAt || 0,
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

module.exports = { start, recompute, setPin, overview, computeAssignment, fetchIpUsageSnapshot, PinError };
