'use strict';

// The CLI reports balances, not transactions. Use the official account ID, never
// the editable label or list position, to associate successive readings.
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');

function shanghaiDate(ms) {
    return new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
}

const valid = n => Number.isFinite(n) && n >= 0;
const round = n => Math.round(n * 1e6) / 1e6;
const ULTRA = 54600;
const DAY = 86400000;

function snapshot(data) {
    const at = Date.parse(data?.updatedAt);
    if (!data?.accountId || !valid(data.credits) || !Number.isFinite(at)) return null;
    const batches = {};
    for (const item of data.creditExpirations || []) {
        const expiry = Date.parse(item?.expiresAt);
        if (Number.isFinite(expiry) && valid(item?.credits)) {
            batches[expiry] = round((batches[expiry] || 0) + item.credits);
        }
    }
    return {
        owner: createHash('sha256').update(data.accountId).digest('hex'),
        at, credits: data.credits, batches
    };
}

function complete(reading) {
    return round(Object.values(reading.batches).reduce((sum, n) => sum + n, 0)) === round(reading.credits);
}

function observedDrop(before, after) {
    let expired = 0, matched = 0;
    for (const [expiry, previous] of Object.entries(before.batches)) {
        const current = after.batches[expiry];
        const decrease = Math.max(0, previous - (current || 0));
        // Any portion that could have expired between samples is not charged as usage.
        if (+expiry <= after.at) expired += decrease;
        else if (current != null) matched += decrease;
    }
    // A new grant can mask a decrease in an existing batch. Trust comparisons
    // only for matching expiry timestamps when both snapshots fully reconcile.
    // If a grant is merely re-dated, its disappearance alone is not evidence.
    const net = before.credits - after.credits - expired;
    return round(Math.max(0, net, complete(before) && complete(after) ? matched : 0));
}

// A full Ultra grant is evidence for a nearby earlier subscription grant only
// when their expiry times match to within a minute. Exclude small gift balances.
function pairedGrant(expiry, high, full) {
    return high >= ULTRA / 2 && full.some(end => {
        const gap = end - expiry;
        const days = Math.round(gap / DAY);
        return days >= 1 && days <= 3 && Math.abs(gap - days * DAY) < 60000;
    });
}

function batchStats(sample, ultra, before) {
    const stats = {};
    // Retain known capacities through temporary omissions, midnight and restarts.
    for (const [expiry, prev] of Object.entries(before?.stats || {})) {
        if (+expiry > sample.at) stats[expiry] = prev;
    }
    const entries = Object.entries(sample.batches).filter(([expiry]) => +expiry > sample.at);
    const full = ultra ? entries.filter(([, n]) => n === ULTRA).map(([expiry]) => +expiry) : [];
    const compare = before && complete(before) && complete(sample);
    for (const [expiry, credits] of entries) {
        const prev = stats[expiry];
        const high = Math.max(prev?.total || 0, credits);
        const monthly = high <= ULTRA && (prev?.source === 'ultra' ||
            (ultra && (credits === ULTRA || pairedGrant(+expiry, high, full))));
        const sameDay = prev && shanghaiDate(prev.since) === shanghaiDate(sample.at);
        const since = sameDay ? prev.since : sample.at;
        let used = sameDay ? prev.used : null;
        if (compare && sameDay && since < sample.at && before.batches[expiry] != null) {
            used = round((used || 0) + Math.max(0, before.batches[expiry] - credits));
        }
        stats[expiry] = { total: monthly ? ULTRA : high, source: monthly ? 'ultra' : 'observed', used, since };
    }
    return stats;
}

// Older state files only tracked the day's aggregate. Allocate it only if
// one partially used Ultra grant can explain all usage and the rest are full.
function upgradeStats(state, ultra, at) {
    state.stats = batchStats(state, ultra);
    if (state.used === null) return;
    const keys = Object.keys(state.stats);
    const partial = keys.filter(k => state.batches[k] < ULTRA);
    const assignable = complete(state) && keys.length === Object.keys(state.batches).length &&
        (state.used === 0 || (keys.every(k => state.stats[k].source === 'ultra') &&
            partial.length === 1 && ULTRA - state.batches[partial[0]] >= state.used));
    for (const k of keys) {
        state.stats[k].used = assignable ? (k === partial[0] ? state.used : 0) : null;
        state.stats[k].since = assignable ? state.since : at;
    }
}

function creditBatches(state) {
    return Object.keys(state.batches).filter(k => state.stats[k]).sort((a, b) => a - b).map(k => {
        const { total, source, used, since } = state.stats[k];
        return { expiresAt: new Date(+k).toISOString(), credits: state.batches[k], total, source,
            todayUsed: used, todaySince: new Date(since).toISOString() };
    });
}

function load(file) {
    try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (s.stats && !Object.entries(s.stats).every(([k, v]) => valid(+k) && valid(v.total) &&
            (v.source === 'ultra' || v.source === 'observed') && valid(v.since) && v.since <= s.at &&
            (v.used === null || valid(v.used)))) delete s.stats;
        if (typeof s.owner === 'string' && valid(s.at) && valid(s.since) && s.at >= s.since &&
            shanghaiDate(s.since) === shanghaiDate(s.at) && valid(s.credits) && (s.used === null || valid(s.used)) &&
            s.batches && Object.entries(s.batches).every(([time, n]) => valid(+time) && valid(n))) return s;
    } catch { /* First run or unreadable state. Start with a real balance, never zero. */ }
    return null;
}

function persist(file, state) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
    } catch {
        // A read-only directory must not turn a valid CLI snapshot into a failed query.
        try { fs.unlinkSync(tmp); } catch { /* The temporary file was never created. */ }
    }
}

function createJimengTracker(file) {
    let state = load(file);
    return function observe(data, previous) {
        const sample = snapshot(data);
        const todayDate = shanghaiDate(Date.parse(data.updatedAt));
        const empty = { todayUsed: null, todaySince: null, todayDate, creditBatches: [] };
        if (!sample) return empty;
        if (!state && previous?.platform === 'jimeng' && previous.success) {
            // Upgrade a pre-monitoring cache using its actual reading time.
            const old = snapshot(previous.data);
            if (old && old.owner === sample.owner && old.at < sample.at) {
                state = { ...old, since: old.at, used: null };
            }
        }
        if (state && sample.at < state.at) return empty;
        if (state && sample.owner !== state.owner) state = null;
        const ultra = /ultra/i.test(data.membership || '');
        const upgrading = state && !state.stats;
        if (upgrading) upgradeStats(state, ultra, sample.at);
        if (!state || sample.at > state.at) {
            const sameDay = state && todayDate === shanghaiDate(state.at);
            const used = sameDay ? round((state.used || 0) + observedDrop(state, sample)) : null;
            const stats = batchStats(sample, ultra, state);
            state = { ...sample, since: sameDay ? state.since : sample.at, used, stats };
            persist(file, state);
        } else if (upgrading) persist(file, state);
        return { todayUsed: state.used, todaySince: new Date(state.since).toISOString(), todayDate,
            creditBatches: creditBatches(state) };
    };
}

module.exports = { createJimengTracker, shanghaiDate };
