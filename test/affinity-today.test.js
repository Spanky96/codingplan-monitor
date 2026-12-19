'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-today-'));
const stateFile = path.join(dir, 'affinity-state.json');
Object.assign(process.env, {
    ACCOUNTS_FILE: path.join(dir, 'accounts.json'), ADMIN_PASSWORD: 'test-today',
    SUB2API_BASE_URL: 'http://127.0.0.1:9999', SCHEDULER_SYNC_TOKEN: 'sync',
    AFFINITY_COMPANY_IP_PREFIXES: '10.', AFFINITY_MIN_VISITS: '5'
});
const localFetch = global.fetch;
const guest = {
    ip: '10.0.0.1', users: [{ username: 'visitor' }], requests: 15,
    first_seen: new Date(Date.now() - 48 * 3600000).toISOString(), total_tokens: 50000, today_tokens: 99
};
const account = 'glm12-测试';
const expiresAt = Date.now() + 3600000;
let todayPriority, offline, writes, ips;
require('../src/lib/http').httpGetJSON = async () => {
    if (offline) throw Error('offline');
    return { code: 0, data: { ips } };
};
global.fetch = async (url, init) => {
    assert.equal(init.headers['X-Scheduler-Token'], 'sync');
    if (url.endsWith('/affinity/today')) {
        if (offline) return { ok: false, status: 503, json: async () => ({}) };
        if (init.method === 'POST') {
            writes.push(JSON.parse(init.body));
            todayPriority = writes.at(-1).account ? { account: writes.at(-1).account, expiresAt } : null;
        }
        return { ok: true, json: async () => ({ code: 0, data: { todayPriority } }) };
    }
    assert.ok(url.endsWith('/affinity'));
    return { ok: true, json: async () => ({ code: 0 }) };
};
const affinity = require('../src/api/affinity');
const app = express();
require('../src/api/routes/affinity')(app);
let server;
test.before(() => new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); }));
test.after(() => {
    server.close();
    global.fetch = localFetch;
    fs.rmSync(dir, { recursive: true, force: true });
});
test.beforeEach(async () => {
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: [
        { name: 'glm1' }, { name: account, risk: { level: 3, checkedAt: Date.now() } },
        { name: 'frozen', risk: { level: 4 } }, { name: 'team', teamEdition: true }
    ] }));
    todayPriority = null;
    offline = false;
    writes = [];
    ips = [guest];
    await affinity.setPin(guest.ip, 'glm1');
});

function api(payload, password = 'test-today') {
    const post = payload !== undefined;
    return localFetch('http://127.0.0.1:' + server.address().port + '/api/affinity' + (post ? '/today' : ''), {
        method: post ? 'POST' : 'GET', body: post ? JSON.stringify(payload) : undefined,
        headers: { 'X-Auth-Password': password, 'Content-Type': 'application/json' }
    });
}

test('今日优先只允许管理员选有效目标，独立于绑定、重排和监控端重启', async () => {
    assert.equal((await api({ account }, 'bad')).status, 401);
    for (const payload of [{}, { account: '' }, { account: ['glm1'] }]) assert.equal((await api(payload)).status, 400);
    for (const name of ['missing', 'team', 'frozen']) assert.equal((await api({ account: name })).status, 409);
    assert.deepEqual(writes, []);
    const before = fs.readFileSync(stateFile, 'utf8');
    const result = await (await api({ account, expiresAt: 1 })).json();
    assert.equal(result.success, true);
    assert.deepEqual(result.todayPriority, { account, expiresAt });
    assert.deepEqual(writes, [{ account }]);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
    await affinity.recompute({ force: true });
    const view = await (await api()).json();
    assert.deepEqual(view.todayPriority, { account, expiresAt });
    assert.deepEqual(view.pins, { [guest.ip]: 'glm1' });
    assert.equal((await (await api({ account: null })).json()).todayPriority, null);
    assert.deepEqual(writes.at(-1), { account: '' });
});

test('看板展示新访客和最新用量，不写入分配或改变原有绑定，读取失败时明确提示', async () => {
    const before = fs.readFileSync(stateFile, 'utf8');
    ips = [{ ...guest, today_tokens: 777 }, { ...guest, ip: '10.0.0.2', first_seen: new Date().toISOString() }];
    const view = await (await api()).json();
    assert.ok(view.usageUpdatedAt > 0);
    assert.equal(view.current.details[0].todayTokens, 777);
    assert.equal(view.current.unassigned[0].eligible, false);
    assert.equal(view.current.unassigned[0].manualEligible, true);
    assert.equal(view.current.unassigned[0].todayTokens, 99);
    assert.equal(view.todayPriority, null);
    assert.equal(view.todayPriorityError, '');
    offline = true;
    const fallback = await (await api()).json();
    assert.equal(fallback.usageUpdatedAt, 0);
    assert.ok(fallback.todayPriorityError);
    assert.equal(fallback.current.details[0].todayTokens, 99);
    assert.equal((await api({ account })).status, 502);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
});
