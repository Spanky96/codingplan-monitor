'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { beijingMidnight } = require('../src/lib/util');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affinity-usage-'));
const stateFile = path.join(dir, 'affinity-state.json');
Object.assign(process.env, {
    ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
    SCHEDULER_STATE_FILE: path.join(dir, 'scheduler-state.json'),
    USAGE_CACHE_FILE: path.join(dir, 'usage.json'),
    SUB2API_BASE_URL: 'http://127.0.0.1:9876', RELAY_SNAPSHOT_TOKEN: 'test-token',
    SCHEDULER_SYNC_TOKEN: '', AFFINITY_COMPANY_IP_PREFIXES: ''
});
const accounts = [{ name: 'glm1' }, { name: 'glm12' }, { name: 'glm13' }, { name: 'glm12-paid', teamEdition: true }];
fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts }));
const ip = '10.0.0.1', legacy = '10.0.0.2';
const plan = {
    employeeUsage: true, bindings: { 'user:8': ['glm12'], 'user:27': ['glm1'], [legacy]: ['glm13'] },
    details: [
        { key: 'user:8', ip, account: 'glm12', todayTokens: 99 },
        { key: 'user:27', ip, account: 'glm1' },
        { ip: legacy, account: 'glm13', role: 'pinned' }
    ]
};
function save(current) {
    fs.writeFileSync(stateFile, JSON.stringify({ current, pins: { [legacy]: 'glm13' } }));
}
require('../src/scheduler/service').aggregate = () => ({ glm12: { channels: [{ id: 101 }] } });
require('../src/lib/http').httpGetJSON = async () => ({ code: 0, data: { employee_usage: true, ips: [{
    ip, users: [8, 27, 35].map(user_id => ({ user_id, tokens: 700, today_tokens: 15, requests: 2 }))
}] } });
const { liveOverview } = require('../src/api/affinity');
const row = (user_id, account_name, total_tokens, ip_address = ip) =>
    ({ user_id, account_name, account_id: 101, ip_address, total_tokens });
const day = beijingMidnight(Date.now());
const iso = ms => new Date(ms).toISOString();
const snapshot = {
    day_start: iso(day), day_end: iso(day + 86400000), generated_at: iso(Date.now()),
    external_tokens: { 8: 9, 600: 11 },
    user_rows: [
        row(8, 'glm1', 80), row(8, 'glm12', 27), row(8, 'glm12-备用', 10, '10.0.0.3'),
        row(8, 'glm12-paid', 50), row(8, 'other', 20, ''), row(27, 'glm12', 30),
        row(35, 'glm1', 1), row(83, 'glm12', 300, legacy), row(72, 'glm1', 200, legacy)
    ]
};
const requests = [];
let daily;
const original = global.fetch;
global.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    if (daily instanceof Error) throw daily;
    return { ok: true, json: async () => ({ code: 0, data: daily }) };
};
test.after(() => {
    global.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
});
test.beforeEach(() => {
    requests.length = 0;
    save(plan);
    daily = snapshot;
});

test('亲和看板按实际承接账号统计，员工跨 IP 合并，分母含其他平台和外部，未分配及原 IP 固定独立显示', async () => {
    const before = fs.readFileSync(stateFile, 'utf8');
    const view = await liveOverview();
    assert.deepEqual(view.todayUsage, {
        generatedAt: snapshot.generated_at, dayEnd: snapshot.day_end,
        accounts: { glm1: 281, glm12: 367, glm13: 0 },
        visitors: {
            'user:8': { total: 196, byAccount: { glm1: 80, glm12: 37 } },
            'user:27': { total: 30, byAccount: { glm12: 30 } },
            'user:35': { total: 1, byAccount: { glm1: 1 } },
            [legacy]: { total: 500, byAccount: { glm12: 300, glm1: 200 } }
        }
    });
    assert.equal(view.current.details[0].todayTokens, 15, '调度需求仍只计输入输出');
    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://127.0.0.1:9876/api/account-token-snapshot?by_user=1');
    assert.equal(requests[0].init.headers['X-Snapshot-Token'], 'test-token');
    assert.equal(requests[0].init.redirect, 'error');
    const moved = structuredClone(plan);
    moved.details[0].account = 'glm13';
    moved.bindings['user:8'] = ['glm13'];
    save(moved);
    assert.deepEqual((await liveOverview()).todayUsage, view.todayUsage, '重排不改写既有用量');
});

test('北京时间切日，零用量与上游旧版本、跨天或不完整的快照有明确区别', async () => {
    daily = { ...snapshot, external_tokens: {}, user_rows: [] };
    const { todayUsage } = await liveOverview();
    assert.deepEqual(todayUsage.visitors['user:8'], { total: 0, byAccount: {} });
    assert.equal(todayUsage.accounts.glm12, 0);
    for (const invalid of [new Error('offline'), { rows: [] }, { ...snapshot, day_end: iso(day) },
        { ...snapshot, generated_at: iso(day - 1) }, { ...snapshot, external_tokens: null },
        { ...snapshot, user_rows: [null] },
        { ...snapshot, user_rows: [row(8, 'glm12', -1)] }]) {
        daily = invalid;
        assert.equal((await liveOverview()).todayUsage, null);
    }
});
