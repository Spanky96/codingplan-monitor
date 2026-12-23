'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readdir, readFile, stat } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createUserUsage, isLan, reader, guestUsageReport } = require('../src/api/relay-user-usage');
const { observePeriods, monthOffset, observeOther, estimate } = require('../src/api/relay-user-periods');

const iso = time => new Date(time).toISOString();
const day = 86400000, hour = 3600000;
const start = Date.parse('2026-12-11T01:06:57Z');
const row = { id: 107, key: 'relay-11111111-1111-1111-1111-111111111111', platform: 'openai', type: 'oauth' };
test('访客先合并站内与站外，再匿名，原始分项和估算备注只留给管理员', () => {
    const rules = [{ users: ['Group', 'B', '其他（站外估算）'], showname: 'Group' }];
    const raw = {
        users: [
            { name: 'Group', charged: 3, tokens: 55, images: 0, imageRequests: 0, requests: 1, cost: 30 },
            { name: 'B', charged: 2, tokens: 7, images: 2, imageRequests: 1, requests: 3, cost: 20 },
            { name: 'C', charged: 1, tokens: 9, images: 0, imageRequests: 0, requests: 5, cost: 10 }
        ],
        other: { charged: 7, tokens: 100, note: 'private outside detail', cost: 70 }
    };
    const before = structuredClone(raw);
    const result = guestUsageReport(raw, rules, false);
    assert.equal(result.other, null);
    assert.equal(result.includesOutside, true);
    assert.deepEqual(result.users, [
        { name: 'Group', charged: 12, tokens: 162, images: 2, imageRequests: 1, requests: 4, cost: 120 },
        raw.users[2]
    ]);
    const hidden = guestUsageReport(raw, rules, true);
    assert.deepEqual(hidden.users.map(u => u.name), ['用户1', '用户2']);
    assert.doesNotMatch(JSON.stringify(hidden), /Group|private outside detail|mergedFrom|userMerges/);
    assert.deepEqual(raw, before);
    const direct = guestUsageReport({ users: [], other: { tokens: 7, charged: null } }, rules, false);
    assert.deepEqual(direct.users, [{ name: 'Group', tokens: 7 }]);
    assert.equal(direct.other, null);
    assert.deepEqual(guestUsageReport(raw, [], false), raw);
});
function meta(now, reset, pct = 50) {
    return {
        created_at: iso(start - 8 * day), generated_at: iso(now), observed_at: iso(now),
        subscription_expires_at: '2026-12-18T13:07:08Z',
        seven_day: { resets_at: iso(reset), used_percent: pct },
        five_hour: { resets_at: iso(start + 5 * hour), used_percent: 100 }
    };
}

test('LAN gate checks direct local socket, Host and proxy headers independently of a password', () => {
    const lan = (remoteAddress, host, extra) => isLan({ socket: { remoteAddress }, headers: { host, 'x-auth-password': 'test', ...extra } });
    assert.ok(lan('::ffff:192.168.0.15', '192.168.0.20:8886'));
    assert.ok(lan('::1', '[::1]:8886'));
    assert.ok(lan('127.0.0.1', 'localhost'));
    assert.ok(!lan('8.8.8.8', '192.168.0.20:8886', { 'x-forwarded-for': '192.168.0.16' }));
    assert.ok(!lan('172.18.0.1', '192.168.0.20', { 'x-forwarded-for': '192.168.0.16, 203.0.113.1' }));
    assert.ok(!lan('172.18.0.1', '192.168.0.20', { forwarded: 'for=203.0.113.1' }));
    assert.ok(!lan('172.18.0.1', 'external.example.com:8886'));
    assert.ok(!lan('192.168.1.2', '192.168.1.4.example.org'));
    assert.ok(!lan(undefined, 'localhost'));
    assert.throws(() => reader('http://external.example.com', 'secret'));
});

test('reset boundaries persist across slight timestamp jitter and close early on a real reset', () => {
    const state = {};
    observePeriods(state, meta(start + hour, start + 7 * day), false);
    assert.deepEqual(state.seven_day.map(p => p.inferred || false), [true, true, false]);
    assert.equal(state.five_hour.length, 1);
    observePeriods(state, meta(start + day, start + 7 * day + 5000), false);
    assert.equal(state.seven_day.at(-1).end, start + 7 * day);
    observePeriods(state, meta(start + 2 * day + hour, start + 9 * day, 2), false);
    assert.equal(state.seven_day.at(-2).end, start + 2 * day);
    assert.equal(state.seven_day.at(-1).start, start + 2 * day);
    assert.equal(state.seven_day.at(-1).inferred, undefined);
    observePeriods(state, meta(start + 3 * day, start + 7 * day), false);
    assert.equal(state.seven_day.length, 4);
    const pro = {};
    observePeriods(pro, meta(start + day, start + 7 * day), true);
    assert.equal(pro.five_hour.length, 0);
});

test('billing is anchored to the subscription instant, even on month end and after renewal', () => {
    const anchor = Date.parse('2028-01-31T18:33:22Z');
    assert.equal(iso(monthOffset(anchor, 1)), '2028-02-29T18:33:22.000Z');
    assert.equal(iso(monthOffset(anchor, 2)), '2028-03-31T18:33:22.000Z');
    const state = {};
    const expiry = Date.parse('2026-12-18T13:07:08Z');
    const snapshot = meta(expiry - 1, start + 14 * day);
    snapshot.subscription_expires_at = iso(monthOffset(expiry, 1));
    observePeriods(state, snapshot, false);
    assert.equal(state.month.at(-1).end, expiry);
    assert.equal(state.month.at(-1).start, Date.parse('2026-11-18T13:07:08Z'));
    observePeriods(state, meta(expiry, start + 14 * day), false);
    assert.equal(state.month.at(-1).inferred, true);
    assert.equal(state.month.at(-1).start, expiry);
    const renewal = meta(expiry + hour, start + 14 * day);
    renewal.subscription_expires_at = iso(monthOffset(expiry, 1) + 120000);
    observePeriods(state, renewal, false);
    assert.equal(state.month.at(-1).end, Date.parse(renewal.subscription_expires_at));
    assert.equal(state.month.at(-1).inferred, false);
});

test('only isolated quota jumps count as other, never invented Tokens or image counts', () => {
    const state = {};
    function sample(i, pct, requests, cost) {
        const data = meta(start + i * hour, start + 7 * day, pct);
        observePeriods(state, data, false);
        const p = state.seven_day.at(-1);
        p.users = [{ requests, cost }];
        observeOther(state, 'seven_day', data);
        return estimate(state, 'seven_day', p);
    }
    assert.equal(sample(1, 5, 100, 5), null);
    assert.equal(sample(2, 6, 100, 5), null);
    assert.deepEqual(sample(3, 10, 100, 5), { percent: 4, cost: null });
    assert.deepEqual(sample(4, 30, 200, 35), { percent: 4, cost: 6 });
    assert.deepEqual(estimate(state, 'month', state.month.at(-1)), { percent: 4, cost: 6 });
    assert.deepEqual(sample(4, 40, 200, 35), { percent: 4, cost: 6 });
    assert.equal(estimate(state, 'five_hour', state.five_hour.at(-1)), null);
});

test('history is frozen after a grace period, survives restart, and a reset uses a half-open interval', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-period-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const boundary = start + 7 * day;
    let now = boundary - 1000, calls = 0;
    const logs = [boundary - 1000, boundary, boundary + 1000];
    const make = () => createUserUsage({
        accountsFile: join(dir, 'accounts.json'), ids: [107], now: () => now,
        async read(id, periods) {
            calls++;
            assert.equal(id, 107);
            const results = periods.map(p => {
                const requests = logs.filter(time => p.start <= time && time < Math.min(now, p.end)).length;
                return requests ? [{ name: 'Alice', id: 34, email: 'never@example.com', cost: requests, charged: 0.2 * requests,
                    tokens: 105 * requests, requests, imageRequests: 1, images: 3 }] : [];
            });
            return { ...meta(now, now < boundary ? boundary : boundary + 7 * day), results };
        }
    });
    const first = make();
    assert.equal(first.eligible({ ...row, id: 108 }), false);
    assert.equal(first.eligible({ ...row, type: 'apikey' }), false);
    const [a, b] = await Promise.all([first.report(row), first.report(row)]);
    assert.deepEqual(a, b);
    assert.equal(calls, 2);
    assert.equal(a.period.closed, false);
    assert.equal(a.quotaUsed, 50);
    assert.equal(a.monthlyFee, null);
    assert.equal((await first.report(row, 'seven_day', a.periods[1].id)).quotaUsed, null);
    now = boundary + 1000;
    const atReset = await first.report(row);
    assert.equal(atReset.users[0].requests, 1);
    assert.equal(atReset.period.start, iso(boundary));
    logs.push(boundary - 1);
    now += 100000;
    const closed = await first.report(row, 'seven_day', a.period.id);
    assert.equal(closed.period.closed, true);
    assert.equal(closed.asOf, iso(boundary));
    assert.equal(closed.quotaUsed, 50);
    assert.deepEqual(closed.users, [{ name: 'Alice', cost: 2, charged: 0.4, tokens: 210, images: 3, imageRequests: 1, requests: 2 }]);
    logs.length = 0;
    now += 120000;
    assert.deepEqual(await make().report(row, 'seven_day', a.period.id), closed);
    assert.equal((await make().report(row, 'seven_day', a.period.id, true)).users[0].name, '用户1');
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    assert.equal((await stat(join(dir, files[0]))).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(join(dir, files[0]), 'utf8'), /never@example.com/);
});

test('only background sampling can refresh stale quota, throttled even on repeated reads', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-idle-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let now = start + hour;
    const probes = [];
    const service = createUserUsage({
        accountsFile: join(dir, 'accounts.json'), ids: [107], now: () => now,
        probe: async id => probes.push(id),
        read: async (id, periods) => ({ ...meta(now, start + 7 * day), observed_at: iso(start),
            results: periods.map(() => []) })
    });
    await service.report(row);
    assert.deepEqual(probes, []);
    await service.sample(row);
    await service.sample(row);
    assert.deepEqual(probes, [107]);
    now += 15 * 60000;
    await service.report(row);
    assert.deepEqual(probes, [107]);
    await service.sample(row);
    assert.deepEqual(probes, [107, 107]);
});

test('a delayed stream cannot create a new reset window before the previous quota sample', () => {
    const state = {};
    const first = meta(start + hour, start + 7 * day);
    observePeriods(state, first, false);
    state.seven_day.at(-1).users = [];
    observeOther(state, 'seven_day', first);
    const jitter = meta(start + 2 * hour, start + 7 * day + 180000, 51);
    observePeriods(state, jitter, false);
    observeOther(state, 'seven_day', jitter);
    assert.equal(state.seven_day.length, 3);
    assert.equal(state.seven_day.at(-1).end, start + 7 * day);
    assert.equal(state.seven_day.at(-1).quotaUsed, 51);
});

test('a backdated or non-decreasing week does not split active usage, but a real second reset does', () => {
    const state = {};
    const week = 7 * day;
    function sample(now, from, pct) {
        const data = meta(now, from + week, pct);
        observePeriods(state, data, true);
        state.seven_day.at(-1).users = [{ requests: 5, cost: 1 }];
        observeOther(state, 'seven_day', data);
    }
    sample(start + day, start, 28);
    sample(start + day + hour, start + 6 * 60000, 27); // long stream, impossible start
    sample(start + day + 2 * hour, start + day + hour, 31); // no drop
    assert.equal(state.seven_day.length, 3);
    assert.equal(state.seven_day.at(-1).end, start + week);
    sample(start + 2 * day, start + 2 * day, 2);
    sample(start + 3 * day, start + 2 * day, 20);
    sample(start + 4 * day, start + 4 * day, 0);
    assert.deepEqual(state.seven_day.slice(2).map(p => p.start), [start, start + 2 * day, start + 4 * day]);
});

test('idle weekly probes replace one projection across restarts and settle only the real reset', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-week-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const accountsFile = join(dir, 'accounts.json');
    const reset = start + 2 * day, week = 7 * day, minute = 60000;
    const firstCall = reset + 50 * minute;
    const logs = [reset - 1, firstCall, firstCall + 1];
    async function probe(now, from, pct) {
        const service = createUserUsage({
            accountsFile, ids: [107], now: () => now,
            async read(id, periods) {
                const results = periods.map(p => {
                    const requests = logs.filter(at => at >= p.start && at < Math.min(now, p.end)).length;
                    return requests ? [{ name: 'Relay', requests, cost: requests, charged: requests,
                        tokens: requests * 10, images: 0, imageRequests: 0 }] : [];
                });
                return { ...meta(now, from + week, pct), results };
            }
        });
        return service.report(row, 'seven_day');
    }
    const original = await probe(reset - minute, start, 31);
    for (const i of [0, 15, 30, 45, 50]) {
        const from = reset + i * minute;
        const data = await probe(from + 1000, from, 0);
        assert.equal(data.periods.length, original.periods.length + 1);
        assert.equal(data.periods[1].end, iso(reset));
        assert.equal(data.period.start, iso(from));
        assert.equal(data.period.end, iso(from + week));
    }
    const active = await probe(firstCall + hour, firstCall, 2);
    assert.equal(active.periods.length, original.periods.length + 1);
    assert.equal(active.quotaUsed, 2);
    assert.equal(active.users[0].requests, 2);
    const state = JSON.parse(await readFile(accountsFile + '.' + row.key + '.user-usage.json'));
    assert.equal(state.seven_day.at(-2).final, true);
    assert.equal(state.seven_day.at(-2).users[0].requests, 1);
    assert.equal(state.seven_day.at(-2).quotaUsed, 31);
    assert.equal(state.month.at(-1).users[0].requests, 3);
});

test('a moving weekly reset never skips traffic between probes, including direct usage', async t => {
    const { directFile, persist } = require('../src/api/relay-user-usage');
    const dir = await mkdtemp(join(tmpdir(), 'usage-week-gap-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const week = 7 * day;
    for (const source of ['relay', 'direct', 'already visible']) {
        const accountsFile = join(dir, source);
        let now = start + 1000;
        const service = createUserUsage({
            accountsFile, ids: [107], directIds: [107], now: () => now,
            async read(id, periods) {
                const results = periods.map(p => {
                    const at = start + (source === 'already visible' ? 0 : 2 * 60000);
                    return source !== 'direct' && p.start <= at && at < Math.min(now, p.end)
                        ? [{ name: 'Relay', requests: 1, cost: 2, charged: 1, tokens: 20, images: 0, imageRequests: 0 }] : [];
                });
                return { ...meta(now, now - 1000 + week, now > start + 1000 ? 2 : 0), results };
            }
        });
        const before = await service.report(row);
        if (source === 'direct') await persist(directFile(accountsFile, row.key), {
            [start + '/' + (start + week)]: { tokens: 1, cost: 0.5, asOf: now }
        });
        now += 15 * 60000;
        const after = await service.report(row);
        assert.equal(after.periods.length, before.periods.length);
        assert.equal(after.period.start, iso(start));
        assert.equal(after.period.end, iso(now - 1000 + week));
        assert.equal(after.quotaUsed, 2);
        if (source !== 'direct') assert.equal(after.users[0].requests, 1);
    }
});

test('repair archived idle probes without discarding actual, direct, inferred or full weekly history', async t => {
    const { directFile, persist } = require('../src/api/relay-user-usage');
    const dir = await mkdtemp(join(tmpdir(), 'usage-week-history-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const accountsFile = join(dir, 'accounts.json');
    const file = accountsFile + '.' + row.key + '.user-usage.json';
    const weeks = [];
    let from = start;
    function append(duration, fields) {
        const end = from + duration;
        weeks.push({ start: from, end, asOf: end, final: true, quotaUsed: 0, users: [], ...fields });
        from = end;
    }
    append(7 * day);
    append(hour, { inferred: true });
    append(hour, { users: [{ requests: 1 }] });
    append(hour);
    const direct = weeks.at(-1);
    append(hour, { quotaUsed: 31 });
    const keep = weeks.slice();
    for (const minutes of [15, 15, 15, 5]) append(minutes * 60000);
    const now = from + hour;
    append(7 * day, { final: false, quotaUsed: 2, users: [{ requests: 417 }], asOf: now });
    keep.push(weeks.at(-1));
    await persist(file, { seven_day: weeks, five_hour: [], month: [], created: start,
        refreshAt: now + 60000, monthlyFee: null, directChargeRate: null });
    await persist(directFile(accountsFile, row.key), {
        [direct.start + '/' + direct.end]: { asOf: direct.end, tokens: 100, cost: 2, sealed: true }
    });
    const make = () => createUserUsage({ accountsFile, ids: [107], directIds: [107], now: () => now,
        read: () => assert.fail('sealed periods need no upstream request') });
    const corrected = await make().report(row);
    assert.deepEqual(corrected.periods.map(p => p.id), keep.map(p => String(p.start)).reverse());
    assert.deepEqual(JSON.parse(await readFile(file)).seven_day, keep);
    assert.deepEqual(await make().report(row), corrected);
    assert.equal((await make().report(row, 'seven_day', String(direct.start))).other.tokens, 100);
});

test('a confirmed billing cutoff replaces the stale month, re-queries both sides and only affects the configured account', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-date-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { directFile, persist } = require('../src/api/relay-user-usage');
    const { update, openWindows } = require('../scripts/codex-direct-report');
    const accountsFile = join(dir, 'accounts.json');
    const cutoff = Date.parse('2026-12-18T13:30:00+08:00');
    const now = cutoff + hour;
    const read = async (id, periods) => {
        const results = periods.map(p => {
            const requests = [cutoff - 1, cutoff, cutoff + 1].filter(t => p.start <= t && t < p.end).length;
            return [{ name: 'Relay', requests, cost: requests * 10, charged: requests * 2, tokens: requests * 3, images: 0, imageRequests: 0 }];
        });
        return { ...meta(now, start + 14 * day, 5), subscription_expires_at: '2027-01-18T11:13:24Z', results };
    };
    const base = { accountsFile, ids: [107], read, now: () => now };
    const original = await createUserUsage(base).report(row, 'month');
    assert.equal(original.period.end, '2026-12-18T11:13:24.000Z');
    const options = { ...base, monthAnchors: { 107: cutoff }, directIds: [107],
        directChargeRates: { 107: 0.2 }, monthlyFees: { 107: 200 } };
    const details = createUserUsage(options);
    const report = await details.report(row);
    assert.equal(report.cycle, 'month');
    assert.equal(report.periods.length, 2);
    assert.equal(report.period.start, '2026-12-18T05:30:00.000Z');
    assert.equal(report.period.end, '2027-01-18T05:30:00.000Z');
    assert.equal(report.period.inferred, false);
    assert.equal(report.users[0].requests, 2);
    const closed = await details.report(row, 'month', report.periods[1].id);
    assert.equal(closed.period.start, '2026-11-18T05:30:00.000Z');
    assert.equal(closed.period.end, report.period.start);
    assert.equal(closed.period.closed, true);
    assert.equal(closed.users[0].requests, 1);
    const state = JSON.parse(await readFile(accountsFile + '.' + row.key + '.user-usage.json'));
    assert.equal(state.month[0].final, true);
    const ledger = {};
    const windows = openWindows(state, ledger);
    const monthly = windows.filter(p => p.end === cutoff || p.start === cutoff);
    assert.equal(monthly.length, 2);
    const rows = monthly.map(({ start, end, asOf }) =>
        ({ start, end, asOf, cost: 15, tokens: 120, unpriced: 0, name: 'ignored' }));
    assert.throws(() => update({}, windows, [{ ...rows[0], end: cutoff + 1 }]));
    assert.throws(() => update({}, windows, [{ ...rows[0], tokens: -1 }]));
    update(ledger, windows, rows);
    assert.equal(openWindows(state, ledger).length, windows.length - 1);
    assert.doesNotMatch(JSON.stringify(ledger), /ignored/);
    await persist(directFile(accountsFile, row.key), ledger);
    const joined = await createUserUsage(options).report(row);
    assert.equal(joined.other.cost, 15);
    assert.equal(joined.other.charged, 3);
    assert.equal(joined.monthlyFee, 200);
    assert.equal(joined.quotaUsed, null);
    assert.equal(joined.users[0].charged, 4);
    assert.match(joined.other.note, /×0.2/);
    assert.equal(joined.other.tokens, 120);
    assert.equal(joined.other.percent, null);
    assert.deepEqual(joined.users, report.users);
    assert.equal((await details.report(row, 'month', closed.period.id)).other.tokens, 120);
    assert.equal((await details.report(row, 'seven_day')).other, null);
    assert.equal((await createUserUsage({ ...options, directIds: [] }).report(row)).other, null);
    const updated = createUserUsage({ ...options, directChargeRates: { 107: 0.5 }, monthlyFees: { 107: 150 } });
    assert.equal((await updated.report(row)).other.charged, 7.5);
    assert.equal((await updated.report(row)).monthlyFee, 150);
    const history = await updated.report(row, 'month', closed.period.id);
    assert.equal(history.other.charged, 3);
    assert.equal(history.monthlyFee, 200);

    // The original 13:30 month has been settled on both sides. Moving the
    // cutoff to 13:00 must also invalidate direct totals from the old ranges.
    const corrected = createUserUsage({ ...options, monthAnchors: { 107: cutoff - hour / 2 } });
    const current = await corrected.report(row);
    const previous = await corrected.report(row, 'month', closed.period.id);
    assert.equal(previous.period.start, closed.period.start);
    assert.equal(previous.period.end, '2026-12-18T05:00:00.000Z');
    assert.equal(current.period.start, previous.period.end);
    assert.equal(current.period.end, '2027-01-18T05:00:00.000Z');
    assert.equal(previous.users[0].requests, 0);
    assert.equal(current.users[0].requests, 3);
    assert.equal(previous.other, null);
    assert.equal(current.other, null);
    const recalculated = JSON.parse(await readFile(accountsFile + '.' + row.key + '.user-usage.json'));
    const fresh = openWindows(recalculated, ledger).filter(p => p.end === cutoff - hour / 2 || p.start === cutoff - hour / 2);
    assert.equal(fresh.length, 2);
    update(ledger, fresh, fresh.map(({ start, end, asOf }, i) =>
        ({ start, end, asOf, cost: [10, 20][i], tokens: [80, 160][i], unpriced: 0 })));
    await persist(directFile(accountsFile, row.key), ledger);
    assert.equal((await corrected.report(row, 'month', closed.period.id)).other.charged, 2);
    assert.equal((await corrected.report(row)).other.charged, 4);
});

test('the Beijing start date corrects only the targeted sealed fee without re-reading usage', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-fees-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const accountsFile = join(dir, 'accounts.json');
    // Just after midnight in Beijing, still the preceding UTC day.
    const cutoff = Date.parse('2026-12-18T00:15:00+08:00');
    let now = cutoff + hour, calls = 0;
    const user = { name: 'Relay', requests: 1, cost: 9, charged: 1.8, tokens: 11, images: 0, imageRequests: 0 };
    const options = {
        accountsFile, ids: [107], monthAnchors: { 107: cutoff }, now: () => now,
        read: async (id, periods) => {
            calls++;
            return { ...meta(now, start + 7 * day), results: periods.map(() => [user]) };
        }
    };
    const initial = createUserUsage({ ...options, monthlyFees: { 107: 200 } });
    const first = await initial.report(row);
    const id = first.periods[1].id;
    const before = await initial.report(row, 'month', id);
    assert.equal(before.monthlyFee, 200);
    assert.ok(before.period.closed);
    const fees = { 107: 200, '107@2026-11-18': 100, '107@2026-11-17': 150, '106@2026-11-18': 80 };
    const revised = createUserUsage({ ...options, monthlyFees: fees });
    const count = calls;
    assert.deepEqual(await revised.report(row, 'month', id), { ...before, monthlyFee: 100 });
    assert.deepEqual(await revised.report(row), first);
    assert.equal((await revised.report(row, 'seven_day')).monthlyFee, null);
    assert.equal(calls, count);
    now += 120000;
    const restarted = createUserUsage({ ...options, monthlyFees: { 107: 200 } });
    assert.equal((await restarted.report(row, 'month', id)).monthlyFee, 100);
    assert.equal((await restarted.report(row)).monthlyFee, 200);
});
