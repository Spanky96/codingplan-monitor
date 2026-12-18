'use strict';

const { accountMetadata } = require('./relay-subscription-data');
const { relayAccountBaseUrl } = require('../lib/relay-account-url');
const ACCOUNTS_PATH = '/api/v1/admin/accounts';
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 10000;

class RelayRequestError extends Error {
    constructor(status, reason, message) {
        super(message);
        this.status = status;
        this.reason = reason;
    }
}

const requestFailed = () => new RelayRequestError(502, 'request_failed', '无法读取中转站账号信息，请稍后重试');
const accountMissing = () => new RelayRequestError(404, 'not_found', '中转站账号不存在或不在授权范围内');

function createRelaySubscriptionClient(baseUrl, apiKey, { allowLoopback = false } = {}) {
    const endpoint = relayAccountBaseUrl(baseUrl, { allowLoopback });
    async function request(path, payload, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)) {
        if (!endpoint) throw requestFailed();
        try {
            const response = await fetch(endpoint + path, {
                method: payload ? 'POST' : 'GET', redirect: 'error', signal,
                headers: { 'x-api-key': apiKey, Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}) },
                ...(payload ? { body: JSON.stringify(payload) } : {})
            });
            if (!response.ok) {
                await response.body?.cancel();
                if (response.status === 401 || response.status === 403) {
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
        async telemetryMetadata(id, signal) {
            const { metadata, data } = await accountRecord(id, signal);
            return { ...metadata, priority: data.priority, concurrency: data.concurrency, schedulable: data.schedulable };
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
