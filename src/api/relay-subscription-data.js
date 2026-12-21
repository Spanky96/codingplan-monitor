'use strict';

const weights = require('../weights');

const WINDOW_KEYS = Object.freeze([
    'five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_fable', 'thirty_day',
    'gemini_shared_daily', 'gemini_pro_daily', 'gemini_flash_daily',
    'gemini_shared_minute', 'gemini_pro_minute', 'gemini_flash_minute'
]);
const MAX_NAME_LENGTH = 256;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RELAY_KEY = /^relay-[0-9a-f-]{36}$/;
const OPENAI_PLAN_LABELS = Object.freeze({ prolite: 'Pro $100', pro: 'Pro $200', promax: 'Pro $500' });

// 已登记套餐(Pro $100/$200/$500 均为 Pro 档)的 OpenAI 账号没有 5 小时窗口,
// 用量侧按无限额度处理;未登记套餐(如 Plus)保持原样。
function hasUnlimitedFiveHour(account) {
    return account.platform === 'openai' && typeof account.planType === 'string' && Object.hasOwn(OPENAI_PLAN_LABELS, account.planType);
}

function registeredPlanLabel(planType) {
    return typeof planType === 'string' && Object.hasOwn(OPENAI_PLAN_LABELS, planType) ? OPENAI_PLAN_LABELS[planType] : undefined;
}

function supportsRegisteredPlan(account) {
    return account.platform === 'openai' && account.type === 'oauth';
}

function supportsAutoFast(account) {
    return account.platform === 'openai' && ['oauth', 'setup-token', 'apikey'].includes(account.type);
}

function isId(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function isSubscriptionKey(key) {
    return typeof key === 'string' && RELAY_KEY.test(key);
}

function accountMetadata(row) {
    if (!row || !isId(row.id) || typeof row.name !== 'string' || !row.name.trim()
        || typeof row.platform !== 'string' || !SLUG.test(row.platform)
        || typeof row.type !== 'string' || !SLUG.test(row.type)) return null;
    return {
        id: row.id,
        name: row.name.trim().slice(0, MAX_NAME_LENGTH),
        platform: row.platform,
        type: row.type,
        status: typeof row.status === 'string' && SLUG.test(row.status) ? row.status : 'unknown'
    };
}

// weightConfig 归一化(复用 /api/weights 同一校验):合法对象 → 完整 {defaultWeight,strategy,value};
// 缺省/非法 → null(不落盘,行为等同默认权重)。
function weightConfigRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return weights.getWeightConfig({ weightConfig: value });
}

// 用户用量合并配置归一化:[{users:[真实用户名...], showname:展示名}]。
// 名称按上游快照的 label 口径 trim+截断(与 normalizeUsers 一致),条目内去重;
// 非法结构返回 undefined;合法返回数组(可为空=清空)。展示名/成员上限防配置膨胀。
function userMergesRecord(value) {
    if (!Array.isArray(value) || value.length > 20) return undefined;
    const merges = [];
    for (const entry of value) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
        const showname = typeof entry.showname === 'string' ? entry.showname.trim().slice(0, 100) : '';
        const users = Array.isArray(entry.users)
            ? [...new Set(entry.users.map(name => typeof name === 'string' ? name.trim().slice(0, 100) : '').filter(Boolean))]
            : null;
        if (!showname || !users || !users.length) return undefined;
        merges.push({ users, showname });
    }
    return merges;
}

function importRecord(row) {
    const metadata = accountMetadata(row);
    if (!metadata || typeof row.isPublic !== 'boolean' || !isSubscriptionKey(row.key)
        || typeof row.relay !== 'string' || !/^[a-f0-9]{64}$/.test(row.relay)) return null;
    const planType = supportsRegisteredPlan(metadata) && registeredPlanLabel(row.planType) ? row.planType : undefined;
    const weightConfig = row.weightConfig === undefined ? undefined : weightConfigRecord(row.weightConfig);
    const userMerges = row.userMerges === undefined ? undefined : userMergesRecord(row.userMerges);
    return { ...metadata, key: row.key, relay: row.relay, isPublic: row.isPublic,
        ...(planType && { planType }), ...(weightConfig && { weightConfig }),
        ...(userMerges?.length && { userMerges }) };
}

function quotaWindow(key, window, platform) {
    if (!window || !Number.isFinite(window.utilization) || window.utilization < 0) return null;
    const reset = typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : NaN;
    // OpenAI can emit a 0% stats-only placeholder even when no quota was observed.
    if (platform === 'openai' && !Number.isFinite(reset) && window.utilization === 0) return null;
    return {
        key, usedPercent: window.utilization, resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
        ...(Number.isSafeInteger(window.used_requests) && window.used_requests >= 0 ? { usedRequests: window.used_requests } : {}),
        ...(isId(window.limit_requests) ? { limitRequests: window.limit_requests } : {})
    };
}

function quotaWindows(usage, platform) {
    return WINDOW_KEYS.map(key => quotaWindow(key, usage[key], platform)).filter(Boolean);
}

module.exports = { isId, isSubscriptionKey, accountMetadata, importRecord, quotaWindows, registeredPlanLabel, supportsRegisteredPlan, supportsAutoFast, OPENAI_PLAN_LABELS, hasUnlimitedFiveHour, weightConfigRecord, userMergesRecord };
