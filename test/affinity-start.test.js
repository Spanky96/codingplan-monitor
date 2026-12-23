'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-timers-'));
const file = path.join(dir, 'affinity-state.json');
const now = Date.UTC(2026, 11, 23, 7);
const hour = 3600000;
Object.assign(process.env, {
    ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
    SCHEDULER_STATE_FILE: path.join(dir, 'scheduler-state.json'),
    SUB2API_BASE_URL: 'http://127.0.0.1:9999',
    SCHEDULER_SYNC_TOKEN: 'sync-test'
});
fs.writeFileSync(process.env.ACCOUNTS_FILE, '{"accounts":[]}');
let snapshots, fail;
require('../src/lib/http').httpGetJSON = async () => {
    snapshots++;
    if (fail) throw Error('offline');
    return { code: 0, data: { ips: [] } };
};
require('../src/scheduler/service').aggregate = () => ({ other: {} });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function boot(t, { assignedAt, lastRebalanceAt, hours = 24, check = 0 } = {}) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
    t.mock.method(global, 'fetch', async () => ({ ok: true, json: async () => ({ code: 0 }) }));
    snapshots = 0;
    fail = false;
    fs.rmSync(file, { force: true });
    if (assignedAt) fs.writeFileSync(file, JSON.stringify({
        current: { assignedAt: new Date(assignedAt).toISOString(), bindings: {}, details: [] },
        lastRebalanceAt
    }));
    process.env.AFFINITY_REBALANCE_HOURS = String(hours);
    process.env.AFFINITY_SWITCH_CHECK_MINUTES = String(check);
    delete require.cache[require.resolve('../src/api/affinity')];
    const affinity = require('../src/api/affinity');
    affinity.start();
    return affinity;
}

async function advance(t, ms) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
}

test('重启按上次正式重排时间续计，巡检更新的 assignedAt 不推迟周期', async t => {
    const a = boot(t, { assignedAt: now - hour, lastRebalanceAt: now - 22 * hour });
    assert.equal(a.overview().nextRunAt, now + 2 * hour);
    await advance(t, 2 * hour - 1);
    assert.equal(snapshots, 0);
    await advance(t, 1);
    assert.equal(snapshots, 1);
    assert.equal(a.overview().nextRunAt, now + 26 * hour);
    await advance(t, 24 * hour);
    assert.equal(snapshots, 2);
});

test('旧状态沿用 assignedAt，手动重排成功后取消原定时任务', async t => {
    const a = boot(t, { assignedAt: now - 22 * hour });
    assert.equal(a.overview().nextRunAt, now + 2 * hour);
    await advance(t, hour);
    await a.recompute({ force: true });
    assert.equal(a.overview().nextRunAt, now + 25 * hour);
    await advance(t, hour);
    assert.equal(snapshots, 1);
});

test('手动推送尚未完成时恰逢自动到期，提交成功不再重复重排', async t => {
    const a = boot(t, { assignedAt: now - 23 * hour });
    const gate = Promise.withResolvers();
    global.fetch.mock.mockImplementationOnce(() => gate.promise);
    await advance(t, hour - 1000);
    const manual = a.recompute({ force: true });
    await advance(t, 0);
    assert.equal(global.fetch.mock.callCount(), 1);
    await advance(t, 1000);
    gate.resolve({ ok: true, json: async () => ({ code: 0 }) });
    await manual;
    await advance(t, 0);
    assert.equal(snapshots, 1);
    assert.equal(a.overview().nextRunAt, now + 25 * hour - 1000);
});

for (const initial of [true, false]) {
    test((initial ? '首次启动' : '重启已过期') + '延迟 45 秒重排，失败后仍有重试', async t => {
        const a = boot(t, initial ? {} : { assignedAt: now - 25 * hour });
        assert.equal(a.overview().nextRunAt, now + 45000);
        fail = true;
        await advance(t, 44999);
        assert.equal(snapshots, 0);
        await advance(t, 1);
        assert.equal(snapshots, 1);
        assert.equal(a.overview().lastError, 'offline');
        fail = false;
        const delay = a.overview().nextRunAt - Date.now();
        assert.equal(delay, 5 * 60000);
        await advance(t, delay);
        assert.equal(snapshots, 2);
        assert.equal(a.overview().lastError, '');
        assert.equal(a.overview().nextRunAt, Date.now() + 24 * hour);
    });
}

test('停用重排时只按巡检周期触发，启动十分钟没有额外巡检', async t => {
    const a = boot(t, { assignedAt: now - hour, hours: 0, check: 60 });
    await advance(t, 600000);
    assert.equal(a.overview().nextRunAt, 0);
    assert.equal(a.overview().switchCheck.lastRunAt, 0);
    assert.equal(a.overview().switchCheck.nextRunAt, now + hour);
    await advance(t, hour - 600000);
    assert.equal(a.overview().switchCheck.lastRunAt, now + hour);
    assert.equal(a.overview().switchCheck.nextRunAt, now + 2 * hour);
    assert.equal(snapshots, 0);
});
