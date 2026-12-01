'use strict';

const { quotaWindows } = require('./relay-subscription-data');
const { PAGE_SIZE, REQUEST_TIMEOUT_MS } = require('./relay-subscription-client');
const CACHE_TTL_MS = 60_000;
const MAX_SPLIT_RETRIES = 16;
const REFRESH_COOLDOWN_MS = 10_000;
const UNTIMED_WINDOW_MAX_AGE_MS = 15 * 60_000;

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
        rows.forEach((row, i) => {
            const promise = request.then(results => {
                const next = results[i];
                const now = Date.now();
                const reading = mergeReading(next, cache.get(row.key)?.reading, now);
                // A removal during the request must not repopulate the cache.
                if (pending.get(row.key) === promise) {
                    cache.set(row.key, { reading, checkedAt: now, forced: manual, failed: next.state !== 'ok' });
                    pending.delete(row.key);
                }
                return reading;
            });
            pending.set(row.key, promise);
        });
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

    function remove(key) {
        pending.delete(key);
        cache.delete(key);
    }

    return { get, remove };
}

module.exports = { createSubscriptionUsage };
