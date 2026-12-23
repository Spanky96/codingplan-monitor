'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createSubscriptionUsage } = require('../src/api/relay-subscription-usage');

const row = { key: 'relay-sample', platform: 'openai', id: 12 };
const start = Date.parse('2026-12-01T10:00:00Z');
const windowAt = (used, reset) => ({ utilization: used, resets_at: new Date(start + reset).toISOString() });
function fixture(t, samples) {
    t.mock.method(Date, 'now', () => start);
    let calls = 0;
    const service = createSubscriptionUsage({ usage: async () => ({ usage: { 12: samples[calls++] } }) });
    return { service, calls: () => calls, move: ms => { Date.now.mock.mockImplementation(() => start + ms); } };
}

test('expiry triggers one new lookup before TTL and suppresses only the elapsed window', async t => {
    const recent = { five_hour: windowAt(20, 2000), seven_day: windowAt(40, 100_000) };
    const boundary = { five_hour: windowAt(0, 2000) };
    const { service, calls, move } = fixture(t, [recent, boundary]);
    await service.get([row]);
    move(2500);
    const refreshed = (await service.get([row])).get(row.key);
    assert.equal(calls(), 2);
    assert.deepEqual(refreshed.windows.map(w => [w.key, w.usedPercent, w.expired]), [
        ['five_hour', undefined, true], ['seven_day', 40, undefined]
    ]);
    move(24_000);
    await service.get([row]);
    assert.equal(calls(), 2, 'the same expired boundary must not trigger repeated requests');
});

test('a partial snapshot cannot indefinitely renew an older window without a reset', async t => {
    const mixed = { five_hour: { utilization: 16 }, seven_day: windowAt(50, 30 * 60 * 1000) };
    const fixtureState = fixture(t, [mixed, { seven_day: mixed.seven_day }, { seven_day: mixed.seven_day }]);
    const { service, move } = fixtureState;
    await service.get([row]);
    move(65_000);
    assert.equal((await service.get([row])).get(row.key).windows.find(w => w.key === 'five_hour')?.usedPercent, 16);
    move(20 * 60 * 1000);
    assert.equal((await service.get([row])).get(row.key).windows.some(w => w.key === 'five_hour' && w.usedPercent != null), false);
});

const midnight = Date.parse('2026-12-23T00:00:00+08:00');
const reset = Date.parse('2026-12-27T06:55:38+08:00');
const hour = 3600000;

async function weeklyFixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'relay-day-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'accounts.json.relay-day.json');
    const account = { ...row, key: 'relay-11111111-1111-1111-1111-111111111111' };
    let sample, time = midnight;
    const client = { usage: async () => ({ usage: { 12: sample } }) };
    t.mock.method(Date, 'now', () => time);
    let service;
    function restart() { service = createSubscriptionUsage(client, file); }
    restart();
    async function at(ms, pct, until = reset, force = true) {
        time = midnight + ms;
        sample = pct == null ? null : { seven_day: { utilization: pct, resets_at: new Date(until).toISOString() } };
        return (await service.get([account], force)).get(account.key).windows.find(w => w.key === 'seven_day')?.today;
    }
    return { restart, at, file, remove: () => service.remove(account.key) };
}

test('OpenAI keeps the midnight split after a restart, a 1-point correction and a shifting reset timestamp', async t => {
    const { at, restart } = await weeklyFixture(t);
    await at(0, 53);
    assert.equal((await at(hour, 52)).from, 52, 'a correction below the boundary must not overdraw the bar');
    restart();
    await at(8 * hour, 54);
    await at(20 * hour, 70);
    const expected = { from: 53, to: 70, since: midnight, source: 'midnight' };
    assert.deepEqual(await at(21 * hour, 69, reset + 2000), { ...expected, to: 69 });
    restart();
    assert.deepEqual(await at(21 * hour + 60000, 70, reset + 125000), expected);
    assert.deepEqual(await at(21 * hour + 120000, 70, reset + 10 * 60000), expected);
    assert.deepEqual(await at(22 * hour, 70), expected);
    assert.deepEqual(await at(22 * hour + 60000, null), expected, 'a missing snapshot keeps the current split');
});

test('midnight sampling repeats at Beijing midnight even without an open dashboard', async t => {
    const { scheduleMidnight } = require('../src/api/weekly-usage');
    let time = midnight - 45000, timer, count = 0;
    t.mock.method(Date, 'now', () => time);
    t.mock.method(global, 'setTimeout', (run, delay) => {
        timer = { run, delay };
        return { unref() {} };
    });
    scheduleMidnight(async () => { count++; });
    assert.equal(timer.delay, 45000);
    time = midnight;
    timer.run();
    assert.equal(count, 1);
    assert.equal(timer.delay, 24 * hour);
});

test('a midnight read bypasses the previous day’s TTL, without carrying forward yesterday’s stripes', async t => {
    const { at, restart } = await weeklyFixture(t);
    await at(-hour, 43);
    await at(-20000, 53);
    assert.deepEqual(await at(1000, 54, reset, false), { from: 53, to: 54, since: midnight, source: 'midnight' });
    restart();
    assert.deepEqual(await at(3 * hour, 57), { from: 53, to: 57, since: midnight, source: 'midnight' });
    assert.equal(await at(24 * hour, null), undefined, 'a stale weekly reading cannot supply a new day boundary');
    // 失败后仍遵守中转站 10 秒刷新冷却。
    assert.deepEqual(await at(24 * hour + 10000, 58), { from: 58, to: 58, since: midnight + 24 * hour + 10000, source: 'midnight' });
});

test('a real new week starts at zero and an unlinked or invalid baseline is never reused', async t => {
    const { at, restart, file, remove } = await weeklyFixture(t);
    await at(0, 53);
    const next = midnight + 7 * 24 * hour + 3 * hour;
    assert.deepEqual(await at(4 * hour, 3, next), { from: 0, to: 3, since: midnight + 3 * hour, source: 'reset' });
    restart();
    assert.deepEqual(await at(6 * hour, 7, next), { from: 0, to: 7, since: midnight + 3 * hour, source: 'reset' });
    await remove(); // flush the batched write
    assert.doesNotMatch(await readFile(file, 'utf8'), /relay-11111111/);
    restart();
    assert.equal((await at(8 * hour, 57)).source, 'sample');
    await writeFile(file, '{bad');
    restart();
    assert.equal((await at(10 * hour, 62)).from, 62);
});
