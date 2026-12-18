'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readdir, readFile, stat } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createUserUsage, isLan, reader } = require('../src/api/relay-user-usage');
const { observePeriods, monthOffset, observeOther, estimate } = require('../src/api/relay-user-periods');

const iso = time => new Date(time).toISOString();
const day = 86400000, hour = 3600000;
const start = Date.parse('2026-12-11T01:06:57Z');
const row = { id: 107, key: 'relay-11111111-1111-1111-1111-111111111111', platform: 'openai', type: 'oauth' };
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
    now = boundary + 1000;
    const atReset = await first.report(row);
    assert.equal(atReset.users[0].requests, 1);
    assert.equal(atReset.period.start, iso(boundary));
    logs.push(boundary - 1);
    now += 100000;
    const closed = await first.report(row, 'seven_day', a.period.id);
    assert.equal(closed.period.closed, true);
    assert.equal(closed.asOf, iso(boundary));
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
    observePeriods(state, meta(start + 2 * hour, start + 7 * day + 180000, 51), false);
    assert.equal(state.seven_day.length, 3);
    assert.equal(state.seven_day.at(-1).end, start + 7 * day);
});
