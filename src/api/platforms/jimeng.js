'use strict';

// Each bridge owns one official CLI session. No URL or credential comes from account input.
const config = require('../../config');
const { shanghaiDate } = require('../jimeng-day');

function text(value) {
    return typeof value === 'string' ? value.trim() || null : null;
}

function timestamp(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function credit(value) {
    return Number.isFinite(value) && value >= 0 ? value : null;
}

// Keep this separate from the account balance and its observed daily change.
function parseApiCredits(report, updatedAt) {
    const valid = value => Number.isSafeInteger(value) && value >= 0;
    if (!report || report.date !== shanghaiDate(Date.parse(updatedAt)) || !Array.isArray(report.items)) return null;
    const { date, successCount, successCredits, missingCount, failedCount, failedCredits, pendingCount } = report;
    if (![successCount, successCredits, missingCount, failedCount, pendingCount].every(valid) ||
        missingCount > successCount || (successCount === missingCount && successCredits !== 0) ||
        (failedCredits !== null && !valid(failedCredits))) return null;
    const items = [];
    for (const row of report.items.slice(0, 100)) {
        const createdAt = timestamp(row?.createdAt);
        if (!createdAt || shanghaiDate(Date.parse(createdAt)) !== date ||
            !['seedance_2.5', 'seedance_2.0_vip'].includes(row.model) ||
            !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(row.status)) continue;
        items.push({
            createdAt, model: row.model, status: row.status,
            taskSuffix: typeof row.taskSuffix === 'string' && /^[a-f0-9]{8}$/.test(row.taskSuffix) ? row.taskSuffix : null,
            precharged: valid(row.precharged) ? row.precharged : null
        });
    }
    return { date, successCount, successCredits, missingCount, failedCount, failedCredits, pendingCount, items };
}

function parseJimengAccount(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.error) return null;
    const updatedAt = timestamp(raw.updatedAt);
    if (!updatedAt) return null;
    const creditExpirations = Array.isArray(raw.creditExpirations)
        ? raw.creditExpirations.map(item => ({
            credits: credit(item?.credits), expiresAt: timestamp(item?.expiresAt)
        })).filter(item => item.expiresAt && item.credits !== null)
            .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
        : [];
    const apiCredits = parseApiCredits(raw.apiCredits, updatedAt);
    // Keep only display fields. In particular, don't retain arbitrary CLI metadata or its errors.
    return {
        accountId: text(raw.accountId),
        displayName: text(raw.displayName),
        membership: text(raw.membership),
        membershipExpiresAt: timestamp(raw.membershipExpiresAt),
        credits: credit(raw.credits),
        creditExpirations,
        ...(apiCredits && { apiCredits }),
        updatedAt
    };
}

function bridgeRequest(login) {
    const token = login ? config.jimengLoginToken : config.jimengUsageToken;
    if (!config.jimengBridgeUrl || !token) return null;
    let url;
    try {
        url = new URL(config.jimengBridgeUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            return null;
        }
        url.pathname = url.pathname.replace(/\/+$/, '') + (login ? '/v1/login' : '/v1/account');
    } catch {
        return null;
    }
    return fetch(url, {
        method: login ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(15000)
    });
}

async function fetchJimengUsage(account, index) {
    const meta = {
        index, name: account.name, platform: 'jimeng', responsiblePerson: account.responsiblePerson,
        notes: account.notes, isPublic: account.isPublic === true
    };
    const fail = (code, error) => ({ ...meta, success: false, errorCode: code, error, cachedAt: Date.now() });
    const unconfigured = () => fail('configuration', '请在服务端配置即梦网桥地址和只读凭证。');
    try {
        const res = await bridgeRequest(false);
        if (!res) return unconfigured();
        if (res.status === 401 || res.status === 403) {
            await res.body?.cancel();
            return fail('unauthorized', '即梦网桥拒绝访问，请检查服务端只读凭证。');
        }
        const raw = await res.json().catch(() => null);
        if (res.status === 503 && raw?.error?.code === 'login_required') {
            return fail('login_required', '即梦尚未登录或授权已过期，请管理员重新授权。');
        }
        if (!res.ok) return fail('unavailable', '暂时无法获取即梦用量，请稍后重试。');
        const data = parseJimengAccount(raw);
        if (!data) return fail('invalid_response', '即梦网桥未返回有效的账户快照。');
        const expected = text(account.jimengAccountId);
        if (expected && data.accountId !== expected) {
            return fail('account_mismatch', '无法核对绑定的即梦账号 ID，请确认网桥的登录账号。');
        }
        return { ...meta, success: true, data, cachedAt: Date.now() };
    } catch {
        return fail('unavailable', '即梦网桥连接失败，请检查服务状态。');
    }
}

// Only forward an expiring official web link. Device codes stay in the CLI bridge.
function verificationLink(raw) {
    const expiresAt = timestamp(raw?.expiresAt);
    if (!expiresAt || Date.parse(expiresAt) <= Date.now() || typeof raw.verificationUrl !== 'string') return null;
    try {
        const url = new URL(raw.verificationUrl);
        if (url.origin !== 'https://jimeng.jianying.com' || url.username || url.password || url.hash ||
            !['/ai-tool/cli-auth', '/passport/open/scan_user_code/'].includes(url.pathname)) return null;
        for (const [key, value] of url.searchParams) {
            if (/device[-_]?code/i.test(key) || (raw.deviceCode && value.includes(raw.deviceCode))) return null;
        }
        return { verificationUrl: url.href, expiresAt };
    } catch {
        return null;
    }
}

module.exports = { fetchJimengUsage, parseJimengAccount, requestJimengLogin: () => bridgeRequest(true), verificationLink };
