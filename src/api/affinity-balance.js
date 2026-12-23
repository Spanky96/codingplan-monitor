'use strict';

// 只在中转站明确提供完整员工快照时拆分。旧版每个 IP 最多返回前 8 人，
// 无法用它估计剩余员工的用量，也不能把一个出口的用量重复计给每个人。
function visitorEntries(snapshot, pins, addressIssue) {
    if (!snapshot.employee_usage) return snapshot.ips || [];
    const staff = new Map(),
        legacy = [];
    for (const entry of snapshot.ips) {
        if (pins[entry.ip] || addressIssue(entry.ip) || !entry.users?.some(u => u.user_id > 0)) {
            legacy.push(entry);
            continue;
        }
        for (const u of entry.users || []) {
            if (!Number.isSafeInteger(u.user_id) || u.user_id <= 0) continue;
            const key = 'user:' + u.user_id;
            let v = staff.get(key);
            if (!v) {
                v = {
                    key,
                    users: [u],
                    ips: [],
                    requests: 0,
                    today_requests: 0,
                    total_tokens: 0,
                    today_tokens: 0,
                    first_seen: u.first_seen
                };
                staff.set(key, v);
            }
            v.ips.push(entry.ip);
            v.requests += u.requests || 0;
            v.today_requests += u.today_requests || 0;
            v.total_tokens += u.tokens || 0;
            v.today_tokens += u.today_tokens || 0;
            if (Date.parse(u.first_seen) < Date.parse(v.first_seen)) v.first_seen = u.first_seen;
            if (!v.ip || Date.parse(u.last_seen) > Date.parse(v.last_seen)) {
                v.ip = entry.ip;
                v.last_seen = u.last_seen;
                v.users = [u];
            }
        }
    }
    for (const v of staff.values()) v.ips.sort();
    return [...staff.values(), ...legacy];
}

// 本地一个员工只占一个名额。限制公司网段时仅对命中的实际出口下发精确规则，
// 未限制时使用员工键，换 IP 仍使用同一个首选。IP 固定继续保留原语义。
function relayBindings(plan) {
    if (!plan.companyPrefixes?.length) return plan.bindings;
    const out = {};
    for (const d of plan.details) {
        const key = d.key || d.ip;
        if (!key.startsWith('user:')) out[key] = plan.bindings[key];
        else for (const ip of d.ips) out[key + '@' + ip] = plan.bindings[key];
    }
    return out;
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// 不在积分与 token 间猜换算率。用相对套餐容量和两窗口余量估算可接负载，
// 并发作为独立约束。满载是网关的实时决策，瞬时占用不改变长期编组。
function capacity(wl = {}, maxCohort, marginPP) {
    const { weeklyUsed, shortUsed, aheadPct, concurrency, quotaScale } = wl;
    const slots = Number.isFinite(concurrency) ? concurrency : 2;
    const scale = quotaScale > 0 ? quotaScale : 1;
    const over = aheadPct > marginPP;
    const closed = wl.unavailable || weeklyUsed >= 100 || shortUsed >= 100 || slots <= 0;
    const week = Number.isFinite(weeklyUsed) ? clamp(1 - weeklyUsed / 100, 0, 1) : 0.5;
    const pace = Number.isFinite(aheadPct) ? clamp(1 - aheadPct / 40, 0.35, 1.5) : 1;
    const short = Number.isFinite(shortUsed) ? clamp((100 - shortUsed) / 40, 0.1, 1) : 1;
    const protection = Math.min(short, over ? 0.4 : 1, week < 0.15 ? 0.4 : 1);
    const cohortLimit = closed ? 0 : Math.ceil(maxCohort * Math.min(1, slots / 2, scale, protection));
    const budget = scale * (0.5 + week) * pace * protection * Math.sqrt(Math.max(1, slots) / 2);
    return { cohortLimit, budget, over };
}

// Token 与请求次数分别归一，今日突增立即进入排序。高频短请求即使用量不大
// 也会占用并发，不能只按 Token 排名。旧快照缺今日请求数时使用窗口日均。
function rankDemand(visitors, slots, threshold) {
    // 今日额外权重从零平滑增长，最多为历史权重的 60%，避免零点后少量请求主导整天。
    function share(daily, today) {
        const base = visitors.reduce((sum, v) => sum + (v[daily] || 0), 0);
        const recent = visitors.reduce((sum, v) => sum + (v[today] || 0), 0);
        const weight = base && recent ? Math.min(2, (0.6 * base) / recent) : 1;
        return v => ((v[daily] || 0) + weight * (v[today] || 0)) / (base + weight * recent || 1);
    }
    const tokens = share('dailyTokens', 'todayTokens');
    const requests = share('dailyRequests', 'todayRequests');
    for (const v of visitors) v.demand = 0.7 * tokens(v) + 0.3 * requests(v);
    visitors.sort((a, b) => b.demand - a.demand || (a.key || a.ip).localeCompare(b.key || b.ip));
    for (const v of visitors) {
        v.highUsage = slots > 0 && Math.max(v.dailyTokens || 0, v.todayTokens || 0) >= threshold;
        if (v.highUsage) slots--;
    }
}

function profiles(targets, waterlines, maxCohort, marginPP) {
    return targets.map(t => {
        const wl = waterlines?.get(t.name) || {};
        const info = capacity(wl, maxCohort, marginPP);
        return { ...t, ...wl, ...info, cohortLimit: t.quotaPaced ? 0 : info.cohortLimit };
    });
}

// 先保留已生效的首选。动态名额用于限制新增，短时收紧不驱逐旧成员。
// 只有失效的绑定和主用户冲突才重选，避免按新排名从头装满每一个组。
function retainPrimaries({ visitors, targets, assigned, previousBindings, assign }, { locked, maxMoves, maxCohort }) {
    const groups = new Map(targets.filter(t => t.cohortLimit).map(t => [t.name, { ...t, members: [] }]));
    const pending = [];
    const frozen = v => assigned[v.key] || locked.has(v.key);
    for (const v of visitors) {
        const old = previousBindings[v.key]?.[0];
        const g = groups.get(assigned[v.key]?.account || old);
        if (assigned[v.key]) {
            g?.members.push(v);
        } else if (old && g && g.count < maxCohort) {
            g.members.push(v);
            g.count++;
            g.load += v.demand;
        } else if (!locked.has(v.key) && (!old || maxMoves > 0)) {
            if (old) maxMoves--;
            pending.push(v);
        }
    }
    // 有多个主用户时优先留下固定、已换组或最重的一位。满组对调占两次，
    // 两边必须都有名额。暂时无解时等下轮处理，不把冲突扩散到其他组。
    for (const src of groups.values()) {
        const anchors = src.members.filter(v => v.highUsage);
        const keep = anchors.find(frozen) || anchors[0];
        for (const v of anchors) {
            if (!maxMoves || v === keep || frozen(v)) continue;
            const choices = [];
            for (const dest of groups.values()) {
                if (dest === src || dest.members.some(x => x.highUsage) || dest.count > dest.cohortLimit) continue;
                let swap;
                if (dest.count === dest.cohortLimit) {
                    if (maxMoves < 2 || src.count > src.cohortLimit) continue;
                    swap = dest.members.findLast(x => !frozen(x));
                    if (!swap) continue;
                }
                const delta = v.demand - (swap?.demand || 0);
                choices.push({ dest, swap, delta, score: (dest.load + delta) / dest.budget });
            }
            const best = choices.sort((a,b) => Number(a.dest.over) - Number(b.dest.over) ||
                Number(!!a.swap) - Number(!!b.swap) || a.score - b.score)[0];
            if (!best) continue;
            const { dest, swap, delta } = best;
            src.members.splice(src.members.indexOf(v), 1);
            if (swap) {
                dest.members.splice(dest.members.indexOf(swap), 1);
                src.members.push(swap);
            } else {
                src.count--;
                dest.count++;
            }
            dest.members.push(v);
            src.load -= delta;
            dest.load += delta;
            maxMoves -= swap ? 2 : 1;
        }
    }
    const byName = new Map(targets.map(t => [t.name, t]));
    for (const g of groups.values()) {
        for (const v of g.members) {
            if (!assigned[v.key]) assign(v, byName.get(g.name), v.highUsage ? 'high' : 'low');
        }
    }
    return pending;
}

// 先处理固定及当天已换组者。其余按需求从大到小，比较接入后的相对负载。
// 后台重排给仍合适的旧组 15% 容差；人工改绑时尽量只让冲突者挪位。
function allocate({ visitors, targets, assigned, keepLists, previousBindings, editing, assign }) {
    const byName = new Map(targets.map(t => [t.name, t]));
    const open = (t, v) => t && t.count < t.cohortLimit && !(v.highUsage && t.hasHigh);
    const place = (v, t) => assign(v, t, v.highUsage ? 'high' : 'low');
    for (const v of visitors) {
        if (assigned[v.key]) continue;
        const target = byName.get(keepLists?.[v.key]?.[0]);
        if (open(target, v)) place(v, target);
    }
    for (const high of [true, false]) {
        const pool = visitors.filter(v => !assigned[v.key] && v.highUsage === high);
        if (editing) {
            for (const v of pool) {
                const old = byName.get(previousBindings?.[v.key]?.[0]);
                if (open(old, v)) place(v, old);
            }
        }
        for (const v of pool) {
            if (assigned[v.key]) continue;
            const allowed = targets.filter(t => open(t, v));
            if (!allowed.length) break;
            const score = t => (t.load + v.demand) / t.budget;
            allowed.sort(
                (a, b) =>
                    Number(a.over) - Number(b.over) ||
                    score(a) - score(b) ||
                    a.count - b.count ||
                    a.name.localeCompare(b.name)
            );
            const best = allowed[0],
                old = byName.get(previousBindings?.[v.key]?.[0]);
            const keep = open(old, v) && old.over === best.over && score(old) <= score(best) * 1.15;
            place(v, keep ? old : best);
        }
    }
}

// 备选是瞬时回退，不占首选名额。按最重访客优先，为前序备选预记负载，
// 防止所有员工首选满后再一起挤到同一个「最空闲」账号。
function distributeFallbacks(visitors, assigned, targets, count, previous) {
    const pool = targets.filter(t => t.cohortLimit > 0);
    const reserved = new Map(pool.map(t => [t.name, 0]));
    for (const v of visitors) {
        const a = assigned[v.key];
        if (!a) continue;
        const score = t => (t.load * 0.25 + reserved.get(t.name) + v.demand) / t.budget;
        const old = previous?.[v.key];
        const keep = old?.[0] === a.account ? old.slice(1).filter(name => reserved.has(name)) : [];
        const ranked = pool
            .filter(t => t.name !== a.account)
            .sort((x, y) => Number(x.over) - Number(y.over) || score(x) - score(y) || x.name.localeCompare(y.name))
            .map(t => t.name);
        a.fallbacks = [...new Set([...keep, ...ranked])].slice(0, count);
        a.fallbacks.forEach((name, i) => reserved.set(name, reserved.get(name) + v.demand / (i + 1)));
    }
}

module.exports = { visitorEntries, relayBindings, profiles, rankDemand, allocate, retainPrimaries, distributeFallbacks, capacity };
