'use strict';
const { windowsOf } = require('./planner');
const { accountType } = require('./account-types');
const { matchKey } = require('./channels');
const { weeklyLead, FLASH_LEAD } = require('./adaptation');
const { fastBurn } = require('./priority');

const CHOICES = ['auto', 'flash', 'original'];
// The weight snapshot has no group names. This relay's private group is #3.
const PRIVATE_GROUP_ID = 3;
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
    if (burning(state, account.name, now)) return { flash: false, reason: 'fast_burn' };
    const u = getUsage(index);
    // Permit the original mapping only on a trustworthy sample from this account.
    if (!u || !u.success || u.name !== account.name || !(u.cachedAt <= now && now - u.cachedAt <= state.config.staleAfterSeconds * 1000))
        return { flash: true, reason: 'usage_unavailable' };
    const week = windowsOf(u).find(w => w.type === 'week');
    const lead = weeklyLead(week, now);
    if (lead == null) return { flash: true, reason: 'usage_unavailable' };
    if (week.used >= 100) return { flash: true, reason: 'weekly_exhausted' };
    if (lead >= flashLead) return { flash: true, reason: 'threshold_met' };
    return { flash: false, reason: 'below_threshold' };
}

function mappingDecisions(state, accounts, getUsage, now) {
    const settings = normalize(state.glmModelPolicy, accounts, state.config);
    const targets = Object.create(null), rules = Object.create(null);
    accounts.forEach((a, i) => {
        if (!eligible(a, state.config)) return;
        const mode = settings.accounts[a.name];
        if (mode === 'auto') {
            const { flash, reason } = automatic(state, a, i, getUsage, now, settings.flashLead);
            targets[a.name] = flash;
            rules[a.name] = { mode, reason, flash_lead: settings.flashLead, stale_after_seconds: state.config.staleAfterSeconds };
        } else {
            targets[a.name] = mode === 'flash';
            rules[a.name] = { mode };
        }
    });
    const exclusions = Object.fromEntries(Object.entries(state.glmFlashExclusions || {})
        .filter(([, entry]) => Object.hasOwn(rules, entry.subscription)));
    return { glm_flash: targets, glm_flash_rules: rules, glm_flash_edit_version: 1, glm_flash_exclusions: exclusions };
}

function setChannelGroups(state, channelID, subscription, groups) {
    const entries = state.glmFlashExclusions || (state.glmFlashExclusions = {});
    if (groups.length) entries[channelID] = { subscription, group_ids: [...new Set(groups)].sort((a, b) => a - b) };
    else delete entries[channelID];
}

// Read the same per-channel exceptions the relay edits. A separate global flag
// would miss existing exclusions and overwrite later edits on the relay.
function privateGroupChannels(state, accounts, relay) {
    const names = accounts.map(a => a.name);
    const plans = new Set(accounts.filter(a => eligible(a, state.config)).map(a => a.name));
    const channels = new Map();
    for (const ch of relay.accounts) {
        if (!Number.isSafeInteger(ch.id) || ch.id <= 0 || typeof ch.name !== 'string') continue;
        if (ch.platform && !['anthropic', 'zhipu', 'glm'].includes(ch.platform)) continue;
        // Resolve the longest prefix before checking eligibility (e.g. glm1 vs paid glm10).
        const subscription = ch.matched_key || matchKey(names, ch.name.trim());
        if (!plans.has(subscription)) continue;
        const entry = state.glmFlashExclusions?.[ch.id];
        const groups = entry?.subscription === subscription ? entry.group_ids : [];
        channels.set(ch.id, { subscription, groups, excluded: groups.includes(PRIVATE_GROUP_ID) });
    }
    return channels;
}

function privateGroupStatus(state, accounts, relay) {
    if (relay.glm_flash_version !== 1 || !relay.weight_sync_enabled) return null;
    const channels = privateGroupChannels(state, accounts, relay);
    return { total: channels.size, excluded: [...channels.values()].filter(ch => ch.excluded).length };
}

function updatePrivateGroup(state, accounts, relay, excluded) {
    const channels = privateGroupChannels(state, accounts, relay);
    if (!channels.size) throw new Error('未匹配到智谱套餐渠道，请检查中转站权重同步');
    let changed = 0;
    for (const [id, ch] of channels) {
        if (ch.excluded === excluded) continue;
        const groups = excluded ? [...ch.groups, PRIVATE_GROUP_ID] : ch.groups.filter(g => g !== PRIVATE_GROUP_ID);
        setChannelGroups(state, id, ch.subscription, groups);
        changed++;
    }
    return changed;
}

// A relay edits one subscription mode and/or one channel's group exceptions.
// Keep exceptions independent of full-policy saves by existing monitor consoles.
function updateChannelPolicy(state, accounts, change) {
    const { subscription, channel_id: channelID, mode, excluded_group_ids: groups } = change || {};
    const settings = normalize(state.glmModelPolicy, accounts, state.config);
    if (typeof subscription !== 'string' || !Object.hasOwn(settings.accounts, subscription)) throw new Error('未找到匹配的智谱订阅');
    if (!Number.isSafeInteger(channelID) || channelID < 1 || (mode === undefined && groups === undefined))
        throw new Error('缺少有效的渠道或策略变更');
    if (mode !== undefined && !CHOICES.includes(mode)) throw new Error('无效的模型策略模式');
    if (groups !== undefined && (!Array.isArray(groups) || groups.some(id => !Number.isSafeInteger(id) || id <= 0)))
        throw new Error('排除分组必须为有效的分组 ID');
    if (mode !== undefined) settings.accounts[subscription] = mode;
    state.glmModelPolicy = validate(settings, accounts, state.config);
    if (groups !== undefined) setChannelGroups(state, channelID, subscription, groups);
}

function targets(state, accounts, getUsage, now) {
    return mappingDecisions(state, accounts, getUsage, now).glm_flash;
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

module.exports = { original, eligible, normalize, validate, targets, mappingDecisions, updateChannelPolicy,
    privateGroupStatus, updatePrivateGroup, autoNames, LEAD_MIN, LEAD_MAX };
