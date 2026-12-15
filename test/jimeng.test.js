'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');

const account = { platform: 'jimeng', name: '创作账号', jimengAccountId: '0012', notes: '仅内部' };
function apiReport(now) {
    return {
        date: new Date(now + 28800000).toISOString().slice(0, 10), successCount: 15, successCredits: 2880,
        missingCount: 0, failedCount: 1, failedCredits: 192, pendingCount: 0,
        items: Array.from({ length: 16 }, (_, i) => ({
            taskSuffix: i.toString(16).padStart(8, '0'), createdAt: new Date(now).toISOString(), model: 'seedance_2.5',
            status: i === 15 ? 'failed' : 'succeeded', precharged: 192
        }))
    };
}
const response = {
    accountId: '0012', displayName: '试用昵称', membership: '会员 <example>', credits: 140,
    membershipExpiresAt: '2099-01-01T00:00:00Z', updatedAt: '2026-12-14T10:20:00Z',
    creditExpirations: [
        { credits: 20, expiresAt: '2099-05-01T00:00:00Z' },
        { credits: 10, expiresAt: '2099-02-01T00:00:00Z' }
    ]
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimeng-test-'));
let gateway, app, base, jimeng, cache;
let requests = [], status = 200, body = response, loginStatus = 200;
const link = {
    verificationUrl: 'https://jimeng.jianying.com/ai-tool/cli-auth?user_code=sample',
    expiresAt: '2099-02-01T01:00:00.000Z'
};
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));

before(async () => {
    gateway = http.createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
        if (req.url === '/v1/login') {
            res.writeHead(loginStatus, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ...link, deviceCode: 'fixture-device', error: 'fixture-login' }));
        }
        res.writeHead(status, status === 302 ? { Location: '/redirect' } : { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    });
    Object.assign(process.env, {
        JIMENG_BRIDGE_URL: await listen(gateway) + '/', JIMENG_USAGE_TOKEN: 'fixture-read-only', JIMENG_LOGIN_TOKEN: 'fixture-login',
        ADMIN_PASSWORD: 'fixture-admin', ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
        USAGE_CACHE_FILE: path.join(dir, 'usage.json'), PRIVACY_MODE: 'split',
        PRIVACY_EXTERNAL_HOSTS: 'private.example', SUB2API_BASE_URL: '', SUB2API_ADMIN_API_KEY: ''
    });
    jimeng = require('../src/api/platforms/jimeng');
    cache = require('../src/api/cache');
    const router = express();
    for (const name of ['usage', 'accounts', 'features', 'jimeng-login']) require('../src/api/routes/' + name)(router);
    app = http.createServer(router);
    base = await listen(app);
});

after(() => {
    gateway.close();
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

async function call(url, method = 'GET', data, headers = { 'x-auth-password': 'fixture-admin' }) {
    const res = await fetch(base + url, {
        method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data)
    });
    const value = await res.json();
    assert.doesNotMatch(JSON.stringify(value), /fixture-read-only|fixture-cookie|fixture-login|fixture-device/);
    return { status: res.status, value };
}

test('Jimeng preserves unknown fields as unknown, validates dates and separates credit and membership expiry', () => {
    const parsed = jimeng.parseJimengAccount({ ...response, secret: 'fixture-cookie', credits: 0 });
    assert.equal(parsed.credits, 0);
    assert.equal(parsed.accountId, '0012');
    assert.equal(parsed.membershipExpiresAt, '2099-01-01T00:00:00.000Z');
    assert.equal(parsed.creditExpirations[0].credits, 10);
    assert.equal(parsed.secret, undefined);
    const missing = jimeng.parseJimengAccount({ updatedAt: response.updatedAt, credits: null, membershipExpiresAt: 'unknown' });
    assert.equal(missing.credits, null);
    assert.equal(missing.membershipExpiresAt, null);
    assert.equal(missing.membership, null);
    assert.equal(missing.accountId, null);
    assert.equal(jimeng.parseJimengAccount({}), null);
});

test('Jimeng uses only the configured read-only bridge, checks ID, rejects redirects and sanitizes upstream errors', async () => {
    requests = [];
    const snap = await jimeng.fetchJimengUsage({ ...account, base_url: 'http://invalid.example' }, 7);
    assert.equal(snap.index, 7);
    assert.equal(snap.data.credits, 140);
    assert.deepEqual(requests, [{ method: 'GET', url: '/v1/account', authorization: 'Bearer fixture-read-only' }]);
    const mismatch = await jimeng.fetchJimengUsage({ ...account, jimengAccountId: 'other' }, 7);
    assert.equal(mismatch.errorCode, 'account_mismatch');
    assert.equal(mismatch.data, undefined);
    try {
        for (const [code, errorCode] of [[401, 'unauthorized'], [503, 'login_required'], [302, 'unavailable'], [200, 'invalid_response']]) {
            status = code;
            body = { error: { code: 'login_required', message: 'fixture-read-only' } };
            const failed = await jimeng.fetchJimengUsage(account, 7);
            assert.equal(failed.errorCode, errorCode);
            assert.doesNotMatch(JSON.stringify(failed), /fixture-read-only/);
        }
        assert.equal(requests.length, 6);
    } finally {
        status = 200;
        body = response;
    }
});

test('Jimeng inventory, cache, manual refresh, masking and private defaults work through actual HTTP routes', async () => {
    requests = [];
    assert.equal((await call('/api/accounts', 'POST', { ...account, cookie: 'fixture-cookie' })).status, 200);
    const records = (await call('/api/accounts')).value;
    assert.equal(records[0].isPublic, false);
    assert.equal((await call('/api/accounts', 'POST', account)).status, 400);
    assert.equal((await call('/api/accounts', 'PUT', [account, account])).status, 400);
    assert.equal((await call('/api/usage/0', 'GET', undefined, {})).status, 404);
    assert.equal((await call('/api/accounts/0', 'PUT', { ...account, isPublic: true })).status, 200);
    assert.equal((await call('/api/usage/0')).value.data.accountId, '0012');
    assert.equal((await call('/api/usage/0')).value.data.displayName, response.displayName);
    assert.equal(requests.length, 1);
    assert.equal((await call('/api/usage/0?force=1')).value.data.credits, 140);
    assert.equal(requests.length, 2);
    const masked = (await call('/api/usage', 'GET', undefined, { 'x-forwarded-host': 'private.example' })).value[0];
    assert.equal(masked.name, '即梦1');
    assert.equal(masked.notes, undefined);
    assert.equal(masked.data.accountId, undefined);
    assert.equal(masked.data.displayName, undefined);
    const guest = (await call('/api/usage/0', 'GET', undefined, {})).value;
    assert.equal(guest.data.accountId, undefined);
    assert.equal(guest.data.displayName, undefined);
    assert.equal(cache.getCached(0).data.accountId, response.accountId);
    const now = Date.now();
    try {
        body = { ...response, updatedAt: new Date(now).toISOString(), apiCredits: apiReport(now) };
        assert.deepEqual((await call('/api/usage/0?force=1')).value.data.apiCredits, body.apiCredits);
        assert.equal((await call('/api/usage/0', 'GET', undefined, {})).value.data.apiCredits, undefined);
        assert.equal((await call('/api/usage', 'GET', undefined, { 'x-forwarded-host': 'private.example' })).value[0].data.apiCredits, undefined);
        assert.deepEqual(cache.getCached(0).data.apiCredits, body.apiCredits);
    } finally {
        body = response;
    }
    assert.deepEqual(cache.buildWeightEntries(records, true, Date.now()), []);
    assert.doesNotMatch(JSON.stringify((await call('/api/features')).value), /jimengBridge|jimengUsage|127\.0\.0\.1/i);
    assert.doesNotMatch(fs.readFileSync(process.env.ACCOUNTS_FILE, 'utf8'), /fixture-read-only|fixture-cookie|fixture-login|fixture-device/);
});

test('Jimeng card, list and detail render escaped fields, unknown or expired membership, zero credits and privacy', () => {
    const el = {};
    const ui = vm.createContext({
        API_PREFIX: '', _viewMode: 'block', document: { getElementById: () => el, querySelectorAll: () => [] }, _privacyMode: false, _privacyForced: false,
        isAdmin: () => true, displayName: a => a.name, esc: value => String(value).replace(/</g, '&lt;'),
        weightBadgeHTML: () => '', capacityBadgeHTML: () => '', accountTokenBadgeHTML: () => '',
        timeAgo: () => '刚刚', getStatusClass: () => '', getStatusText: () => '', quotaStatusAttrs: () => ''
    });
    for (const file of ['platform-helpers', 'jimeng', 'cards', 'detail']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/app', file + '.js'), 'utf8'), ui);
    }
    const item = { ...account, success: true, data: jimeng.parseJimengAccount(response) };
    for (const render of [ui.renderCardHTML, ui.renderListRowHTML]) {
        const html = render(0, item);
        assert.match(html, /即梦/);
        assert.match(html, /140 积分/);
        assert.match(html, /10 积分/);
        assert.doesNotMatch(html, /<example>|NaN|undefined/);
    }
    ui.renderJimengDetail(0, item);
    assert.match(el.innerHTML, /0012/);
    assert.match(el.innerHTML, /20 积分/);
    ui._privacyMode = true;
    ui.renderJimengDetail(0, item);
    assert.doesNotMatch(el.innerHTML, /0012|试用昵称|仅内部/);
    assert.match(ui.jimengStatus({ credits: 0 }), /积分为零/);
    assert.match(ui.jimengStatus({ credits: null }), /积分未知/);
    assert.match(ui.jimengStatus({ membershipExpiresAt: '2020-01-01T00:00:00Z' }), /会员已到期/);
    assert.equal(ui.jimengTime(null), '未提供');
    const offline = { ...account, success: false, errorCode: 'login_required' };
    assert.match(ui.renderCardHTML(0, offline), /去即梦授权/);
    assert.match(ui.renderListRowHTML(0, offline), /去即梦授权/);
    ui.renderJimengDetail(0, offline);
    assert.match(el.innerHTML, /去即梦授权/);
    assert.equal(ui.jimengLoginButton(item), '');
    ui.isAdmin = () => false;
    assert.equal(ui.jimengLoginButton(offline), '');
});

test('Jimeng login only forwards an unexpired official CLI or scan link and never a device code', () => {
    const scan = 'https://jimeng.jianying.com/passport/open/scan_user_code/?user_code=ok';
    assert.deepEqual(jimeng.verificationLink({ ...link, verificationUrl: scan }), { ...link, verificationUrl: scan });
    for (const verificationUrl of [
        'http://jimeng.jianying.com/ai-tool/cli-auth', 'https://jimeng.jianying.com.example.org/ai-tool/cli-auth',
        'https://evil@jimeng.jianying.com/ai-tool/cli-auth', 'https://jimeng.jianying.com/ai-tool/cli-auth/other',
        'https://jimeng.jianying.com:8443/ai-tool/cli-auth', scan + '&deviceCode=abc', scan + '&device_code=abc',
        scan + '&other=fixture-device'
    ]) assert.equal(jimeng.verificationLink({ ...link, verificationUrl, deviceCode: 'fixture-device' }), null);
    assert.equal(jimeng.verificationLink({ ...link, expiresAt: '2020-12-01T00:00:00Z' }), null);
});

test('Jimeng login requires admin, configured account and logged-out CLI, sends a separate token and returns only the official link', async () => {
    const endpoint = '/api/jimeng/login';
    await call('/api/accounts', 'PUT', []);
    requests = [];
    assert.equal((await call(endpoint, 'POST', undefined, {})).status, 401);
    assert.equal((await call(endpoint, 'POST')).status, 404);
    assert.equal(requests.length, 0);
    assert.equal((await call('/api/accounts', 'POST', { name: '即梦', platform: 'jimeng' })).status, 200);
    assert.equal((await call(endpoint, 'POST')).status, 409);
    assert.equal(requests.filter(req => req.method === 'POST').length, 0);
    try {
        status = 503;
        body = { error: { code: 'login_required', message: 'fixture-device' } };
        const authorized = await call(endpoint, 'POST');
        assert.deepEqual(authorized, { status: 200, value: link });
        assert.deepEqual(requests.at(-1), { method: 'POST', url: '/v1/login', authorization: 'Bearer fixture-login' });
        loginStatus = 409;
        assert.equal((await call(endpoint, 'POST')).status, 409);
        loginStatus = 500;
        assert.equal((await call(endpoint, 'POST')).status, 503);
    } finally {
        loginStatus = 200; status = 200; body = response;
    }
});

function batchUI(now) {
    const modal = {};
    const ui = vm.createContext({
        API_PREFIX: '', document: { getElementById: () => modal, querySelectorAll: () => [] }, _viewMode: 'block',
        isAdmin: () => true, _privacyMode: true, displayName: a => a.name, esc: String,
        EXHAUSTED_PCT: 99.9, getColorClass: () => 'fill-green', accountTokenBadgeHTML: () => ''
    });
    for (const f of ['glm-model', 'platform-helpers', 'jimeng', 'cards']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/app', f + '.js'), 'utf8'), ui);
    }
    vm.runInContext('Date.now = () => ' + now, ui);
    return { ui, modal };
}

test('Jimeng only retains sanitized task fields for the active Shanghai day and expires cached totals at midnight', () => {
    const now = Date.parse('2026-12-14T16:15:56Z');
    const apiCredits = apiReport(now);
    const parse = report => jimeng.parseJimengAccount({ ...response, updatedAt: new Date(now).toISOString(), apiCredits: report });
    assert.deepEqual(parse(apiCredits).apiCredits, apiCredits);
    for (const change of [{successCredits: -1}, {missingCount: 16}, {date: '2026-12-14'}, {failedCredits: '0'}, {items: null}]) {
        assert.equal(parse({ ...apiCredits, ...change }).apiCredits, undefined);
    }
    const first = apiCredits.items[0];
    const data = parse({ ...apiCredits, secret: 'private', items: [
        { ...first, prompt: 'private', id: 'private' }, { ...first, createdAt: '2026-12-14T15:59:59Z' },
        { ...first, taskSuffix: 'private', precharged: -1 }, { ...first, status: 'private' }, { ...first, model: 'private' }
    ] });
    assert.deepEqual(data.apiCredits.items, [first, { ...first, taskSuffix: null, precharged: null }]);
    assert.doesNotMatch(JSON.stringify(data), /private/);
    const yesterday = apiReport(Date.now() - 86400000);
    const record = { ...account, success: true, data: { apiCredits: yesterday, todayDate: yesterday.date } };
    assert.equal(cache.usageForResponse(record).data.apiCredits, undefined);
    assert.equal(record.data.apiCredits, yesterday);
});

test('Jimeng includes failed precharges in the badge and shows a breakdown on hover and in private details', () => {
    const now = Date.parse('2026-12-15T06:15:56Z');
    const { ui, modal } = batchUI(now);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/app/account-tokens.js'), 'utf8'), ui);
    Object.assign(ui, {
        _privacyMode: false, ownerInfoSectionHTML: () => '', weightBadgeHTML: () => '', capacityBadgeHTML: () => '',
        accountTokenBadgeHTML: () => '今日Token 0', getStatusClass: () => '', getStatusText: () => '', quotaStatusAttrs: () => ''
    });
    const report = apiReport(now);
    const item = { ...account, success: true, data: { ...response, apiCredits: report } };
    for (const render of [ui.renderCardHTML, ui.renderListRowHTML]) {
        const html = render(0, item);
        assert.match(html, />3,072 积分</);
        assert.match(html, /今日 API 消耗 3,072 分\n成功 15 条 · 2,880 分\n失败 1 条 · 192 分/);
        assert.doesNotMatch(html, /今日Token|未计入成功合计|0000000f/);
    }
    assert.match(ui.cardHeaderStatus('', { name: 'other' }, ''), /今日Token 0/);
    ui.renderJimengDetail(0, item);
    assert.match(modal.innerHTML, /今日 API 任务 · 16 条/);
    assert.match(modal.innerHTML, /今日 API 消耗 3,072 分\n成功 15 条 · 2,880 分\n失败 1 条 · 192 分/);
    assert.match(modal.innerHTML, /14:15:56.*seedance_2.5.*0000000f.*失败.*192/);
    assert.equal((modal.innerHTML.match(/<td>192<\/td>/g) || []).length, 16);
    const badge = changes => ui.jimengApiBadgeHTML({ apiCredits: { ...report, ...changes } });
    assert.match(badge({ successCount: 0, successCredits: 0 }), />192 积分</);
    assert.match(badge({ successCredits: 0, missingCount: 15 }), />≥192 积分</);
    assert.match(badge({ successCredits: 0, missingCount: 15, failedCredits: null }), />积分待核对</);
    assert.match(badge({ successCredits: 192, missingCount: 14 }), />≥384 积分</);
    assert.match(badge({ failedCredits: null }), />≥2,880 积分</);
    assert.match(badge({ failedCount: 2, items: [{ status: 'cancelled', precharged: null }] }), />≥3,072 积分</);
    assert.match(badge({ successCredits: 0, failedCredits: 0, items: [] }), />0 积分</);
    assert.match(badge({ successCount: 120, successCredits: 23040, pendingCount: 2 }), />23,232 积分</);
    assert.match(badge({ failedCount: 0, failedCredits: 0, pendingCount: 2 }), /进行中 2 条/);
    assert.equal(badge({ date: '2026-12-14' }), '');
    assert.equal(ui.jimengApiBadgeHTML({}), '');
    for (const admin of [true, false]) {
        ui.isAdmin = () => admin;
        ui._privacyMode = admin;
        assert.equal(badge({}), '');
        ui.renderJimengDetail(0, item);
        assert.doesNotMatch(modal.innerHTML, /API 任务|0000000f/);
    }
});

test('Jimeng renders one standard five-segment bar per grant and leaves later unused points blank', () => {
    const now = Date.parse('2026-12-15T06:31:14Z');
    const { ui, modal } = batchUI(now);
    const since = '2026-12-15T05:31:14Z';
    const data = {
        credits: 92834, todayDate: '2026-12-15', todaySince: since, updatedAt: new Date(now).toISOString(),
        todayUsed: 3552, membership: 'ultra',
        creditBatches: [
            { expiresAt: '2026-12-30T03:13:57Z', credits: 54600, todayUsed: 0, total: 54600, source: 'ultra', todaySince: since },
            { expiresAt: '2026-12-28T03:13:13Z', credits: 38234, todayUsed: 3552, total: 54600, source: 'ultra', todaySince: since }
        ]
    };
    const today = ui.jimengToday(data, now);
    const rows = ui.jimengRows(data, now, today);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].used, 16366);
    assert.equal(rows[0].today.from, 100 * (16366 - 3552) / 54600);
    assert.equal(rows[0].today.to, 100 * 16366 / 54600);
    assert.ok(rows[0].theoPct > rows[0].today.from && rows[0].theoPct < rows[0].today.to);
    assert.equal(rows[1].pct, 0);
    assert.equal(rows[1].theoPct, -1);
    const card = ui.renderJimengCard(0, { success: true, platform: 'jimeng', data }, '', '');
    assert.equal((card.match(/class="limit-bar-seg"/g) || []).length, 2);
    assert.equal((card.match(/class="seg"/g) || []).length, 10);
    assert.match(card, /已用 16,366 \/ 54,600/);
    assert.match(card, /已用 0 \/ 54,600/);
    assert.match(card, /92,834 积分/);
    assert.match(card, /今日 \+3,552/);
    assert.match(card, /seg-past/);
    assert.match(card, /seg-charge/);
    assert.doesNotMatch(card, /jm-available|jm-meter"|NaN|Infinity/);
    const later = ui.jimengBatchHTML(rows[1], now);
    assert.doesNotMatch(later, /seg-past|seg-charge|theo-marker/);
    assert.equal((later.match(/width:0%/g) || []).length, 5);
    const list = ui.jimengMeters(data, true);
    assert.equal((list.match(/class="ring-item/g) || []).length, 2);
    assert.equal((list.match(/class="ring-fill/g) || []).length, 1);
    ui.renderJimengDetail(0, { success: true, data });
    assert.match(modal.innerHTML, /2026-12-28 11:13:13/);
    assert.match(modal.innerHTML, /按 Ultra 月额估算/);
    assert.doesNotMatch(modal.innerHTML, /数据时间/);
    const next = Date.parse('2026-12-15T16:00:00Z');
    assert.equal(ui.jimengToday(data, next), null);
    const stale = ui.jimengRows(data, next, null)[0];
    assert.equal(stale.today.from, stale.today.to);
    assert.equal(stale.dayText, '今日待统计');
});

test('Jimeng allocates only the target in expiry order and preserves independently observed consumption', () => {
    const now = Date.parse('2026-12-15T04:00:00Z');
    const { ui } = batchUI(now);
    const data = { creditBatches: [
        { expiresAt: '2026-12-14T16:00:00Z', credits: 10000, total: 10000, todayUsed: 3 },
        { expiresAt: '2026-12-16T16:00:00Z', credits: 100, total: 300, todayUsed: 50 },
        { expiresAt: '2026-12-18T16:00:00Z', credits: 3750, total: 4000, todayUsed: 100 }
    ] };
    const today = { since: Date.parse('2026-12-14T16:00:00Z'), end: now, used: 150 };
    const rows = ui.jimengRows(data, now, today);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].theoPct, 100);
    assert.equal(rows[0].today.from, 50);
    assert.equal(rows[1].theoPct, 12.5);
    assert.equal(rows[1].today.from, 3.75);
    assert.equal(rows[1].today.to, 6.25);
    assert.equal(rows[1].label, '建议加快');
    assert.doesNotMatch(ui.jimengMeters({ credits: null, creditBatches: [] }), /NaN|Infinity|width:|今日约用 0/);
});

test('Jimeng refresh reports Beijing time on hover, preserving guest permissions and incomplete readings', () => {
    const ui = vm.createContext({
        API_PREFIX: '', document: { getElementById: () => null, querySelectorAll: () => [] }, _viewMode: 'block',
        isAdmin: () => true, displayName: a => a.name, esc: value => String(value),
        weightBadgeHTML: () => '', capacityBadgeHTML: () => '', accountTokenBadgeHTML: () => '',
        timeAgo: () => '刚刚', getStatusClass: () => '', getStatusText: () => '', quotaStatusAttrs: () => ''
    });
    for (const file of ['platform-helpers', 'jimeng', 'cards']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/app', file + '.js'), 'utf8'), ui);
    }
    const item = { ...account, success: true, cachedAt: Date.now(), data: jimeng.parseJimengAccount(response) };
    for (const render of [ui.renderCardHTML, ui.renderListRowHTML]) {
        ui.isAdmin = () => true;
        const html = render(0, item);
        assert.match(html, /card-refresh[^>]*data-tooltip="[^"]*上次刷新 2026-12-14 18:20:00/);
        assert.match(html, /今日待统计/);
        assert.doesNotMatch(html, /数据时间|刚刚|NaN|Infinity/);
        ui.isAdmin = () => false;
        const guest = render(0, item);
        assert.doesNotMatch(guest, /card-refresh|refreshCard\(/);
        assert.match(guest, /已同步/);
        assert.match(guest, /data-tooltip="上次刷新/);
    }
});
