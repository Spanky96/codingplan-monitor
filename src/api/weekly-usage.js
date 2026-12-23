'use strict';

const { createHash } = require('node:crypto');
const { windowsOf } = require('../scheduler/planner');
const { beijingMidnight } = require('../lib/util');
const DAY = 86400000;

// Kept alongside the usage cache, keyed independently of the mutable list index.
function observeWeeklyUsage(records, account, usage) {
    const now = usage.cachedAt, day = beijingMidnight(now);
    if (!Array.isArray(usage.data?.limits) || !Number.isFinite(now)) return;
    const week = windowsOf(usage).find(w => w.type === 'week');
    if (!week || !Number.isFinite(week.used) || week.used < 0) return;
    const key = createHash('sha256').update(JSON.stringify([account.name, account.organization, account.project, !!account.teamEdition])).digest('hex');
    const old = records[key], used = Math.min(100, week.used);
    if (old && now < old.at) return;
    const reset = Number.isFinite(week.resetAt) ? week.resetAt : null;
    const sameWindow = old && old.meter === week.meter && old.quota === week.quota &&
        (old.reset === reset || (old.reset && reset && Math.abs(old.reset - reset) < 60000));
    let from = used, since = now, source = 'sample';
    const start = reset && reset - 7 * DAY;
    if (old && old.day === day && sameWindow && used >= old.used) {
        ({ from, since, source } = old);
    } else if (start && start >= day && start <= now && !(old?.day === day && sameWindow && used < old.used)) {
        from = 0; since = start; source = 'reset';
    } else if (now - day < 5 * 60000) {
        source = 'midnight';
    }
    records[key] = { day, at: now, meter: week.meter, quota: week.quota, reset, used, from, since, source };
    for (const [id, r] of Object.entries(records)) if (r.day < day - DAY) delete records[id];
    return { day, from, to: used, since, source };
}

// MiniMax(及同 windows 契约平台)周窗口的「今日增量」基线,口径与智谱 observeWeeklyUsage
// 完全一致:窗口周期 ≥7 天且带百分比读数;周期在今日零点后开始 → 今日增量从 0 计(reset)。
// 返回 { week, today } 供调用方生成带 today 的新窗口数组(不改写入参),无可用周窗口返回 null。
function observeWindowsDayUsage(records, account, usage) {
    const now = usage.cachedAt, day = beijingMidnight(now);
    const windows = usage.data?.usage?.windows;
    if (!Array.isArray(windows) || !Number.isFinite(now)) return null;
    const week = windows.find(w => w && !w.weightExcluded && typeof w.usedPct === 'number' && Number.isFinite(w.usedPct)
        && Number.isFinite(w.resetMs) && Number.isFinite(w.periodMs) && w.periodMs >= 7 * DAY);
    if (!week) return null;
    const key = createHash('sha256').update(JSON.stringify([account.name, account.platform || 'minimax'])).digest('hex');
    const old = records[key], used = Math.min(100, week.usedPct);
    if (old && now < old.at) return null;   // 乱序的旧读数:不更新基线
    const sameWindow = old && old.label === week.label && Math.abs((old.reset || 0) - week.resetMs) < 60000;
    let from = used, since = now, source = 'sample';
    const start = week.resetMs - week.periodMs;
    if (old && old.day === day && sameWindow && used >= old.used) {
        ({ from, since, source } = old);
    } else if (start >= day && start <= now && !(old?.day === day && sameWindow && used < old.used)) {
        from = 0; since = start; source = 'reset';
    } else if (now - day < 5 * 60000) {
        source = 'midnight';
    }
    const today = { from, to: used, since, source };
    records[key] = { day, at: now, label: week.label, reset: week.resetMs, used, from, since, source };
    for (const [id, r] of Object.entries(records)) if (r.day < day - DAY) delete records[id];
    return { week, today };
}

// 把今日增量写进指定窗口,返回新的 result(原对象不变)。
function withWindowToday(result, week, today) {
    const usage = result.data.usage;
    return { ...result, data: { ...result.data, usage: { ...usage,
        windows: usage.windows.map(window => window === week ? { ...window, today } : window) } } };
}

function startMidnightSampling() {
    const { readAccounts } = require('./accounts');
    const { ensureUsageFetch } = require('./cache');
    async function sampleAll() {
        const accounts = readAccounts();
        const paid = new Set(require('../scheduler/store').read().config.accounts.filter(p => p.role === 'paid').map(p => p.name));
        let next = 0;
        await Promise.all([0, 1].map(async () => {
            while (next < accounts.length) {
                const i = next++, a = accounts[i];
                if (a.platform === 'jimeng' || ((a.platform || 'glm') === 'glm' && !paid.has(a.name))) {
                    await ensureUsageFetch(a, i, true).catch(() => {});
                }
            }
        }));
    }
    scheduleMidnight(sampleAll);
}

function scheduleMidnight(sample) {
    const schedule = () => {
        const now = Date.now(), midnight = beijingMidnight(now) + DAY;
        setTimeout(() => {
            schedule();
            sample().catch(() => {}); // Subsequent successful reads record their actual baseline time.
        }, midnight - now).unref();
    };
    schedule();
}
module.exports = { observeWeeklyUsage, observeWindowsDayUsage, withWindowToday, startMidnightSampling, scheduleMidnight };
