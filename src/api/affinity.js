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
var { riskTier, weeklyPace } = require('../scheduler/adaptation');
var { windowsOf } = require('../scheduler/planner');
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
// 每个访客的首选账号之后附带的备选数量(中转站按列表顺序尝试,上限 8 含首选)
var fallbackCount = Math.min(7, intEnv('AFFINITY_FALLBACKS', 2));
// 水位切换:主账号周用量超出理论水位多少个百分点视为「烧过快」,默认 10pp
var switchMarginPP = intEnv('AFFINITY_SWITCH_MARGIN_PP', 10);
// 水位巡检周期(分钟,0 关闭)。切换后当日锁定,次日恢复算法顺序。
var switchCheckMinutes = intEnv('AFFINITY_SWITCH_CHECK_MINUTES', 60);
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
var switchStatus = { lastRunAt: 0, nextRunAt: 0, lastError: '' };
var pendingSwitch = Promise.resolve();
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

// 日均阈值只是地板。主用户名额覆盖全部开放账号(配速/冻结除外):每个账号各带
// 一位主用户,而不是只有干净账号才能承接——绝大多数账号冷静时,「干净优先」会把
// 前几名大用量全部堆进仅有的干净账号,复刻被风控的多人使用形态。
function markHighUsage(visitors, targets) {
    var slots = targets.filter(function(t) { return !t.quotaPaced; }).length;
    visitors.sort(function(a, b) {
        return b.dailyTokens - a.dailyTokens || a.ip.localeCompare(b.ip);
    }).forEach(function(v, i) {
        v.highUsage = i < slots && v.dailyTokens >= highDailyTokens;
    });
}

// 周用量画像:余量多的账号优先承接(weeklyUsed 升序,未知排在最后)。
function headroomOrder(a, b) {
    var au = Number.isFinite(a.weeklyUsed) ? a.weeklyUsed : Infinity;
    var bu = Number.isFinite(b.weeklyUsed) ? b.weeklyUsed : Infinity;
    return au - bu || (a.name < b.name ? -1 : 1);
}

// 已烧过快的账号(周用量超前超过切换阈值)主位排序靠边:它本周的余量是虚的。
// 排序只看用量画像(超水位靠边 → 周余量大优先),不按风控档位——档位优先会把
// 负载挤向少数「干净」号,既浪费快耗尽账号的额度,也把干净号喂成下一个被风控的
// (2026-12-22 用户明确:分配基于用量,不基于干净与否)。
function anchorOrder(marginPP) {
    return function(a, b) {
        var over = (Number.isFinite(a.aheadPct) && a.aheadPct > marginPP ? 1 : 0)
            - (Number.isFinite(b.aheadPct) && b.aheadPct > marginPP ? 1 : 0);
        return over || headroomOrder(a, b);
    };
}

function computeAssignment({ snapshot, accounts, pins = {}, now = Date.now(), previousBindings, pacedNames, waterlines, keepLists, marginPP }) {
    var allVisitors = (snapshot.ips || []).map(function(entry) { return visitorOf(entry, now); });
    var byIp = new Map(allVisitors.filter(function(v) { return v.manualEligible; }).map(function(v) { return [v.ip, v]; }));
    var targets = targetAccounts(accounts, now, pacedNames);
    var byName = new Map();
    targets.forEach(function(t) {
        t.load = 0;
        t.count = 0;
        t.hasHigh = false;
        var wl = waterlines && waterlines.get(t.name);
        t.weeklyUsed = wl && Number.isFinite(wl.weeklyUsed) ? wl.weeklyUsed : Infinity;
        t.aheadPct = wl && Number.isFinite(wl.aheadPct) ? wl.aheadPct : NaN;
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

    // 当日已发生水位切换的访客保留切换后的首选(次日才回到算法顺序),指向已
    // 冻结/移除账号的保留自然失效。
    var droppedKeeps = [];
    Object.keys(keepLists || {}).forEach(function(ip) {
        if (assigned[ip]) return;
        var list = keepLists[ip];
        var target = Array.isArray(list) && byName.get(list[0]);
        var visitor = byIp.get(ip);
        if (!target || !visitor) { droppedKeeps.push({ ip: ip }); return; }
        assign(visitor, target, visitor.highUsage ? 'high' : 'low');
    });
    for (var visitor of visitors) {
        if (visitor.highUsage && assigned[visitor.ip] && assigned[visitor.ip].role !== 'low') {
            byName.get(assigned[visitor.ip].account).hasHigh = true;
        }
    }

    // 先排主用户(只按用量画像:超水位靠边、周余量大的先承接,不看风控档位),
    // 再全局按组内负载均衡分配其余访客。
    function fill(role, tiers, order) {
        var high = role === 'high';
        var pool = visitors.filter(function(v) { return !assigned[v.ip] && v.highUsage === high; });
        function openFor(t) {
            if (t.quotaPaced) return false;
            if (t.count >= maxCohort) return false;
            return high ? !t.hasHigh : true;
        }
        function allowed(t) { return !high || tiers.includes(t.tier); }

        // 手动修改和后台刷新保留已有分配(仍满足开放条件),再分配空位。
        if (previousBindings) {
            for (var v of pool) {
                var previous = previousBindings[v.ip];
                var target = previous && byName.get(previous[0]);
                if (target && openFor(target) && allowed(target)) assign(v, target, role);
            }
        }
        for (var v of pool) {
            if (assigned[v.ip]) continue;
            var open = targets.filter(function(t) { return openFor(t) && allowed(t); });
            if (!open.length) break;
            // 主位:档位优先(干净号接最重),档内周余量大的先承接;低位:组内负载最轻。
            open.sort(high
                ? order
                : function(a, b) { return a.load - b.load || headroomOrder(a, b); });
            assign(v, open[0], role);
        }
    }
    fill('high', ['clean', 'watch', 'calm'], anchorOrder(Number.isFinite(marginPP) ? marginPP : switchMarginPP));
    fill('low', ['clean', 'watch', 'calm']);

    // 备选列表:首选之外的候选与主位同序(超水位靠边、周余量大的优先)。
    // 备选不占编组名额,只决定首选硬性不可用(额度耗尽/停调)或水位切换时的顺延顺序。
    var fallbackOrder = anchorOrder(Number.isFinite(marginPP) ? marginPP : switchMarginPP);
    function fallbackNames(primary, v) {
        var candidates = targets.filter(function(t) {
            return t.name !== primary.name && !t.quotaPaced;
        });
        candidates.sort(function(a, b) { return fallbackOrder(a, b) || a.load - b.load; });
        return candidates.slice(0, fallbackCount).map(function(t) { return t.name; });
    }

    var bindings = {}, details = [], unassigned = [];
    allVisitors.forEach(function(v) {
        var a = assigned[v.ip];
        if (!a) {
            unassigned.push({ ip: v.ip, label: v.label, dailyTokens: v.dailyTokens, todayTokens: v.todayTokens,
                requests: v.requests, eligible: !v.ineligible, manualEligible: v.manualEligible, highUsage: !!v.highUsage,
                reason: v.ineligible || (v.highUsage ? '高用量主位已满，走共享池' : '编组已满，走共享池') });
            return;
        }
        var fallbacks = fallbackNames(byName.get(a.account), v);
        bindings[v.ip] = [a.account].concat(fallbacks);
        details.push({
            ip: v.ip, account: a.account, role: a.role, highUsage: v.highUsage,
            eligible: !v.ineligible, manualEligible: v.manualEligible,
            label: v.label, primaryUser: v.primaryUser, fallbacks: fallbacks,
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
        highDailyTokens: highDailyTokens, maxCohort: maxCohort, minVisits: minVisits, fallbacks: fallbackCount,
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

// ============ 水位画像与切换 ============

// 各账号的周用量水位:优先取调度计划行(weeklyPace 或 weeklyUsed/resetAt 现算),
// 计划外的账号(如纯亲和账号)读用量缓存现算,拉不到就缺省(不参与切换判定)。
async function collectWaterlines(accounts) {
    var map = new Map();
    var rows = [];
    try { rows = (readSchedulerState().plan || {}).rows || []; } catch (_) { /* 计划缺失时退回缓存 */ }
    var rowByName = new Map(rows.map(function(r) { return [r && r.name, r]; }));
    var now = Date.now();
    await Promise.all(accounts.map(async function(account, index) {
        var name = account && typeof account.name === 'string' ? account.name.trim() : '';
        if (!name || (account.platform || 'glm') !== 'glm' || account.teamEdition) return;
        var row = rowByName.get(name);
        var pace = row && row.weeklyPace;
        if (!(pace && Number.isFinite(pace.aheadPct)) && row && Number.isFinite(row.weeklyUsed) && Number.isFinite(row.weeklyResetAt)) {
            pace = weeklyPace({ used: row.weeklyUsed, resetAt: row.weeklyResetAt }, now);
        }
        if (pace && Number.isFinite(pace.aheadPct)) {
            map.set(name, { aheadPct: pace.aheadPct, weeklyUsed: Number.isFinite(row.weeklyUsed) ? row.weeklyUsed : null });
            return;
        }
        try {
            var cache = require('./cache');
            var usage = await Promise.race([
                cache.ensureUsageFetch(account, index),
                new Promise(function(_, reject) { setTimeout(function() { reject(new Error('usage fetch timeout')); }, 12000); })
            ]);
            var week = windowsOf(usage).find(function(w) { return w.type === 'week'; });
            var own = week && weeklyPace({ used: week.used, resetAt: week.resetAt }, now);
            if (own && Number.isFinite(own.aheadPct)) {
                map.set(name, { aheadPct: own.aheadPct, weeklyUsed: Number.isFinite(week.used) ? week.used : null });
            }
        } catch (_) { /* 拉不到用量时保持未知,不做切换判定 */ }
    }));
    return map;
}

// 纯函数:主账号周用量超出水位阈值且某备选确有余量时,把备选提到首位。
// 当日已切换的访客锁定;pinned 访客不自动切;数据未知的账号不参与判定。
// 防聚集:同一账号每天只接收一次切入,避免所有超水位访客涌向同一个「空余」备选
// (2026-12-22 glm12/13 超水位后四大用量全切到 sunso 的教训)。「空余」= 周用量
// 未超前(aheadPct ≤ 0)且余量未耗尽(weeklyUsed < 85,快烧完的号余量是虚的)。
function computeSwitches({ bindings, waterlines, switches = {}, pins = {}, pacedNames, marginPP, now }) {
    var paced = pacedNames || new Set();
    var day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    var next = Object.assign({}, switches);
    var out = {};
    var changes = [];
    var switchIns = new Set();
    Object.keys(next).forEach(function(ip) {
        if (next[ip] && next[ip].day === day && next[ip].to) switchIns.add(next[ip].to);
    });
    Object.keys(bindings).forEach(function(ip) {
        var list = bindings[ip];
        out[ip] = list;
        if (!Array.isArray(list) || list.length < 2) return;
        if (pins[ip]) return;
        var prior = switches[ip];
        if (prior && prior.day === day) return;
        var wl = waterlines.get(list[0]);
        if (!wl || !(wl.aheadPct > marginPP)) return;
        for (var i = 1; i < list.length; i++) {
            var candidate = list[i];
            if (paced.has(candidate) || switchIns.has(candidate)) continue;
            var cwl = waterlines.get(candidate);
            if (!cwl || cwl.aheadPct > 0) continue;
            if (cwl.weeklyUsed != null && cwl.weeklyUsed >= 85) continue;
            out[ip] = [candidate].concat(list.filter(function(x) { return x !== candidate; }));
            next[ip] = { day: day, from: list[0], to: candidate, at: now };
            switchIns.add(candidate);
            changes.push({ ip: ip, from: list[0], to: candidate });
            break;
        }
    });
    Object.keys(next).forEach(function(ip) {
        if (!(next[ip] && next[ip].at > now - 2 * 86400000)) delete next[ip];
    });
    return { bindings: out, switches: next, changes: changes };
}

// 把切换结果合并回当前方案(明细、历史、状态),并按需推送。
async function commitSwitches(state, result, now) {
    var current = state.current;
    var moved = new Map(result.changes.map(function(c) { return [c.ip, c.to]; }));
    (current.details || []).forEach(function(d) {
        if (moved.has(d.ip)) {
            d.account = moved.get(d.ip);
            d.switchedToday = true;
            var fallbacks = (d.fallbacks || []).filter(function(n) { return n !== moved.get(d.ip); });
            d.fallbacks = [result.changes.find(function(c) { return c.ip === d.ip; }).from].concat(fallbacks);
        }
    });
    current.bindings = result.bindings;
    state.switches = result.switches;
    state.lastPushedAt = now;
    var note = '水位切换 ' + result.changes.slice(0, 3).map(function(c) { return c.from + '→' + c.to; }).join(', ')
        + (result.changes.length > 3 ? ' 等 ' + result.changes.length + ' 项' : '');
    state.history = [{ at: now, summary: current.summary, changed: true, note: note }]
        .concat(state.history || []).slice(0, 50);
    var temp = stateFile + '.sw.tmp';
    try {
        fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
        await pushAssignment(result.bindings);
        fs.renameSync(temp, stateFile);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    return note;
}

// 独立巡检:不重排编组,只按水位调整各访客的首选顺序。
async function runSwitchCheck() {
    var state = readState();
    if (!state.current || !state.current.bindings) return { changed: false };
    var accounts = readAccounts();
    var paced = quotaPacedNames();
    var now = Date.now();
    var waterlines = await collectWaterlines(accounts);
    var result = computeSwitches({ bindings: state.current.bindings, waterlines,
        switches: state.switches || {}, pins: pinsOf(state), pacedNames: paced, marginPP: switchMarginPP, now });
    if (!result.changes.length) {
        switchStatus.lastRunAt = Date.now();
        switchStatus.lastError = '';
        return { changed: false };
    }
    var note = await commitSwitches(state, result, now);
    switchStatus.lastRunAt = Date.now();
    switchStatus.lastError = '';
    return { changed: true, changes: result.changes, note: note };
}

function switchCheck() {
    var result = pendingSwitch.then(function() { return runSwitchCheck(); });
    pendingSwitch = result.catch(function(err) {
        switchStatus.lastError = err.message;
        switchStatus.lastRunAt = Date.now();
    });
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
    // 当日已切换的访客在重排时保留切换后的首选,次日自然回到算法顺序。
    var day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    var keepLists = {};
    var priorSwitches = state.switches || {};
    Object.keys(priorSwitches).forEach(function(ip) {
        if (priorSwitches[ip].day === day && previous && Array.isArray(previous[ip]) && previous[ip].length) {
            keepLists[ip] = previous[ip];
        }
    });
    var waterlines = await collectWaterlines(accounts);
    // 启动、周期刷新和拖动都尽量保留原组。只有管理员点“重新分配”才全面重排。
    var plan = computeAssignment({ snapshot, accounts, pins, now, previousBindings: edit || !force ? previous : undefined,
        pacedNames: paced, waterlines: waterlines, keepLists: keepLists, marginPP: switchMarginPP });
    if (edit && edit.account) checkPin(edit, plan, targetAccounts(accounts, now, paced));
    // 重排后立即按水位校验一次:刚烧过快的首选当场顺延,不用等下一次巡检。
    var switched = computeSwitches({ bindings: plan.bindings, waterlines,
        switches: priorSwitches, pins: pins, pacedNames: paced, marginPP: switchMarginPP, now });
    if (switched.changes.length) {
        var moved = new Map(switched.changes.map(function(c) { return [c.ip, c.to]; }));
        plan.bindings = switched.bindings;
        plan.details.forEach(function(d) {
            if (moved.has(d.ip)) {
                d.account = moved.get(d.ip);
                d.switchedToday = true;
                d.fallbacks = [switched.changes.find(function(c) { return c.ip === d.ip; }).from]
                    .concat((d.fallbacks || []).filter(function(n) { return n !== moved.get(d.ip); }));
            }
        });
    }
    Object.keys(switched.switches).forEach(function(ip) {
        if (switched.switches[ip].day === day) {
            var d = plan.details.find(function(x) { return x.ip === ip; });
            if (d) d.switchedToday = true;
        }
    });

    var changed = !isDeepStrictEqual(previous, plan.bindings);
    var stale = !state.lastPushedAt || now - state.lastPushedAt > RESYNC_HOURS * 3600000;
    // 上一轮连接超时可能发生在中转站写入之后，下次成功时应重新对齐双方状态。
    var push = force || changed || stale || !!status.lastError;
    // 即使跳过推送也要刷新用量及资格，失效的固定不能在账号重新出现时自动复活。
    plan.droppedPins.forEach(function(p) { delete pins[p.ip]; });
    state.pins = pins;
    state.current = plan;
    state.switches = switched.switches;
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
    if (config.relayEnabled && switchCheckMinutes > 0) {
        var checkPeriod = switchCheckMinutes * 60000;
        var firstCheck = setTimeout(function() {
            switchStatus.nextRunAt = Date.now() + checkPeriod;
            switchCheck().catch(function() {});
        }, 10 * 60000);
        if (typeof firstCheck.unref === 'function') firstCheck.unref();
        var checkTimer = setInterval(function() {
            switchStatus.nextRunAt = Date.now() + checkPeriod;
            switchCheck().catch(function() {});
        }, checkPeriod);
        if (typeof checkTimer.unref === 'function') checkTimer.unref();
        switchStatus.nextRunAt = Date.now() + 10 * 60000;
    }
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
        switchCheck: { autoEnabled: switchCheckMinutes > 0, intervalMinutes: switchCheckMinutes,
            lastRunAt: switchStatus.lastRunAt, nextRunAt: switchStatus.nextRunAt, lastError: switchStatus.lastError },
        relayConfigured: config.relayEnabled && !!config.schedulerSyncToken,
        config: { windowDays: windowDays, companyPrefixes: companyPrefixes, highDailyTokens: highDailyTokens,
            maxCohort: maxCohort, minVisits: minVisits, fallbacks: fallbackCount,
            switchMarginPP: switchMarginPP, switchCheckMinutes: switchCheckMinutes },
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

module.exports = { start, recompute, switchCheck, setPin, setTodayPriority, overview, liveOverview,
    computeAssignment, computeSwitches, collectWaterlines, fetchIpUsageSnapshot, PinError };
