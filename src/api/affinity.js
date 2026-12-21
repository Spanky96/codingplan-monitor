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
var { read: readSchedulerState } = require('../scheduler/store');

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

async function fetchIpUsageSnapshot(timeoutMs = 15000) {
    if (!config.relayEnabled) throw new Error('未配置 SUB2API_BASE_URL,亲和分配不可用');
    // limit 拉高到 2000;达到上限时 computeAssignment 会标记快照可能被截断
    var url = config.sub2apiBaseUrl + '/api/ip-usage-snapshot?days=' + windowDays + '&limit=2000';
    if (config.relaySnapshotToken) url += '&token=' + encodeURIComponent(config.relaySnapshotToken);
    var envelope = await httpGetJSON(url, timeoutMs);
    if (!envelope || envelope.code !== 0 || !envelope.data || !Array.isArray(envelope.data.ips)) {
        throw new Error('中转站 IP 用量快照无效');
    }
    return envelope.data;
}

// ============ 聚类计算(纯函数,可测) ============

function validIp(ip) {
    return typeof ip === 'string' && !ip.includes('%') && isIP(ip) !== 0;
}

// 手动和自动绑定都要求有效的访客地址，并遵守公司网段限制。
function addressIssue(ip) {
    if (!validIp(ip)) return 'IP 无效，走共享池';
    if (companyPrefixes.length && !companyPrefixes.some(function(p) { return ip.startsWith(p); })) {
        return '非公司网段，走共享池';
    }
    return '';
}

// 每访客的日均用量与身份标签。访问时长与次数门槛只约束自动分配。
// 一个 IP 通常对应一名员工,主用户取请求最多的中转用户。
function visitorOf(entry, now = Date.now()) {
    var primary = (entry.users || [])[0] || {};
    var label = primary.username || primary.email || '';
    var issue = addressIssue(entry.ip);
    var firstSeen = entry.first_seen ? Date.parse(entry.first_seen) : NaN;
    var seenDays = Math.max(1, Math.min(windowDays, Number.isFinite(firstSeen) ? Math.ceil((now - firstSeen) / 86400000) : windowDays));
    return {
        ip: entry.ip,
        label: label || entry.ip,
        primaryUser: { user_id: primary.user_id || 0, username: primary.username || '', email: primary.email || '' },
        requests: entry.requests || 0,
        todayTokens: entry.today_tokens || 0,
        dailyTokens: Math.round((entry.total_tokens || 0) / seenDays),
        manualEligible: !issue,
        ineligible: issue || (!Number.isFinite(firstSeen) || firstSeen > now - 24 * 3600000 ? '访客未满一天，观察后自动绑定'
            : (entry.requests || 0) < minVisits ? '访问次数过少，走共享池' : '')
    };
}

// 目标账号:智谱个人版,按风控档位排序(干净优先;冻结不参与)。自动分配时
// 冷静/观测账号只接低用量访客，管理员可确认风险后手动固定主用户。
// quotaPaced:调度器因周额度超前把并发压到承接槽位的账号。它正在省额度,
// 亲和继续喂新绑定只会把请求堵在被降速的并发上限上,所以不再承接自动分配;
// 管理员固定仍然允许(checkPin 会提示风险)。
function targetAccounts(accounts, now, pacedNames) {
    var paced = pacedNames || new Set();
    var tierOrder = { clean: 0, watch: 1, calm: 2, frozen: 3 };
    var byName = new Map();
    // 中转站按名称匹配。同名记录共用一个编组，遵守其中最严格的风控档位。
    for (var a of accounts) {
        if (!a || typeof a.name !== 'string' || (a.platform || 'glm') !== 'glm' || a.teamEdition) continue;
        var name = a.name.trim();
        if (!name) continue;
        var tier = riskTier(a, now) || 'clean';
        if (!byName.has(name) || tierOrder[tier] > tierOrder[byName.get(name).tier]) {
            byName.set(name, { name, tier, quotaPaced: paced.has(name) });
        }
    }
    return Array.from(byName.values())
        .filter(function(t) { return t.tier !== 'frozen'; })
        .sort(function(a, b) {
            return tierOrder[a.tier] - tierOrder[b.tier] || (a.name < b.name ? -1 : 1);
        });
}

// 调度计划里被周额度配速的账号名单。读不到计划(未启用调度/状态文件缺失)
// 时返回空集合:亲和退回旧行为,而不是拒绝分配。
function quotaPacedNames() {
    try {
        var rows = (readSchedulerState().plan || {}).rows || [];
        return new Set(rows.filter(function(r) { return r && r.quotaPaced; }).map(function(r) { return r.name; }));
    } catch (_) {
        return new Set();
    }
}

// 日均阈值只是地板。固定后仍按干净账号数取前 N 名，避免普通访客一固定就抢占主位。
// 周额度配速中的干净账号不出主位:它的承接能力被调度压到了一个槽位。
function markHighUsage(visitors, targets) {
    var slots = targets.filter(function(t) { return t.tier === 'clean' && !t.quotaPaced; }).length;
    visitors.sort(function(a, b) {
        return b.dailyTokens - a.dailyTokens || a.ip.localeCompare(b.ip);
    }).forEach(function(v, i) {
        v.highUsage = i < slots && v.dailyTokens >= highDailyTokens;
    });
}

function computeAssignment({ snapshot, accounts, pins = {}, now = Date.now(), previousBindings, pacedNames }) {
    var allVisitors = (snapshot.ips || []).map(function(entry) { return visitorOf(entry, now); });
    var byIp = new Map(allVisitors.filter(function(v) { return v.manualEligible; }).map(function(v) { return [v.ip, v]; }));
    var targets = targetAccounts(accounts, now, pacedNames);
    var byName = new Map();
    targets.forEach(function(t) {
        t.load = 0;
        t.count = 0;
        t.hasHigh = false;
        byName.set(t.name, t);
    });
    var assigned = Object.create(null);
    function assign(v, target, role) {
        assigned[v.ip] = { account: target.name, role: role };
        target.load += v.dailyTokens;
        target.count += 1;
        if (role === 'high') target.hasHigh = true;
    }

    // 已有固定先占位。新固定追加在最后，不得挤掉另一位已固定的访客。
    var droppedPins = [];
    Object.keys(pins).forEach(function(ip) {
        var target = byName.get(pins[ip]);
        var visitor = byIp.get(ip);
        var reason = !target ? '账号已移除、冻结或不存在'
            : !visitor ? '访客已不在快照中或不满足亲和条件'
            : target.count >= maxCohort ? '该账号的固定名额已满' : '';
        if (reason) droppedPins.push({ ip: ip, account: pins[ip], reason: reason });
        else assign(visitor, target, 'pinned');
    });

    // 已确认的手动固定可保留低活跃访客。解除固定或固定失效后恢复自动门槛。
    var visitors = allVisitors.filter(function(v) { return !v.ineligible || assigned[v.ip]; });
    markHighUsage(visitors, targets);
    for (var visitor of visitors) {
        if (visitor.highUsage && assigned[visitor.ip]) byName.get(assigned[visitor.ip].account).hasHigh = true;
    }

    // 正常重排先排主用户，再按档位和组内总负载分配其余访客。
    function fill(role, tiers) {
        var high = role === 'high';
        var pool = visitors.filter(function(v) { return !assigned[v.ip] && v.highUsage === high; });
        function slots(t) {
            if (t.quotaPaced) return 0;
            if (t.count >= maxCohort) return 0;
            return high ? (t.hasHigh ? 0 : 1) : maxCohort - t.count;
        }

        // 手动修改和后台刷新保留已有分配。先按档位预留原组名额，再分配空位，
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
        if (!a) {
            unassigned.push({ ip: v.ip, label: v.label, dailyTokens: v.dailyTokens, todayTokens: v.todayTokens,
                requests: v.requests, eligible: !v.ineligible, manualEligible: v.manualEligible, highUsage: !!v.highUsage,
                reason: v.ineligible || (v.highUsage ? '高用量主位已满，走共享池' : '编组已满，走共享池') });
            return;
        }
        bindings[v.ip] = [a.account];
        details.push({
            ip: v.ip, account: a.account, role: a.role, highUsage: v.highUsage,
            eligible: !v.ineligible, manualEligible: v.manualEligible,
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
    constructor(message, statusCode = 409, requiresRiskConfirmation) {
        super(message);
        this.statusCode = statusCode;
        this.requiresRiskConfirmation = requiresRiskConfirmation;
    }
}

function checkPin(edit, plan, targets) {
    var dropped = plan.droppedPins.find(function(p) { return p.ip === edit.ip; });
    if (dropped) throw new PinError(dropped.reason);
    var visitor = plan.details.find(function(d) { return d.ip === edit.ip; });
    var warnings = [];
    if (!visitor.eligible) warnings.push('访客未满一天或访问次数不足');
    var pinnedTarget = targets.find(function(t) { return t.name === edit.account; });
    if (pinnedTarget && pinnedTarget.quotaPaced) warnings.push('该账号周额度超前已被调度降速,固定后访客可能排队');
    if (visitor.highUsage) {
        var target = targets.find(function(t) { return t.name === edit.account; });
        if (target.tier !== 'clean') warnings.push('高用量访客将固定到' + (target.tier === 'calm' ? '冷静' : '观测') + '账号');
        if (plan.details.some(function(d) {
            return d.account === edit.account && d.ip !== edit.ip && d.highUsage && d.role === 'pinned';
        })) warnings.push('该账号已固定其他高用量访客');
    }
    if (warnings.length && edit.confirmRisk !== true) {
        throw new PinError(warnings.join('，') + '，请确认风险后再固定', 409, true);
    }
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
    var paced = quotaPacedNames();
    var previous = state.current && state.current.bindings;
    // 启动、周期刷新和拖动都尽量保留原组。只有管理员点“重新分配”才全面重排。
    var plan = computeAssignment({ snapshot, accounts, pins, now, previousBindings: edit || !force ? previous : undefined, pacedNames: paced });
    if (edit && edit.account) checkPin(edit, plan, targetAccounts(accounts, now, paced));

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

async function setPin(ip, account, confirmRisk = false) {
    if (!validIp(ip)) throw new PinError('访客 IP 无效', 400);
    if (account !== null && (typeof account !== 'string' || !account.trim())) throw new PinError('账号名无效', 400);
    return enqueue(true, { ip, account, confirmRisk });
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
    var targets = targetAccounts(readAccounts(), Date.now(), quotaPacedNames());
    // 兼容升级前的已推送方案。实际保存会再拉最新快照并重新校验。
    if (state.current) {
        var overflow = (state.current.unassigned || []).filter(function(v) {
            if (v.eligible == null) v.eligible = /^编组已满/.test(v.reason);
            if (v.manualEligible == null) v.manualEligible = !addressIssue(v.ip);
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

// 今日优先只在中转站保存，和自动分配、手动固定互不覆盖。截止时间由中转站计算。
async function todayRule(account) {
    var write = account !== undefined;
    try {
        var res = await fetch(config.sub2apiBaseUrl + '/api/smart-scheduling/affinity/today', {
            method: write ? 'POST' : 'GET',
            headers: { 'X-Scheduler-Token': config.schedulerSyncToken, 'Content-Type': 'application/json' },
            body: write ? JSON.stringify({ account: account || '' }) : undefined,
            signal: AbortSignal.timeout(write ? 10000 : 3500)
        });
        var envelope = await res.json();
        var rule = envelope?.data?.todayPriority;
        if (res.ok && envelope.code === 0 && (rule === null ||
            (typeof rule?.account === 'string' && rule.account && Number.isFinite(rule.expiresAt))) &&
            (!write || (rule?.account ?? null) === account)) return rule;
    } catch (_) { /* 不把上游响应或连接信息带给浏览器 */ }
    throw new PinError(write ? '中转站未确认今日优先设置，请刷新核对' : '无法读取中转站的今日优先状态', 502);
}

async function setTodayPriority(account) {
    if (!config.relayEnabled || !config.schedulerSyncToken) throw new PinError('尚未配置中转站');
    if (account !== null) {
        if (typeof account !== 'string' || !account.trim()) throw new PinError('账号名无效', 400);
        if (!targetAccounts(readAccounts(), Date.now(), quotaPacedNames()).some(t => t.name === account)) {
            throw new PinError('目标账号不存在、已冻结或不属于智谱个人账号');
        }
    }
    return todayRule(account);
}

// 用量可以在两次重排之间变化。预览只更新访客指标和共享池，不推送也不移动已绑定访客。
function refreshVisitorUsage(view, snapshot) {
    var now = Date.now();
    var plan = view.current;
    var bound = new Map(plan.details.map(v => [v.ip, v]));
    var previous = new Map((plan.unassigned || []).map(v => [v.ip, v]));
    var unassigned = [];
    for (var d of plan.details) d.todayTokens = 0;
    for (var entry of snapshot.ips) {
        var v = visitorOf(entry, now);
        var metrics = { label: v.label, dailyTokens: v.dailyTokens, todayTokens: v.todayTokens,
            requests: v.requests, eligible: !v.ineligible, manualEligible: v.manualEligible };
        var detail = bound.get(v.ip);
        if (detail) {
            Object.assign(detail, metrics);
        } else {
            var old = previous.get(v.ip);
            unassigned.push({ ip: v.ip, ...metrics, highUsage: false,
                reason: v.ineligible || (old?.eligible && old.reason) || '等待下一次自动分配' });
        }
    }
    plan.unassigned = unassigned;
    markHighUsage(plan.details.concat(unassigned.filter(v => v.eligible)), view.targets);
    view.usageUpdatedAt = now;
}

async function liveOverview() {
    var view = { ...overview(), usageUpdatedAt: 0, todayPriority: null, todayPriorityError: '' };
    await Promise.all([
        view.relayConfigured && todayRule().then(rule => { view.todayPriority = rule; },
            err => { view.todayPriorityError = err.message; }),
        view.current?.bindings && fetchIpUsageSnapshot(3500).then(snapshot => refreshVisitorUsage(view, snapshot),
            () => { /* 快照暂不可用时显示上次分配数据 */ })
    ]);
    return view;
}

module.exports = { start, recompute, setPin, setTodayPriority, overview, liveOverview, computeAssignment, fetchIpUsageSnapshot, PinError };
