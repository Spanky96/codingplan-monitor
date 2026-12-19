'use strict';

const { accountMetadata, supportsAutoFast } = require('./relay-subscription-data');
const { relayAccountBaseUrl } = require('../lib/relay-account-url');
const ACCOUNTS_PATH = '/api/v1/admin/accounts';
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 10000;
const SCOPE_PARALLELISM = 8;

class RelayRequestError extends Error {
    constructor(status, reason, message) {
        super(message);
        this.status = status;
        this.reason = reason;
    }
}

const requestFailed = () => new RelayRequestError(502, 'request_failed', '无法读取中转站账号信息，请稍后重试');
const accountMissing = () => new RelayRequestError(404, 'not_found', '中转站账号不存在或不在授权范围内');
const fastDenied = () => new RelayRequestError(403, 'permission', '此账号只读，请检查中转站 accounts.fast.write 权限');
const fastUnknown = () => new RelayRequestError(502, 'fast_unknown', '未能确认中转站的自动 Fast 设置，请重新读取');

function createRelaySubscriptionClient(baseUrl, apiKey, { allowLoopback = false } = {}) {
    const endpoint = relayAccountBaseUrl(baseUrl, { allowLoopback });
    async function request(path, payload, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS), method = payload ? 'POST' : 'GET') {
        if (!endpoint) throw requestFailed();
        try {
            const response = await fetch(endpoint + path, {
                method, redirect: 'error', signal,
                headers: { 'x-api-key': apiKey, Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
                ...(payload ? { body: JSON.stringify(payload) } : {})
            });
            if (!response.ok) {
                await response.body?.cancel();
                if (response.status === 401 || response.status === 403) {
                    if (method === 'PUT') throw fastDenied();
                    throw new RelayRequestError(502, 'permission', '中转站拒绝访问，请检查受限管理密钥的读取权限');
                }
                if (response.status === 404) throw accountMissing();
                throw requestFailed();
            }
            const result = await response.json();
            if (result?.code !== 0 || !result.data || typeof result.data !== 'object') throw requestFailed();
            return result.data;
        } catch (error) {
            if (error instanceof RelayRequestError) throw error;
            throw requestFailed();
        }
    }

    async function accountRecord(id, signal) {
        const data = await request(ACCOUNTS_PATH + '/' + id, undefined, signal);
        const metadata = accountMetadata(data);
        if (!metadata || metadata.id !== id) throw requestFailed();
        return { metadata, data };
    }

    // Read only the fields needed by management and administrator telemetry.
    // An absent flag means the gateway has not advertised this capability.
    async function linkedMetadata(link, signal) {
        const { metadata, data } = await accountRecord(link.id, signal);
        if (metadata.platform !== link.platform || metadata.type !== link.type) return null;
        const fast = supportsAutoFast(link) && typeof data.openai_auto_fast === 'boolean'
            && typeof data.can_write_openai_auto_fast === 'boolean';
        return { ...metadata, priority: data.priority, concurrency: data.concurrency, schedulable: data.schedulable,
            ...(fast && { autoFast: data.openai_auto_fast, canWriteAutoFast: data.can_write_openai_auto_fast }) };
    }

    const verifying = new Map();
    function verify(link, signal) {
        if (!verifying.has(link.key)) {
            const pending = linkedMetadata(link, signal).catch(() => null).finally(() => {
                if (verifying.get(link.key) === pending) verifying.delete(link.key);
            });
            verifying.set(link.key, pending);
        }
        return verifying.get(link.key);
    }

    return {
        async discover(page, search) {
            const query = new URLSearchParams({ page, page_size: PAGE_SIZE });
            if (search) query.set('search', search);
            const data = await request(ACCOUNTS_PATH + '?' + query);
            if (!Array.isArray(data.items) || !Number.isSafeInteger(data.pages) || data.pages < 1
                || !Number.isSafeInteger(data.total) || data.total < 0) throw requestFailed();
            return { items: data.items.map(accountMetadata).filter(Boolean), page, pages: data.pages, total: data.total };
        },
        async account(id) {
            return (await accountRecord(id)).metadata;
        },
        async authorizedLinks(links) {
            const permitted = [];
            const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            for (let offset = 0; offset < links.length && !signal.aborted; offset += SCOPE_PARALLELISM) {
                const batch = links.slice(offset, offset + SCOPE_PARALLELISM);
                const results = await Promise.all(batch.map(async link => ({ link, metadata: await verify(link, signal) })));
                permitted.push(...results.filter(row => row.metadata));
            }
            return permitted;
        },
        async setAutoFast(link, enabled, stillLinked) {
            const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            // Never PUT to an old relay that might ignore unknown fields. Recheck the
            // live scope independently of any in-flight telemetry request.
            const metadata = await linkedMetadata(link, signal);
            if (!metadata || metadata.autoFast === undefined) {
                throw new RelayRequestError(409, 'unsupported', '账号类型已变更或中转站尚不支持自动 Fast');
            }
            if (!metadata.canWriteAutoFast) throw fastDenied();
            if (!stillLinked()) throw accountMissing();
            try {
                const result = await request(ACCOUNTS_PATH + '/' + link.id, { openai_auto_fast: enabled }, signal, 'PUT');
                if (result.id !== link.id || result.openai_auto_fast !== enabled) throw fastUnknown();
                return { enabled: result.openai_auto_fast };
            } catch (error) {
                if (error.status === 403 || error.status === 404) throw error;
                throw fastUnknown();
            } finally {
                verifying.delete(link.key);
            }
        },
        // Only the opted-in background collector can request a quota-only
        // refresh. Interactive refreshes continue to use the passive batch.
        async refreshIdleQuota(id) {
            const data = await request(ACCOUNTS_PATH + '/usage/batch', { account_ids: [id], force: true });
            const result = data.usage?.[id];
            if (data.errors?.[id] || !result || result.error_code || result.error) throw requestFailed();
        },
        async usage(ids, signal) {
            const result = await request(ACCOUNTS_PATH + '/usage/batch', { account_ids: ids, force: false }, signal);
            if (!result.usage || typeof result.usage !== 'object' || Array.isArray(result.usage)
                || (result.errors && (typeof result.errors !== 'object' || Array.isArray(result.errors)))) throw requestFailed();
            return result;
        }
    };
}

module.exports = { createRelaySubscriptionClient, RelayRequestError, PAGE_SIZE, REQUEST_TIMEOUT_MS };
