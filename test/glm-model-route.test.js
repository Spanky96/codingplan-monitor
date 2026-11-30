'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-model-route-'));
process.env.ACCOUNTS_FILE = path.join(dir, 'accounts.json');
process.env.USAGE_CACHE_FILE = path.join(dir, 'cache.json');
process.env.SCHEDULER_STATE_FILE = path.join(dir, 'scheduler.json');
process.env.ADMIN_PASSWORD = 'fixture-password';
process.env.SUB2API_BASE_URL = 'http://localhost';
process.env.SCHEDULER_SYNC_TOKEN = 'fixture-token';

const store = require('../src/scheduler/store'), service = require('../src/scheduler/service');
const express = require('express');

test('the console saves per-subscription mappings, legacy drafts and rejects broken ones', async t => {
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: [{ name: 'Plan' }, { name: 'Spare', platform: 'minimax' }] }));
    const app = express();
    require('../src/api/routes/scheduler')(app);
    const server = app.listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const request = async (route, method = 'GET', body) => {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + route, {
            method, headers: { 'X-Auth-Password': process.env.ADMIN_PASSWORD, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body)
        });
        const result = await response.json();
        assert.equal(response.status, 200, result.error);
        return result;
    };
    t.mock.method(service, 'telemetry', async () => ({ smart_scheduler_version: 2, weight_sync_enabled: true, glm_flash_version: 1 }));
    t.mock.method(service, 'push', async () => ({ synced: true, glm_flash_channels: 1 }));
    const saved = await request('scheduler/glm-models', 'PUT', { accounts: { Plan: 'flash', Spare: 'original' } });
    assert.deepEqual(saved.glmModelPolicy, { accounts: { Plan: 'flash' }, flashLead: 5 }); // Spare is not a GLM coding plan.
    assert.match(saved.events[0].message, /降级 Flash 1 · 原映射 0/);
    // The automatic trigger is adjustable; out-of-range values are rejected outright.
    const tuned = await request('scheduler/glm-models', 'PUT', { accounts: {}, flashLead: 12 });
    assert.deepEqual(tuned.glmModelPolicy, { accounts: { Plan: 'auto' }, flashLead: 12 });
    const early = await request('scheduler/glm-models', 'PUT', { accounts: {}, flashLead: -50 });
    assert.deepEqual(early.glmModelPolicy, { accounts: { Plan: 'auto' }, flashLead: -50 });
    // A console tab cached before the upgrade still submits the global shape.
    const legacy = await request('scheduler/glm-models', 'PUT', { mode: 'auto', flashAccounts: ['Plan', 'Spare'] });
    assert.deepEqual(legacy.glmModelPolicy, { accounts: { Plan: 'flash' }, flashLead: 5 });
    const original = await request('scheduler/glm-models', 'PUT', { accounts: { Plan: 'original' } });
    assert.deepEqual(original.glmModelPolicy, { accounts: { Plan: 'original' }, flashLead: 5 });
    for (const body of [{ accounts: { Plan: 'x' } }, { accounts: 'no' }, null, { accounts: {}, flashLead: 51 }, { accounts: {}, flashLead: 'abc' }]) {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/scheduler/glm-models', {
            method: 'PUT', headers: { 'X-Auth-Password': process.env.ADMIN_PASSWORD, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body)
        });
        assert.equal(response.status, 400);
    }
});
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
