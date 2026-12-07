'use strict';

const { quotaWindows } = require('./relay-subscription-data');
const { beijingMidnight } = require('../lib/util');
const { PAGE_SIZE, REQUEST_TIMEOUT_MS } = require('./relay-subscription-client');
const CACHE_TTL_MS = 60_000;
const MAX_SPLIT_RETRIES = 16;
const REFRESH_COOLDOWN_MS = 10_000;
const UNTIMED_WINDOW_MAX_AGE_MS = 15 * 60_000;
const SEVEN_DAY_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

function unavailable(reason) {
    return { state: 'unavailable', reason, windows: [], fetchedAt: null };
}

function reading(usage, platform, checkedAt) {
    if (!usage || typeof usage !== 'object') return unavailable('no_usage');
    if (usage.is_forbidden || usage.error_code === 'forbidden') return unavailable('permission');
    if (usage.needs_reauth || usage.error_code === 'unauthenticated') return unavailable('not_found');
    if (usage.error || usage.error_code) return failed('request_failed');
    const windows = quotaWindows(usage, platform);
    if (!windows.length) return unavailable('no_usage');
    const reportedAt = Date.parse(usage.updated_at);
    // OpenAI's active usage handler timestamps the response even when it reused an old snapshot.
    const observedAt = (platform !== 'openai' || usage.source === 'passive') && Number.isFinite(reportedAt) ? reportedAt : null;
    const fetchedAt = Number.isFinite(reportedAt) ? reportedAt : usage.source === 'passive' ? null : checkedAt;
    return { state: 'ok', windows, fetchedAt, observedAt };
}

function mergeReading(next, previous, now) {
    const retain = next.state === 'ok' || next.reason === 'request_failed' || next.reason === 'no_usage';
    if (!retain) return next;
    const prior = previous?.windows || [];
    const current = next.windows.map(window => {
        const same = prior.find(old => old.key === window.key && !old.resetsAt && !window.resetsAt
            && old.usedPercent === window.usedPercent && old.usedRequests === window.usedRequests && old.limitRequests === window.limitRequests);
        const observedAt = next.observedAt;
        const confirmedNew = observedAt != null && observedAt > (same?.observedAt ?? -Infinity);
        return { ...window, checkedAt: confirmedNew ? Math.min(observedAt, now) : same?.checkedAt ?? now, observedAt };
    });
    const retained = prior.filter(window => !current.some(latest => latest.key === window.key));
    const windows = [...current, ...retained];
    if (!windows.length) return next;
    if (next.state === 'ok') return { ...next, windows };
    return { ...previous, windows, state: 'stale', reason: next.reason };
}

// 7 天窗口的「今日增量」基线,口径与智谱 weekly-usage 相同:斜纹=今日之前累计,
// 实色=今日起增量。仅在内存记录(重启后按首次观测重播 sample 基线)。
function nextDayBaseline(previous, reading, now) {
    const day = beijingMidnight(now);
    const current = (reading.windows || []).find(window => window.key === 'seven_day'
        && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && typeof window.resetsAt === 'string');
    const reset = current ? Date.parse(current.resetsAt) : NaN;
    if (!Number.isFinite(reset)) return null;
    const used = Math.min(100, current.usedPercent);
    const old = previous && previous.day === day ? previous : null;
    if (old && now < old.at) return previous;
    const sameWindow = old && Math.abs(old.reset - reset) < 60_000;
    const start = reset - SEVEN_DAY_MS;
    if (old && sameWindow && used >= old.used) return { ...old, day, at: now, used };
    if (start >= day && start <= now && !(sameWindow && used < old?.used)) {
        return { day, at: now, reset, used, from: 0, since: start, source: 'reset' };
    }
    const midnight = now - day < 5 * 60_000;
    return { day, at: now, reset, used, from: used, since: now, source: midnight ? 'midnight' : 'sample' };
}

function attachDayReading(reading, baseline) {
    if (!baseline || !reading?.windows?.some(window => window.key === 'seven_day')) return reading;
    const today = { from: baseline.from, to: Math.min(100, baseline.used), since: baseline.since, source: baseline.source };
    return { ...reading, windows: reading.windows.map(window => window.key === 'seven_day' ? { ...window, today } : window) };
}

function projectReading(reading, now) {
    const { observedAt: _, ...result } = reading;
    const windows = reading.windows.map(({ key, resetsAt, checkedAt, observedAt, ...values }) => {
        const expired = resetsAt ? Date.parse(resetsAt) <= now : now - checkedAt >= UNTIMED_WINDOW_MAX_AGE_MS;
        return expired ? { key, resetsAt, expired: true } : { key, resetsAt, ...values, ...(observedAt != null && { observedAt }) };
    });
    return { ...result, windows, state: windows.some(window => window.expired) ? 'stale' : reading.state };
}

function shouldRead(entry, now, force) {
    if (!entry) return true;
    const elapsed = now - entry.checkedAt;
    if ((entry.forced || entry.failed) && elapsed < REFRESH_COOLDOWN_MS) return false;
    return force || elapsed >= CACHE_TTL_MS || entry.reading.windows.some(window => {
        const resetAt = Date.parse(window.resetsAt);
        return resetAt > entry.checkedAt && resetAt <= now;
    });
}

function failed(reason) {
    return { state: 'error', reason, windows: [], fetchedAt: null };
}

function createSubscriptionUsage(client) {
    const cache = new Map();
    const pending = new Map();

    async function queryChunk(accounts) {
        let splitsLeft = MAX_SPLIT_RETRIES;
        const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        async function read(rows, verifyingScope = false) {
            try {
                const data = await client.usage(rows.map(row => row.id), signal);
                const now = Date.now();
                return rows.map(row => Object.hasOwn(data.errors || {}, row.id)
                    ? failed('request_failed') : reading(data.usage[row.id], row.platform, now));
            } catch (error) {
                if (error.reason === 'not_found' && rows.length === 1) return [unavailable('not_found')];
                if (error.reason === 'not_found' && !signal.aborted && splitsLeft > 0) {
                    // Scoped batch authorization may reject a whole batch when one ID disappears.
                    splitsLeft -= 1;
                    const middle = Math.floor(rows.length / 2);
                    const parts = await Promise.all([read(rows.slice(0, middle), true), read(rows.slice(middle), true)]);
                    return parts.flat();
                }
                const result = verifyingScope || error.reason === 'not_found'
                    ? unavailable('scope_unconfirmed') : failed(error.reason || 'request_failed');
                return rows.map(() => result);
            }
        }
        return read(accounts);
    }

    function start(rows, manual) {
        const request = queryChunk(rows);
        const promises = rows.map((row, i) => {
            const promise = request.then(results => {
                const next = results[i];
                const now = Date.now();
                const entry = cache.get(row.key);
                const reading = mergeReading(next, entry?.reading, now);
                const baseline = nextDayBaseline(entry?.baselines?.seven_day, reading, now);
                const baselines = { ...(entry?.baselines || {}), ...(baseline && { seven_day: baseline }) };
                const withToday = attachDayReading(reading, baseline);
                // A removal during the request must not repopulate the cache.
                if (pending.get(row.key) === promise) {
                    cache.set(row.key, { reading: withToday, checkedAt: now, forced: manual, failed: next.state !== 'ok', baselines });
                    pending.delete(row.key);
                }
                return withToday;
            });
            pending.set(row.key, promise);
            return promise;
        });
        return promises;
    }

    async function get(rows, force = false, { manual = false } = {}) {
        const now = Date.now();
        const missing = rows.filter(row => !pending.has(row.key) && shouldRead(cache.get(row.key), now, force));
        for (let i = 0; i < missing.length; i += PAGE_SIZE) start(missing.slice(i, i + PAGE_SIZE), manual);
        const results = await Promise.all(rows.map(async row => {
            const result = await (pending.get(row.key) || cache.get(row.key).reading);
            return [row.key, projectReading(result, Date.now())];
        }));
        return new Map(results);
    }

    // 纯读最近已知(不发任何上游请求):供 /api/weights 订阅权重导出。
    function peek(rows) {
        const now = Date.now();
        return new Map(rows.map(row => {
            const entry = cache.get(row.key);
            return [row.key, entry ? projectReading(entry.reading, now) : null];
        }));
    }

    // 供 /api/weights 轮询(中转站同步权重)调用:读数按常规节奏在后台补新,不阻塞响应。
    // 与面板共用同一被动批量接口(force:false),沿用 shouldRead 的 60 秒 TTL、冷却与并发去重——
    // 没人打开面板时读数才不会冻结(冻结的用量对着持续推进的理论水位评分会失真),
    // 重启后耗尽账号的 0 也能在窗口重置后恢复。
    function refresh(rows) {
        const now = Date.now();
        const missing = rows.filter(row => !pending.has(row.key) && shouldRead(cache.get(row.key), now, false));
        for (let i = 0; i < missing.length; i += PAGE_SIZE) {
            start(missing.slice(i, i + PAGE_SIZE), false).forEach(promise => promise.catch(() => {}));
        }
    }

    function remove(key) {
        pending.delete(key);
        cache.delete(key);
    }

    return { get, peek, refresh, remove };
}

module.exports = { createSubscriptionUsage };
