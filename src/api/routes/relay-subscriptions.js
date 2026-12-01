'use strict';

const express = require('express');
const config = require('../../config');
const { checkAuth, isAuthed } = require('../auth');
const privacy = require('../privacy');
const { isId, isSubscriptionKey, registeredPlanLabel, OPENAI_PLAN_LABELS } = require('../relay-subscription-data');
const { createSubscriptionStore } = require('../relay-subscription-store');
const { createRelaySubscriptionClient, RelayRequestError, PAGE_SIZE } = require('../relay-subscription-client');
const { createSubscriptionUsage } = require('../relay-subscription-usage');
const { createSubscriptionTelemetry } = require('../relay-subscription-telemetry');

const ACCOUNTS_ROUTE = '/api/relay/accounts';
const SUBSCRIPTIONS_ROUTE = '/api/relay/subscriptions';
const MAX_SEARCH_LENGTH = 100;
const MAX_PAGE = Math.floor(2_147_483_647 / PAGE_SIZE);
const parseJson = express.json({ limit: '2kb' });

function parseBody(req, res, next) {
    parseJson(req, res, error => error ? res.status(400).json({ error: '账号参数无效' }) : next());
}

function subscriptionId(raw) {
    return /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
}

function adminRecord({ id, name, platform, type, isPublic, planType }) {
    return { id, name, platform, type, isPublic, ...(planType && { planType }) };
}

function settingsPatch(body) {
    if (!body || !Object.keys(body).length || Object.keys(body).some(key => key !== 'planType' && key !== 'isPublic')) return null;
    const { isPublic, planType } = body;
    if (isPublic !== undefined && typeof isPublic !== 'boolean') return null;
    if (planType !== undefined && planType !== null && !registeredPlanLabel(planType)) return null;
    return body;
}

function dashboardRecords(rows, readings, { admin, masked }) {
    const aliases = new Map();
    return rows.map(row => {
        const count = (aliases.get(row.platform) || 0) + 1;
        aliases.set(row.platform, count);
        const label = privacy.platformLabel(row.platform, row.platform);
        const planLabel = admin ? registeredPlanLabel(row.planType) : undefined;
        return {
            key: row.key, source: 'relay', name: masked ? label + count : row.name,
            platform: row.platform, type: row.type, ...readings.get(row.key),
            ...(admin ? { isPublic: row.isPublic } : {}), ...(masked ? { privacyMasked: true } : {}),
            ...(planLabel && { planLabel })
        };
    });
}

function responseHandler(handler) {
    return async (req, res) => {
        try { await handler(req, res); }
        catch (error) {
            if (error instanceof RelayRequestError) return res.status(error.status).json({ error: error.message });
            return res.status(500).json({ error: '无法读取或保存中转站监控关联' });
        }
    };
}

function adminMiddleware(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    checkAuth(req, res, next);
}

function dashboardMiddleware(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    if (req.headers['x-auth-password']) return checkAuth(req, res, next);
    next();
}

function enableImport(req, res, next) {
    if (!config.relaySubscriptionUsageEnabled) {
        return res.status(503).json({ error: '请在服务端配置中转站 HTTPS 账号接口地址和受限管理密钥' });
    }
    next();
}

function registerManager(app, store, client, usage) {
    app.get(ACCOUNTS_ROUTE, adminMiddleware, enableImport, responseHandler(async (req, res) => {
        const rawPage = req.query.page ?? '1';
        const search = req.query.search ?? '';
        const page = typeof rawPage === 'string' && /^[1-9]\d*$/.test(rawPage) ? Number(rawPage) : NaN;
        if (!isId(page) || page > MAX_PAGE || typeof search !== 'string' || search.length > MAX_SEARCH_LENGTH) {
            return res.status(400).json({ error: '分页或搜索参数无效' });
        }
        const result = await client.discover(page, search.trim());
        const imported = new Set(store.list().map(row => row.id));
        res.json({ ...result, items: result.items.map(item => ({ ...item, imported: imported.has(item.id) })) });
    }));

    app.get(SUBSCRIPTIONS_ROUTE, adminMiddleware, enableImport, responseHandler((req, res) => {
        const items = store.list().map(adminRecord);
        const planOptions = items.some(row => row.platform === 'openai' && row.type === 'oauth')
            ? Object.entries(OPENAI_PLAN_LABELS).map(([value, label]) => ({ value, label })) : null;
        res.json({ items, ...(planOptions && { planOptions }) });
    }));

    app.post(SUBSCRIPTIONS_ROUTE, adminMiddleware, enableImport, parseBody, responseHandler(async (req, res) => {
        const body = req.body;
        if (!body || !isId(body.id) || (body.isPublic !== undefined && typeof body.isPublic !== 'boolean')) {
            return res.status(400).json({ error: '账号 ID 或可见性无效' });
        }
        const alreadyImported = store.list().some(row => row.id === body.id);
        const added = !alreadyImported && store.add(await client.account(body.id), body.isPublic === true);
        res.status(added ? 201 : 200).json({ success: true, alreadyImported: !added });
    }));

    app.patch(SUBSCRIPTIONS_ROUTE + '/:id', adminMiddleware, enableImport, parseBody, responseHandler((req, res) => {
        const id = subscriptionId(req.params.id);
        const changes = settingsPatch(req.body);
        if (!isId(id) || !changes) return res.status(400).json({ error: '账号 ID 或设置无效' });
        const result = store.update(id, changes);
        if (result === 'missing') return res.status(404).json({ error: '未找到监控关联' });
        if (result === 'invalid_plan') return res.status(400).json({ error: '仅支持为 OpenAI OAuth 账号登记套餐' });
        res.json({ success: true });
    }));

    app.delete(SUBSCRIPTIONS_ROUTE + '/:id', adminMiddleware, enableImport, responseHandler((req, res) => {
        const id = subscriptionId(req.params.id);
        if (!isId(id)) return res.status(400).json({ error: '账号 ID 无效' });
        const key = store.remove(id);
        if (!key) return res.status(404).json({ error: '未找到监控关联' });
        usage.remove(key);
        res.json({ success: true });
    }));
}

function registerMonitoring(app, store, usage) {
    app.post(SUBSCRIPTIONS_ROUTE + '/refresh', adminMiddleware, parseBody, responseHandler(async (req, res) => {
        const key = req.body?.key;
        if (!isSubscriptionKey(key)) return res.status(400).json({ error: '监控标识无效' });
        const row = store.list().find(link => link.key === key);
        if (!row) return res.status(404).json({ error: '未找到监控关联' });
        const readings = await usage.get([row], true, { manual: true });
        const current = store.list().find(link => link.key === key);
        if (!current) return res.status(404).json({ error: '未找到监控关联' });
        const [item] = dashboardRecords([current], readings, { admin: true, masked: false });
        res.json({ item });
    }));

    app.get(SUBSCRIPTIONS_ROUTE + '/usage', dashboardMiddleware, responseHandler(async (req, res) => {
        const admin = isAuthed(req);
        const visible = row => admin || row.isPublic;
        const rows = store.list().filter(visible);
        const readings = await usage.get(rows, admin && req.query.force === '1');
        // Re-check after I/O so an unlinked row cannot reappear from an in-flight request.
        const current = store.list().filter(row => visible(row) && readings.has(row.key));
        const masked = !admin && privacy.forcedPrivacy({ headers: req.headers, socket: req.socket, connection: req.connection });
        res.json({ items: dashboardRecords(current, readings, { admin, masked }) });
    }));
}

function registerTelemetry(app, store, client) {
    const telemetry = createSubscriptionTelemetry({
        baseUrl: config.sub2apiAccountsUrl, client, token: config.sub2apiAccountsSnapshotToken,
        allowLoopback: config.nodeEnv === 'test'
    });
    app.get(SUBSCRIPTIONS_ROUTE + '/telemetry', adminMiddleware, responseHandler(async (req, res) => {
        const result = await telemetry.get(store.list());
        const linked = new Set(store.list().map(row => row.key));
        res.json({ items: result.filter(row => linked.has(row.key)) });
    }));
}

module.exports = function registerRelaySubscriptions(app) {
    if (!config.relayEnabled) return;
    const store = createSubscriptionStore(config.accountsFile, config.sub2apiAccountsUrl);
    const client = createRelaySubscriptionClient(config.sub2apiAccountsUrl, config.sub2apiAdminApiKey,
        { allowLoopback: config.nodeEnv === 'test' });
    const usage = createSubscriptionUsage(client);
    registerManager(app, store, client, usage);
    if (!config.relaySubscriptionUsageEnabled) return;
    registerMonitoring(app, store, usage);
    if (config.relaySubscriptionTelemetryOptIn) registerTelemetry(app, store, client);
};
