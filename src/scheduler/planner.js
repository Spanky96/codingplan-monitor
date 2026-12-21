'use strict';

// Pure planning: no network, clock or persistence. All percentages are 0..100.
const { channelCounts } = require('./channels');
const { scoreAccount } = require('../weights');
const { concurrencyCeiling, resetAllowed, quotaLink, weeklyPace, FLASH_LEAD, chooseMode, chooseConcurrency, linkableTier } = require('./adaptation');
const { fastBurn, targetWeights } = require('./priority');
const { assessFallback } = require('./fallback');
const { allocateBackupCapacity, assignBackupWeights } = require('./backup-capacity');
const HOUR = 3600000;
const EXHAUSTED = 100;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
function timestamp(value) {
    if (typeof value === 'number') return value;
    // Official reset-card timestamps are Beijing wall time, including in UTC containers.
    if (typeof value === 'string' && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value)) {
        return Date.parse(value.replace(' ', 'T') + '+08:00');
    }
    return Date.parse(value);
}
function paidBalance(usage) {
    const data = usage?.success && usage.data;
    if (!data) return null;
    const balance = data.balance ?? data.me?.balance;
    if (balance == null && data.platformGiftBalance == null) return null;
    return Number(balance ?? 0) + Number(data.platformGiftBalance ?? 0);
}
function windowsOf(usage) {
    if (!usage || !usage.success || !usage.data) return [];
    if ((usage.platform || 'glm') === 'glm') {
        return (usage.data.limits || []).filter(w => w && !w._unlimited && [3, 6].includes(w.unit)).map(w => ({
            type: w.unit === 3 ? 'fiveHour' : 'week',
            meter: w.type, quota: Number(w.usage) > 0 ? Number(w.usage) : null,
            used: Number(w.usage) > 0 && Number.isFinite(w.currentValue) ? 100 * w.currentValue / w.usage : Number(w.percentage),
            depleted: Number.isFinite(w.remaining) ? w.remaining <= 0 && (!Number.isFinite(w.currentValue) || !(w.usage > 0) || w.currentValue >= w.usage) : Number(w.percentage) >= 100,
            resetAt: timestamp(w.nextResetTime), hours: w.unit === 3 ? 5 : 168
        }));
    }
    return (((usage.data.usage || {}).windows) || []).filter(w => w && !w.weightExcluded).map(w => ({
        type: w.periodMs <= 5 * HOUR ? 'fiveHour' : 'week',
        used: typeof w.usedPct === 'number' ? w.usedPct : (w.quota > 0 ? 100 * w.used / w.quota : NaN),
        // Official percentage readouts can sit just below 100 while the quota is
        // already refused; mirror the dashboard's 99.9 threshold so a MiniMax
        // window still counts as depleted and may release a reset card.
        depleted: typeof w.usedPct === 'number' ? w.usedPct >= 99.9 : (w.quota > 0 ? w.used >= w.quota : false),
        resetAt: timestamp(w.resetMs), hours: w.periodMs / HOUR
    }));
}
function needsResetReading(windows, cachedAt, now) {
    return windows.some(w => Number.isFinite(w.resetAt) && w.resetAt <= now && cachedAt <= w.resetAt);
}
function validCards(account, now) {
    return ((account.resetCards || {}).cards || []).filter(c =>
        c.recordId && ['week', 'fiveHour'].includes(c.type) && timestamp(c.expireTime) > now
    ).map(c => ({ ...c, expiresAt: timestamp(c.expireTime) })).sort((a, b) => a.expiresAt - b.expiresAt);
}
// MiniMax full-reset cards share the week-card semantics but reopen every window.
function cardLabel(card) {
    if (!card) return '重置卡';
    if (card.platform === 'minimax') return '完全重置卡';
    return card.type === 'week' ? '周卡' : '5 小时卡';
}

function plan({ config, accounts, usage, telemetry = {}, previous = {}, previousSummary = {}, pendingResets = {}, load, now }) {
    const primaryPolicies = config.accounts.filter(p => p.role === 'primary' && !p.paused);
    const observed = primaryPolicies.reduce((n, p) => n + ((telemetry[p.name] || {}).current || 0), 0);
    const lastDemandAt = Math.max(0, ...primaryPolicies.map(p => (telemetry[p.name] || {}).demandAt || 0),
        ...Object.values(previous).map(r => r.demandSeenAt || 0));
    const demandNow = observed > 0 || (lastDemandAt > 0 && now - lastDemandAt < 15 * 60000);
    const ready = [];
    let atRisk = 0;
    const rows = config.accounts.map(policy => {
        const index = accounts.findIndex(a => a.name === policy.name);
        const account = accounts[index];
        const risk = linkableTier(policy, account, now);
        const cached = usage[index];
        const old = previous[policy.name] || {};
        const live = telemetry[policy.name];
        const ws = windowsOf(cached?.name === policy.name ? cached : null);
        const short = ws.find(w => w.type === 'fiveHour');
        const week = ws.find(w => w.type === 'week');
        const routes = channelCounts(policy, live);
        const freshUsage = cached && cached.name === policy.name && cached.success && cached.cachedAt &&
            now - cached.cachedAt <= config.staleAfterSeconds * 1000 && cached.cachedAt <= now + 60000;
        const cards = resetAllowed(policy, account, now) ? validCards(account, now) : [];
        const reasons = [];
        let reset = null;
        const row = { name: policy.name, index, role: policy.role, mode: policy.mode || 'auto', weight: 0, concurrency: 1,
            maxConcurrency: concurrencyCeiling(policy, account, now), configuredMaxConcurrency: policy.maxConcurrency, priority: 999, state: 'balanced', reasons,
            riskLevel: account && account.risk ? (account.risk.level || null) : null, riskTier: risk,
            effectiveMode: policy.mode || 'auto', modeSource: policy.mode && policy.mode !== 'auto' ? 'manual' : 'automatic',
            shortUsed: short ? short.used : null, weeklyUsed: week ? week.used : null,
            shortResetAt: short && Number.isFinite(short.resetAt) ? short.resetAt : null,
            weeklyResetAt: week && Number.isFinite(week.resetAt) ? week.resetAt : null,
            observedConcurrency: live ? live.current : null, matched: live ? live.count : 0,
            observedFallbackConcurrency: live?.channels ? live.channels.filter(c=>routes.modes[String(c.id)]==='fallback').reduce((n,c)=>n+(c.current||0),0) : routes.fallback ? live.current || 0 : 0,
            cachedAt: cached && cached.cachedAt, reset: null, channelModes: routes.modes, nativeChannels: routes.native, fallbackChannels: routes.fallback };
        row.quotaLink = quotaLink(short, week);
        if (policy.role === 'primary' && routes.native && freshUsage) row.weeklyPace = weeklyPace(week, now);
        ['short', 'weekly'].forEach(label => {
            const w = label === 'short' ? short : week;
            const oldRate = old[label + 'RatePerHour'];
            row[label + 'RatePerHour'] = oldRate || 0;
            row[label + 'RateSamples'] = old[label + 'RateSamples'] || 0;
            const elapsed = cached && old.cachedAt ? (cached.cachedAt - old.cachedAt) / HOUR : 0;
            if (w && elapsed > 0 && old[label + 'Used'] != null) {
                const delta = w.used - old[label + 'Used'];
                const sameWindow = !old[label + 'ResetAt'] || !Number.isFinite(w.resetAt) || Math.abs(old[label + 'ResetAt'] - w.resetAt) < 60000;
                row[label + 'RateSamples'] = delta >= 0 && sameWindow && elapsed <= 1 / 6 ? (old[label + 'RateSamples'] || 0) + 1 : 0;
                row[label + 'RatePerHour'] = delta >= 0 && sameWindow && elapsed <= 1 / 6
                    ? (oldRate == null ? delta / elapsed : 0.65 * oldRate + 0.35 * delta / elapsed) : 0;
            }
        });
        const stop = (state, reason) => Object.assign(row, { state, reasons: [reason] });
        if (!account) return stop('missing', '账号已删除或改名，请重新选择');
        if (!live || !live.count) return stop('unmapped', '未匹配到中转站账号');
        if (live.unavailable) return stop('upstream-blocked', '中转站账号存在异常或上游冷却，保留原保护状态');
        if (pendingResets[policy.name]) return stop('reset-verifying', '重置已提交，等待官方额度恢复确认');
        if (policy.paused) return stop('paused', '管理员已在智能调度中暂停此账号');
        // Levels 4–8 freeze or ban the plan; the freeze tier survives report
        // staleness (see riskTier), and a fresh lower level re-admits the account.
        if (risk === 'frozen') return stop('risk-frozen', '风控等级 ' + account.risk.level + '：官方已冻结或封禁订阅，停止调度，风控解除后自动恢复');
        if (policy.role === 'paid' && !config.allowPaid) return stop('standby', '按量付费兜底关闭');
        if (!routes.native && !routes.fallback) return stop('paused', '全部渠道已暂停');
        if (!(policy.role === 'paid' && policy.unmetered) && !freshUsage) {
            return stop('stale', '用量数据缺失或过期，等待刷新后恢复');
        }
        const genericScore = !ws.length && (policy.role === 'standard' || policy.role === 'dilution') && cached && cached.success ? scoreAccount(cached) : null;
        if (policy.role !== 'paid' && ((!ws.length && !genericScore) || ws.some(w => !Number.isFinite(w.used) || w.used < 0))) {
            return stop('stale', '缺少可信的额度窗口');
        }
        // Do not infer a reset from the clock alone: wait for a new upstream reading.
        if (needsResetReading(ws, cached?.cachedAt, now)) {
            return stop('refreshing', '已到重置时刻，等待官方额度确认');
        }
        // A manual burn runs ahead by request; it is no sign that the pool is overdrawn.
        if (row.weeklyPace?.workAheadPct >= 20 && policy.mode !== 'burst') atRisk++;
        let shortFactor = 1, forecastNotice = '';
        if (short) {
            const hours = Number.isFinite(short.resetAt) ? clamp((short.resetAt - now) / HOUR, 1 / 60, 5) : 5;
            shortFactor = clamp(((100 - short.used) / hours) / 20, 0.05, 2);
            if (row.shortRateSamples >= 3 && row.shortRatePerHour > 0) {
                row.shortForecastHours = Math.max(0, 100 - short.used) / row.shortRatePerHour;
                if (row.shortForecastHours < 0.25 && hours > 0.75) shortFactor = Math.min(shortFactor, 0.2);
                else if (row.shortForecastHours < 0.75 && hours > 1) shortFactor = Math.min(shortFactor, 0.55);
                if (row.shortForecastHours < 0.75 && hours > 1) forecastNotice = '按官方近期消耗速度，5h 预计 ' + Math.round(row.shortForecastHours * 60) + ' 分钟耗尽，提前收紧';
            }
        }
        const exhausted = ws.filter(w => w.used >= EXHAUSTED);
        if (exhausted.length) {
            // A weekly card reopens both windows at once (seen live on 2026-11-24:
            // glm9's 5h window restarted with its weekly card, four hours early),
            // so restore the week first and only fall back to a short card.
            const target = exhausted.find(w => w.type === 'week') || exhausted[0];
            let card = target.depleted ? cards.find(c => c.type === target.type) : null;
            // MiniMax only issues full-reset cards (week semantics). When just the
            // 5h window is gone, waiting for its natural recovery is the frugal
            // choice — unless the card cannot survive that wait, in which case
            // spending it early still buys the pool a fresh short window. GLM
            // keeps its stricter rule: a weekly card is never a stand-in for a
            // missing 5h card. The shared hold rules below (imminent natural
            // reset, idle demand) still apply before anything is submitted.
            if (!card && target.type === 'fiveHour' && target.depleted) {
                card = cards.find(c => c.type === 'week' && c.platform === 'minimax' && c.expiresAt - now < 24 * HOUR) || null;
            }
            if (card) {
                reset = { type: card.type, recordId: card.recordId, expireTime: card.expireTime };
            }
            return Object.assign(stop('exhausted', '额度已用尽，等待自然重置'), { reset });
        }
        if (policy.role === 'paid') {
            const balance = paidBalance(cached?.name === account.name ? cached : null);
            if (balance == null && !policy.unmetered) return stop('stale', '未提供余额数据，需允许无余额数据的按量占位才可兜底');
            if (balance != null && !(balance > 0)) return stop('exhausted', '按量账号无可用余额');
        }
        if (genericScore && (genericScore.exhausted || !(genericScore.weight > 0))) return stop('exhausted', '额度已用尽');
        ready.push({ row, policy, account, cards, short, week, shortFactor, forecastNotice, old, live, routes, genericScore });
        return row;
    });
    const candidates = [];
    for (const entry of ready) {
        const { row } = entry;
        const mode = chooseMode({ ...entry, pace: row.weeklyPace, atRisk, now, recentDemand: demandNow,
            weekMinHours: config.resetWeekMinHours || 24 });
        Object.assign(row, mode);
        if (mode.accelerationReason === 'reset-card') candidates.push(entry);
    }
    // Prefer a usable short window, then a week close to depletion. A small lead
    // for the incumbent avoids switching carriers on every quota sample.
    const rank = ({ row, old }) => row.weeklyUsed + (old.accelerationReason === 'reset-card' ? 5 : 0);
    // Burn-to-reset rows each empty their own surplus week and may all run at
    // once; the catch-up path still elects a single carrier among its peers.
    const chasing = candidates.filter(entry => !entry.row.accelerationDrain);
    chasing.sort((a, b) => Number(b.row.accelerationActive) - Number(a.row.accelerationActive)
        || rank(b) - rank(a) || a.row.name.localeCompare(b.row.name));
    const carrier = chasing[0];
    for (const entry of chasing.slice(1)) {
        const r = entry.row;
        r.effectiveMode = 'auto';
        delete r.accelerationReason;
        delete r.accelerationFactor;
        delete r.accelerationActive;
        r.modeReason = '本轮由其他有周卡的主力承担额外流量，保留本账号周额度';
    }
    for (const { row, policy, account, short, week, shortFactor: paceFactor, forecastNotice, old, live, routes, genericScore } of ready) {
        // A high-speed row spends its short window on purpose. Its pace factor,
        // forecast tightening and concurrency cap are all skipped; nothing here
        // spends a card, and an upstream limit still comes first.
        const fast = fastBurn(row, live.limited);
        const shortFactor = fast ? 1 : paceFactor;
        let raw = genericScore ? genericScore.weight : 1, state = 'balanced';
        const reasons = row.reasons;
        const allocation = chooseConcurrency({ policy, account, routes, short, shortFactor, old, live, now, fast,
            effectiveMode: row.accelerationActive === false ? 'auto' : row.effectiveMode, recentDemand: demandNow });
        // A deeply overdrawn week or a busy short window should not attract
        // concurrent spillover each time the higher-weight accounts fill up.
        // A fast burn is exempt: it is spending the window on purpose.
        // quotaPaced tells the affinity router the same story: a paced account
        // must not keep receiving new visitor bindings while it stretches its
        // remaining weekly quota on one slot.
        const lead = row.weeklyPace?.workAheadPct;
        const quotaPaced = policy.mode === 'auto' && !fast && lead >= FLASH_LEAD
            && (lead >= 20 || short?.used >= 60 || allocation.shortProtection);
        if (quotaPaced) {
            allocation.concurrency = 1;
            allocation.concurrencyReason = '周额度超前，保留一个承接槽位';
        }
        if (forecastNotice && !fast) reasons.push(forecastNotice);
        if (fast && paceFactor < 0.6) reasons.push('高速账号不做 5h 保护：窗口用尽后由周卡或自然重置恢复');
        if (shortFactor < 0.6) { state = 'protecting'; reasons.push('5 小时额度偏紧，降低流量并保留并发分摊'); }
        if (week) {
            let hours = Number.isFinite(week.resetAt) ? clamp((week.resetAt - now) / HOUR, 1, 168) : 168;
            if (hours < 24 && week.used < 90 && !(policy.mode === 'auto' && lead > 0)) {
                state = 'draining'; reasons.push('周额度临近重置，优先消耗剩余额度');
            }
            // Required remaining burn rate, normalized to a full week's average rate.
            raw = Math.sqrt(clamp(((100 - week.used) / hours) / (100 / 168), 0.05, 16));
            // High-speed burning aims to finish this allowance and replenish, with
            // a card or naturally, not to stretch its last few percent until the
            // old natural reset. Keep at least the normal weekly baseline while it
            // burns. Inventory and permission checks stay in chooseMode.
            if (fast) {
                raw = Math.max(1, raw);
                if (row.accelerationReason === 'reset-card') reasons.push('周卡衔接加速：周余量少不再压低高速权重');
            }
            row.weeklyWeightFactor = raw;
        }
        if (carrier && carrier.row.accelerationActive && atRisk >= 2 && row !== carrier.row &&
            row.mode === 'auto' && row.effectiveMode === 'auto' && row.weeklyPace?.workAheadPct >= 20) {
            raw *= 0.5;
            reasons.push('周用量已超前一个工作日，有周卡的主力接力，本轮目标权重减半');
        }
        raw *= shortFactor * policy.quotaScale;
        if (policy.role === 'primary' && row.effectiveMode === 'slow') {
            raw *= 0.2; state = 'slow'; reasons.unshift('管理员指定低速保护，限制流量与并发');
        } else if (policy.role === 'primary' && row.effectiveMode === 'burst') {
            if (row.accelerationActive !== false) raw *= row.accelerationFactor || 4;
            state = row.accelerationActive === false ? 'protecting' : 'burst';
            reasons.unshift(row.modeReason || '人工高速消耗，优先分配流量');
        }
        if (row.modeReason && row.effectiveMode !== 'burst') reasons.unshift(row.modeReason);
        if (allocation.shortProtection && row.effectiveMode !== 'slow') state = 'protecting';
        if (!reasons.length) reasons.push('按周剩余额度与重置时间分流，保持多账号均衡');
        if (live.limited) { state = 'cooldown'; raw *= 0.25; }
        reasons.push('并发 ' + allocation.concurrency + '/' + allocation.concurrencyCeiling + '：' + allocation.concurrencyReason);
        Object.assign(row, allocation, { state, reasons, raw, fast, quotaPaced });
    }
    const primaryReady = rows.filter(r => r.role === 'primary' && r.nativeChannels && r.raw > 0 && !r.limited);
    const hasPrimary = primaryReady.length > 0;
    const fallbackAssessment = assessFallback({ rows, previous: previousSummary.fallbackAssessment,
        config, now, recentDemand: demandNow, load });
    const backupCapacity = allocateBackupCapacity({ rows, assessment: fallbackAssessment, previous, telemetry, config, now, hasPrimary });
    // Zero and exhaustion never arrive with a score, so they always take effect at once.
    const targets = targetWeights(rows, previous);
    rows.forEach(r => {
        const target = targets[r.name];
        r.weight = target ? target.weight : 0;
        if (target && target.yielded) r.reasons.push('高速账号优先承接流量，本轮压低目标权重；其并发占满后流量照常顺延');
    });
    assignBackupWeights(rows, fallbackAssessment, backupCapacity, hasPrimary);
    // Risk caps land after both weight lanes are allocated (targeting and
    // backup capacity) so no lane — including the fallback/dilution lane —
    // escapes the calm budget. The console can still opt a calm tier out.
    rows.forEach(r => {
        if (r.riskTier !== 'calm' && r.riskTier !== 'watch') return;
        const cap = r.riskTier === 'calm' ? 1 : 2;
        if (r.weight > cap) {
            r.nativeWeight = Math.min(r.nativeWeight == null ? r.weight : r.nativeWeight, cap);
            r.fallbackWeight = Math.max(0, Math.min(r.fallbackWeight || 0, cap - r.nativeWeight));
            r.weight = Math.round((r.nativeWeight + r.fallbackWeight) * 10) / 10;
        }
        r.reasons.unshift('风控等级 ' + r.riskLevel + (r.riskTier === 'calm'
            ? '：冷静档，权重封顶 1、并发至多 2、暂停自动用卡与加速'
            : '（观测区间）：权重封顶 2、并发至多 2、暂停自动加速'));
    });
    rows.forEach(r => {
        if (r.fallbackWeight > 0) {
            const reason = '备用分流已启用：' + (hasPrimary ? fallbackAssessment.reason : '主力当前不可用');
            if (!r.nativeChannels) { r.state = 'fallback'; r.reasons = [reason]; }
            else r.reasons.push(reason);
        }
        if (r.role === 'paid' && r.weight > 0) r.reasons.push('按量兜底已启用：' + (hasPrimary ? fallbackAssessment.reason : '主力当前不可用'));
    });
    rows.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
    const sum = rows.reduce((v, r) => v + r.weight, 0);
    rows.forEach((r, i) => { r.priority = i + 1; r.share = sum ? Math.round(1000 * r.weight / sum) / 10 : 0; delete r.raw; });
    const primary = rows.filter(r => r.role === 'primary');
    const available = primary.filter(r => r.weight > 0 && !r.limited);
    const current = primary.reduce((n, r) => n + (r.observedConcurrency || 0), 0);
    const capacity = available.reduce((n, r) => n + Math.max(r.concurrency, (telemetry[r.name] || {}).capacity || 0), 0);
    const demandSeenAt = current > 0 ? now : Math.max(0,
        ...primary.map(r => (telemetry[r.name] || {}).demandAt || 0),
        ...Object.values(previous).map(r => r.demandSeenAt || 0));
    const recentDemand = now - demandSeenAt < 15 * 60000;
    const imminent = available.length > 0 && available.every(r => {
        const shortHours = r.shortRatePerHour > 0 ? (100 - r.shortUsed) / r.shortRatePerHour : Infinity;
        const weeklyHours = r.weeklyRatePerHour > 0 ? (100 - r.weeklyUsed) / r.weeklyRatePerHour : Infinity;
        return (shortHours < 1 && r.shortResetAt - now > HOUR) || (weeklyHours < 1 && r.weeklyResetAt - now > HOUR);
    });
    const pressure = recentDemand && (available.length === 0 ||
        (capacity > 0 && current / capacity >= 0.75) || imminent || fallbackAssessment.active);
    const stock = { week: 0, fiveHour: 0 };
    config.accounts.forEach(p => {
        const a = accounts.find(a => a.name === p.name);
        if (resetAllowed(p, a, now)) validCards(a, now).forEach(c => { stock[c.type]++; });
    });
    rows.forEach(r => {
        r.demandSeenAt = demandSeenAt;
        if (!r.reset) return;
        const card = r.reset, p = config.accounts.find(p => p.name === r.name);
        const resetAt = card.type === 'week' ? r.weeklyResetAt : r.shortResetAt;
        const hours = (resetAt - now) / HOUR;
        const expiresSoon = timestamp(card.expireTime) - now < 6 * HOUR;
        // Pool demand is measured on the primary fleet. A standard MiniMax holder
        // may be scheduled without any GLM primary in the pool, so its own live
        // traffic also proves there is demand worth a card (GLM rows never reach
        // here without a primary role, so this changes nothing for them).
        const live = telemetry[r.name] || {};
        const selfDemand = live.current > 0 || now - (live.demandAt || 0) < 15 * 60000;
        // An exhausted 5h window is no reason to hold a weekly card: it reopens both.
        let hold = '';
        if (!Number.isFinite(hours) || hours <= 0) hold = '缺少可信的自然重置时间，先核对额度';
        else if (card.type === 'week' && hours < (config.resetWeekMinHours || 24)) hold = '周额度不足 24 小时即自然恢复，保留周卡';
        else if (card.type === 'fiveHour' && hours <= config.resetMinRemainingMinutes / 60) hold = '5 小时窗口临近自然恢复，保留短周期卡';
        else if (p.replenishAt && timestamp(p.replenishAt) > now && timestamp(p.replenishAt) - now < (card.type === 'week' ? 24 : 1) * HOUR) hold = '已安排近期充值或补充额度，等待到账';
        else if (card.type === 'fiveHour' && (r.quotaLink ? r.quotaLink.weeklyRemainingInShortPct < 25 : r.weeklyUsed != null && r.weeklyUsed > 85)) hold = '周额度剩余不足，短周期卡的可用收益有限';
        else if ((p.mode || 'auto') === 'auto' && !recentDemand && !selfDemand) hold = '近期无主力请求，等待需求后再用卡';
        r.resetDecision = { decision: hold ? 'hold' : 'use', type: card.type, stock: stock[card.type],
            naturalResetHours: Number.isFinite(hours) ? Math.round(hours * 10) / 10 : null,
            pressure, expiresSoon, benefit: Math.max(0, Math.min(hours, 168)) * (expiresSoon ? 2 : 1) };
        r.reasons = [hold ? '暂不用卡：' + hold : '已授权且额度已用尽，自动使用最早到期的' + cardLabel(card)];
        if (hold) r.reset = null;
    });
    return { generatedAt: now, rows, summary: {
        weeklyRiskAccounts: atRisk, pressure, recentDemand, cardStock: stock, fallbackAssessment, backupCapacity,
        active: rows.filter(r => r.weight > 0).length,
        capacity: rows.filter(r => r.weight > 0).reduce((v, r) => v + r.concurrency, 0),
        paid: rows.some(r => r.role === 'paid' && r.weight > 0),
        dilution: rows.some(r => r.fallbackWeight > 0),
        unavailable: !rows.some(r => r.weight > 0),
        warning: '权重是新请求的目标比例；会话粘性、模型路由和并发占用会影响实际比例。总需求超过额度供给时，调度无法保证全天不断供。'
    } };
}

module.exports = { paidBalance, plan, windowsOf, needsResetReading, validCards, timestamp, EXHAUSTED };
