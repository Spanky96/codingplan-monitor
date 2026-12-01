'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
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
