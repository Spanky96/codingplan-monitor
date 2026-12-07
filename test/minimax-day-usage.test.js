'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-day-'));
process.env.ACCOUNTS_FILE = path.join(tmpDir, 'accounts.json');
process.env.USAGE_CACHE_FILE = path.join(tmpDir, 'usage-cache.json');
process.env.ADMIN_PASSWORD = 'test-pwd';
fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: [] }));

const { observeWindowsDayUsage, withWindowToday } = require('../src/api/weekly-usage');
const cache = require('../src/api/cache');
const H = 3600000, DAY = 24 * H, T = Date.parse('2026-11-18T00:00:00+08:00');
const account = { name: 'A', platform: 'minimax' };

function read(records, at, usedPct, resetMs = T + 3 * DAY, weekly = {}) {
    const week = { label: '周限额', usedPct, resetMs, periodMs: 7 * DAY, segments: 5, ...weekly };
    const short = { label: '5h 限额', usedPct: 10, resetMs: at + H, periodMs: 5 * H, segments: 5 };
    const usage = { cachedAt: at, success: true, platform: 'minimax', data: { usage: { windows: [short, week] } } };
    const observed = observeWindowsDayUsage(records, account, usage);
    return { week, short, today: observed ? withWindowToday(usage, observed.week, observed.today).data.usage.windows[1].today : undefined };
}

test('the MiniMax weekly window gains the same Beijing day baseline as GLM; short windows stay untouched', () => {
    const records = {};
    const first = read(records, T - 1000, 41);
    assert.deepEqual(first.today, { from: 41, to: 41, since: T - 1000, source: 'sample' });
    assert.deepEqual(read(records, T + 1000, 42).today, { from: 42, to: 42, since: T + 1000, source: 'midnight' });
    const later = read(JSON.parse(JSON.stringify(records)), T + 15 * H, 67.2, T + 3 * DAY + 500).today;
    assert.deepEqual(later, { from: 42, to: 67.2, since: T + 1000, source: 'midnight' });
    assert.equal(read(records, T + 15 * H, 67.2, T + 3 * DAY).today.from, 42);
    assert.equal(first.short.today, undefined);
});

test('a missed midnight is labeled from the first reading and a new official week starts at zero', () => {
    const records = {};
    assert.equal(read(records, T + H, 80).today.source, 'sample');
    const start = T + 2 * H;
    assert.deepEqual(read(records, start + 5000, 0.3, start + 7 * DAY).today, { from: 0, to: 0.3, since: start, source: 'reset' });
    const nextDay = read(records, T + DAY + H, 15, start + 7 * DAY).today;
    assert.deepEqual([nextDay.from, nextDay.since, nextDay.source], [15, T + DAY + H, 'sample']);
    // 乱序到达的旧读数不改动已记录的基线
    assert.equal(read(records, T + DAY, 99, start + 7 * DAY).today, undefined);
    assert.equal(read(records, T + DAY + 2 * H, 18, start + 7 * DAY).today.from, 15);
});

test('accounts are tracked separately and incomplete windows never gain a baseline', () => {
    const records = {};
    read(records, T + H, 30);
    const other = { ...account, name: 'B' };
    const week = { label: '周限额', usedPct: 60, resetMs: T + 3 * DAY, periodMs: 7 * DAY, segments: 5 };
    const usage = { cachedAt: T + 2 * H, success: true, platform: 'minimax', data: { usage: { windows: [week] } } };
    const observed = observeWindowsDayUsage(records, other, usage);
    assert.deepEqual(withWindowToday(usage, observed.week, observed.today).data.usage.windows[0].today,
        { from: 60, to: 60, since: T + 2 * H, source: 'sample' }, 'a different account starts its own baseline');
    for (const broken of [{ periodMs: 5 * H }, { periodMs: null }, { resetMs: null }, { usedPct: '40%' }, { weightExcluded: true }]) {
        const w = { label: '周限额', usedPct: 40, resetMs: T + 3 * DAY, periodMs: 7 * DAY, ...broken };
        const result = { cachedAt: T + 3 * H, success: true, platform: 'minimax', data: { usage: { windows: [w] } } };
        assert.equal(observeWindowsDayUsage(records, account, result), null, JSON.stringify(broken));
        assert.equal(w.today, undefined, JSON.stringify(broken));
    }
    assert.equal(Object.keys(records).length, 2);
});

test('withMinimaxDay gives the fetcher result and the cached copy the same baseline without mutating the input', () => {
    const week = { label: '周限额', usedPct: 31, resetMs: T + 3 * DAY, periodMs: 7 * DAY, segments: 5 };
    const short = { label: '5h 限额', usedPct: 10, resetMs: T + 10 * H, periodMs: 5 * H, segments: 5 };
    const fetched = { index: 3, name: 'A', platform: 'minimax', success: true, cachedAt: T + 9 * H, data: { usage: { windows: [short, week] } } };
    // 上午的首次读数 22% 即今日基线
    const morning = cache.withMinimaxDay({ ...fetched, index: 2, cachedAt: T + 4 * H, data: { usage: { windows: [{ ...week, usedPct: 22 }] } } }, account);
    cache.setCache(2, morning);
    // 抓取器写缓存并返回同一个对象:单卡刷新(/api/usage/:index)与列表读到的结果一致
    const stored = cache.withMinimaxDay(fetched, account);
    cache.setCache(3, stored);
    assert.equal(cache.getCachedLastKnown(3), stored);
    assert.equal(fetched.data.usage.windows[1].today, undefined, 'the fetched object stays untouched');
    assert.deepEqual(stored.data.usage.windows[1].today, { from: 22, to: 31, since: T + 4 * H, source: 'sample' });
    assert.equal(stored.data.usage.windows[0].today, undefined);
    // 基线记录随用量缓存落盘,清缓存后仍保留,后续读数继续从同一起点累计
    cache.clearCache();
    assert.equal(cache.getCachedLastKnown(3), null);
    assert.equal(typeof JSON.parse(fs.readFileSync(process.env.USAGE_CACHE_FILE, 'utf8')).minimaxDayBaselines, 'object');
    const later = cache.withMinimaxDay({ ...fetched, index: 4, cachedAt: T + 12 * H, data: { usage: { windows: [short, { ...week, usedPct: 44 }] } } }, account);
    assert.deepEqual(later.data.usage.windows[1].today, { from: 22, to: 44, since: T + 4 * H, source: 'sample' });
    // 非成功 / 非 MiniMax / 无用量窗口的结果原样返回
    for (const result of [{ ...fetched, success: false }, { ...fetched, platform: 'glm' }, { ...fetched, data: { usage: null } }]) {
        assert.equal(cache.withMinimaxDay(result, account), result);
    }
});
