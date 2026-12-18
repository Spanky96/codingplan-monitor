'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const express = require('express');

test('batch private exclusions round-trip through the relay without changing GLM mappings or other groups', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-private-'));
    const app = express(), server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    Object.assign(process.env, {
        ACCOUNTS_FILE: path.join(dir, 'accounts.json'), USAGE_CACHE_FILE: path.join(dir, 'cache.json'),
        SCHEDULER_STATE_FILE: path.join(dir, 'scheduler.json'), ADMIN_PASSWORD: 'fixture',
        SUB2API_BASE_URL: base, SCHEDULER_SYNC_TOKEN: 'fixture-sync', RELAY_SNAPSHOT_TOKEN: '', SUB2API_ADMIN_API_KEY: ''
    });
    fs.writeFileSync(process.env.ACCOUNTS_FILE, JSON.stringify({ accounts: [
        { name: 'GLM1' }, { name: 'GLM10' }, { name: 'GLM11' }, { name: 'GLM12', platform: 'minimax' }
    ] }));
    const store = require('../src/scheduler/store');
    const policy = { accounts: { GLM1: 'flash', GLM10: 'original' }, flashLead: -7 };
    store.update(s => {
        s.config.accountTypes = { GLM11: 'paid' };
        s.glmModelPolicy = policy;
        s.glmFlashExclusions = {
            21: { subscription: 'GLM1', group_ids: [3, 7] },
            22: { subscription: 'GLM1', group_ids: [9] }
        };
    });
    require('../src/api/routes/scheduler')(app);
    require('../src/api/routes/weights')(app);
    const snapshot = {
        smart_scheduler_version: 2, glm_flash_version: 1, weight_sync_enabled: true,
        accounts: [
            { id: 21, name: 'GLM1-A', platform: 'anthropic', matched_key: 'GLM1' },
            { id: 22, name: 'GLM1-B', platform: 'zhipu' },
            { id: 23, name: 'GLM10-A', platform: 'anthropic' },
            { id: 24, name: 'GLM11-A', platform: 'zhipu' },
            { id: 25, name: 'GLM12-A', platform: 'anthropic' },
            { id: 26, name: 'GLM1-C', platform: 'openai' },
            { id: 27, name: 'GLM1-Other', platform: 'anthropic', matched_key: 'GLM1-Other' }
        ]
    };
    let offline = false, syncUnavailable = false;
    const feeds = [];
    app.get('/api/weight-snapshot', (req, res) => offline ? res.sendStatus(503) : res.json({ code: 0, data: snapshot }));
    app.get('/api/user-activity-snapshot', (req, res) => res.json({ code: 0, data: { users: [] } }));
    app.post('/api/smart-scheduling/sync', async (req, res) => {
        if (req.get('X-Scheduler-Token') !== 'fixture-sync') return res.sendStatus(401);
        if (syncUnavailable) return res.sendStatus(503);
        const feed = await (await fetch(base + '/api/weights?password=fixture&schedule=1')).json();
        feeds.push(feed);
        res.json({ code: 0, data: { controller_id: feed.controller_id, glm_flash_version: 1 } });
    });
    const route = '/glm-models/private-group';
    async function request(url = '', body, status = 200, password = 'fixture') {
        const response = await fetch(base + '/api/scheduler' + url, {
            method: body ? 'PUT' : 'GET', body: JSON.stringify(body),
            headers: { 'Content-Type': 'application/json', 'X-Auth-Password': password }
        });
        const result = await response.json();
        assert.equal(response.status, status, result.error);
        return result;
    }

    assert.deepEqual((await request()).glmPrivateGroup, { total: 3, excluded: 1 });
    const before = store.read();
    await request(route, { excluded: false }, 401, '');
    for (const body of [{}, { excluded: 'false' }, { excluded: 1 }]) await request(route, body, 400);
    // A cached snapshot must not authorize a write when the relay is offline.
    offline = true;
    await request(route, { excluded: false }, 400);
    offline = false;
    snapshot.weight_sync_enabled = false;
    await request(route, { excluded: false }, 400);
    assert.equal((await request()).glmPrivateGroup, null);
    snapshot.weight_sync_enabled = true;
    const channels = snapshot.accounts;
    snapshot.accounts = [];
    await request(route, { excluded: true }, 400);
    assert.deepEqual((await request()).glmPrivateGroup, { total: 0, excluded: 0 });
    snapshot.accounts = channels;
    assert.deepEqual(store.read(), before);
    assert.equal(feeds.length, 0);

    const enabled = await request(route, { excluded: true });
    assert.equal(enabled.lastPush.synced, true);
    assert.deepEqual(enabled.glmPrivateGroup, { total: 3, excluded: 3 });
    assert.deepEqual(feeds[0].glm_flash, { GLM1: true, GLM10: false });
    assert.deepEqual(feeds[0].glm_flash_exclusions, {
        21: { subscription: 'GLM1', group_ids: [3, 7] },
        22: { subscription: 'GLM1', group_ids: [3, 9] },
        23: { subscription: 'GLM10', group_ids: [3] }
    });
    assert.deepEqual(store.read().glmModelPolicy, policy);

    await request('/glm-models/channel', { subscription: 'GLM1', channel_id: 22, excluded_group_ids: [4, 9] });
    assert.deepEqual((await request()).glmPrivateGroup, { total: 3, excluded: 2 });
    const disabled = await request(route, { excluded: false });
    assert.equal(disabled.lastPush.synced, true);
    assert.deepEqual(disabled.glmPrivateGroup, { total: 3, excluded: 0 });
    assert.equal(feeds.length, 2);
    assert.deepEqual(feeds[1].glm_flash_exclusions, {
        21: { subscription: 'GLM1', group_ids: [7] },
        22: { subscription: 'GLM1', group_ids: [4, 9] }
    });
    assert.deepEqual(store.read().glmFlashExclusions, feeds[1].glm_flash_exclusions);
    assert.deepEqual(store.read().glmModelPolicy, policy);

    // A missing sync acknowledgment must not roll back a saved change or claim it was applied.
    syncUnavailable = true;
    const pending = await request(route, { excluded: true });
    assert.equal(pending.lastPush.synced, false);
    assert.deepEqual(pending.glmPrivateGroup, { total: 3, excluded: 3 });
    assert.deepEqual(store.read().glmFlashExclusions[22].group_ids, [3, 4, 9]);
    syncUnavailable = false;
    const retry = await request(route, { excluded: true });
    assert.equal(retry.lastPush.synced, true);
    assert.deepEqual(feeds[2].glm_flash_exclusions[22].group_ids, [3, 4, 9]);
});
