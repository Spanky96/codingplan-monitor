'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const LOOPBACK = '127.0.0.1';
const ADMIN_PASSWORD = 'fixture-dashboard-password';
const SCOPED_KEY = 'adm_sc_test';
const SNAPSHOT_TOKEN = 'fixture-legacy-snapshot-token';
const ACCESS_TOKEN = 'fixture-provider-access-token';
const ACCOUNT_EMAIL = 'fixture-upstream-identity@example.invalid';
const RAW_FAILURE = `upstream diagnostics: ${SCOPED_KEY} ${ACCESS_TOKEN} ${ACCOUNT_EMAIL}`;
const UPSTREAM_ACCOUNTS = '/api/v1/admin/accounts';
const DIRECTORY = '/api/relay/accounts';
const SUBSCRIPTIONS = '/api/relay/subscriptions';
const USAGE = `${SUBSCRIPTIONS}/usage`;
const FORCE_USAGE = `${USAGE}?force=1`;
const FEATURES = '/api/features';
const FETCHED_AT = '2026-01-01T00:00:00Z';
const RESETS_AT = '2030-01-01T05:00:00Z';
const TIMEOUT_MS = 15_000;
const LOCAL_ACCOUNTS = JSON.stringify({ accounts: [{ name: 'OpenAI fixture', platform: 'sub2api' }] });

// Launch only the real HTTP routes, without production workers or a developer .env.
const BOOTSTRAP = `
const express = require(${JSON.stringify(require.resolve('express'))});
const app = express();
require(${JSON.stringify(require.resolve('../src/api'))})(app);
const server = app.listen(0, ${JSON.stringify(LOOPBACK)}, () => process.send(server.address().port));
process.on('message', () => server.close(() => process.disconnect()));
`;

async function startApp(t, dir, baseUrl, { key = SCOPED_KEY, privacy = 'off', accountsUrl = '', nodeEnv = 'test', userUsageIds = '' } = {}) {
    const child = spawn(process.execPath, ['-e', BOOTSTRAP], {
        cwd: dir,
        env: {
            NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
            NODE_ENV: nodeEnv,
            DOTENV_CONFIG_QUIET: 'true',
            ADMIN_PASSWORD,
            SUB2API_BASE_URL: baseUrl,
            SUB2API_ACCOUNTS_BASE_URL: accountsUrl,
            SUB2API_ADMIN_API_KEY: key,
            RELAY_SNAPSHOT_TOKEN: SNAPSHOT_TOKEN,
            SUB2API_USER_USAGE_IDS: userUsageIds,
            PRIVACY_MODE: privacy,
            ACCOUNTS_FILE: join(dir, 'accounts.json'),
            USAGE_CACHE_FILE: join(dir, 'usage-cache.json'),
            SCHEDULER_STATE_FILE: join(dir, 'scheduler.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let logs = '';
    child.stdout.on('data', (chunk) => { logs += chunk; });
    child.stderr.on('data', (chunk) => { logs += chunk; });
    const exited = once(child, 'close');
    async function stop() {
        if (child.connected) child.send('close');
        const [code] = await exited;
        assertRedacted(logs);
        assert.equal(code, 0, logs);
    }
    t.after(async () => { if (child.connected) await stop(); });
    const port = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(TIMEOUT_MS) }).then(([value]) => value),
        exited.then(([code]) => { throw new Error(`Test server exited with code ${code}: ${logs}`); }),
    ]);
    return {
        stop,
        request: async (route, { admin = true, password = admin ? ADMIN_PASSWORD : '', method = 'GET', body, ip } = {}) => {
            const response = await fetch(`http://${LOOPBACK}:${port}${route}`, {
                method,
                headers: {
                    ...(password ? { 'x-auth-password': password } : {}),
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                    ...(ip ? { 'x-forwarded-for': ip } : {}),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            const text = await response.text();
            assertRedacted(text);
            return { status: response.status, cache: response.headers.get('cache-control'), text };
        },
    };
}

async function fixtureDir(t) {
    const dir = await mkdtemp(join(tmpdir(), 'glm-usage-relay-accounts-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'accounts.json'), LOCAL_ACCOUNTS);
    return dir;
}

function account(id, name = `OpenAI fixture ${id}`, platform = 'openai') {
    return {
        id, name, platform, type: 'oauth', status: 'active',
        credentials: { access_token: ACCESS_TOKEN, email: ACCOUNT_EMAIL },
        extra: { email: ACCOUNT_EMAIL },
        notes: RAW_FAILURE,
    };
}

function send(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

function envelope(res, data) {
    send(res, 200, { code: 0, message: 'success', data });
}

function directoryPage(url, accounts) {
    const page = Number(url.searchParams.get('page') || 1);
    const pageSize = Number(url.searchParams.get('page_size') || 20);
    const search = url.searchParams.get('search') || '';
    const matches = accounts.filter(({ name }) => name.includes(search));
    const items = matches.slice((page - 1) * pageSize, page * pageSize);
    return { items, page, page_size: pageSize, total: matches.length, pages: Math.max(1, Math.ceil(matches.length / pageSize)) };
}

async function fakeRelay(t, accounts = [], { batch = () => ({ usage: {}, errors: {} }), redirect, allowUsage = () => true, userSnapshot, updateFast } = {}) {
    let calls = [];
    const server = createServer(async (req, res) => {
        try {
            const url = new URL(req.url, `http://${LOOPBACK}`);
            let rawBody = '';
            for await (const chunk of req) rawBody += chunk;
            const body = rawBody ? JSON.parse(rawBody) : null;
            calls = [...calls, { path: url.pathname, query: url.searchParams, method: req.method, headers: req.headers, body }];
            if (url.pathname === '/api/account-user-usage-snapshot' && userSnapshot) {
                if (req.method !== 'POST' || req.headers['x-snapshot-token'] !== SNAPSHOT_TOKEN ||
                    url.search || req.headers['x-api-key']) return send(res, 403, { code: 403 });
                return envelope(res, await userSnapshot(body));
            }
            if (req.headers['x-api-key'] !== SCOPED_KEY) return send(res, 401, { code: 401, message: RAW_FAILURE });
            if (req.method === 'GET' && url.pathname === UPSTREAM_ACCOUNTS) {
                if (!redirect) return envelope(res, directoryPage(url, accounts));
                res.writeHead(302, { location: redirect });
                return res.end();
            }
            if (req.method === 'PUT' && updateFast) {
                const match = accounts.find(({ id }) => url.pathname === `${UPSTREAM_ACCOUNTS}/${id}`);
                return updateFast(match, body, res);
            }
            if (req.method === 'GET' && url.pathname.startsWith(`${UPSTREAM_ACCOUNTS}/`)) {
                const match = accounts.find(({ id }) => url.pathname === `${UPSTREAM_ACCOUNTS}/${id}`);
                return match ? envelope(res, match) : send(res, 404, { code: 404, message: RAW_FAILURE });
            }
            if (req.method === 'POST' && url.pathname === `${UPSTREAM_ACCOUNTS}/usage/batch`) {
                if (!Array.isArray(body?.account_ids) || body.account_ids.length < 1 || body.account_ids.length > 100) {
                    return send(res, 400, { code: 400, message: RAW_FAILURE });
                }
                if (!body.account_ids.every(allowUsage)) return send(res, 404, { code: 404, message: RAW_FAILURE });
                const result = await batch(body);
                return result ? envelope(res, result) : send(res, 503, { code: 503, message: RAW_FAILURE });
            }
            return send(res, 405, { code: 405, message: 'Unexpected request' });
        } catch {
            return send(res, 500, { code: 500, message: 'Test fixture request failed' });
        }
    });
    server.listen(0, LOOPBACK);
    t.after(async () => {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    await once(server, 'listening');
    return {
        baseUrl: `http://${LOOPBACK}:${server.address().port}`,
        calls: () => calls,
        batches: () => calls.filter(({ method, path }) => method === 'POST' && path === `${UPSTREAM_ACCOUNTS}/usage/batch`),
    };
}

function assertRedacted(value) {
    for (const secret of [SCOPED_KEY, SNAPSHOT_TOKEN, ACCESS_TOKEN, ACCOUNT_EMAIL, ADMIN_PASSWORD]) {
        assert.equal(value.includes(secret), false, `Unexpected exposure of synthetic marker: ${secret}`);
    }
}

function assertNoStore(response) {
    assert.match(response.cache || '', /\bno-store\b/i);
}

function json(response, status = 200) {
    assert.equal(response.status, status, response.text);
    assertNoStore(response);
    return JSON.parse(response.text);
}

async function select(app, id, isPublic) {
    const response = await app.request(SUBSCRIPTIONS, { method: 'POST', body: { id, isPublic } });
    assert.deepEqual(json(response, 201), { success: true, alreadyImported: false });
}

function validUsage(usedPercent = 29) {
    return {
        source: 'passive', updated_at: FETCHED_AT,
        five_hour: { utilization: 0, resets_at: RESETS_AT, ignored: RAW_FAILURE },
        seven_day: { utilization: usedPercent, resets_at: RESETS_AT },
        unknown_window: { utilization: 88, resets_at: RESETS_AT },
        subscription_tier_raw: ACCOUNT_EMAIL,
    };
}

function successfulBatch({ account_ids: ids }) {
    return { usage: Object.fromEntries(ids.map((id) => [id, validUsage()])), errors: {} };
}

function assertScopedCalls(relay) {
    assert.ok(relay.calls().length > 0);
    for (const { query, method, path, headers } of relay.calls()) {
        assert.equal(headers['x-api-key'], SCOPED_KEY);
        assert.equal(headers.authorization, undefined);
        assert.equal(headers['x-auth-password'], undefined);
        assert.equal(headers.cookie, undefined);
        assert.equal(query.toString().includes(SCOPED_KEY), false);
        assert.equal(query.toString().includes(SNAPSHOT_TOKEN), false);
        assert.ok(method === 'GET' && path.startsWith(UPSTREAM_ACCOUNTS) || method === 'POST' && path === `${UPSTREAM_ACCOUNTS}/usage/batch`);
    }
}

const protectedRequests = [
    [DIRECTORY, 'GET'], [SUBSCRIPTIONS, 'GET'],
    [`${SUBSCRIPTIONS}?fast=1`, 'GET'], [`${SUBSCRIPTIONS}/1/fast`, 'PUT', { enabled: true }],
    [SUBSCRIPTIONS, 'POST', { id: 1 }], [`${SUBSCRIPTIONS}/1`, 'DELETE'],
];

test('missing or invalid scoped key or missing relay URL disables the feature without upstream calls', { timeout: TIMEOUT_MS }, async (t) => {
    const relay = await fakeRelay(t);
    const dir = await fixtureDir(t);
    for (const [url, key] of [[relay.baseUrl, ''], [relay.baseUrl, SNAPSHOT_TOKEN], ['', SCOPED_KEY],
        [relay.baseUrl + '?', SCOPED_KEY], [relay.baseUrl + '#', SCOPED_KEY]]) {
        const app = await startApp(t, dir, url, { key });
        assert.equal(json(await app.request(FEATURES)).relaySubscriptionUsageEnabled, false);
        for (const [route, method, body] of protectedRequests) {
            const response = await app.request(route, { method, body });
            if (url) assert.equal(typeof json(response, 503).error, 'string');
            else assert.equal(response.status, 404, `${method} ${route}`);
        }
        assert.equal((await app.request(USAGE)).status, 404);
        await app.stop();
    }
    assert.deepEqual(relay.calls(), []);
});

test('non-loopback HTTP never enables credentialed relay requests', { timeout: TIMEOUT_MS }, async (t) => {
    const dir = await fixtureDir(t);
    for (const options of [{}, { accountsUrl: 'http://192.0.2.11' },
        { accountsUrl: 'http://127.0.0.1', nodeEnv: 'production' }]) {
        const app = await startApp(t, dir, 'http://192.0.2.10', options);
        const features = json(await app.request(FEATURES));
        assert.equal(features.relayEnabled, true);
        assert.equal(features.relaySubscriptionUsageEnabled, false);
        json(await app.request(DIRECTORY), 503);
        await app.stop();
    }
});

test('an HTTPS accounts override enables imports without changing the legacy snapshot address', { timeout: TIMEOUT_MS }, async (t) => {
    const app = await startApp(t, await fixtureDir(t), 'http://192.0.2.10', { accountsUrl: 'https://relay.example.invalid' });
    const features = json(await app.request(FEATURES));
    assert.equal(features.relayEnabled, true);
    assert.equal(features.relaySubscriptionUsageEnabled, true);
});

test('only administrators can list or change subscriptions; invalid and out-of-scope IDs cannot be imported', { timeout: TIMEOUT_MS }, async (t) => {
    const relay = await fakeRelay(t, [account(1)]);
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    const features = json(await app.request(FEATURES));
    assert.equal(features.relaySubscriptionUsageEnabled, true);
    assert.deepEqual(json(await app.request(FEATURES, { admin: false })), features);
    for (const [index, [route, method, body]] of protectedRequests.entries()) {
        const denied = await app.request(route, { method, body, admin: false, ip: `127.0.0.${index + 2}` });
        assert.equal(denied.status, 401, `${method} ${route}`);
        assertNoStore(denied);
    }
    assert.deepEqual(json(await app.request(`${USAGE}?id=1`, { admin: false })), { items: [] });
    json(await app.request(USAGE, { password: 'incorrect-fixture-password' }), 401);
    for (const id of [null, 0, -1, 1.5, '1', 'invalid', Number.MAX_SAFE_INTEGER + 1]) {
        json(await app.request(SUBSCRIPTIONS, { method: 'POST', body: { id } }), 400);
    }
    json(await app.request(SUBSCRIPTIONS, { method: 'POST', body: { id: 1, isPublic: 'true' } }), 400);
    json(await app.request(`${SUBSCRIPTIONS}/1x`, { method: 'DELETE' }), 400);
    json(await app.request(`${SUBSCRIPTIONS}/1`, { method: 'DELETE' }), 404);
    for (const query of ['page=0', 'page=1.5', 'page=1&page=2', 'search=a&search=b']) {
        json(await app.request(`${DIRECTORY}?${query}`), 400);
    }
    assert.deepEqual(relay.calls(), []);
    json(await app.request(SUBSCRIPTIONS, { method: 'POST', body: { id: 2 } }), 404);
    assert.deepEqual(json(await app.request(SUBSCRIPTIONS)), { items: [] });
    assertScopedCalls(relay);
});

test('directory forwards pagination and search; import deduplicates, persists, and is isolated per relay', { timeout: TIMEOUT_MS }, async (t) => {
    const accounts = Array.from({ length: 110 }, (_, i) => account(731000 + i, `Plan + ${i}`));
    const relay = await fakeRelay(t, [...accounts, account(1, 'Other')], { batch: successfulBatch });
    const dir = await fixtureDir(t);
    const app = await startApp(t, dir, relay.baseUrl);
    const route = `${DIRECTORY}?page=2&search=${encodeURIComponent('Plan +')}`;
    const page = json(await app.request(route));
    const { query } = relay.calls()[0];
    assert.equal(query.get('page'), '2');
    assert.equal(query.get('search'), 'Plan +');
    const { items, page: currentPage, pages, total } = directoryPage(new URL(`${relay.baseUrl}?${query}`), accounts);
    assert.deepEqual(page, { items: items.map(({ id, name, platform, type, status }) => ({ id, name, platform, type, status, imported: false })), page: currentPage, pages, total });
    const { id, name, platform, type } = page.items[0];
    await assertDeduplicatedImport(app, { id, name, platform, type });
    assert.equal(json(await app.request(route)).items[0].imported, true);
    const [first] = json(await app.request(USAGE)).items;
    assert.equal(first.source, 'relay');
    assert.equal(typeof first.key, 'string');
    assert.ok(first.key && !first.key.includes(String(id)));
    assert.equal(first.id, undefined);
    assert.equal(first.state, 'ok');
    await app.stop();
    await assertPersistedAndIsolated(t, dir, relay, { id, name, platform, type }, first.key);
    assert.equal(await readFile(join(dir, 'accounts.json'), 'utf8'), LOCAL_ACCOUNTS);
    for (const file of await readdir(dir)) assertRedacted(await readFile(join(dir, file), 'utf8'));
    assertScopedCalls(relay);
});

async function assertDeduplicatedImport(app, { id, name, platform, type }) {
    const importAccount = () => app.request(SUBSCRIPTIONS, { method: 'POST', body: { id } });
    const responses = await Promise.all([importAccount(), importAccount()]);
    const [duplicate, created] = responses.toSorted((a, b) => a.status - b.status);
    assert.deepEqual(json(created, 201), { success: true, alreadyImported: false });
    assert.deepEqual(json(duplicate), { success: true, alreadyImported: true });
    assert.deepEqual(json(await app.request(SUBSCRIPTIONS)).items, [{ id, name, platform, type, isPublic: false }]);
}

async function assertPersistedAndIsolated(t, dir, relay, original, originalKey) {
    const { id } = original;
    const restarted = await startApp(t, dir, relay.baseUrl);
    assert.deepEqual(json(await restarted.request(SUBSCRIPTIONS)).items, [{ ...original, isPublic: false }]);
    assert.deepEqual(json(await restarted.request(USAGE)).items.map(({ key }) => key), [originalKey]);
    await restarted.stop();
    const otherRelay = await fakeRelay(t, [account(id, 'Different relay')], { batch: successfulBatch });
    const switched = await startApp(t, dir, otherRelay.baseUrl);
    assert.deepEqual(json(await switched.request(SUBSCRIPTIONS)), { items: [] });
    assert.deepEqual(json(await switched.request(USAGE)), { items: [] });
    assert.deepEqual(otherRelay.calls(), []);
    await select(switched, id);
    const [selected] = json(await switched.request(USAGE)).items;
    assert.equal(selected.name, 'Different relay');
    assert.notEqual(selected.key, originalKey);
    const upstreamCallCount = otherRelay.calls().length;
    const removed = await switched.request(`${SUBSCRIPTIONS}/${id}`, { method: 'DELETE' });
    assert.deepEqual(json(removed), { success: true });
    assert.equal(otherRelay.calls().length, upstreamCallCount);
    assert.deepEqual(json(await switched.request(USAGE)), { items: [] });
    assertScopedCalls(otherRelay);
    await switched.stop();
    const originalRelay = await startApp(t, dir, relay.baseUrl);
    assert.deepEqual(json(await originalRelay.request(SUBSCRIPTIONS)).items, [{ ...original, isPublic: false }]);
}

test('usage queries only selected IDs in batches of at most 100', { timeout: TIMEOUT_MS }, async (t) => {
    const selectedIds = Array.from({ length: 101 }, (_, i) => 81000 + i);
    const relay = await fakeRelay(t, [...selectedIds, 99999].map((id) => account(id)), { batch: successfulBatch });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    for (const id of selectedIds) await select(app, id);
    const result = json(await app.request(USAGE));
    assert.equal(result.items.length, selectedIds.length);
    assert.equal(new Set(result.items.map(({ key }) => key)).size, selectedIds.length);
    const batches = relay.batches();
    assert.ok(batches.length > 1);
    assert.ok(batches.every(({ body }) => body.account_ids.length <= 100 && body.force !== true));
    assert.deepEqual(batches.flatMap(({ body }) => body.account_ids).sort((a, b) => a - b), selectedIds);
});

test('mixed batch results preserve true zero and never turn absent, stats-only, or failed data into zero', { timeout: TIMEOUT_MS }, async (t) => {
    const accounts = [
        account(1, 'Healthy'), account(2, 'No snapshot'), account(3, 'Failed'), account(4, 'Missing'),
        account(5, 'Other provider', 'anthropic'), account(6, 'Forbidden'), account(7, 'Needs reauth'),
        account(8, 'Expired window'), account(9, 'Errored window'),
    ];
    const batch = () => ({
        usage: {
            1: validUsage(),
            2: { five_hour: { utilization: 0, resets_at: null, remaining_seconds: 0, window_stats: { tokens: 452 } }, seven_day: null },
            5: {
                source: 'passive', updated_at: FETCHED_AT,
                seven_day_sonnet: { utilization: 63, resets_at: RESETS_AT, used_requests: 63, limit_requests: 100 },
                five_hour: { utilization: '0' }, seven_day: { utilization: -1 },
            },
            6: { ...validUsage(), is_forbidden: true },
            7: { ...validUsage(), error_code: 'unauthenticated' },
            8: { ...validUsage(), five_hour: { utilization: 90, resets_at: FETCHED_AT } },
            9: { ...validUsage(), error: RAW_FAILURE },
        },
        errors: { 3: RAW_FAILURE },
    });
    const relay = await fakeRelay(t, accounts, { batch });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    for (const { id } of accounts) await select(app, id);
    const { items } = json(await app.request(USAGE));
    const itemsByName = Object.fromEntries(items.map((item) => [item.name, item]));
    assert.equal(items.length, accounts.length);
    const healthy = itemsByName.Healthy;
    assert.equal(healthy.state, 'ok');
    assert.ok(Number.isFinite(new Date(healthy.fetchedAt).getTime()));
    assert.deepEqual(healthy.windows.map(({ key, usedPercent }) => [key, usedPercent]).sort(), [['five_hour', 0], ['seven_day', 29]]);
    for (const window of healthy.windows) assert.equal(new Date(window.resetsAt).getTime(), Date.parse(RESETS_AT));
    assert.equal(itemsByName.Failed.state, 'error');
    assert.equal(itemsByName['Errored window'].state, 'error');
    assert.equal(itemsByName['Expired window'].state, 'stale');
    assert.deepEqual(itemsByName.Failed.windows, []);
    for (const name of ['No snapshot', 'Missing', 'Forbidden', 'Needs reauth']) {
        assert.equal(itemsByName[name].state, 'unavailable');
        assert.deepEqual(itemsByName[name].windows, []);
    }
    const other = itemsByName['Other provider'];
    assert.equal(other.platform, 'anthropic');
    assert.equal(other.state, 'ok');
    assert.equal(other.fetchedAt, Date.parse(FETCHED_AT), 'the relay observation time survives passive reads');
    assert.deepEqual(other.windows.map(({ key, usedPercent, usedRequests, limitRequests }) => [key, usedPercent, usedRequests, limitRequests]), [['seven_day_sonnet', 63, 63, 100]]);
});

test('a scoped batch 404 excludes a revoked account and retains successful neighbors', { timeout: TIMEOUT_MS }, async (t) => {
    const accounts = [account(61, 'First'), account(62, 'Revoked'), account(63, 'Third')];
    let allowed = accounts.map(({ id }) => id);
    const relay = await fakeRelay(t, accounts, { batch: successfulBatch, allowUsage: (id) => allowed.includes(id) });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    for (const { id } of accounts) await select(app, id);
    const initial = json(await app.request(USAGE)).items;
    assert.equal(initial.length, accounts.length);
    assert.ok(initial.every(({ state }) => state === 'ok'));
    allowed = allowed.filter((id) => id !== 62);
    const { items } = json(await app.request(FORCE_USAGE));
    assert.equal(items.length, accounts.length);
    assert.deepEqual(items.filter(({ state }) => state === 'ok').map(({ name }) => name).sort(), ['First', 'Third']);
    const revoked = items.find(({ name }) => name === 'Revoked');
    assert.equal(revoked.state, 'unavailable');
    assert.deepEqual(revoked.windows, [], 'revoked scope must not return cached quota');
    const attempts = relay.batches().slice(1).map(({ body }) => body.account_ids);
    assert.deepEqual(attempts[0].toSorted(), [61, 62, 63]);
    assert.ok(attempts.some((ids) => ids.length === 1 && ids[0] === 62));
    assert.ok(attempts.length <= 5);
});

test('an unresolved scoped batch does not falsely report each account missing or return revoked quota', { timeout: TIMEOUT_MS }, async (t) => {
    const accounts = Array.from({ length: 36 }, (_, i) => account(i + 1));
    let revoked = false;
    const relay = await fakeRelay(t, accounts, { batch: successfulBatch, allowUsage: id => !revoked || id % 2 !== 0 });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    for (const { id } of accounts) await select(app, id);
    assert.ok(json(await app.request(USAGE)).items.every(item => item.state === 'ok'));
    revoked = true;
    const { items } = json(await app.request(FORCE_USAGE));
    assert.ok(items.some(item => item.reason === 'scope_unconfirmed'));
    for (const { id, name } of accounts) {
        const row = items.find(item => item.name === name);
        if (id % 2 === 0) assert.deepEqual(row.windows, []);
        else assert.notEqual(row.reason, 'not_found');
    }
});

test('guest privacy and visibility survive an admin cache hit; only admin force refreshes the local cache', { timeout: TIMEOUT_MS }, async (t) => {
    const accounts = [account(91, 'Private fixture'), account(92, 'Public fixture')];
    let offline = false;
    const relay = await fakeRelay(t, accounts, { batch: async (body) => {
        await delay(50);
        return offline ? null : successfulBatch(body);
    } });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl, { privacy: 'full' });
    await select(app, 91);
    await select(app, 92, true);
    const guest = { admin: false };
    const coldGuest = json(await app.request(USAGE, guest));
    assert.deepEqual(relay.batches().map(({ body }) => body.account_ids), [[92]]);
    const [publicItem] = coldGuest.items;
    assert.equal(coldGuest.items.length, 1);
    assert.equal(publicItem.privacyMasked, true);
    assert.ok(publicItem.name && !accounts.some(({ name }) => name === publicItem.name));
    const admin = json(await app.request(USAGE));
    assert.deepEqual(admin.items.map(({ name }) => name).sort(), accounts.map(({ name }) => name));
    assert.equal(admin.items.find(({ name }) => name === 'Public fixture').key, publicItem.key);
    const lastGood = await assertCacheBehavior(app, relay, publicItem);
    offline = true;
    const stale = json(await app.request(FORCE_USAGE));
    assert.equal(stale.items.length, lastGood.items.length);
    for (const item of stale.items) {
        const cached = lastGood.items.find(({ key }) => key === item.key);
        assert.equal(item.state, 'stale');
        assert.deepEqual(item.windows, cached.windows);
        assert.equal(item.fetchedAt, cached.fetchedAt, 'stale usage keeps the last successful fetch time');
    }
});

async function assertCacheBehavior(app, relay, publicItem) {
    const warmBatchCount = relay.batches().length;
    json(await app.request(USAGE));
    const warmedGuest = json(await app.request(USAGE, { admin: false }));
    assert.deepEqual(warmedGuest.items.map(({ key }) => key), [publicItem.key]);
    assert.deepEqual(warmedGuest.items.map(({ name }) => name), [publicItem.name]);
    const forcedGuest = await app.request(FORCE_USAGE, { admin: false });
    assertNoStore(forcedGuest);
    if (forcedGuest.status === 200) assert.deepEqual(JSON.parse(forcedGuest.text), warmedGuest);
    else assert.ok([401, 403].includes(forcedGuest.status), forcedGuest.text);
    assert.equal(relay.batches().length, warmBatchCount, 'cached reads and guest force must not hit the relay');
    const refreshed = await Promise.all([app.request(FORCE_USAGE), app.request(FORCE_USAGE)]);
    const latest = json(refreshed[0]);
    assert.deepEqual(latest, json(refreshed[1]));
    assert.equal(relay.batches().length, warmBatchCount + 1, 'concurrent admin refreshes should share a request');
    assert.ok(relay.batches().every(({ body }) => body.force === false), 'dashboard force must not trigger active upstream probing');
    return latest;
}

test('the scoped key never follows an upstream redirect to another origin', { timeout: TIMEOUT_MS }, async (t) => {
    const target = await fakeRelay(t);
    const relay = await fakeRelay(t, [], { redirect: `${target.baseUrl}${UPSTREAM_ACCOUNTS}` });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    const response = await app.request(DIRECTORY);
    assert.ok(response.status >= 400, response.text);
    assertNoStore(response);
    assertScopedCalls(relay);
    assert.deepEqual(target.calls(), []);
});

test('/api/weights exports imported subscription weights for password holders only, warming a cold cache in the background', { timeout: TIMEOUT_MS }, async (t) => {
    const clash = 'OpenAI fixture';   // 与本地 sub2api 账号同名:本地账号优先
    const accounts = [account(1, 'Plan fixture'), account(2, clash)];
    const relay = await fakeRelay(t, accounts, { batch: async ({ account_ids: ids }) => {
        await delay(60);   // 让并发的冷启动轮询重叠,验证合并为一次批量
        return { usage: Object.fromEntries(ids.map((id) => [id, validUsage(id === 2 ? 115 : 29)])), errors: {} };
    } });
    const dir = await fixtureDir(t);
    const app = await startApp(t, dir, relay.baseUrl);
    for (const { id } of accounts) await select(app, id);
    const authed = '/api/weights?password=' + encodeURIComponent(ADMIN_PASSWORD);
    // 冷缓存:游客轮询既不导出也不触发读取
    assert.equal(Object.hasOwn(json(await app.request('/api/weights', { admin: false })), 'Plan fixture'), false);
    await delay(120);
    assert.deepEqual(relay.batches(), []);
    // 冷缓存:带密码轮询本次不导出(中转站沿用上次同步的权重),只在后台补读一次;并发轮询合并
    for (const response of await Promise.all([app.request(authed), app.request(authed)])) {
        assert.equal(Object.hasOwn(json(response), 'Plan fixture'), false);
    }
    await delay(150);
    assert.equal(relay.batches().length, 1, 'concurrent cold polls share one background read');
    const [plan, exhausted] = json(await app.request(USAGE)).items;
    assert.deepEqual([plan.weight, exhausted.weight], [5, 0]);
    let exported = json(await app.request(authed));
    // 7 天 29%(无有效理论进度 → 用量分桶 5),5 小时 0%(6):瓶颈 5;耗尽订阅 0
    assert.equal(exported['Plan fixture'], 5);
    assert.equal(exported[clash], 1, 'a same-named local account keeps its own weight');
    assert.equal(Object.hasOwn(json(await app.request('/api/weights', { admin: false })), 'Plan fixture'), false);
    assert.deepEqual(json(await app.request(`${SUBSCRIPTIONS}/weight/${plan.key}`, { method: 'PUT', body: { weightConfig: { strategy: 'A', value: 7 } } })), { success: true });
    assert.equal(json(await app.request(authed))['Plan fixture'], 7);
    assert.equal(relay.batches().length, 1, 'a warm cache serves weight polls without relay reads');
    await app.stop();
    // 重启后缓存是冷的:游客轮询不触发读取,带密码轮询后台补读后下一次即可导出
    const before = relay.batches().length;
    const restarted = await startApp(t, dir, relay.baseUrl);
    json(await restarted.request('/api/weights', { admin: false }));
    await delay(120);
    assert.equal(relay.batches().length, before);
    for (const response of await Promise.all([restarted.request(authed), restarted.request(authed)])) {
        assert.equal(Object.hasOwn(json(response), 'Plan fixture'), false);
    }
    await delay(150);
    assert.equal(relay.batches().length, before + 1, 'concurrent cold polls share one background read');
    assert.equal(json(await restarted.request(authed))['Plan fixture'], 7, 'the saved strategy survives a restart');
    // 删除关联后不再导出
    json(await restarted.request(`${SUBSCRIPTIONS}/1`, { method: 'DELETE' }), 200);
    assert.equal(Object.hasOwn(json(await restarted.request(authed)), 'Plan fixture'), false);
    // 关联文件损坏:订阅权重不可用,但不能拖垮本地账号的权重同步
    await writeFile(join(dir, 'accounts.json.relay-subscriptions.json'), '{not json');
    assert.deepEqual(json(await restarted.request(authed)), { [clash]: 1 });
    for (const file of await readdir(dir)) assertRedacted(await readFile(join(dir, file), 'utf8'));
});

test('user breakdown is LAN-only even for admins, allowlisted and rechecked after I/O', { timeout: TIMEOUT_MS }, async t => {
    let waitForReport;
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const relay = await fakeRelay(t, [account(106), account(107), account(108)], {
        batch: ({ account_ids }) => ({ usage: Object.fromEntries(account_ids.map(id => [id, validUsage()])) }),
        userSnapshot: async ({ account_id, ranges }) => {
            if (waitForReport && ranges.length) {
                entered.resolve();
                await resume.promise;
            }
            const now = Date.now();
            return {
                created_at: new Date(now - 86400000), observed_at: new Date(now), generated_at: new Date(now),
                subscription_expires_at: new Date(now + 5 * 86400000),
                seven_day: { resets_at: new Date(now + 2 * 86400000), used_percent: 40 },
                results: ranges.map(() => [{ id: 5, name: 'Test user', account_id, email: ACCOUNT_EMAIL,
                    cost: 8.5, charged: 1.7, tokens: 304, requests: 4, imageRequests: 1, images: 2 }])
            };
        }
    });
    const dir = await fixtureDir(t);
    const app = await startApp(t, dir, relay.baseUrl, { userUsageIds: '106,107', privacy: 'full' });
    for (const id of [106, 107, 108]) await select(app, id, id !== 107);
    const guest = { admin: false };
    const [first, privateItem, unlisted] = json(await app.request(USAGE)).items;
    assert.equal(first.hasUserUsage, true);
    assert.equal(unlisted.hasUserUsage, undefined);
    const external = { ip: '203.0.113.7', admin: false };
    assert.ok(json(await app.request(USAGE, external)).items.every(x => !x.hasUserUsage));
    const externalAdmin = { ip: '203.0.113.7' };
    // 管理员内外网都能看到详情入口与报表;普通用户仍仅限局域网
    const seenByExternalAdmin = json(await app.request(USAGE, externalAdmin)).items.find(x => x.key === first.key);
    assert.equal(seenByExternalAdmin.hasUserUsage, true);
    assert.equal(json(await app.request(USAGE, external)).items.find(x => x.key === first.key).hasUserUsage, undefined);
    const shortcut = json(await app.request(USAGE + '?detail=106', guest));
    assert.equal(shortcut.detailKey, first.key);
    assert.ok(shortcut.items.every(item => !Object.hasOwn(item, 'id') && item.privacyMasked));
    assert.equal(json(await app.request(USAGE + '?detail=106', external)).detailKey, undefined);
    for (const query of ['', '?detail=107', '?detail=108', '?detail=106&detail=107', '?detail=106x', '?detail=0106']) {
        assert.equal(json(await app.request(USAGE + query, guest)).detailKey, undefined);
    }
    const detail = item => SUBSCRIPTIONS + '/' + item.key + '/user-usage';
    for (const item of [privateItem, unlisted, { key: '106' }]) json(await app.request(detail(item), guest), 404);
    json(await app.request(detail(first), external), 403);
    json(await app.request(detail(first) + '?cycle=other', guest), 400);
    json(await app.request(detail(first) + '?period=../somefile', guest), 400);
    const report = json(await app.request(detail(first) + '?cycle=month', guest));
    assert.equal(report.cycle, 'month');
    assert.deepEqual(report.users, [{ name: '用户1', cost: 8.5, charged: 1.7, tokens: 304, requests: 4, images: 2, imageRequests: 1 }]);
    assert.ok(!Object.hasOwn(report, 'userMerges'));
    const rules = [{ users: ['Test user'], showname: 'Hidden Alias' }];
    json(await app.request(SUBSCRIPTIONS + '/user-merges/' + first.key, { method: 'PUT', body: { userMerges: rules } }));
    const anonymous = await app.request(detail(first) + '?cycle=month&split=1', guest);
    assert.doesNotMatch(anonymous.text, /Test user|Hidden Alias|mergedFrom|userMerges/);
    assert.deepEqual(json(anonymous).users, report.users);
    assert.equal(json(await app.request(detail(first))).users[0].name, 'Test user');
    // 外网管理员可读分用户明细(full 隐私档下管理员不脱敏)
    const externalReport = json(await app.request(detail(first), externalAdmin));
    assert.equal(externalReport.users[0].name, 'Test user');
    assert.deepEqual(externalReport.userMerges, rules);
    json(await app.request(detail(first) + '?period=12345', guest), 404);
    await app.request(SUBSCRIPTIONS + '/107', { method: 'PATCH', body: { isPublic: true } });
    waitForReport = true;
    const pending = app.request(detail(privateItem), guest);
    await entered.promise;
    json(await app.request(SUBSCRIPTIONS + '/107', { method: 'PATCH', body: { isPublic: false } }));
    resume.resolve();
    json(await pending, 404);
    for (const file of await readdir(dir)) assertRedacted(await readFile(join(dir, file), 'utf8'));
});

test('only admins get merge rules and raw members, LAN visitors get the configured aggregate', { timeout: TIMEOUT_MS }, async t => {
    const relay = await fakeRelay(t, [account(106)], {
        batch: ({ account_ids }) => ({ usage: Object.fromEntries(account_ids.map(id => [id, validUsage()])) }),
        userSnapshot: async ({ ranges }) => {
            const now = Date.now();
            return {
                created_at: new Date(now - 86400000), observed_at: new Date(now), generated_at: new Date(now),
                subscription_expires_at: new Date(now + 5 * 86400000),
                seven_day: { resets_at: new Date(now + 2 * 86400000), used_percent: 40 },
                results: ranges.map(() => [{ id: 5, name: 'Test user', account_id: 106, email: ACCOUNT_EMAIL,
                    cost: 8.5, charged: 1.7, tokens: 304, requests: 4, imageRequests: 1, images: 2 },
                    { id: 8, name: 'Second member', cost: 2.5, charged: 0.3, tokens: 196, requests: 6, imageRequests: 2, images: 4 }])
            };
        }
    });
    const dir = await fixtureDir(t);
    const app = await startApp(t, dir, relay.baseUrl, { userUsageIds: '106' });
    await select(app, 106, true);
    const [item] = json(await app.request(USAGE)).items;
    const detail = SUBSCRIPTIONS + '/' + item.key + '/user-usage';
    const merges = [{ users: ['Test user', 'Second member', '其他（站外估算）'], showname: '合并展示' }];
    assert.deepEqual(json(await app.request(`${SUBSCRIPTIONS}/user-merges/${item.key}`, { method: 'PUT', body: { userMerges: merges } })), { success: true });
    assert.deepEqual(json(await app.request(detail)).userMerges, merges);
    const guest = { admin: false };
    for (const query of ['', '?cycle=month&split=1&admin=1', '?cycle=seven_day&raw=1']) {
        const response = await app.request(detail + query, guest);
        assert.match(response.cache, /no-store/);
        assert.doesNotMatch(response.text, /userMerges|mergedFrom|Test user|Second member/);
        assert.deepEqual(json(response).users, [
            { name: '合并展示', cost: 11, charged: 2, tokens: 500, requests: 10, imageRequests: 3, images: 6 }
        ]);
    }
    assert.equal(json(await app.request(detail)).users.length, 2);
    json(await app.request(detail, { admin: false, password: 'invalid' }), 401);
    json(await app.request(SUBSCRIPTIONS + '/user-merges/' + item.key,
        { admin: false, method: 'PUT', body: { userMerges: null } }), 401);
    const stored = JSON.parse(await readFile(join(dir, 'accounts.json.relay-subscriptions.json'), 'utf8'));
    assert.deepEqual(stored.items[0].userMerges, merges);
    // 非法结构被拒;空数组与 null 都表示清空
    json(await app.request(`${SUBSCRIPTIONS}/user-merges/${item.key}`, { method: 'PUT', body: { userMerges: [{ users: 'x', showname: '' }] } }), 400);
    json(await app.request(`${SUBSCRIPTIONS}/user-merges/${item.key}`, { method: 'PUT', body: { userMerges: 'x' } }), 400);
    json(await app.request(`${SUBSCRIPTIONS}/user-merges/${item.key}`, { method: 'PUT', body: { weightConfig: {} } }), 400);
    json(await app.request(`${SUBSCRIPTIONS}/user-merges/relay-00000000-0000-0000-0000-000000000000`, { method: 'PUT', body: { userMerges: null } }), 404);
    assert.deepEqual(json(await app.request(`${SUBSCRIPTIONS}/user-merges/${item.key}`, { method: 'PUT', body: { userMerges: [] } })), { success: true });
    assert.deepEqual(json(await app.request(detail)).userMerges, []);
    assert.equal(json(await app.request(detail, guest)).users.length, 2);
    assert.equal((await readFile(join(dir, 'accounts.json.relay-subscriptions.json'), 'utf8')).includes('userMerges'), false);
});

test('auto Fast is scoped to the exact linked account, survives relinking and sends only one boolean', { timeout: TIMEOUT_MS }, async t => {
    const rows = ['oauth', 'apikey', 'setup-token'].map((type, i) => ({
        ...account(i + 1, 'Same name'), type, openai_auto_fast: false, can_write_openai_auto_fast: true,
    }));
    const dir = await fixtureDir(t);
    const relay = await fakeRelay(t, rows, {
        batch: successfulBatch,
        updateFast: (row, body, res) => {
            row.openai_auto_fast = body.openai_auto_fast;
            return envelope(res, row);
        }
    });
    const app = await startApp(t, dir, relay.baseUrl);
    for (const row of rows) await select(app, row.id, true);
    const read = async () => json(await app.request(SUBSCRIPTIONS + '?fast=1')).items
        .map(item => [item.id, item.autoFast, item.canWriteAutoFast]).sort();
    const toggle = enabled => app.request(SUBSCRIPTIONS + '/1/fast', { method: 'PUT', body: { enabled } });
    assert.deepEqual(await read(), [[1, false, true], [2, false, true], [3, false, true]]);
    assert.deepEqual(json(await toggle(true)), { enabled: true });
    assert.deepEqual(await read(), [[1, true, true], [2, false, true], [3, false, true]]);
    assert.doesNotMatch((await app.request(USAGE, { admin: false })).text, /autoFast|openai_auto_fast|canWrite/);
    assert.doesNotMatch(await readFile(join(dir, 'accounts.json.relay-subscriptions.json'), 'utf8'), /fast/i);
    json(await app.request(SUBSCRIPTIONS + '/1', { method: 'DELETE' }));
    json(await toggle(false), 404);
    await select(app, 1);
    assert.deepEqual((await read())[0], [1, true, true]);
    assert.deepEqual(json(await toggle(false)), { enabled: false });
    assert.deepEqual((await read())[0], [1, false, true]);
    const writes = relay.calls().filter(c => c.method === 'PUT');
    assert.deepEqual(writes.map(c => c.body), [{ openai_auto_fast: true }, { openai_auto_fast: false }]);
    for (const { path, query, headers } of writes) {
        assert.equal(path, UPSTREAM_ACCOUNTS + '/1');
        assert.equal(query.toString(), '');
        assert.equal(headers['x-api-key'], SCOPED_KEY);
        assert.equal(headers['x-auth-password'], undefined);
    }
});

test('auto Fast rejects old, out-of-scope, unsupported and inconsistent upstream accounts and acknowledgments', { timeout: TIMEOUT_MS }, async t => {
    const rows = [account(1), account(2, 'Other platform', 'anthropic'), account(3), account(4), account(5), account(6)];
    rows[2].openai_auto_fast = true;
    rows[2].can_write_openai_auto_fast = false;
    for (const row of rows.slice(3)) Object.assign(row, { openai_auto_fast: false, can_write_openai_auto_fast: true });
    const relay = await fakeRelay(t, rows, { updateFast: (row, body, res) => {
        if (row.id === 6) return send(res, 403, { message: RAW_FAILURE });
        return envelope(res, { id: 5, openai_auto_fast: row.id === 4, secret: RAW_FAILURE });
    } });
    const app = await startApp(t, await fixtureDir(t), relay.baseUrl);
    for (const row of rows) await select(app, row.id);
    const toggle = (id, body = { enabled: true }) => app.request(SUBSCRIPTIONS + '/' + id + '/fast', { method: 'PUT', body });
    for (const body of [{}, { enabled: 'true' }, { enabled: null }, { enabled: 1 }, { enabled: true, id: 2 }]) {
        json(await toggle(4, body), 400);
    }
    json(await app.request(SUBSCRIPTIONS + '/4', { method: 'PATCH', body: { autoFast: true } }), 400);
    json(await toggle('01'), 400);
    json(await toggle(99), 404);
    json(await toggle(1), 409);
    json(await toggle(2), 400);
    json(await toggle(3), 403);
    rows[3].type = 'apikey';
    json(await toggle(4), 409);
    const { items } = json(await app.request(SUBSCRIPTIONS + '?fast=1'));
    assert.deepEqual(items.map(row => row.autoFast), [undefined, undefined, true, undefined, false, false]);
    assert.equal(items[2].canWriteAutoFast, false);
    assert.equal(relay.calls().filter(c => c.method === 'PUT').length, 0);
    rows[3].type = 'oauth';
    json(await toggle(4), 502); // mismatched id
    json(await toggle(5), 502); // mismatched value
    json(await toggle(6), 403); // permission revoked during save
});
