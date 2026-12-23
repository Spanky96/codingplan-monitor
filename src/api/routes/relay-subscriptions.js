'use strict';

const express = require('express');
const config = require('../../config');
const weights = require('../../weights');
const { checkAuth, isAuthed } = require('../auth');
const privacy = require('../privacy');
const { isId, isSubscriptionKey, registeredPlanLabel, OPENAI_PLAN_LABELS, hasUnlimitedFiveHour, weightConfigRecord, userMergesRecord, supportsAutoFast } = require('../relay-subscription-data');
const { createSubscriptionStore } = require('../relay-subscription-store');
const { createRelaySubscriptionClient, RelayRequestError, PAGE_SIZE } = require('../relay-subscription-client');
const { createSubscriptionUsage } = require('../relay-subscription-usage');
const { scheduleMidnight } = require('../weekly-usage');
const { createSubscriptionTelemetry } = require('../relay-subscription-telemetry');
const { createUserUsage, reader, isLan, inScope, CYCLES, guestUsageReport } = require('../relay-user-usage');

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

function adminRecord({ id, name, platform, type, isPublic, planType, weightConfig }) {
    return { id, name, platform, type, isPublic, ...(planType && { planType }), ...(weightConfig && { weightConfig }) };
}

function settingsPatch(body) {
    if (!body || !Object.keys(body).length || Object.keys(body).some(key => key !== 'planType' && key !== 'isPublic' && key !== 'weightConfig')) return null;
    const { isPublic, planType, weightConfig } = body;
    if (isPublic !== undefined && typeof isPublic !== 'boolean') return null;
    if (planType !== undefined && planType !== null && !registeredPlanLabel(planType)) return null;
    if (weightConfig !== undefined && weightConfig !== null && !weightConfigRecord(weightConfig)) return null;
    // weightConfig 归一化后落盘(null=重置回默认权重)
    return { ...body, ...(weightConfig !== undefined && { weightConfig: weightConfig === null ? null : weightConfigRecord(weightConfig) }) };
}

// 已登记 Pro 套餐的 OpenAI 账号没有 5 小时窗口:替换为 unlimited 标记(前端画 ∞)。
function withPlanWindows(row, windows) {
    if (!hasUnlimitedFiveHour(row)) return windows || [];
    return [{ key: 'five_hour', unlimited: true }, ...(windows || []).filter(window => window.key !== 'five_hour')];
}

// 管理员视图:按导入订阅自身的窗口评分(与 /api/weights 同一公式)给出可配置权重。
function subscriptionWeight(row, windows) {
    const cfg = weightConfigRecord(row.weightConfig) || weights.DEFAULT_WEIGHT_CONFIG;
    const score = weights.scoreRelaySubscription({ windows });
    const base = score ? score.weight : null;
    // 耗尽账号权重恒为 0,不受策略 A/D 复活(与本地账号一致)
    return { weight: score && score.exhausted ? 0 : weights.finalWeight(base, cfg), weightBase: base,
        weightExhausted: score ? score.exhausted : false, weightConfig: cfg };
}

function dashboardRecords(rows, readings, { admin, masked, details }) {
    const aliases = new Map();
    return rows.map(row => {
        const count = (aliases.get(row.platform) || 0) + 1;
        aliases.set(row.platform, count);
        const label = privacy.platformLabel(row.platform, row.platform);
        const planLabel = admin ? registeredPlanLabel(row.planType) : undefined;
        const reading = readings.get(row.key) || {};
        const windows = withPlanWindows(row, reading.windows);
        return {
            key: row.key, source: 'relay', name: masked ? label + count : row.name,
            platform: row.platform, type: row.type, ...reading, windows,
            ...(details?.eligible(row) && inScope(reading) && { hasUserUsage: true }),
            ...(admin ? { isPublic: row.isPublic, ...subscriptionWeight(row, windows) } : {}),
            ...(masked ? { privacyMasked: true } : {}),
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

    app.get(SUBSCRIPTIONS_ROUTE, adminMiddleware, enableImport, responseHandler(async (req, res) => {
        // Keep the default list local for callers that only manage monitoring settings.
        const accounts = req.query.fast === '1' ? await client.authorizedLinks(store.list().filter(supportsAutoFast)) : [];
        const byKey = new Map(accounts.map(({ link, metadata }) => [link.key, metadata]));
        const items = store.list().map(row => {
            const item = adminRecord(row);
            const metadata = byKey.get(row.key);
            if (typeof metadata?.autoFast === 'boolean') {
                item.autoFast = metadata.autoFast;
                item.canWriteAutoFast = metadata.canWriteAutoFast;
            }
            return item;
        });
        const planOptions = items.some(row => row.platform === 'openai' && row.type === 'oauth')
            ? Object.entries(OPENAI_PLAN_LABELS).map(([value, label]) => ({ value, label })) : null;
        res.json({ items, ...(planOptions && { planOptions }) });
    }));

    // Fast is a setting of the exact upstream account, independent of local
    // subscription metadata and name-based scheduling weights.
    app.put(SUBSCRIPTIONS_ROUTE + '/:id/fast', adminMiddleware, enableImport, parseBody, responseHandler(async (req, res) => {
        const id = subscriptionId(req.params.id);
        const enabled = req.body?.enabled;
        if (!isId(id) || typeof enabled !== 'boolean' || Object.keys(req.body).length !== 1) {
            return res.status(400).json({ error: '账号 ID 或自动 Fast 设置无效' });
        }
        const link = store.list().find(row => row.id === id);
        if (!link) return res.status(404).json({ error: '未找到监控关联' });
        if (!supportsAutoFast(link)) return res.status(400).json({ error: '此账号不支持自动 Fast' });
        res.json(await client.setAutoFast(link, enabled, () => store.list().some(row => row.key === link.key)));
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

    // 卡片权重胶囊按不透明 key 保存权重配置(看板项不暴露中转站账号 ID)。
    app.put(SUBSCRIPTIONS_ROUTE + '/weight/:key', adminMiddleware, enableImport, parseBody, responseHandler((req, res) => {
        const key = req.params.key;
        const body = req.body;
        const changes = settingsPatch({ weightConfig: body && body.weightConfig });
        const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
        if (!isSubscriptionKey(key) || fields.length !== 1 || fields[0] !== 'weightConfig' || !changes) {
            return res.status(400).json({ error: '权重配置无效' });
        }
        const row = store.list().find(link => link.key === key);
        if (!row) return res.status(404).json({ error: '未找到监控关联' });
        store.update(row.id, { weightConfig: changes.weightConfig });
        res.json({ success: true });
    }));

    // 用户用量合并配置(管理员,按不透明 key):[{users:[真实用户名...], showname}]。
    // userMerges: null/[] = 清空。看板项不暴露中转站账号 ID,与权重配置同一套 key 语义。
    app.put(SUBSCRIPTIONS_ROUTE + '/user-merges/:key', adminMiddleware, enableImport, parseBody, responseHandler((req, res) => {
        const key = req.params.key;
        const body = req.body;
        const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
        if (!isSubscriptionKey(key) || fields.length !== 1 || fields[0] !== 'userMerges') {
            return res.status(400).json({ error: '合并配置无效' });
        }
        const raw = body.userMerges;
        const merges = raw === null ? null : userMergesRecord(raw);
        if (raw !== null && merges === undefined) return res.status(400).json({ error: '合并配置格式无效' });
        const row = store.list().find(link => link.key === key);
        if (!row) return res.status(404).json({ error: '未找到监控关联' });
        store.update(row.id, { userMerges: merges?.length ? merges : null });
        res.json({ success: true });
    }));
}

function registerMonitoring(app, store, usage, details) {
    app.post(SUBSCRIPTIONS_ROUTE + '/refresh', adminMiddleware, parseBody, responseHandler(async (req, res) => {
        const key = req.body?.key;
        if (!isSubscriptionKey(key)) return res.status(400).json({ error: '监控标识无效' });
        const row = store.list().find(link => link.key === key);
        if (!row) return res.status(404).json({ error: '未找到监控关联' });
        const readings = await usage.get([row], true, { manual: true });
        const current = store.list().find(link => link.key === key);
        if (!current) return res.status(404).json({ error: '未找到监控关联' });
        const [item] = dashboardRecords([current], readings, { admin: true, masked: false, details });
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
        // hasUserUsage(详情入口)的可见面与管理员一致:管理员内外网都能打开分用户明细,
        // 普通用户仍仅限局域网(路由侧再校验一次)
        const items = dashboardRecords(current, readings, { admin, masked, details: (admin || isLan(req)) ? details : null });
        // Resolve a shortcut only against this viewer's eligible dashboard rows.
        // Keep the subscription IDs out of the payload and the report endpoint.
        const target = typeof req.query.detail === 'string' ? subscriptionId(req.query.detail) : NaN;
        const match = isId(target) && items.find((item, i) => item.hasUserUsage && current[i].id === target);
        res.json({ items, ...(match && { detailKey: match.key }) });
    }));
}

function registerUserUsage(app, store, usage, details) {
    app.get(SUBSCRIPTIONS_ROUTE + '/:key/user-usage', dashboardMiddleware, responseHandler(async (req, res) => {
        const admin = isAuthed(req);
        // 分用户明细的可见面:管理员内外网都可看(带密码鉴权);普通用户仅限局域网直连
        if (!isLan(req) && !admin) return res.status(403).json({ error: '用户用量仅限管理员或局域网查看' });
        const { cycle, period } = req.query;
        if ((cycle !== undefined && !CYCLES.includes(cycle)) ||
            (period !== undefined && (typeof period !== 'string' || !/^\d{1,15}$/.test(period)))) {
            return res.status(400).json({ error: '查询周期无效' });
        }
        const link = () => store.list().find(row => row.key === req.params.key &&
            details.eligible(row) && (row.isPublic || admin));
        const missing = () => res.status(404).json({ error: '未找到监控关联' });
        const row = link();
        if (!row) return missing();
        const reading = (await usage.get([row])).get(row.key);
        if (!inScope(reading) || !link()) return missing();
        let result;
        try {
            result = await details.report(row, cycle, period, false);
        } catch {
            return res.status(502).json({ error: '分用户用量暂时不可用，请稍后重试' });
        }
        const current = link();
        if (!current) return missing();
        if (!result) return res.status(404).json({ error: '未找到该周期的用量' });
        // 读取期间管理员可能更新了规则，按最新配置合并，最后再替换为匿名序号。
        const rules = current.userMerges || [];
        if (admin) return res.json({ ...result, userMerges: rules });
        const masked = privacy.forcedPrivacy({ headers: req.headers, socket: req.socket });
        res.json(guestUsageReport(result, rules, masked));
    }));
    details.start(store, usage);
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

// 注册后的监控句柄(store + 用量缓存),以返回值交给 /api/weights,避免模块级可变状态。
let monitor = null;

// 导入订阅的权重条目:{name, weight}(管理员口径,含私有项)。
// 只从已有读数导出,不等待任何上游请求;中转站 WeightSyncService 按名称前缀匹配后作用于对应账号。
// 只导出确实观测到额度窗口的读数:读数为空(尚未读成功、读取失败、无权限)时不下结论,
// 中转站沿用上次同步的权重——否则一次瞬时失败就会把耗尽(0)的账号按默认权重放回调度。
// 窗口全部过期的读数仍导出(默认权重),让被清零的账号在重置后能恢复。
function subscriptionWeightEntries() {
    if (!monitor) return [];
    const rows = monitor.store.list();
    const readings = monitor.usage.peek(rows);
    // 读数到期的订阅在后台补新,下一次轮询生效;本次响应仍用现有读数
    monitor.usage.refresh(rows);
    return dashboardRecords(rows.filter(row => observed(readings.get(row.key))), readings, { admin: true, masked: false })
        .filter(row => Number.isFinite(row.weight))
        .map(row => ({ name: row.name, weight: row.weight }));
}

function observed(reading) {
    return !!reading && Array.isArray(reading.windows) && reading.windows.length > 0;
}

module.exports = function registerRelaySubscriptions(app) {
    if (!config.relayEnabled) return;
    const store = createSubscriptionStore(config.accountsFile, config.sub2apiAccountsUrl);
    const client = createRelaySubscriptionClient(config.sub2apiAccountsUrl, config.sub2apiAdminApiKey,
        { allowLoopback: config.nodeEnv === 'test' });
    const usage = createSubscriptionUsage(client, config.accountsFile + '.relay-day.json');
    registerManager(app, store, client, usage);
    if (!config.relaySubscriptionUsageEnabled) return;
    // 即使没人打开看板也在北京时间零点读取中转站快照，沿用批量查询及并发去重。
    scheduleMidnight(async () => usage.get(store.list(), true));
    let details;
    if (config.relayUserUsageIds.length && config.relaySnapshotToken) {
        details = createUserUsage({
            accountsFile: config.accountsFile, ids: config.relayUserUsageIds,
            monthAnchors: config.relayMonthAnchors, directIds: config.relayDirectUsageIds,
            directChargeRates: config.relayDirectChargeRates, monthlyFees: config.relayMonthlyFees,
            probe: config.relayUserUsageIdleProbe ? client.refreshIdleQuota : null,
            read: reader(config.sub2apiBaseUrl, config.relaySnapshotToken)
        });
        registerUserUsage(app, store, usage, details);
    }
    registerMonitoring(app, store, usage, details);
    if (config.relaySubscriptionTelemetryOptIn) registerTelemetry(app, store, client);
    monitor = { store, usage };
    return subscriptionWeightEntries;
};
