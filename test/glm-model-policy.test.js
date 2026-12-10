'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { targets, mappingDecisions, validate, normalize, autoNames, LEAD_MIN, LEAD_MAX } = require('../src/scheduler/glm-model-policy');
const now = Date.parse('2026-11-23T08:00:00+08:00'); // Monday at the start of a work week
const accounts = [{name: 'managed'}, {name: 'unmanaged'}, {name: 'paid'}, {name: 'other', platform: 'minimax'}];
const config = { enabled: true, staleAfterSeconds: 600, accounts: [{name:'managed',role:'primary'},{name:'paid',role:'paid'}] };
const state = { config, plan: null };
const legacy = (mode, pins = []) => ({mode, flashAccounts: pins});
const perAccount = map => ({accounts: map});
function decisions(policy, used, changes = {}, overrides = {}) {
    const s = { ...state, glmModelPolicy: policy, ...changes };
    return { ...targets(s, accounts, i => ({
        name: accounts[i].name, cachedAt: now, success:true,
        data:{limits:[{type:'TOKENS_LIMIT',unit:6,percentage:used,nextResetTime:now + 7*86400000}]}, ...overrides
    }), now) };
}
test('synced rule describes the same decision as the routing flag', () => {
    const policy = { accounts: { unmanaged: 'original' }, flashLead: -2.5 };
    const input = { ...state, glmModelPolicy: policy };
    const sample = used => ({ name: 'managed', success: true, cachedAt: now, data: { limits: [
        { unit: 6, percentage: used, nextResetTime: now + 7 * 86400000 }
    ] } });
    for (const [reading, flash, reason] of [[sample(0), true, 'threshold_met'], [sample(100), true, 'weekly_exhausted'],
        [null, true, 'usage_unavailable']]) {
        const result = mappingDecisions(input, accounts, () => reading, now);
        assert.deepEqual({ ...result.glm_flash }, { managed: flash, unmanaged: false });
        assert.deepEqual({ ...result.glm_flash_rules }, {
            managed: { mode: 'auto', reason, flash_lead: -2.5, stale_after_seconds: 600 },
            unmanaged: { mode: 'original' }
        });
    }
    policy.flashLead = 0.5;
    assert.equal(mappingDecisions(input, accounts, () => sample(0), now).glm_flash_rules.managed.reason, 'below_threshold');
    input.plan = { generatedAt: now, rows: [{ name: 'managed', role: 'primary', modeSource: 'manual', effectiveMode: 'burst' }] };
    const burning = mappingDecisions(input, accounts, () => null, now);
    assert.equal(burning.glm_flash.managed, false);
    assert.equal(burning.glm_flash_rules.managed.reason, 'fast_burn');
});
test('every subscription judges automatically until the console pins a mapping', () => {
    assert.deepEqual(decisions(undefined, 22), {managed:true,unmanaged:true});
    assert.deepEqual(decisions(perAccount({managed:'flash'}), 0), {managed:true,unmanaged:false});
    assert.deepEqual(decisions(perAccount({unmanaged:'original'}), 22), {managed:true,unmanaged:false});
    assert.deepEqual(decisions(perAccount({managed:'original',unmanaged:'flash'}), 0), {managed:false,unmanaged:true});
    // Paid and non-GLM accounts never receive a model decision.
    assert.deepEqual(decisions(perAccount({paid:'flash',other:'flash'}), 22), {managed:true,unmanaged:true});
});
test('legacy global policies read back as the same per-subscription choices', () => {
    assert.deepEqual(decisions(legacy('all'), 0, {config:{...config,enabled:false},plan:null}), {managed:true,unmanaged:true});
    assert.deepEqual(decisions(legacy('original'), 100), {managed:false,unmanaged:false});
    assert.deepEqual(decisions(legacy('auto',['unmanaged']), 15), {managed:true,unmanaged:true});
    assert.deepEqual(normalize(legacy('all'), accounts, config), {accounts:{managed:'flash',unmanaged:'flash'}, flashLead:5});
    assert.deepEqual(normalize(undefined, accounts, config), {accounts:{managed:'auto',unmanaged:'auto'}, flashLead:5});
});
test('automatic Flash uses the account’s exact five-point lead, including without pool pressure', () => {
    for (const changes of [{}, {plan:null}, {config:{...config,enabled:false}}]) {
        assert.equal(decisions(perAccount({}), 0, changes).managed, false);
        assert.equal(decisions(perAccount({}), 4.999, changes).managed, false);
        assert.equal(decisions(perAccount({}), 5, changes).managed, true);
        assert.equal(decisions(perAccount({}), 22, changes).managed, true);
    }
});
test('the automatic Flash trigger follows a manual threshold within -50 to +50 points', () => {
    assert.equal(LEAD_MIN, -50);
    assert.equal(LEAD_MAX, 50);
    // At Monday 08:00 the work waterline is 0, so the lead equals this week's usage.
    // A higher threshold keeps the original mapping past the old five-point mark.
    assert.equal(decisions(perAccount({}), 9.9, {glmModelPolicy:{accounts:{},flashLead:10}}).managed, false);
    assert.equal(decisions(perAccount({}), 10, {glmModelPolicy:{accounts:{},flashLead:10}}).managed, true);
    // A negative threshold downgrades before the waterline is even reached.
    assert.equal(decisions(perAccount({}), 0, {glmModelPolicy:{accounts:{},flashLead:-10}}).managed, true);
    assert.equal(decisions(perAccount({}), 0, {glmModelPolicy:{accounts:{},flashLead:-50}}).managed, true);
    // Pins and burns outrank the threshold, and the exhausted week still maps to Flash.
    assert.equal(decisions(perAccount({managed:'original'}), 22, {glmModelPolicy:{accounts:{managed:'original'},flashLead:-50}}).managed, false);
    assert.equal(decisions(perAccount({}), 100, {glmModelPolicy:{accounts:{},flashLead:50}}).managed, true);
});
test('normalize keeps a saved threshold and defaults to five points without one', () => {
    assert.deepEqual(normalize({accounts:{}, flashLead:10}, accounts, config), {accounts:{managed:'auto',unmanaged:'auto'}, flashLead:10});
    assert.deepEqual(normalize({accounts:{}, flashLead:'8'}, accounts, config), {accounts:{managed:'auto',unmanaged:'auto'}, flashLead:5});
    assert.deepEqual(normalize({accounts:{}, flashLead:60}, accounts, config), {accounts:{managed:'auto',unmanaged:'auto'}, flashLead:50});
});
test('validate accepts the threshold only inside -50 to +50 and rounds to one decimal', () => {
    assert.deepEqual(validate({accounts:{}, flashLead:10}, accounts, config), {accounts:{}, flashLead:10});
    assert.deepEqual(validate({accounts:{}, flashLead:-50}, accounts, config), {accounts:{}, flashLead:-50});
    assert.deepEqual(validate({accounts:{}, flashLead:50}, accounts, config), {accounts:{}, flashLead:50});
    assert.deepEqual(validate({accounts:{}, flashLead:'-2.25'}, accounts, config), {accounts:{}, flashLead:-2.2});
    assert.deepEqual(validate({accounts:{}, flashLead:null}, accounts, config), {accounts:{}, flashLead:5});
    assert.deepEqual(validate({accounts:{}}, accounts, config), {accounts:{}, flashLead:5});
    for (const bad of [50.5, -50.5, 'abc', NaN, Infinity]) assert.throws(()=>validate({accounts:{}, flashLead:bad},accounts,config));
});
test('an active burn keeps the original mapping, but only on a fresh plan while scheduling is on', () => {
    const manual = { generatedAt: now, rows: [{name:'managed', role:'primary', modeSource:'manual', effectiveMode:'burst'}] };
    const drain = { generatedAt: now, rows: [{name:'managed', role:'primary', accelerationReason:'reset-card', accelerationActive:true}] };
    assert.equal(decisions(perAccount({}), 22, {plan: manual}).managed, false);
    assert.equal(decisions(perAccount({}), 22, {plan: drain}).managed, false);
    // A burn paused by an upstream limit maps back to Flash again.
    const paused = { generatedAt: now, rows: [{name:'managed', role:'primary', accelerationReason:'reset-card', accelerationActive:false}] };
    assert.equal(decisions(perAccount({}), 22, {plan: paused}).managed, true);
    assert.equal(decisions(perAccount({}), 22, {plan: {...drain, generatedAt: now - 300001}}).managed, true);
    assert.equal(decisions(perAccount({}), 22, {plan: drain, config:{...config,enabled:false}}).managed, true);
    // Other accounts in the plan do not vouch for this one.
    assert.equal(decisions(perAccount({}), 22, {plan: drain}).unmanaged, true);
    // Explicit pins ignore the burn entirely.
    assert.equal(decisions(perAccount({managed:'flash'}), 0, {plan: manual}).managed, true);
    assert.equal(decisions(perAccount({managed:'original'}), 0, {plan: manual}).managed, false);
});
test('missing, expired and misattributed readings use Flash until a healthy sample confirms recovery', () => {
    for (const overrides of [{cachedAt:now-600001}, {name:'unmanaged'}, {success:false}, {data:{limits:[]}},
        {data:{limits:[{unit:6,percentage:1,nextResetTime:now-1}]}}])
        assert.equal(decisions(perAccount({}), 0, {}, overrides).managed,true);
    assert.equal(decisions(perAccount({}), 2, {plan:{generatedAt:now-180000,rows:[]}}).managed,false);
});
test('validate keeps per-subscription choices and still reads the cached global form', () => {
    assert.deepEqual(validate({accounts:{managed:'flash',unmanaged:'auto',paid:'flash',other:'original',missing:'flash'}},accounts,config),
        {accounts:{managed:'flash'}, flashLead:5});
    assert.deepEqual(validate({accounts:{managed:'original',unmanaged:'original'}},accounts,config), {accounts:{managed:'original',unmanaged:'original'}, flashLead:5});
    assert.deepEqual(validate(legacy('auto',['unmanaged','unmanaged']),accounts,config), {accounts:{unmanaged:'flash'}, flashLead:5});
    assert.deepEqual(validate(legacy('all'),accounts,config), {accounts:{managed:'flash',unmanaged:'flash'}, flashLead:5});
    for (const input of [{accounts:{managed:'x'}}, {accounts:'no'}, {accounts:[]}, null])
        assert.throws(()=>validate(input,accounts,config));
});
test('auto-judged accounts drive background usage refresh; pinned ones never do', () => {
    assert.deepEqual(autoNames(undefined, accounts, config), []);
    assert.deepEqual(autoNames(perAccount({managed:'flash'}), accounts, config), ['unmanaged']);
    assert.deepEqual(autoNames(perAccount({managed:'flash',unmanaged:'original'}), accounts, config), []);
    assert.deepEqual(autoNames(legacy('auto'), accounts, config), ['managed','unmanaged']);
    assert.deepEqual(autoNames(legacy('all'), accounts, config), []);
    assert.deepEqual(autoNames(legacy('original'), accounts, config), []);
});
