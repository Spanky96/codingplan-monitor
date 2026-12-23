// 监控端按中转员工、实际需求与账号容量编组，中转站按有序列表逐请求准入。
// 旧 IP 绑定、管理员固定与员工分组可共存。只有推送成功后才提交本地状态。
'use strict';

var fs = require('fs');
var path = require('path');
var { isIP } = require('net');
var { isDeepStrictEqual } = require('util');
var config = require('../config');
var { httpGetJSON } = require('../lib/http');
var { readAccounts } = require('./accounts');
var { fetchTodayUsage, todayUsageOf } = require('./affinity-usage');
var { riskTier, weeklyPace } = require('../scheduler/adaptation');
var { windowsOf } = require('../scheduler/planner');
var { read: readSchedulerState } = require('../scheduler/store');

var { visitorEntries, relayBindings, profiles, rankDemand, allocate, retainPrimaries, distributeFallbacks, capacity } = require('./affinity-balance');
const { shanghaiDate } = require('../lib/util');
var { eligible: isSubscription } = require('../scheduler/glm-model-policy');

var stateFile = path.join(path.dirname(config.accountsFile), 'affinity-state.json');

// 可调参数(env 覆盖),与文档保持一致
function intEnv(name, fallback) {
    var parsed = parseInt(process.env[name], 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
var windowDays = Math.min(30, Math.max(1, intEnv('AFFINITY_WINDOW_DAYS', 7)));
var highDailyTokens = intEnv('AFFINITY_HIGH_DAILY_TOKENS', 20000);
var maxCohort = intEnv('AFFINITY_MAX_COHORT', 5);
var minVisits = intEnv('AFFINITY_MIN_VISITS', 5);
// 每个访客的首选账号之后附带的备选数量(中转站按列表顺序尝试,上限 8 含首选)
var fallbackCount = Math.min(7, intEnv('AFFINITY_FALLBACKS', 2));
// 水位切换:主账号周用量超出理论水位多少个百分点视为「烧过快」,默认 10pp
var switchMarginPP = intEnv('AFFINITY_SWITCH_MARGIN_PP', 10);
// 水位巡检周期(分钟,0 关闭)。切换后当日锁定,次日恢复算法顺序。
var switchCheckMinutes = intEnv('AFFINITY_SWITCH_CHECK_MINUTES', 60);
const maxAutoMoves = intEnv('AFFINITY_MAX_AUTO_MOVES', 3);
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
var syncUncertain = false;
var switchStatus = { lastRunAt: 0, nextRunAt: 0, lastError: '' };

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

function relayCapacity(accounts) {
    return require('../scheduler/service').aggregate(accounts.filter(Boolean));
}

async function fetchIpUsageSnapshot(timeoutMs = 15000, accounts = affinityAccounts()) {
    if (!config.relayEnabled) throw new Error('未配置 SUB2API_BASE_URL,亲和分配不可用');
    var url = config.sub2apiBaseUrl + '/api/ip-usage-snapshot?days=' + windowDays + '&limit=2000&by_user=1';
    // 只统计本池上游渠道，避免把 OpenAI 等无关请求算到智谱员工名下。
    let live = relayCapacity(accounts);
    if (!Object.keys(live).length) {
        try {
            await require('../scheduler/service').telemetry();
            live = relayCapacity(accounts);
        } catch (_) { /* 旧中转站可能没有遥测。员工快照必须能限定渠道。 */ }
    }
    const ids = accounts.filter(a => a && (a.platform || 'glm') === 'glm' && !a.teamEdition)
        .flatMap(a => live[a.name]?.channels || []).map(c => c.id).filter(id => Number.isSafeInteger(id) && id > 0);
    if (ids.length) url += '&account_ids=' + [...new Set(ids)].join(',');
    if (config.relaySnapshotToken) url += '&token=' + encodeURIComponent(config.relaySnapshotToken);
    var envelope = await httpGetJSON(url, timeoutMs);
    if (!envelope || envelope.code !== 0 || !envelope.data || !Array.isArray(envelope.data.ips)) {
        throw new Error('中转站 IP 用量快照无效');
    }
    if (envelope.data.employee_usage && !ids.length) {
        throw new Error('未取得智谱渠道 ID，暂停员工分配以免计入其他平台用量');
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
// 旧 IP 快照以请求最多的中转用户作显示标签。
function visitorOf(entry, now = Date.now()) {
    var primary = (entry.users || [])[0] || {};
    var label = primary.username || primary.email || '';
    var issue = addressIssue(entry.ip);
    var firstSeen = entry.first_seen ? Date.parse(entry.first_seen) : NaN;
    var seenDays = Math.max(1, Math.min(windowDays, Number.isFinite(firstSeen) ? Math.ceil((now - firstSeen) / 86400000) : windowDays));
    return {
        key: entry.key || entry.ip, ip: entry.ip, ips: entry.ips,
        dailyRequests: (entry.requests || 0) / seenDays, todayRequests: entry.today_requests || 0,
        label: label || entry.key || entry.ip,
        primaryUser: { user_id: primary.user_id || 0, username: primary.username || '', email: primary.email || '' },
        requests: entry.requests || 0,
        todayTokens: entry.today_tokens || 0,
        dailyTokens: Math.round((entry.total_tokens || 0) / seenDays),
        manualEligible: !issue,
        ineligible: issue || (!Number.isFinite(firstSeen) || firstSeen > now - 24 * 3600000 ? '访客未满一天，观察后自动绑定'
            : (entry.requests || 0) < minVisits ? '访问次数过少，走共享池' : '')
    };
}

// 目标账号仅限智谱个人版，档位用于展示和管理员固定提醒，不参与分配排序。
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

function markHighUsage(visitors, targets) {
    rankDemand(visitors, targets.filter(t => !t.quotaPaced && t.cohortLimit !== 0).length, highDailyTokens);
}

function computeAssignment({ snapshot, accounts, pins = {}, now = Date.now(), previousBindings, pacedNames,
    waterlines, keepLists, marginPP = switchMarginPP, editing = false, stability }) {
    const targets = profiles(targetAccounts(accounts, now, pacedNames), waterlines, maxCohort, marginPP);
    const byName = new Map(targets.map(t => [t.name, { ...t, count: 0, load: 0, hasHigh: false }]));
    // 验证固定时同时识别员工和历史 IP。只有确实保留的 IP 固定才能合并整个出口，
    // 否则移除或冻结账号后会把几十名员工重新绑定成一条自动 IP 规则。
    const raw = new Set();
    for (const entry of snapshot.ips || []) {
        if (addressIssue(entry.ip)) continue;
        raw.add(entry.ip);
        if (snapshot.employee_usage) {
            for (const u of entry.users || []) if (u.user_id > 0) raw.add('user:' + u.user_id);
        }
    }
    const assigned = Object.create(null), droppedPins = [];
    function assign(v, t, role) {
        assigned[v.key] = { account: t.name, role };
        t.load += v.demand;
        t.count++;
        if (v.highUsage) t.hasHigh = true;
    }

    // 已确认的手动固定可以超出自动名额，但仍遵守编组硬上限。
    const fixed = new Map(), pinCounts = new Map();
    for (const [key, name] of Object.entries(pins)) {
        const count = pinCounts.get(name) || 0;
        const reason = !byName.has(name) ? '账号已移除、冻结或不存在'
            : !raw.has(key) ? '访客已不在快照中或不满足亲和条件'
            : count >= maxCohort ? '该账号的固定名额已满' : '';
        if (reason) droppedPins.push({ key, ip: key, account: name, reason });
        else {
            fixed.set(key, byName.get(name));
            pinCounts.set(name, count + 1);
        }
    }
    const all = visitorEntries(snapshot, Object.fromEntries(fixed), addressIssue).map(entry => visitorOf(entry, now));
    const byKey = new Map(all.map(v => [v.key, v]));
    for (const [key, t] of fixed) {
        if (byKey.has(key)) continue;
        droppedPins.push({ key, ip: key, account: t.name, reason: '访客已由原 IP 固定覆盖' });
        fixed.delete(key);
    }
    const visitors = all.filter(v => !v.ineligible || fixed.has(v.key));
    markHighUsage(visitors, targets);
    for (const [key, target] of fixed) assign(byKey.get(key), target, 'pinned');
    const groups = [...byName.values()];
    const placement = { visitors, targets: groups, assigned, keepLists, previousBindings, editing, assign };
    if (stability) placement.visitors = retainPrimaries(placement, stability);
    allocate(placement);
    distributeFallbacks(visitors, assigned, groups, fallbackCount, stability && previousBindings);

    const bindings = {}, details = [], unassigned = [];
    for (const v of all) {
        const a = assigned[v.key];
        const { ineligible, ...metrics } = v;
        metrics.eligible = !ineligible;
        if (!a) {
            unassigned.push({ ...metrics, highUsage: !!v.highUsage,
                reason: ineligible || (stability?.locked.has(v.key) ? '今日已换组，暂留共享池'
                    : v.highUsage ? '高用量主位已满，走共享池' : '编组已满，走共享池') });
            continue;
        }
        bindings[v.key] = [a.account, ...a.fallbacks];
        details.push({ ...metrics, ...a, reason: a.role === 'pinned' ? '管理员固定'
            : (a.role === 'high' ? '高用量主用户' : '自动分配') + ' · 日均 ' + fmtTokens(v.dailyTokens) });
    }
    details.sort((a,b) => a.account.localeCompare(b.account) || b.demand - a.demand);
    return {
        assignedAt: new Date(now).toISOString(), employeeUsage: !!snapshot.employee_usage, targets,
        windowDays, companyPrefixes, highDailyTokens, maxCohort, minVisits, fallbacks: fallbackCount,
        bindings, details, unassigned, droppedPins,
        summary: { visitors: visitors.length, bound: details.length,
            high: details.filter(d => d.role === 'high').length,
            low: details.filter(d => d.role === 'low').length, pinned: fixed.size,
            targets: targets.length, snapshotTruncated: !snapshot.employee_usage && all.length >= 2000 }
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
    syncUncertain = true;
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
    if (Number.isInteger(envelope.data?.applied) && envelope.data.applied !== Object.keys(bindings).length) {
        throw new Error('中转站确认的亲和绑定数与推送不一致');
    }
    syncUncertain = false;
    return envelope.data || {};
}

// ============ 水位画像与切换 ============

// 与卡片和调度器共用北京时间工作水位。计划外账号也读取中转站容量与官方窗口。
async function collectWaterlines(accounts, cachedOnly = false) {
    const map = new Map(), now = Date.now();
    const state = readSchedulerState(), live = relayCapacity(accounts);
    const rows = new Map((state.plan?.rows || []).map(r => [r.name, r]));
    const cache = require('./cache');
    await Promise.all(accounts.map(async (account, index) => {
        const name = account?.name?.trim();
        if (!name || !isSubscription(account, state.config) || account.teamEdition) return;
        const row = rows.get(name), policy = state.config.accounts.find(p => p.name === name);
        const channels = live[name]?.channels;
        const managed = state.config.enabled && policy;
        const profile = { quotaScale: policy?.quotaScale || 1 };
        if (channels?.length) {
            profile.concurrency = channels.reduce((n, c) => n + (c.enabled ? c.capacity : 0), 0);
        } else if (Object.keys(live).length) {
            // 其他渠道可见但此账号未映射到中转站，不把它当作空闲账号。
            profile.unavailable = true;
        } else if (row && Number.isFinite(row.concurrency)) profile.concurrency = row.concurrency;
        if (managed && (policy.paused || row?.weight === 0 || state.pendingResets?.[name])) profile.unavailable = true;
        if (managed && Number.isFinite(row?.concurrency)) {
            profile.concurrency = Math.min(profile.concurrency, row.concurrency);
        }
        let week, short, pace;
        if (row && (!row.cachedAt || now - row.cachedAt <= state.config.staleAfterSeconds * 1000) &&
            (!row.weeklyResetAt || row.weeklyResetAt > now)) {
            week = { used: row.weeklyUsed, resetAt: row.weeklyResetAt };
            short = { used: row.shortUsed };
            pace = weeklyPace(week, now) || row.weeklyPace;
        }
        if (!Number.isFinite(week?.used)) {
            let timeout;
            try {
                const usage = cachedOnly ? cache.getCached(index) : await Promise.race([cache.ensureUsageFetch(account, index),
                    new Promise((_, reject) => {
                        timeout = setTimeout(() => reject(new Error('usage fetch timeout')), 12000);
                    })]);
                const ws = windowsOf(usage?.name && usage.name !== name ? null : usage);
                week = ws.find(w => w.type === 'week');
                short = ws.find(w => w.type === 'fiveHour');
                pace = weeklyPace(week, now);
            } catch (_) { /* 用量未知时不做水位切换 */ }
            finally { clearTimeout(timeout); }
        }
        if (Number.isFinite(week?.used)) profile.weeklyUsed = week.used;
        if (Number.isFinite(short?.used)) profile.shortUsed = short.used;
        if (Number.isFinite(pace?.workAheadPct)) profile.aheadPct = pace.workAheadPct;
        map.set(name, profile);
    }));
    return map;
}

// 水位巡检只能提升有容量的备选，不得在满组、主用户或当天锁上开例外。
// 两边都已有主用户时，只允许用明显更轻的主用户对调，且两组最大压力必须下降。
function computeSwitches({ bindings, details = [], waterlines, switches = {}, pins = {}, pacedNames = new Set(),
    marginPP = switchMarginPP, now = Date.now(), maxMoves = maxAutoMoves }) {
    const day = shanghaiDate(now);
    const next = {}, out = { ...bindings }, changes = [], switchIns = new Set();
    for (const [key, record] of Object.entries(switches)) {
        if (record?.at > now - 2 * 86400000) next[key] = record;
        if (record?.day === day) switchIns.add(record.to);
    }
    const byKey = new Map(details.map(d => [d.key || d.ip, d]));
    const load = key => byKey.get(key)?.demand ?? byKey.get(key)?.dailyTokens ?? 0;
    const high = key => byKey.get(key)?.highUsage ?? (byKey.get(key)?.role === 'high');
    const locked = key => pins[key] || byKey.get(key)?.role === 'pinned' || next[key]?.day === day;
    const groups = new Map();
    function group(name) {
        if (!groups.has(name)) groups.set(name, { ...capacity(waterlines.get(name), maxCohort, marginPP),
            members: new Set(), load: 0 });
        return groups.get(name);
    }
    const keys = Object.keys(bindings).filter(k => Array.isArray(bindings[k]) && bindings[k].length);
    for (const key of keys) {
        const g = group(bindings[key][0]);
        g.members.add(key);
        g.load += load(key);
    }
    function move(key, to) {
        const list = out[key], from = list[0];
        group(from).members.delete(key);
        group(from).load -= load(key);
        group(to).members.add(key);
        group(to).load += load(key);
        out[key] = [to, ...list.filter(x => x !== to)].slice(0, list.length);
        next[key] = { day, from, to, at: now, reason: '水位切换' };
        switchIns.add(to);
        changes.push(key.startsWith('user:') ? { key, ip: byKey.get(key)?.ip, from, to } : { ip: key, from, to });
    }

    for (const key of keys.sort((a,b) => load(b) - load(a))) {
        if (changes.length >= maxMoves) break;
        const [from, ...choices] = out[key];
        const wl = waterlines.get(from);
        if (locked(key) || !Number.isFinite(wl?.aheadPct) || wl.aheadPct <= marginPP) continue;
        const src = group(from);
        for (const name of choices) {
            const candidate = waterlines.get(name);
            if (name === from || pacedNames.has(name) || switchIns.has(name) ||
                !Number.isFinite(candidate?.aheadPct) || candidate.aheadPct > 0 ||
                candidate.weeklyUsed >= 85 || candidate.shortUsed >= 85) continue;
            const dest = group(name);
            if (!dest.cohortLimit || dest.members.size > dest.cohortLimit) continue;
            const anchors = high(key) ? [...dest.members].filter(high) : [];
            const swap = anchors[0];
            if (swap) {
                if (changes.length + 2 > maxMoves) continue;
                if (anchors.length > 1 || locked(swap) || switchIns.has(from) || pacedNames.has(from) ||
                    src.members.size > src.cohortLimit || load(swap) >= load(key) * 0.75 ||
                    [...src.members].some(k => k !== key && high(k))) continue;
            } else if (dest.members.size >= dest.cohortLimit) continue;
            const delta = load(key) - (swap ? load(swap) : 0);
            if (delta > 0 && (dest.load + delta) / dest.budget >= src.load / src.budget) continue;
            if (swap) move(swap, from);
            move(key, name);
            break;
        }
    }
    return { bindings: out, switches: next, changes };
}

function applySwitches(plan, result, now) {
    const available = plan.targets && new Set(plan.targets.filter(t => t.cohortLimit > 0).map(t => t.name));
    const day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    plan.bindings = result.bindings;
    for (const d of plan.details || []) {
        const key = d.key || d.ip;
        const list = plan.bindings[key];
        if (!list) continue;
        d.account = list[0];
        d.fallbacks = list.slice(1).filter(name => !available || available.has(name));
        plan.bindings[key] = [d.account, ...d.fallbacks];
        d.switchedToday = result.switches[key]?.day === day && result.switches[key].to === d.account;
    }
}

// 把切换结果合并回当前方案(明细、历史、状态),并按需推送。
async function commitSwitches(state, result, now) {
    var current = state.current;
    applySwitches(current, result, now);
    state.switches = result.switches;
    state.lastPushedAt = now;
    var note = '水位切换 ' + result.changes.slice(0, 3).map(function(c) { return c.from + '→' + c.to; }).join(', ')
        + (result.changes.length > 3 ? ' 等 ' + result.changes.length + ' 项' : '');
    state.history = [{ at: now, summary: current.summary, changed: true, note: note }]
        .concat(state.history || []).slice(0, 50);
    var temp = stateFile + '.sw.tmp';
    try {
        fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
        await pushAssignment(relayBindings(current));
        fs.renameSync(temp, stateFile);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    return note;
}

// 常规巡检只切换首选。若最新需求产生主位冲突或容量收缩，先保留仍合规的
// 旧组，再为冲突者找位置。显式关闭自动重排时仍只做有序备选切换。
function needsRepair(plan) {
    const groups = new Map(plan.targets.map(t => [t.name, { ...t, count: 0, pinned: 0, high: 0, pinnedHigh: 0 }]));
    for (const d of plan.details) {
        const g = groups.get(d.account);
        if (!g || d.fallbacks?.some(name => !groups.get(name)?.cohortLimit)) return true;
        g.count++;
        if (d.highUsage) g.high++;
        if (d.role === 'pinned') {
            g.pinned++;
            if (d.highUsage) g.pinnedHigh++;
        }
    }
    for (const g of groups.values()) {
        if (g.count > maxCohort || (!g.cohortLimit && g.count > g.pinned) || g.high > Math.max(1, g.pinnedHigh)) return true;
    }
    return false;
}

async function runSwitchCheck() {
    const state = readState(), plan = state.current;
    if (!plan?.bindings) return { changed: false };
    const accounts = affinityAccounts(), paced = quotaPacedNames(), now = Date.now();
    const snapshot = plan.employeeUsage ? await fetchIpUsageSnapshot(15000, accounts) : null;
    if (snapshot && !snapshot.employee_usage) throw new Error('中转站缺少员工用量，保留上次分配');
    const waterlines = await collectWaterlines(accounts);
    plan.targets = profiles(targetAccounts(accounts, now, paced), waterlines, maxCohort, switchMarginPP);
    const eligible = new Set(plan.targets.map(t => t.name));
    for (const name of waterlines.keys()) if (!eligible.has(name)) waterlines.delete(name);
    if (snapshot) {
        // 访客近期 IP 的变化留给正式重排处理，不能在巡检中扩大网段范围。
        const view = { current: structuredClone(plan), pins: pinsOf(state), targets: plan.targets };
        refreshVisitorUsage(view, snapshot);
        const current = new Map(view.current.details.map(d => [d.key, d]));
        for (const d of plan.details) {
            const v = current.get(d.key);
            // 保留当前已下发的地址集合，其余用量和角色使用同一批新样本。
            const { ips, ip, ...metrics } = v;
            Object.assign(d, metrics);
            if (d.role !== 'pinned') {
                d.role = d.highUsage ? 'high' : 'low';
                d.reason = (d.highUsage ? '高用量主用户' : '自动分配') + ' · 日均 ' + fmtTokens(d.dailyTokens);
            }
        }
        plan.summary.high = plan.details.filter(d => d.role === 'high').length;
        plan.summary.low = plan.details.filter(d => d.role === 'low').length;
        if (rebalanceHours > 0 && needsRepair(plan)) {
            const { changed, plan: updated } = await runAssignment(false, null, { accounts, snapshot, waterlines });
            const changes = updated.details.filter(d => d.account !== plan.bindings[d.key]?.[0])
                .map(d => ({ key: d.key, ip: d.ip, from: plan.bindings[d.key]?.[0], to: d.account }));
            return { changed, changes, note: '巡检修正分组' };
        }
    }
    const result = computeSwitches({ bindings: plan.bindings, details: plan.details, waterlines,
        switches: state.switches, pins: pinsOf(state), pacedNames: paced, now });
    if (!result.changes.length) return { changed: false };
    const note = await commitSwitches(state, result, now);
    return { changed: true, changes: result.changes, note };
}

// 巡检与编辑必须共用同一写队列，否则两条路径可能分别提交旧快照。
function switchCheck() {
    const result = pending.then(async () => {
        try {
            const response = await runSwitchCheck();
            switchStatus.lastError = '';
            return response;
        } finally {
            switchStatus.lastRunAt = Date.now();
        }
    });
    pending = result.catch(err => { switchStatus.lastError = err.message; });
    return result;
}

class PinError extends Error {
    constructor(message, statusCode = 409, requiresRiskConfirmation) {
        super(message);
        this.statusCode = statusCode;
        this.requiresRiskConfirmation = requiresRiskConfirmation;
    }
}

function checkPin(edit, plan, targets) {
    var dropped = plan.droppedPins.find(function(p) { return p.key === edit.key; });
    if (dropped) throw new PinError(dropped.reason);
    var visitor = plan.details.find(function(d) { return d.key === edit.key; });
    var warnings = [];
    if (!visitor.eligible) warnings.push('访客未满一天或访问次数不足');
    var pinnedTarget = targets.find(function(t) { return t.name === edit.account; });
    if (pinnedTarget && pinnedTarget.quotaPaced) warnings.push('该账号周额度超前已被调度降速,固定后访客可能排队');
    if (plan.details.filter(d => d.role === 'pinned' && d.account === edit.account).length > pinnedTarget.cohortLimit) {
        warnings.push('手动固定人数超过该账号当前自动名额');
    }
    if (visitor.highUsage) {
        if (pinnedTarget.tier !== 'clean') warnings.push('高用量访客将固定到' + (pinnedTarget.tier === 'calm' ? '冷静' : '观测') + '账号');
        if (plan.details.some(function(d) {
            return d.account === edit.account && d.key !== edit.key && d.highUsage && d.role === 'pinned';
        })) warnings.push('该账号已固定其他高用量访客');
    }
    if (warnings.length && edit.confirmRisk !== true) {
        throw new PinError(warnings.join('，') + '，请确认风险后再固定', 409, true);
    }
}

// 所有改动先写临时文件。只有中转站确认后，固定关系和已生效的分配才一起对外可见。
async function runAssignment(force, edit, repair) {
    var state = readState();
    const wasPinned = edit && pinsOf(state)[edit.key];
    var pins = pinsOf(state);
    if (edit) {
        if (!edit.account && !pins[edit.key]) throw new PinError('该访客未固定，请刷新分配');
        delete pins[edit.key];
        if (edit.account) pins[edit.key] = edit.account;
    }
    var accounts = repair?.accounts || affinityAccounts();
    var snapshot = repair?.snapshot || await fetchIpUsageSnapshot(15000, accounts);
    if (snapshot.employee_usage && edit?.account && !wasPinned && validIp(edit.key) &&
        snapshot.ips.some(e => e.ip === edit.key && e.users?.some(u => u.user_id > 0))) {
        throw new PinError('该出口已按员工分组，请刷新并选择具体员工');
    }
    if (state.current?.employeeUsage && !snapshot.employee_usage) {
        throw new Error('中转站缺少员工用量，保留上次分配');
    }
    var now = Date.now();
    var paced = quotaPacedNames();
    var previous = state.current && state.current.bindings;
    // 显式重排允许重算已经解除的手动绑定；当日水位切换仍保留原有保护。
    var day = shanghaiDate(now);
    var keepLists = {};
    var priorSwitches = state.switches || {};
    for (const [key, record] of Object.entries(priorSwitches)) {
        if (force && !edit && record.reason && record.reason !== '水位切换') continue;
        if (record.day === day && previous?.[key]?.[0] === record.to) keepLists[key] = previous[key];
    }
    var waterlines = repair?.waterlines || await collectWaterlines(accounts);
    const stability = !force && previous ? { maxMoves: maxAutoMoves, maxCohort,
        locked: new Set(Object.keys(priorSwitches).filter(key => priorSwitches[key].day === day)) } : null;
    var plan = computeAssignment({ snapshot, accounts, pins, now, editing: !!(edit || repair), previousBindings: edit || !force ? previous : undefined,
        pacedNames: paced, waterlines, keepLists, marginPP: switchMarginPP, stability });
    if (edit && edit.account) checkPin(edit, plan, plan.targets);
    // 先把首选变化计入同一份锁，再做水位检查。备选变化和首次绑定不占用换组次数。
    const reason = edit ? '手动改绑' : force ? '手动重排' : repair ? '巡检修正' : '周期重排';
    let moved = 0;
    for (const [key, list] of Object.entries(previous || {})) {
        const from = list[0], to = plan.bindings[key]?.[0] || null;
        if (!from || from === to) continue;
        priorSwitches[key] = { day, from, to, at: now, reason };
        moved++;
    }
    var switched = computeSwitches({ bindings: plan.bindings, details: plan.details, waterlines,
        switches: priorSwitches, pins: pins, pacedNames: paced, marginPP: switchMarginPP, now,
        maxMoves: edit ? 0 : Math.max(0, maxAutoMoves - moved) });
    moved += switched.changes.length;
    applySwitches(plan, switched, now);
    const wire = relayBindings(plan);
    var changed = !isDeepStrictEqual(state.current && relayBindings(state.current), wire);
    var stale = !state.lastPushedAt || now - state.lastPushedAt > RESYNC_HOURS * 3600000;
    // 上一轮连接超时可能发生在中转站写入之后，下次成功时应重新对齐双方状态。
    var push = force || changed || stale || syncUncertain || !!status.lastError;
    // 即使跳过推送也要刷新用量及资格，失效的固定不能在账号重新出现时自动复活。
    plan.droppedPins.forEach(function(p) { delete pins[p.key]; });
    state.pins = pins;
    state.lastRebalanceAt = edit || repair ? state.lastRebalanceAt || Date.parse(state.current?.assignedAt) || now : now;
    state.current = plan;
    state.switches = switched.switches;
    if (push) state.lastPushedAt = now;
    if (push || plan.droppedPins.length) {
        var action = edit ? edit.key + (edit.account ? ' 固定到 ' + edit.account : ' 解除固定')
            : !push ? '清理失效固定' : repair ? '巡检修正分组' : changed ? '重新分配' : '重推同步';
        state.history = state.history || [];
        state.history.unshift({ at: now, summary: plan.summary, changed: changed,
            note: action + ' · 首选变更 ' + moved + ' 人 · 绑定 ' + plan.summary.bound + '/' + plan.summary.visitors
                + ' · 高 ' + plan.summary.high + ' 低 ' + plan.summary.low + ' 固定 ' + plan.summary.pinned });
        state.history = state.history.slice(0, 50);
    }
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    var temp = stateFile + '.tmp';
    try {
        fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
        var relay = push ? await pushAssignment(wire) : undefined;
        fs.renameSync(temp, stateFile);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    status.lastRunAt = Date.now();
    status.lastError = '';
    if (!edit && !repair) scheduleRebalance?.(now);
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

async function setPin(key, account, confirmRisk = false) {
    if (!validIp(key) && !(typeof key === 'string' && /^user:[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key.slice(5))))) {
        throw new PinError('员工或访客 IP 无效', 400);
    }
    if (account !== null && (typeof account !== 'string' || !account.trim())) throw new PinError('账号名无效', 400);
    return enqueue(true, { key, account, confirmRisk });
}

let scheduleRebalance;

function start() {
    if (!config.relayEnabled) return;
    if (switchCheckMinutes > 0 && !switchStatus.nextRunAt) {
        const checkPeriod = switchCheckMinutes * 60000;
        switchStatus.nextRunAt = Date.now() + checkPeriod;
        const checkTimer = setInterval(() => {
            switchStatus.nextRunAt = Date.now() + checkPeriod;
            switchCheck().catch(() => {});
        }, checkPeriod);
        checkTimer.unref?.();
    }
    if (!(rebalanceHours > 0) || scheduleRebalance) return;
    const period = rebalanceHours * 3600000;
    let timer;
    function schedule(at) {
        clearTimeout(timer);
        status.nextRunAt = at;
        const task = setTimeout(async () => {
            // 手动重排恰好在执行时，等提交后再判断本次任务是否仍然有效。
            await pending;
            if (timer !== task) return;
            if (Date.now() < at) return schedule(at);
            // 成功由 runAssignment 提交后统一续期。失败保留原方案并重试。
            await recompute().catch(() => schedule(Date.now() + 5 * 60000));
        }, Math.min(at - Date.now(), 2147483647));
        task.unref?.();
        timer = task;
    }
    scheduleRebalance = last => schedule(last + period);

    // 旧版只有 assignedAt。已有未到期的分组重启后直接沿用。
    let due;
    try {
        const state = readState();
        if (state.current?.bindings) due = (state.lastRebalanceAt || Date.parse(state.current.assignedAt)) + period;
    } catch (err) {
        status.lastError = err.message;
    }
    schedule(due > Date.now() ? due : Date.now() + 45000);
}

function affinityAccounts(accounts = readAccounts()) {
    const config = readSchedulerState().config;
    // 保留下标以便与官方用量缓存一一对应。
    return accounts.map(a => a && isSubscription(a, config) ? a : null);
}

function overview(accounts = affinityAccounts()) {
    var state = readState();
    var targets = targetAccounts(accounts, Date.now(), quotaPacedNames());
    const saved = new Map((state.current?.targets || []).map(t => [t.name, t]));
    targets = targets.map(t => saved.has(t.name) ? { ...saved.get(t.name), ...t,
        cohortLimit: t.quotaPaced ? 0 : saved.get(t.name).cohortLimit } : t);
    // 兼容升级前的已推送方案。实际保存会再拉最新快照并重新校验。
    if (state.current) {
        var overflow = (state.current.unassigned || []).filter(function(v) {
            if (v.eligible == null) v.eligible = /^编组已满/.test(v.reason);
            if (v.manualEligible == null) v.manualEligible = !addressIssue(v.ip);
            return v.eligible;
        });
        markHighUsage((state.current.details || []).concat(overflow), targets);
        const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        for (const d of state.current.details || []) {
            const record = state.switches?.[d.key || d.ip];
            d.switchedToday = record?.day === day && record.to === d.account;
        }
    }
    return {
        autoEnabled: rebalanceHours > 0,
        intervalHours: rebalanceHours,
        targets: targets,
        lastPushedAt: state.lastPushedAt || 0,
        lastRunAt: status.lastRunAt || (state.current ? (state.current.assignedAt ? Date.parse(state.current.assignedAt) : 0) : 0),
        nextRunAt: status.nextRunAt,
        lastError: status.lastError,
        switchCheck: { autoEnabled: switchCheckMinutes > 0, intervalMinutes: switchCheckMinutes,
            lastRunAt: switchStatus.lastRunAt, nextRunAt: switchStatus.nextRunAt, lastError: switchStatus.lastError },
        relayConfigured: config.relayEnabled && !!config.schedulerSyncToken,
        config: { windowDays: windowDays, companyPrefixes: companyPrefixes, highDailyTokens: highDailyTokens,
            maxCohort: maxCohort, minVisits: minVisits, fallbacks: fallbackCount,
            switchMarginPP: switchMarginPP, switchCheckMinutes: switchCheckMinutes, maxAutoMoves },
        pins: pinsOf(state),
        switches: state.switches || {},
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
        if (!targetAccounts(affinityAccounts(), Date.now(), quotaPacedNames()).some(t => t.name === account)) {
            throw new PinError('目标账号不存在、已冻结或不属于智谱个人账号');
        }
    }
    return todayRule(account);
}

// 用量可以在两次重排之间变化。预览只更新访客指标和共享池，不推送也不移动已绑定访客。
function refreshVisitorUsage(view, snapshot) {
    var now = Date.now();
    var plan = view.current;
    var bound = new Map(plan.details.map(v => [v.key || v.ip, v]));
    var previous = new Map((plan.unassigned || []).map(v => [v.key || v.ip, v]));
    var unassigned = [];
    if (plan.employeeUsage && !snapshot.employee_usage) return;
    for (var d of plan.details) { d.todayTokens = 0; d.todayRequests = 0; }
    // 尚未完成迁移的线上方案仍按 IP 显示，避免一份用量同时计入 IP 和员工。
    const entries = plan.employeeUsage ? visitorEntries(snapshot, view.pins, addressIssue) : snapshot.ips;
    for (var entry of entries) {
        var v = visitorOf(entry, now);
        var metrics = { key: v.key, ip: v.ip, ips: v.ips, label: v.label,
            dailyRequests: v.dailyRequests, todayRequests: v.todayRequests, dailyTokens: v.dailyTokens, todayTokens: v.todayTokens,
            requests: v.requests, eligible: !v.ineligible, manualEligible: v.manualEligible };
        var detail = bound.get(v.key);
        if (detail) {
            Object.assign(detail, metrics);
        } else {
            var old = previous.get(v.key);
            unassigned.push({ ...metrics, highUsage: false,
                reason: v.ineligible || (old?.eligible && old.reason) || '等待下一次自动分配' });
        }
    }
    plan.unassigned = unassigned;
    markHighUsage(plan.details.concat(unassigned.filter(v => v.eligible)), view.targets);
    view.usageUpdatedAt = now;
}

async function liveOverview() {
    const allAccounts = readAccounts();
    const accounts = affinityAccounts(allAccounts);
    var view = { ...overview(accounts), usageUpdatedAt: 0, todayUsage: null, todayPriority: null, todayPriorityError: '' };
    const [daily] = await Promise.all([
        view.current?.bindings && fetchTodayUsage().catch(() => null),
        view.relayConfigured && todayRule().then(rule => { view.todayPriority = rule; },
            err => { view.todayPriorityError = err.message; }),
        view.current?.bindings && (async () => {
            const snapshot = await fetchIpUsageSnapshot(3500, accounts).catch(() => null);
            const waterlines = await collectWaterlines(accounts, true);
            view.targets = profiles(targetAccounts(accounts, Date.now(), quotaPacedNames()), waterlines, maxCohort, switchMarginPP);
            if (snapshot) refreshVisitorUsage(view, snapshot);
        })()
    ]);
    if (daily) view.todayUsage = todayUsageOf(daily, view, allAccounts.map(a => a?.name));
    return view;
}

module.exports = { start, recompute, switchCheck, setPin, setTodayPriority, overview, liveOverview,
    computeAssignment, computeSwitches, collectWaterlines, fetchIpUsageSnapshot, PinError };
