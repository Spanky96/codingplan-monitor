'use strict';

const { relayAccountBaseUrl } = require('../lib/relay-account-url');
const { REQUEST_TIMEOUT_MS } = require('./relay-subscription-client');
const { isId } = require('./relay-subscription-data');

const CAPACITY_TTL_MS = 25_000;
const TOKENS_TTL_MS = 55_000;
const SCOPE_PARALLELISM = 8;
const MAX_MODEL_LENGTH = 200;

function snapshotReader(baseUrl, path, ttl, normalize, token) {
    let pending;
    let sample;
    return async function snapshot() {
        if (sample && Date.now() - sample.at < ttl && Date.now() < sample.endsAt) return sample.data;
        if (pending) return pending;
        pending = (async () => {
            const url = new URL(baseUrl + path);
            if (token) url.searchParams.set('token', token);
            let data = null;
            let endsAt = Infinity;
            try {
                const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
                if (!response.ok) await response.body?.cancel();
                else {
                    const body = await response.json();
                    if (body?.code === 0) {
                        data = normalize(body.data);
                        if (data?.endsAt) endsAt = data.endsAt;
                    }
                }
            } catch (_) { /* Never expose request URLs or upstream errors. */ }
            sample = { data, endsAt, at: Date.now() };
            return data;
        })().finally(() => { pending = null; });
        return pending;
    };
}

function capacityProjection(snapshot, metadata, topAvailable) {
    const total = snapshot?.concurrency ?? metadata.concurrency;
    if (!Number.isSafeInteger(total) || total < 0) return null;
    const measured = snapshot?.concurrency_available ?? topAvailable;
    const current = snapshot?.current_concurrency;
    // current_concurrency 来自中转站 Redis 槽位计数,是有测量意义的真实值;
    // 0 也照实显示(此前只有带 concurrency_available=true 才认 0,导致显示「—」),
    // 仅当快照显式声明未测量(false)时保留未知。
    const known = Number.isSafeInteger(current) && current >= 0 && measured !== false;
    const enabled = typeof snapshot?.effective_schedulable === 'boolean' ? snapshot.effective_schedulable
        : metadata.status === 'active' && metadata.schedulable === true;
    return { current: known ? current : null, total, enabled };
}

function normalizeTokens(snapshot) {
    const start = Date.parse(snapshot?.day_start);
    const end = Date.parse(snapshot?.day_end);
    const now = Date.now();
    if (!Array.isArray(snapshot?.rows) || !(start <= now && now < end)) return null;
    const byId = new Map();
    for (const row of snapshot.rows) {
        if (!isId(row?.account_id) || !Number.isSafeInteger(row.total_tokens) || row.total_tokens < 0) continue;
        const models = byId.get(row.account_id) || new Map();
        const model = typeof row.model === 'string' ? row.model.trim().slice(0, MAX_MODEL_LENGTH) || '未知模型' : '未知模型';
        models.set(model, (models.get(model) || 0) + row.total_tokens);
        byId.set(row.account_id, models);
    }
    const totals = new Map(Array.from(byId, ([id, values]) => [id, {
        total: Array.from(values.values()).reduce((sum, value) => sum + value, 0),
        models: Array.from(values, ([model, total]) => ({ model, total })).sort((a, b) => b.total - a.total),
        dayEnd: new Date(end).toISOString()
    }]));
    return { totals, endsAt: end };
}

function normalizeCapacity(snapshot) {
    if (!Array.isArray(snapshot?.accounts)) return null;
    const accounts = new Map(snapshot.accounts.filter(row => isId(row?.id)).map(row => [row.id, {
        platform: row.platform, current_concurrency: row.current_concurrency, concurrency: row.concurrency,
        effective_schedulable: row.effective_schedulable, weight: row.weight, concurrency_available: row.concurrency_available
    }]));
    return { accounts, concurrencyAvailable: snapshot.concurrency_available };
}

function makeTelemetryItem(link, metadata, snapshot, tokens, topAvailable) {
    const capacity = capacityProjection(snapshot, metadata, topAvailable);
    const priority = metadata.priority;
    const weight = snapshot?.weight;
    return {
        key: link.key,
        ...(capacity && { capacity }),
        ...(Number.isSafeInteger(priority) && priority >= 0 && { priority }),
        ...(Number.isFinite(weight) && weight >= 0 && { weight }),
        ...(tokens && { tokens })
    };
}

function createSubscriptionTelemetry({ baseUrl, client, token, allowLoopback = false }) {
    const endpoint = relayAccountBaseUrl(baseUrl, { allowLoopback });
    const readCapacity = snapshotReader(endpoint, '/api/weight-snapshot', CAPACITY_TTL_MS, normalizeCapacity);
    const readTokens = token && snapshotReader(endpoint, '/api/account-token-snapshot', TOKENS_TTL_MS, normalizeTokens, token);
    const verifying = new Map();

    function verify(link, signal) {
        if (!verifying.has(link.key)) {
            verifying.set(link.key, client.telemetryMetadata(link.id, signal).then(metadata => {
                return metadata.platform === link.platform && metadata.type === link.type ? metadata : null;
            }).catch(() => null).finally(() => verifying.delete(link.key)));
        }
        return verifying.get(link.key);
    }

    async function authorize(links) {
        const permitted = [];
        const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        for (let offset = 0; offset < links.length && !signal.aborted; offset += SCOPE_PARALLELISM) {
            const batch = links.slice(offset, offset + SCOPE_PARALLELISM);
            const results = await Promise.all(batch.map(async link => ({ link, metadata: await verify(link, signal) })));
            permitted.push(...results.filter(row => row.metadata));
        }
        return permitted;
    }

    async function get(links) {
        if (!endpoint || !links.length) return [];
        const permitted = await authorize(links);
        if (!permitted.length) return [];
        const [capacity, tokens] = await Promise.all([readCapacity(), readTokens ? readTokens() : null]);
        return permitted.map(({ link, metadata }) => {
            const candidate = capacity?.accounts.get(link.id);
            const snapshot = candidate?.platform === link.platform ? candidate : null;
            const totals = tokens?.endsAt > Date.now() && !(candidate && !snapshot) ? tokens.totals.get(link.id) : null;
            return makeTelemetryItem(link, metadata, snapshot, totals, capacity?.concurrencyAvailable);
        });
    }

    return { get };
}

module.exports = { createSubscriptionTelemetry };
