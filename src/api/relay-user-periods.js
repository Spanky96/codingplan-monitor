'use strict';

const DAY = 86400000;
const WINDOWS = { seven_day: 7 * DAY, five_hour: 5 * 3600000 };
const CYCLES = [...Object.keys(WINDOWS), 'month'];
const iso = time => new Date(time).toISOString();

// Count calendar months from the original UTC billing instant. Never step
// through February and lose the 29th/30th/31st on subsequent months.
function monthOffset(anchor, offset) {
    const d = new Date(anchor);
    const day = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + offset, 1);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d.getTime();
}

function observeMonth(list, expiry, now, created, confirmed) {
    if (!Number.isFinite(expiry)) return;
    const a = new Date(expiry), b = new Date(now);
    let n = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
    if (monthOffset(expiry, n) <= now) n++;
    const next = monthOffset(expiry, n);
    const last = list.at(-1);
    // Renewal may update an initially projected cutoff. Sealed cycles stay immutable.
    if (last && last.end > now && !last.final) {
        if (last.inferred && n <= 0 && next > last.start && next - last.start <= 32 * DAY) {
            last.end = next;
            last.inferred = false;
        }
        return;
    }
    const pending = [];
    for (let i = n; i > n - 12; i--) {
        const end = monthOffset(expiry, i);
        if (end <= created || end <= (last?.end ?? 0)) break;
        let start = monthOffset(expiry, i - 1);
        if (last && Math.abs(start - last.end) <= DAY) start = last.end;
        if (last) start = Math.max(start, last.end);
        pending.unshift({ start, end, inferred: !confirmed && i > 0 });
        if (start <= created || (last && start <= last.end)) break;
    }
    list.push(...pending);
}

// Old monitors sealed a short, empty week at each idle probe. Keep full
// weeks, inferred history and periods with any evidence of consumption.
function idleWeekFragment(p, index, weeks) {
    const next = weeks[index + 1];
    return p.final && !p.inferred && p.asOf === p.end && p.end - p.start < WINDOWS.seven_day &&
        next && !next.inferred && p.end === next.start && p.quotaUsed === 0 && p.users?.length === 0 &&
        !p.other && !p.outside && !p.measuredCost && !p.measuredPct;
}

function observeReset(list, cycle, reading, observed, created, now) {
    const end = Date.parse(reading?.resets_at);
    const duration = WINDOWS[cycle];
    let start = end - duration;
    if (!Number.isFinite(end) || start > now || end <= created) return;
    const previous = list.at(-1);
    // The relay can recompute the same reset a few seconds apart.
    if (previous && (end - previous.end < 60000 || observed < previous.start)) return;
    const weekly = cycle === 'seven_day';
    const pct = reading.used_percent;
    if (weekly && (!Number.isFinite(pct) || pct < 0 || pct > 100)) return;
    const sample = previous?.sample;
    // The Codex "reset after" header can be stamped after a long stream.
    // A new week cannot predate a confirmed sample, even if usage dipped.
    if (sample && start < sample.at - 60000 && (weekly || pct >= sample.pct)) return;
    if (weekly && previous && !previous.final && start < previous.end) {
        if (!Number.isFinite(observed) || (sample && observed <= sample.at)) return;
        const used = sample?.pct ?? previous.quotaUsed;
        // Until first use, Codex may return a full 604800 seconds on each
        // probe. Advance the projection in place, including on first use.
        const projected = !sample || Math.abs(sample.at + duration - previous.end) < 60000;
        if (used === 0 && projected && start < previous.start + duration) {
            const prior = { start: previous.start, end: previous.end };
            previous.end = end;
            if (previous.users?.length || previous.outside || previous.measuredCost) return;
            previous.start = start;
            delete previous.sample;
            previous.quotaUsed = pct;
            return prior;
        }
        // A later projected cutoff alone is not an early reset. Once the
        // window is in use require the balance to have actually reset.
        if (observed < previous.end && used != null && pct >= used) return;
    }
    if (previous && start < previous.end) {
        if (previous.final) start = previous.end;
        else {
            // An early quota reset closes the old period at the new start.
            previous.end = start;
            delete previous.asOf;
        }
    }
    // Only the latest observed reset is authoritative. Older weeks are useful
    // estimates, whereas backfilling every five hours would invent idle windows.
    if (weekly) {
        const missing = [];
        const floor = Math.max(created, previous?.end || 0);
        for (let t = start; t > floor && t - floor >= (previous ? duration : 1) && missing.length < 12; t -= duration) {
            missing.unshift({ start: Math.max(t - duration, previous?.end || 0), end: t, inferred: true });
        }
        list.push(...missing);
    }
    list.push({ start, end, ...(weekly && observed >= start && observed < end && { quotaUsed: pct }) });
}

function observePeriods(state, meta, unlimited, monthAnchor) {
    const now = Date.parse(meta.generated_at), created = Date.parse(meta.created_at);
    if (!Number.isFinite(now) || !Number.isFinite(created) || created > now) throw new Error('Invalid relay clock');
    state.created = created;
    for (const key of CYCLES) state[key] ||= [];
    const observed = Date.parse(meta.observed_at);
    const shifted = observeReset(state.seven_day, 'seven_day', meta.seven_day, observed, created, now);
    if (!unlimited) observeReset(state.five_hour, 'five_hour', meta.five_hour, observed, created, now);
    const confirmed = Number.isFinite(monthAnchor);
    if ((state.monthAnchor ?? null) !== (monthAnchor ?? null)) {
        // Correcting the time of the latest confirmed cutoff also moves
        // the end of the preceding month. Re-query both sides independently.
        // Unrelated sealed months and automatic renewals remain untouched.
        state.month = state.month.filter(p => p.final);
        const old = state.month.at(-1);
        if (confirmed && old && old.end === state.monthAnchor && old.start < monthAnchor &&
            monthAnchor <= now && monthOffset(monthAnchor, 1) > now && Math.abs(old.end - monthAnchor) < DAY) {
            state.month[state.month.length - 1] = {
                start: old.start, end: monthAnchor, directChargeRate: old.directChargeRate,
                monthlyFee: old.monthlyFee
            };
        }
        state.monthAnchor = monthAnchor ?? null;
    }
    observeMonth(state.month, confirmed ? monthAnchor : Date.parse(meta.subscription_expires_at), now, created, confirmed);
    return shifted;
}

// Only attribute a positive jump when the relay request count did not change.
// Require a separate, sustained sample of relay spend before attaching dollars.
function observeOther(state, cycle, meta) {
    const p = state[cycle].at(-1);
    const reading = meta[cycle], at = Date.parse(meta.observed_at);
    const pct = reading?.used_percent;
    if (!p || p.final || !p.users || !(p.start <= at && at < p.end) || !Number.isFinite(pct) ||
        pct < 0 || pct > 100 || !(Math.abs(Date.parse(reading.resets_at) - p.end) < 5 * 60000)) return;
    const requests = p.users.reduce((sum, u) => sum + u.requests, 0);
    const cost = p.users.reduce((sum, u) => sum + u.cost, 0);
    const base = p.sample;
    if (base && at <= base.at) return;
    p.sample = { at, pct, requests, cost };
    // Keep the last observed balance even after the working sample is discarded.
    p.quotaUsed = pct;
    if (!base || pct < base.pct || requests < base.requests || cost < base.cost) return;
    const delta = pct - base.pct;
    if (requests === base.requests && delta >= 2 && base.at < at) {
        p.outside = (p.outside || 0) + delta;
        if (cycle === 'seven_day') {
            const month = state.month.at(-1);
            if (month && !month.final && month.start <= base.at && at < month.end) {
                month.outside = (month.outside || 0) + delta;
            }
        }
    } else if (requests > base.requests) {
        p.measuredCost = (p.measuredCost || 0) + cost - base.cost;
        p.measuredPct = (p.measuredPct || 0) + delta;
    }
}

function estimate(state, cycle, p) {
    if (!p.outside) return null;
    const basis = state[cycle === 'month' ? 'seven_day' : cycle];
    const recent = basis.filter(row => row.start < p.end && row.measuredPct >= 10 && row.measuredCost > 0).slice(-4);
    const perPoint = recent.reduce((sum, row) => sum + row.measuredCost, 0) /
        recent.reduce((sum, row) => sum + row.measuredPct, 0);
    return { percent: p.outside, cost: Number.isFinite(perPoint) ? p.outside * perPoint : null };
}

function describe(p, now) {
    return { id: String(p.start), start: iso(p.start), end: iso(p.end), closed: p.end <= now, inferred: !!p.inferred };
}

function periodReport(state, cycle, id, now, masked) {
    const cycles = CYCLES.filter(key => state[key]?.length);
    const selected = cycle || (state.monthAnchor && state.month.length ? 'month' : cycles[0]);
    const rows = state[selected];
    const p = id ? rows?.find(period => String(period.start) === id) : rows?.at(-1);
    if (!p?.users) return null;
    return {
        cycle: selected, cycles, periods: rows.map(row => describe(row, now)).reverse(),
        period: describe(p, now), asOf: iso(p.asOf), partial: p.start < state.created || !!p.inferred,
        quotaUsed: selected === 'month' ? null : p.quotaUsed ?? p.sample?.pct ?? null,
        monthlyFee: selected === 'month' ? p.monthlyFee ?? null : null,
        directChargeRate: p.directChargeRate ?? null,
        users: p.users.map((user, i) => masked ? { ...user, name: '用户' + (i + 1) } : user),
        other: p.final ? p.other : estimate(state, selected, p)
    };
}

module.exports = { CYCLES, monthOffset, idleWeekFragment, observePeriods, observeOther, estimate, periodReport };
