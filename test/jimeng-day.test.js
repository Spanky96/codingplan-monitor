'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createJimengTracker, shanghaiDate } = require('../src/api/jimeng-day');

function stateFile(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimeng-day-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'accounts.json.jimeng-day.json');
}

function snap(time, credits, batches = [], accountId = '123456789987654321') {
    return {
        accountId, credits, updatedAt: '2026-12-15T' + time + ':00.000Z',
        creditExpirations: batches.map(([n, expiry]) => ({
            credits: n, expiresAt: '2026-12-15T' + expiry + ':00.000Z'
        }))
    };
}

test('Jimeng sums observed decreases after the first Shanghai sample, retaining usage through top-ups and restarts', t => {
    const file = stateFile(t);
    let observe = createJimengTracker(file);
    const start = snap('00:03', 100.2);
    assert.deepEqual(observe(start), { todayDate: '2026-12-15', todayUsed: null, todaySince: start.updatedAt });
    assert.equal(observe(snap('00:05', 100.2)).todayUsed, 0);
    assert.equal(observe(snap('00:07', 98.1)).todayUsed, 2.1);
    assert.equal(observe(snap('00:08', 128.1)).todayUsed, 2.1);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /123456789987654321/);
    observe = createJimengTracker(file);
    const result = observe(snap('09:30', 125));
    assert.equal(result.todayUsed, 5.2);
    assert.equal(result.todaySince, start.updatedAt);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('Jimeng excludes expired batches, combines same-expiry entries and notices grants alongside usage', t => {
    const observe = createJimengTracker(stateFile(t));
    observe(snap('01:00', 100, [[40, '11:00'], [20, '03:00'], [10, '03:00'], [30, '04:00']]));
    assert.equal(observe(snap('03:00', 70, [[30, '04:00'], [40, '11:00']])).todayUsed, 0);
    assert.equal(observe(snap('04:01', 38, [[38, '11:00']])).todayUsed, 2);
    assert.equal(observe(snap('04:05', 47, [[12, '12:00'], [35, '11:00']])).todayUsed, 5);
    // Re-dating, without a balance change, is not a charge.
    assert.equal(observe(snap('04:07', 47, [[47, '12:00']])).todayUsed, 5);
    assert.equal(observe(snap('04:09', 0)).todayUsed, 52);
});

test('Jimeng skips absent or reordered samples and never counts incomplete detail changes alone', t => {
    const observe = createJimengTracker(stateFile(t));
    const first = snap('00:01', 100, [[10, '02:00'], [30, '14:00']]);
    observe(first);
    assert.equal(observe(snap('00:02', 100, [[10, '02:00'], [20, '14:00']])).todayUsed, 0);
    assert.equal(observe(snap('00:04', null)).todayUsed, null);
    assert.equal(observe(snap('03:00', 85)).todayUsed, 5);
    assert.equal(observe(snap('03:00', 75)).todayUsed, 5);
    assert.equal(observe(snap('00:01', 10)).todayUsed, null);
    assert.equal(observe(snap('03:03', 83)).todayUsed, 7);
    assert.equal(observe(snap('03:04', 1, [], null)).todayUsed, null);
    assert.equal(observe(snap('03:05', 80)).todayUsed, 10);
});

test('Jimeng can seed from an older cache but never crosses accounts or midnight in Shanghai', t => {
    const observe = createJimengTracker(stateFile(t));
    const old = { platform: 'jimeng', success: true, data: snap('09:00', 90) };
    assert.equal(observe(snap('10:00', 88), old).todayUsed, 2);
    const switched = snap('10:01', 20, [], 'another');
    assert.equal(observe(switched).todayUsed, null);
    assert.equal(observe(snap('15:59', 15, [], 'another')).todayUsed, 5);
    const rollover = snap('16:00', 12, [], 'another');
    assert.deepEqual(observe(rollover), { todayUsed: null, todayDate: '2026-12-16', todaySince: rollover.updatedAt });
    assert.equal(observe(snap('16:01', 10, [], 'another')).todayUsed, 2);
    assert.equal(observe(snap('16:02', 50), old).todayUsed, null);
});

test('Jimeng cached refresh errors do not erase the previous valid reading, and yesterday is never shown as today', async t => {
    const file = stateFile(t);
    process.env.ACCOUNTS_FILE = path.join(path.dirname(file), 'accounts.json');
    process.env.USAGE_CACHE_FILE = path.join(path.dirname(file), 'usage-cache.json');
    const cache = require('../src/api/cache');
    const platforms = require('../src/api/platforms');
    const account = { platform: 'jimeng', name: 'Sample' };
    let next;
    t.mock.method(platforms, 'fetchAccountUsage', async () => next);
    const read = async data => {
        next = { ...account, success: !!data, data };
        return cache.ensureUsageFetch(account, 0, true);
    };
    const start = await read(snap('01:00', 50));
    assert.equal(start.data.todayUsed, null);
    assert.equal((await read(null)).success, false);
    assert.equal((await read(snap('01:02', 40))).data.todayUsed, 10);
    cache.clearCache();
    const result = await read(snap('01:03', 35));
    assert.equal(result.data.todayUsed, 15);
    const oldDate = shanghaiDate(Date.now() - 86400000);
    const stale = { ...result, data: { ...result.data, todayDate: oldDate } };
    assert.equal(cache.usageForResponse(stale).data.todayUsed, null);
    assert.equal(stale.data.todayUsed, 15);
});
