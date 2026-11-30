'use strict';
const { windowsOf } = require('./planner');
const { accountType } = require('./account-types');
const { weeklyLead, FLASH_LEAD } = require('./adaptation');
const { fastBurn } = require('./priority');

const CHOICES = ['auto', 'flash', 'original'];
// The automatic trigger is adjustable: Flash starts this many percentage points
// past the work waterline. Negative values downgrade early to spare quota,
// positive ones hold the original mapping longer; the old default was +5.
const LEAD_MIN = -50, LEAD_MAX = 50;
const tenth = n => Math.round(n * 10) / 10;
// Per-subscription model mapping. A missing entry judges automatically; the
// previous global policy shape converts on read until the next console save.
const original = { accounts: {} };
// A persisted plan older than this no longer proves an account is burning.
const BURN_FRESH_MS = 300000;

function eligible(account, config) {
    return (account.platform || 'glm') === 'glm' && accountType(config, account) !== 'paid';
}

// Resolve every eligible account to an explicit choice. Legacy input keeps the
// same meaning: all-Flash, original mapping, or automatic with manual pins.
// Saved policies always carry the threshold; anything unreadable falls back
// to the long-standing five-point mark, and out-of-range input clamps.
function flashLeadOf(policy) {
    const lead = policy && policy.flashLead;
    return Number.isFinite(lead) ? tenth(Math.max(LEAD_MIN, Math.min(LEAD_MAX, lead))) : FLASH_LEAD;
}

function normalize(policy, accounts, config) {
    const result = {};
    accounts.filter(a => eligible(a, config)).forEach(a => {
        const pinned = policy && policy.accounts && policy.accounts[a.name];
        if (CHOICES.includes(pinned)) result[a.name] = pinned;
        else if (policy && Array.isArray(policy.flashAccounts))
            result[a.name] = policy.mode === 'all' || policy.flashAccounts.includes(a.name) ? 'flash'
                : policy.mode === 'original' ? 'original' : 'auto';
        else result[a.name] = 'auto';
    });
    return { accounts: result, flashLead: flashLeadOf(policy) };
}

// A plan row that is actively spending its window to finish the week (a manual
// burn or a card-backed acceleration) must keep the original mapping: Flash
// barely moves the weekly meter, so a Flash-mapped burn would never reach the
// reset it is burning towards. Stale or disabled plans carry no such evidence.
function burning(state, name, now) {
    const plan = state.plan;
    if (!plan || !state.config.enabled || now - plan.generatedAt > BURN_FRESH_MS) return false;
    const row = plan.rows.find(r => r.name === name);
    return !!row && fastBurn(row, false);
}

function automatic(state, account, index, getUsage, now, flashLead) {
    const u = getUsage(index);
    // Permit the original mapping only on a trustworthy sample from this account.
    if (!u || !u.success || u.name !== account.name || !(u.cachedAt <= now && now - u.cachedAt <= state.config.staleAfterSeconds * 1000)) return true;
    const week = windowsOf(u).find(w => w.type === 'week');
    const lead = weeklyLead(week, now);
    return lead == null || lead >= flashLead || week.used >= 100;
}

function targets(state, accounts, getUsage, now) {
    const settings = normalize(state.glmModelPolicy, accounts, state.config);
    const result = Object.create(null);
    accounts.forEach((a, i) => {
        if (!eligible(a, state.config)) return;
        const choice = settings.accounts[a.name] || 'auto';
        result[a.name] = choice === 'flash' ||
            (choice === 'auto' && !burning(state, a.name, now) &&
                automatic(state, a, i, getUsage, now, settings.flashLead));
    });
    return result;
}

// Accounts that still judge by quota need fresh readings even when the
// scheduler itself is off; pinned mappings never do. No policy means the
// console never saved one, and nothing consumes those judgments yet.
function autoNames(policy, accounts, config) {
    if (!policy) return [];
    const settings = normalize(policy, accounts, config);
    return Object.keys(settings.accounts).filter(name => settings.accounts[name] === 'auto');
}

function validate(settings, accounts, config) {
    if (!settings || typeof settings !== 'object') throw new Error('请为每个智谱套餐账号选择模型策略');
    const globalShape = Array.isArray(settings.flashAccounts);
    if (!globalShape && (!settings.accounts || typeof settings.accounts !== 'object' || Array.isArray(settings.accounts)))
        throw new Error('请为每个智谱套餐账号选择模型策略');
    // A console tab cached before this upgrade still submits the global policy.
    const input = globalShape ? normalize(settings, accounts, config).accounts : settings.accounts;
    const rawLead = settings.flashLead;
    let flashLead = FLASH_LEAD;
    if (rawLead != null && rawLead !== '') {
        const lead = Number(rawLead);
        if (!Number.isFinite(lead) || lead < LEAD_MIN || lead > LEAD_MAX)
            throw new Error('自动降级阈值须为 -50～50 之间的数字');
        flashLead = tenth(lead);
    }
    const result = {};
    accounts.filter(a => eligible(a, config)).forEach(a => {
        const choice = input[a.name];
        if (choice == null || choice === 'auto') return;
        if (!CHOICES.includes(choice)) throw new Error('模型策略无效：' + a.name);
        result[a.name] = choice;
    });
    return { accounts: result, flashLead };
}

module.exports = { original, eligible, normalize, validate, targets, autoNames, LEAD_MIN, LEAD_MAX };
