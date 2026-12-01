'use strict';

const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

const LOOPBACK = '127.0.0.1';
const ADMIN = 'fixture-parity-admin';
const SCOPED_KEY = 'adm_sc_parity_fixture';
const TOKEN = 'fixture-parity-token +/&';
const LEGACY_TOKEN = 'fixture-parity-legacy-token';
const RAW = 'fixture-private-upstream-marker@example.invalid';
const SECRETS = [ADMIN, SCOPED_KEY, TOKEN, LEGACY_TOKEN, RAW];
const TIMEOUT = 15_000;
const ROUTE = '/api/relay/subscriptions';
const USAGE = `${ROUTE}/usage`;
const REFRESH = `${ROUTE}/refresh`;
const TELEMETRY = `${ROUTE}/telemetry`;
const ACCOUNTS = '/api/v1/admin/accounts';
const BATCH = `${ACCOUNTS}/usage/batch`;
const WEIGHT = '/api/weight-snapshot';
const TOKENS = '/api/account-token-snapshot';
const NOW = Date.UTC(2026, 10, 30, 12);
const DAY_START = '2026-11-29T16:00:00.000Z';
const DAY_END = '2026-11-30T16:00:00.000Z';
const NEXT_WEEK = new Date(NOW + 604_800_000).toISOString();

// Real routes, isolated environment/store, and a controllable clock for rate/cache boundaries.
const BOOTSTRAP = `
const app = require(${JSON.stringify(require.resolve('express'))})();
let now = ${NOW};
Date.now = () => now;
app.use((req, _res, next) => {
    if (req.headers['x-test-observe'] === '1') req.once('end', () => {
        setImmediate(() => process.send('request-received'));
    });
    next();
});
require(${JSON.stringify(require.resolve('../src/api/routes/relay-subscriptions'))})(app);
require(${JSON.stringify(require.resolve('../src/api/routes/features'))})(app);
const server = app.listen(0, '${LOOPBACK}', () => process.send(server.address().port));
process.on('message', next => {
    if (next === 'stop') return server.close(() => process.disconnect());
    now = next;
    process.send(now);
});
`;

function redacted(text) {
    for (const secret of SECRETS) {
        const queryEncoded = new URLSearchParams({ token: secret }).toString().slice('token='.length);
        assert.ok([secret, encodeURIComponent(secret), queryEncoded].every(value => !text.includes(value)), 'Unexpected synthetic secret');
    }
}

async function directory(t) {
    const dir = await mkdtemp(join(tmpdir(), 'glm-usage-relay-parity-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

async function appFor(t, dir, accountsUrl, { legacyUrl = accountsUrl, enabled = '1', token = TOKEN, key = SCOPED_KEY } = {}) {
    const child = spawn(process.execPath, ['-e', BOOTSTRAP], {
        cwd: dir,
        env: {
            NODE_ENV: 'test', NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE, DOTENV_CONFIG_QUIET: 'true',
            ADMIN_PASSWORD: ADMIN, PRIVACY_MODE: 'full', ACCOUNTS_FILE: join(dir, 'accounts.json'),
            SUB2API_BASE_URL: legacyUrl, SUB2API_ACCOUNTS_BASE_URL: accountsUrl, SUB2API_ADMIN_API_KEY: key,
            SUB2API_ACCOUNTS_TELEMETRY: enabled, SUB2API_ACCOUNTS_SNAPSHOT_TOKEN: token, RELAY_SNAPSHOT_TOKEN: LEGACY_TOKEN,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let logs = '';
    child.stdout.on('data', chunk => { logs += chunk; });
    child.stderr.on('data', chunk => { logs += chunk; });
    const exited = once(child, 'close');
    async function stop() {
        if (child.connected) child.send('stop');
        const [code] = await exited;
        redacted(logs);
        assert.equal(code, 0, logs);
    }
    t.after(stop);
    const message = () => once(child, 'message', { signal: AbortSignal.timeout(TIMEOUT) }).then(([value]) => value);
    const port = await Promise.race([
        message(), exited.then(([code]) => { throw new Error(`Test app exited with code ${code}: ${logs}`); }),
    ]);
    return {
        stop,
        async setTime(now) {
            const ack = message();
            child.send(now);
            assert.equal(await ack, now);
        },
        async requestReceived() {
            assert.equal(await message(), 'request-received');
        },
        async request(route, { method = 'GET', body, admin = true, ip = '127.0.0.2', observe = false } = {}) {
            const response = await fetch(`http://${LOOPBACK}:${port}${route}`, {
                method,
                headers: {
                    ...(admin ? { 'x-auth-password': ADMIN } : {}), 'x-forwarded-for': ip,
                    ...(observe ? { 'x-test-observe': '1' } : {}),
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                },
                body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT),
            });
            const text = await response.text();
            redacted(text);
            return { status: response.status, cache: response.headers.get('cache-control'), text };
        },
    };
}

function account(id, fields = {}) {
    return { id, name: 'Duplicate fixture', platform: 'openai', type: 'oauth', status: 'active', priority: 3,
        credentials: { access_token: RAW }, ...fields };
}

function quota(percent) {
    return { five_hour: { utilization: percent, resets_at: NEXT_WEEK }, seven_day: { utilization: 115, resets_at: NEXT_WEEK } };
}

function success(res, data) {
    return reply(res, 200, { code: 0, data });
}

function reply(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

async function relayFor(t, handler, prefix = '') {
    let calls = [];
    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url, `http://${LOOPBACK}`);
            const raw = await Array.fromAsync(req).then(chunks => Buffer.concat(chunks).toString());
            const call = { path: url.pathname, query: url.searchParams, method: req.method, headers: req.headers,
                body: raw ? JSON.parse(raw) : null };
            calls = [...calls, call];
            await handler(call, res);
        } catch (error) {
            reply(res, 500, { error: error.message });
        }
    });
    server.listen(0, LOOPBACK);
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await once(server, 'listening');
    return { url: `http://${LOOPBACK}:${server.address().port}${prefix}`, calls: () => calls };
}

function accountsHandler({ detail, batch = ids => Object.fromEntries(ids.map(id => [id, quota(0)])), snapshot, prefix = '' }) {
    return async (call, res) => {
        const { path, method, headers, body } = call;
        if (snapshot?.(call, res)) return;
        if (headers['x-api-key'] !== SCOPED_KEY) return reply(res, 401, { error: RAW });
        if (method === 'GET' && path.startsWith(`${prefix}${ACCOUNTS}/`)) {
            const row = detail(Number(path.slice(`${prefix}${ACCOUNTS}/`.length)));
            return row ? success(res, row) : reply(res, 404, { error: RAW });
        }
        if (method === 'POST' && path === `${prefix}${BATCH}`) {
            const usage = await batch(body.account_ids);
            return usage ? success(res, { usage, errors: {} }) : reply(res, 503, { error: RAW });
        }
        return reply(res, 405, { error: RAW });
    };
}

function json(response, status = 200) {
    assert.equal(response.status, status, response.text);
    assert.match(response.cache || '', /\bno-store\b/i);
    return JSON.parse(response.text);
}

async function add(app, id, isPublic = false) {
    const body = { id, isPublic };
    const response = await app.request(ROUTE, { method: 'POST', body });
    assert.deepEqual(json(response, 201), { success: true, alreadyImported: false });
}

function visibility(app, id, isPublic, options = {}) {
    return app.request(`${ROUTE}/${id}`, { method: 'PATCH', body: { isPublic }, ...options });
}

function refresh(app, key, options = {}) {
    return app.request(REFRESH, { method: 'POST', body: { key }, ...options });
}

function assertOpaque(item) {
    assert.equal(typeof item?.key, 'string');
    assert.ok(item.key.length > 0);
    for (const field of ['id', 'accountId', 'account_id', 'relay', 'credentials', 'notes']) {
        assert.equal(Object.hasOwn(item, field), false, field);
    }
}

test('visibility updates preserve opaque keys, are admin only, and never write upstream', { timeout: TIMEOUT }, async t => {
    const relay = await relayFor(t, accountsHandler({ detail: id => id === 801 ? account(id) : null }));
    const app = await appFor(t, await directory(t), relay.url);
    await add(app, 801);
    const [original] = json(await app.request(USAGE)).items;
    assertOpaque(original);
    const guest = { admin: false };
    assert.deepEqual(json(await app.request(USAGE, guest)), { items: [] });
    const beforePatch = relay.calls().length;
    json(await visibility(app, 801, true, guest), 401);
    json(await visibility(app, 801, 'true'), 400);
    json(await visibility(app, 801, undefined), 400);
    json(await visibility(app, '801junk', true), 400);
    json(await visibility(app, 802, true), 404);
    assert.deepEqual(json(await visibility(app, 801, true)), { success: true });
    const [publicItem] = json(await app.request(USAGE, guest)).items;
    assertOpaque(publicItem);
    assert.equal(publicItem.key, original.key);
    assert.equal(publicItem.privacyMasked, true);
    assert.notEqual(publicItem.name, original.name);
    assert.equal(Object.hasOwn(publicItem, 'isPublic'), false);
    const [managed] = json(await app.request(ROUTE)).items;
    assert.deepEqual(managed, { id: 801, name: original.name, platform: 'openai', type: 'oauth', isPublic: true });
    assert.deepEqual(json(await visibility(app, 801, false)), { success: true });
    assert.deepEqual(json(await app.request(USAGE, guest)), { items: [] });
    assert.equal(json(await app.request(USAGE)).items[0].key, original.key);
    assert.equal(relay.calls().length, beforePatch);
});

test('registered OpenAI plan badges are local, validated and admin-only', { timeout: TIMEOUT }, async t => {
    const relay = await relayFor(t, accountsHandler({ detail: id => account(id, id === 802 ? { platform: 'anthropic' } : {}) }));
    const workdir = await directory(t);
    const app = await appFor(t, workdir, relay.url);
    await add(app, 801, true);
    await add(app, 802);
    const [before] = json(await app.request(USAGE)).items;
    const patch = (id, body, admin = true) => app.request(`${ROUTE}/${id}`, { method: 'PATCH', body, admin });
    const beforePatch = relay.calls().length;
    json(await patch(801, { planType: 'prolite' }, false), 401);
    json(await patch(801, { planType: '<script>' }), 400);
    json(await patch(801, { planType: 'prolite', credentials: {} }), 400);
    json(await patch(802, { planType: 'prolite' }), 400);
    json(await patch(803, { planType: 'prolite' }), 404);
    assert.deepEqual(json(await patch(801, { planType: 'prolite' })), { success: true });
    const [result] = json(await app.request(USAGE)).items;
    assert.equal(result.key, before.key);
    assert.equal(result.isPublic, true);
    assert.equal(result.planLabel, 'Pro $100');
    assert.equal(json(await app.request(ROUTE)).items[0].planType, 'prolite');
    const [guest] = json(await app.request(USAGE, { admin: false })).items;
    assert.equal(guest.key, result.key);
    assert.equal(guest.planLabel, undefined);
    assert.equal(guest.planType, undefined);
    assert.equal(relay.calls().length, beforePatch);
    assert.deepEqual(json(await patch(801, { planType: null, isPublic: false })), { success: true });
    assert.equal(json(await app.request(USAGE)).items[0].planLabel, undefined);
    assert.deepEqual(json(await app.request(USAGE, { admin: false })).items, []);
});

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { resolve, promise };
}

function pausedSecondBatch() {
    const release = deferred();
    const started = deferred();
    let reads = 0;
    const batch = async ids => {
        const percent = ++reads * 10;
        if (reads === 2) {
            started.resolve();
            await release.promise;
        }
        return Object.fromEntries(ids.map(id => [id, quota(percent)]));
    };
    return { batch, release: release.resolve, waitForStart: response => Promise.race([
        started.promise,
        response.then(({ status, text }) => assert.fail(`Refresh ended before reaching the relay (${status}): ${text}`)),
    ]) };
}

function usedPercent(item) {
    return item.windows.find(window => window.key === 'five_hour').usedPercent;
}

async function warmUsage(app, ids) {
    for (const [index, id] of ids.entries()) await add(app, id, index === 0);
    const { items } = json(await app.request(USAGE));
    for (const item of items) assertOpaque(item);
    return items;
}

function onlyUsageReads(relay) {
    const calls = relay.calls().filter(call => call.method !== 'GET');
    for (const { path, method, body } of calls) {
        assert.equal(path, BATCH);
        assert.equal(method, 'POST');
        assert.ok(body.force === undefined || body.force === false, 'a local refresh must not initiate an active probe upstream');
        assert.ok(Object.keys(body).every(key => key === 'account_ids' || key === 'force'));
    }
    return calls.map(({ body }) => body.account_ids);
}

test('manual refresh bypasses a warm ticker read, coalesces, and is throttled independently per key', { timeout: TIMEOUT }, async t => {
    const paused = pausedSecondBatch();
    const relay = await relayFor(t, accountsHandler({ detail: id => account(id), batch: paused.batch }));
    const app = await appFor(t, await directory(t), relay.url);
    const [first, second] = await warmUsage(app, [801, 802]);
    assert.notEqual(first.key, second.key);
    assert.equal(usedPercent(first), 10);
    json(await refresh(app, first.key, { admin: false }), 401);
    for (const bad of [801, [], null, undefined]) json(await refresh(app, bad), 400);
    json(await refresh(app, 'relay-00000000-0000-0000-0000-000000000000'), 404);
    assert.deepEqual(onlyUsageReads(relay), [[801, 802]]);

    const latest = refresh(app, first.key);
    await paused.waitForStart(latest);
    const received = app.requestReceived();
    const concurrent = refresh(app, first.key, { observe: true });
    try { await received; } finally { paused.release(); }
    const responses = (await Promise.all([latest, concurrent])).map(response => json(response));
    const [{ item }] = responses;
    assertOpaque(item);
    assert.equal(item.key, first.key);
    assert.equal(usedPercent(item), 20);
    assert.ok(responses.every(response => response.item.key === item.key && usedPercent(response.item) === 20));
    assert.equal(usedPercent(json(await refresh(app, second.key)).item), 30);
    await app.setTime(NOW + 9_999);
    assert.deepEqual(json(await refresh(app, first.key)), { item });
    await app.setTime(NOW + 10_000);
    assert.equal(usedPercent(json(await refresh(app, first.key)).item), 40);
    assert.deepEqual(onlyUsageReads(relay), [[801, 802], [801], [802], [801]]);
});

test('failed manual reads are held for the same minimum interval and recover without probing upstream', { timeout: TIMEOUT }, async t => {
    let reads = 0;
    const batch = ids => ++reads === 2 ? null : Object.fromEntries(ids.map(id => [id, quota(reads * 10)]));
    const relay = await relayFor(t, accountsHandler({ detail: id => account(id), batch }));
    const app = await appFor(t, await directory(t), relay.url);
    const [first] = await warmUsage(app, [801]);
    const failed = json(await refresh(app, first.key));
    assert.equal(failed.item.key, first.key);
    assert.equal(failed.item.state, 'stale');
    assert.equal(usedPercent(failed.item), 10);
    await app.setTime(NOW + 9_999);
    assert.deepEqual(json(await refresh(app, first.key)), failed);
    assert.deepEqual(onlyUsageReads(relay), [[801], [801]]);
    await app.setTime(NOW + 10_000);
    assert.equal(usedPercent(json(await refresh(app, first.key)).item), 30);
    assert.deepEqual(onlyUsageReads(relay), [[801], [801], [801]]);
});

test('unlinking during manual refresh cannot revive the old dashboard key', { timeout: TIMEOUT }, async t => {
    const paused = pausedSecondBatch();
    const relay = await relayFor(t, accountsHandler({ detail: id => account(id), batch: paused.batch }));
    const app = await appFor(t, await directory(t), relay.url);
    const [first] = await warmUsage(app, [801]);
    const pending = refresh(app, first.key);
    await paused.waitForStart(pending);
    try {
        assert.deepEqual(json(await app.request(`${ROUTE}/801`, { method: 'DELETE' })), { success: true });
    } finally {
        paused.release();
    }
    json(await pending, 404);
    assert.deepEqual(json(await app.request(USAGE)), { items: [] });
    const [replacement] = await warmUsage(app, [801]);
    assert.notEqual(replacement.key, first.key);
    assert.equal(usedPercent(replacement), 30);
    assert.deepEqual(onlyUsageReads(relay), [[801], [801], [801]]);
});

function weight(id, fields = {}) {
    return {
        id, name: 'Duplicate fixture', platform: 'openai', status: 'active', schedulable: true,
        effective_schedulable: true, current_concurrency: 0, concurrency: 5, weight: 1.25,
        matched_key: RAW, ...fields,
    };
}

function tokenRow(accountId, model = 'fixture-model', total = 12) {
    return { account_id: accountId, account_name: 'Duplicate fixture', model, total_tokens: total, ignored: RAW };
}

function snapshots({ weights = () => [], tokens = () => [], prefix = '' }) {
    return ({ path }, res) => {
        if (path === prefix + WEIGHT) return success(res, { generated_at: new Date(NOW).toISOString(), accounts: weights() }) || true;
        if (path === prefix + TOKENS) return success(res, { day_start: DAY_START, day_end: DAY_END, rows: tokens() }) || true;
        return false;
    };
}

function assertTelemetryCalls(calls, { prefix = '', token = TOKEN, ids, snapshots = 1 } = {}) {
    const snapshotCalls = calls.filter(({ path }) => path === prefix + WEIGHT || path === prefix + TOKENS);
    const detailCalls = calls.filter(call => !snapshotCalls.includes(call));
    assert.deepEqual(detailCalls.map(({ path }) => path).toSorted(), ids.map(id => `${prefix}${ACCOUNTS}/${id}`).toSorted());
    assert.equal(snapshotCalls.filter(({ path }) => path === prefix + WEIGHT).length, snapshots);
    assert.equal(snapshotCalls.filter(({ path }) => path === prefix + TOKENS).length, token ? snapshots : 0);
    for (const call of calls) {
        assert.equal(call.method, 'GET');
        assert.equal(call.body, null);
        const isSnapshot = snapshotCalls.includes(call);
        assert.equal(call.headers['x-api-key'], isSnapshot ? undefined : SCOPED_KEY);
        for (const header of ['authorization', 'cookie', 'x-auth-password']) assert.equal(call.headers[header], undefined);
        assert.deepEqual([...call.query], call.path === prefix + TOKENS ? [['token', token]] : []);
    }
}

function telemetryByKey(response) {
    const data = json(response);
    assert.deepEqual(Object.keys(data), ['items']);
    for (const item of data.items) {
        assertOpaque(item);
        assert.ok(Object.keys(item).every(key => ['key', 'capacity', 'weight', 'priority', 'tokens'].includes(key)));
    }
    assert.equal(new Set(data.items.map(({ key }) => key)).size, data.items.length);
    return new Map(data.items.map(item => [item.key, item]));
}

test('telemetry is opt-in and requires configured scoped account access', { timeout: TIMEOUT }, async t => {
    const relay = await relayFor(t, (_call, res) => reply(res, 405, { error: RAW }));
    const dir = await directory(t);
    for (const options of [{ enabled: '' }, { enabled: '0' }, { key: '' }]) {
        const app = await appFor(t, dir, relay.url, options);
        const features = json(await app.request('/api/features', { admin: false }));
        assert.equal(features.relaySubscriptionTelemetryEnabled, false);
        assert.ok([404, 503].includes((await app.request(TELEMETRY)).status));
        await app.stop();
    }
    assert.deepEqual(relay.calls(), []);
});

test('telemetry joins exact scoped IDs from the accounts base and projects only safe dashboard fields', { timeout: TIMEOUT }, async t => {
    const prefix = '/dedicated-accounts';
    const legacy = await relayFor(t, accountsHandler({ detail: id => account(id), snapshot: snapshots({
        weights: () => [weight(801, { weight: 99 })], tokens: () => [tokenRow(801, 'wrong-relay', 99)],
    }) }));
    const known = weight(801, { concurrency_available: true, priority: 99 });
    const unknown = weight(802, { weight: 0, effective_schedulable: false });
    const relay = await relayFor(t, accountsHandler({ prefix, detail: id => account(id, { priority: id === 801 ? 7 : 2 }), snapshot: snapshots({
        prefix, weights: () => [weight(899), unknown, known],
        tokens: () => [tokenRow(899, 'unselected'), tokenRow(802, 'idle-model', 0), tokenRow(801), tokenRow(801, 'other-model', 8)],
    }) }), prefix);
    const app = await appFor(t, await directory(t), relay.url, { legacyUrl: legacy.url });
    assert.equal(json(await app.request('/api/features', { admin: false })).relaySubscriptionTelemetryEnabled, true);
    const [first, second] = await warmUsage(app, [801, 802]);
    assert.equal(first.name, second.name);
    const before = relay.calls().length;
    json(await app.request(TELEMETRY, { admin: false }), 401);
    assert.equal(relay.calls().length, before);
    const byKey = telemetryByKey(await app.request(TELEMETRY));
    assert.deepEqual([...byKey.keys()].toSorted(), [first.key, second.key].toSorted());
    assert.deepEqual(byKey.get(first.key), {
        key: first.key, capacity: { current: 0, total: 5, enabled: true }, weight: 1.25, priority: 7,
        tokens: { total: 20, models: [{ model: 'fixture-model', total: 12 }, { model: 'other-model', total: 8 }], dayEnd: DAY_END },
    });
    assert.deepEqual(byKey.get(second.key), {
        key: second.key, capacity: { current: null, total: 5, enabled: false }, weight: 0, priority: 2,
        tokens: { total: 0, models: [{ model: 'idle-model', total: 0 }], dayEnd: DAY_END },
    });
    assertTelemetryCalls(relay.calls().slice(before), { prefix, ids: [801, 802] });
    assert.deepEqual(legacy.calls(), []);
    const warm = relay.calls().length;
    const guest = { admin: false, ip: '127.0.0.3' };
    json(await app.request(TELEMETRY, guest), 401);
    const [visible] = json(await app.request(USAGE, guest)).items;
    assert.equal(visible.key, first.key);
    assert.equal(visible.privacyMasked, true);
    for (const field of ['capacity', 'weight', 'priority', 'tokens', 'id']) assert.equal(Object.hasOwn(visible, field), false);
    assert.equal(relay.calls().length, warm);
});

test('telemetry revalidates scope and identity before projecting cached snapshot rows', { timeout: TIMEOUT }, async t => {
    let changed = false;
    const ids = [801, 802, 803, 804];
    const detail = id => {
        if (changed && id === 802) return null;
        if (changed && id === 803) return account(id, { platform: 'anthropic' });
        if (changed && id === 804) return account(805);
        return account(id);
    };
    const relay = await relayFor(t, accountsHandler({ detail, snapshot: snapshots({
        weights: () => ids.map(id => weight(id, { current_concurrency: 2 })),
        tokens: () => ids.map(id => tokenRow(id)),
    }) }));
    const app = await appFor(t, await directory(t), relay.url);
    const items = await warmUsage(app, ids);
    let before = relay.calls().length;
    const initial = telemetryByKey(await app.request(TELEMETRY));
    assert.deepEqual([...initial.keys()].toSorted(), items.map(({ key }) => key).toSorted());
    assertTelemetryCalls(relay.calls().slice(before), { ids });
    before = relay.calls().length;
    changed = true;
    await app.setTime(NOW + 1);
    const latest = telemetryByKey(await app.request(TELEMETRY));
    assert.deepEqual(latest, new Map([[items[0].key, initial.get(items[0].key)]]));
    assertTelemetryCalls(relay.calls().slice(before), { ids, snapshots: 0 });
});

test('same-name mismatched snapshot rows and closed days cannot supply missing telemetry', { timeout: TIMEOUT }, async t => {
    const relay = await relayFor(t, accountsHandler({ detail: id => account(id), snapshot: snapshots({
        weights: () => [weight(801, { platform: 'anthropic', weight: 99 }), weight(802, { current_concurrency: 1 }), weight(803)],
        tokens: () => [tokenRow(801, 'other-platform'), tokenRow(802), tokenRow('803', 'string-id'), tokenRow(899, 'wrong-id')],
    }) }));
    const app = await appFor(t, await directory(t), relay.url);
    const [noMatch, hasTokens, noDailyRows] = await warmUsage(app, [801, 802, 803]);
    await app.setTime(Date.parse(DAY_END) - 1);
    const initial = telemetryByKey(await app.request(TELEMETRY));
    for (const field of ['capacity', 'weight', 'tokens']) assert.equal(initial.get(noMatch.key)?.[field], undefined, field);
    assert.equal(initial.get(hasTokens.key).tokens.total, 12);
    assert.equal(initial.get(noDailyRows.key)?.tokens, undefined, 'an exact numeric token ID is required');
    await app.setTime(Date.parse(DAY_END));
    const expired = telemetryByKey(await app.request(TELEMETRY));
    assert.equal(expired.get(hasTokens.key)?.tokens, undefined);
    assert.deepEqual(expired.get(hasTokens.key)?.capacity, { current: 1, total: 5, enabled: true });
    const paths = relay.calls().map(({ path }) => path);
    assert.equal(paths.filter(path => path === WEIGHT).length, 1, 'capacity stays cached over the token day boundary');
    assert.equal(paths.filter(path => path === TOKENS).length, 2, 'the token cache expires at the day boundary');
});

test('an unconfigured dedicated token skips token reads without falling back to legacy credentials', { timeout: TIMEOUT }, async t => {
    const relay = await relayFor(t, accountsHandler({ detail: id => account(id), snapshot: snapshots({
        weights: () => [weight(801, { current_concurrency: 1 })], tokens: () => [tokenRow(801)],
    }) }));
    const app = await appFor(t, await directory(t), relay.url, { token: '' });
    const [first] = await warmUsage(app, [801]);
    const before = relay.calls().length;
    assert.deepEqual(telemetryByKey(await app.request(TELEMETRY)).get(first.key), {
        key: first.key, capacity: { current: 1, total: 5, enabled: true }, weight: 1.25, priority: 3,
    });
    assertTelemetryCalls(relay.calls().slice(before), { ids: [801], token: '' });
});

test('the dedicated token snapshot does not follow redirects to a different path or relay', { timeout: TIMEOUT }, async t => {
    const target = await relayFor(t, (_call, res) => reply(res, 410, { error: RAW }));
    const dir = await directory(t);
    for (const redirect of [`${target.url}${TOKENS}`, `${TOKENS}/different`]) {
        const relay = await relayFor(t, accountsHandler({ detail: id => account(id), snapshot: (call, res) => {
            if (call.path !== TOKENS) return snapshots({ weights: () => [weight(801)] })(call, res);
            res.writeHead(302, { location: redirect + '?token=' + encodeURIComponent(TOKEN) });
            res.end();
            return true;
        } }));
        const app = await appFor(t, dir, relay.url);
        const [first] = await warmUsage(app, [801]);
        const before = relay.calls().length;
        const item = telemetryByKey(await app.request(TELEMETRY)).get(first.key);
        assert.equal(item?.tokens, undefined);
        assert.equal(item?.weight, 1.25);
        assertTelemetryCalls(relay.calls().slice(before), { ids: [801] });
        await app.stop();
    }
    assert.deepEqual(target.calls(), []);
});

test('switching the accounts base cannot use old opaque keys or attribute a colliding account ID', { timeout: TIMEOUT }, async t => {
    const dir = await directory(t);
    const detail = id => account(id);
    const originalRelay = await relayFor(t, accountsHandler({ detail }));
    const nextRelay = await relayFor(t, accountsHandler({ detail, snapshot: snapshots({ weights: () => [weight(801)] }) }));
    const original = await appFor(t, dir, originalRelay.url);
    const [first] = await warmUsage(original, [801]);
    const originalCallCount = originalRelay.calls().length;
    await original.stop();

    const current = await appFor(t, dir, nextRelay.url, { legacyUrl: originalRelay.url });
    assert.deepEqual(json(await current.request(TELEMETRY)), { items: [] });
    json(await refresh(current, first.key), 404);
    json(await visibility(current, 801, true), 404);
    assert.deepEqual(nextRelay.calls(), []);
    const [second] = await warmUsage(current, [801]);
    const byKey = telemetryByKey(await current.request(TELEMETRY));
    assert.notEqual(second.key, first.key);
    assert.deepEqual([...byKey.keys()], [second.key]);
    assert.equal(originalRelay.calls().length, originalCallCount);
});
