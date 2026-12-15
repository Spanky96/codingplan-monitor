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

function load(file) {
    try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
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
        const empty = { todayUsed: null, todaySince: null, todayDate };
        if (!sample) return empty;
        if (!state && previous?.platform === 'jimeng' && previous.success) {
            // Upgrade a pre-monitoring cache using its actual reading time.
            const old = snapshot(previous.data);
            if (old && old.owner === sample.owner && old.at < sample.at) {
                state = { ...old, since: old.at, used: null };
            }
        }
        if (state && sample.at < state.at) return empty;
        if (!state || sample.owner !== state.owner || todayDate !== shanghaiDate(state.at)) {
            state = { ...sample, since: sample.at, used: null };
            persist(file, state);
        } else if (sample.at > state.at) {
            const used = round((state.used || 0) + observedDrop(state, sample));
            state = { ...sample, since: state.since, used };
            persist(file, state);
        }
        return { todayUsed: state.used, todaySince: new Date(state.since).toISOString(), todayDate };
    };
}

module.exports = { createJimengTracker, shanghaiDate };
