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
    assert.deepEqual(observe(start), { todayDate: '2026-12-15', todayUsed: null, todaySince: start.updatedAt, creditBatches: [] });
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
    const first = snap('01:00', 100, [[40, '11:00'], [20, '03:00'], [10, '03:00'], [30, '04:00']]);
    const rows = observe(first).creditBatches;
    assert.deepEqual(rows.map(b => b.credits), [30, 30, 40]);
    assert.equal(first.creditExpirations.length, 4);
    const after = observe(snap('03:00', 70, [[30, '04:00'], [40, '11:00']]));
    assert.equal(after.todayUsed, 0);
    assert.deepEqual(after.creditBatches.map(b => b.todayUsed), [0, 0]);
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
    const incomplete = observe(snap('00:02', 100, [[10, '02:00'], [20, '14:00']]));
    assert.equal(incomplete.todayUsed, 0);
    assert.equal(incomplete.creditBatches[1].todayUsed, null);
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
    assert.deepEqual(observe(rollover), { todayUsed: null, todayDate: '2026-12-16', todaySince: rollover.updatedAt, creditBatches: [] });
    assert.equal(observe(snap('16:01', 10, [], 'another')).todayUsed, 2);
    assert.equal(observe(snap('16:02', 50), old).todayUsed, null);
});

function grants(time, amounts, membership = '即梦 Ultra 会员') {
    const expires = ['2027-01-04T00:03:59.000Z', '2027-01-06T00:03:03.000Z', '2027-01-05T00:03:03.000Z'];
    return {
        ...snap(time, amounts.reduce((sum, n) => sum + n, 0)), membership,
        creditExpirations: amounts.map((credits, i) => ({ credits, expiresAt: expires[i] }))
    };
}

test('Jimeng estimates paired Ultra grants, follows actual drops and keeps capacities across restart and midnight', t => {
    const file = stateFile(t);
    const observe = createJimengTracker(file);
    const start = grants('14:20', [41100, 54600]);
    const first = observe(start).creditBatches;
    assert.deepEqual(first, start.creditExpirations.map(row =>
        ({ ...row, total: 54600, source: 'ultra', todayUsed: null, todaySince: start.updatedAt })));
    const reversed = grants('14:25', [41100, 54550]);
    reversed.creditExpirations.reverse();
    assert.deepEqual(observe(reversed).creditBatches.map(b => b.todayUsed), [0, 50]);
    const next = grants('14:30', [41060, 54520]);
    const result = observe(next);
    assert.deepEqual(result.creditBatches.map(b => b.todayUsed), [40, 80]);
    assert.equal(result.todayUsed, 120);
    assert.deepEqual(observe(next), result);
    const resume = createJimengTracker(file);
    const morning = grants('16:01', [41000, 54500], null);
    const rollover = resume(morning);
    assert.deepEqual(rollover.creditBatches, morning.creditExpirations.map(row =>
        ({ ...row, total: 54600, source: 'ultra', todayUsed: null, todaySince: morning.updatedAt })));
    assert.deepEqual(resume(grants('16:05', [40990, 54420])).creditBatches.map(b => b.todayUsed), [10, 80]);
    const other = resume({ ...grants('16:08', [500, 400]), accountId: 'new' });
    assert.deepEqual(other.creditBatches.map(b => [b.total, b.todayUsed]), [[500, null], [400, null]]);
});

test('Jimeng does not inflate gifts, unrelated expiry times or non-Ultra subscriptions', t => {
    const observe = createJimengTracker(stateFile(t));
    assert.deepEqual(observe(grants('02:00', [40000, 54600], 'Pro')).creditBatches.map(b => b.source),
        ['observed', 'observed']);
    const different = grants('02:01', [37000, 54600, 50]);
    different.creditExpirations[0].expiresAt = '2027-01-04T00:04:03.000Z';
    const rows = observe(different).creditBatches;
    assert.deepEqual(rows.map(b => [b.source, b.total]), [['observed', 37000], ['observed', 50], ['ultra', 54600]]);
    const added = observe(grants('02:02', [39000, 54560, 100]));
    assert.deepEqual(added.creditBatches.map(b => b.total), [40000, 100, 54600]);
    const after = observe(grants('16:02', [36000, 54000, 80]));
    assert.deepEqual(after.creditBatches.map(b => b.total), [40000, 100, 54600]);
    assert.deepEqual(after.creditBatches.map(b => b.todayUsed), [null, null, null]);
});

test('Jimeng keeps observed highs across top-ups and temporarily missing batches until expiry', t => {
    const file = stateFile(t);
    const observe = createJimengTracker(file);
    observe(snap('02:00', 80, [[50, '10:00'], [30, '13:00']]));
    const topUp = observe(snap('02:01', 90, [[40, '10:00'], [50, '13:00']]));
    assert.deepEqual(topUp.creditBatches.map(b => [b.total, b.todayUsed]), [[50, 10], [50, 0]]);
    observe(snap('02:02', 90));
    const resume = createJimengTracker(file);
    const returned = resume(snap('02:03', 90, [[40, '10:00'], [50, '13:00']]));
    assert.deepEqual(returned.creditBatches, topUp.creditBatches);
    const expired = resume(snap('10:00', 48, [[48, '13:00']]));
    assert.deepEqual(expired.creditBatches.map(b => [b.total, b.todayUsed]), [[50, 2]]);
    assert.equal(expired.todayUsed, 12);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(file)).stats).length, 1);
});

function legacy(t, amounts, used) {
    const file = stateFile(t);
    const first = grants('03:12', amounts);
    createJimengTracker(file)(first);
    const raw = JSON.parse(fs.readFileSync(file));
    delete raw.stats;
    raw.used = used;
    raw.since = Date.parse(snap('02:00').updatedAt);
    fs.writeFileSync(file, JSON.stringify(raw));
    return createJimengTracker(file);
}

test('Jimeng upgrades an aggregate-only record when one Ultra grant accounts for the observed usage', t => {
    const observe = legacy(t, [41000, 54600], 375);
    const result = observe(grants('03:13', [40900, 54550]));
    assert.equal(result.todayUsed, 525);
    assert.deepEqual(result.creditBatches.map(b => b.todayUsed), [475, 50]);
    assert.ok(result.creditBatches.every(b => b.todaySince === result.todaySince && b.total === 54600));
});

test('Jimeng leaves ambiguous or excessive pre-upgrade spending unassigned, then tracks new differences', t => {
    for (const amounts of [[40000, 54000], [54550, 54600], [40000, 54600, 100]]) {
        const observe = legacy(t, amounts, 200);
        const initial = grants('03:14', amounts);
        const result = observe(initial);
        assert.equal(result.todayUsed, 200);
        assert.ok(result.creditBatches.every(b => b.todayUsed === null && b.todaySince === initial.updatedAt));
        const next = observe(grants('03:16', [amounts[0] - 7, ...amounts.slice(1)]));
        assert.equal(next.creditBatches[0].todayUsed, 7);
        assert.equal(next.todayUsed, 207);
    }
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
    const start = await read(snap('01:00', 50, [[50, '14:00']]));
    assert.equal(start.data.todayUsed, null);
    assert.equal((await read(null)).success, false);
    assert.equal((await read(snap('01:02', 40, [[40, '14:00']]))).data.todayUsed, 10);
    cache.clearCache();
    const result = await read(snap('01:03', 35, [[35, '14:00']]));
    assert.equal(result.data.todayUsed, 15);
    const oldDate = shanghaiDate(Date.now() - 86400000);
    const stale = { ...result, data: { ...result.data, todayDate: oldDate } };
    const pending = cache.usageForResponse(stale).data;
    assert.equal(pending.todayUsed, null);
    assert.equal(pending.creditBatches[0].todayUsed, null);
    assert.equal(pending.creditBatches[0].todaySince, null);
    assert.equal(pending.creditBatches[0].total, 50);
    assert.equal(stale.data.creditBatches[0].todayUsed, 15);
    assert.equal(stale.data.todayUsed, 15);
    const legacyData = { ...result.data };
    delete legacyData.creditBatches;
    cache.setCache(0, { ...result, data: legacyData });
    assert.equal(cache.getCached(0), null);
});
