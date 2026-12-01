'use strict';

const { quotaWindows } = require('./relay-subscription-data');
const { PAGE_SIZE, REQUEST_TIMEOUT_MS } = require('./relay-subscription-client');
const CACHE_TTL_MS = 60_000;
const MAX_SPLIT_RETRIES = 16;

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
    const observedAt = Date.parse(usage.updated_at);
    const fetchedAt = Number.isFinite(observedAt) ? observedAt : usage.source === 'passive' ? null : checkedAt;
    return markExpiredWindows({ state: 'ok', windows, fetchedAt }, checkedAt);
}

function markExpiredWindows(reading, now) {
    if (!['ok', 'stale'].includes(reading.state)) return reading;
    const windows = reading.windows.map(window => {
        return window.resetsAt && Date.parse(window.resetsAt) <= now ? { ...window, expired: true } : window;
    });
    return windows.some(window => window.expired) ? { ...reading, windows, state: 'stale' } : reading;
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

    function start(rows) {
        const request = queryChunk(rows);
        rows.forEach((row, i) => {
            const promise = request.then(results => {
                const next = results[i];
                const previous = cache.get(row.key)?.reading;
                const keepPrevious = next.state === 'error' && next.reason === 'request_failed' && previous?.windows.length;
                const reading = keepPrevious ? { ...previous, state: 'stale', reason: next.reason } : next;
                // A removal during the request must not repopulate the cache.
                if (pending.get(row.key) === promise) {
                    cache.set(row.key, { reading, checkedAt: Date.now() });
                    pending.delete(row.key);
                }
                return reading;
            });
            pending.set(row.key, promise);
        });
    }

    async function get(rows, force) {
        const now = Date.now();
        const missing = rows.filter(row => !pending.has(row.key)
            && (force || now - (cache.get(row.key)?.checkedAt || 0) >= CACHE_TTL_MS));
        for (let i = 0; i < missing.length; i += PAGE_SIZE) start(missing.slice(i, i + PAGE_SIZE));
        const results = await Promise.all(rows.map(async row => {
            const result = await (pending.get(row.key) || cache.get(row.key).reading);
            return [row.key, markExpiredWindows(result, Date.now())];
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
