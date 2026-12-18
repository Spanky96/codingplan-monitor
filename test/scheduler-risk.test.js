'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { plan } = require('../src/scheduler/planner');
const { concurrencyCeiling, resetAllowed, chooseMode, riskTier, linkableTier } = require('../src/scheduler/adaptation');
const { validate } = require('../src/scheduler/store');

const NOW = Date.UTC(2026, 10, 16, 6), H = 3600000;
const risk = (level, checkedAt = NOW) => ({ level, text: '(' + level + ')x', checkedAt });

function fixture() {
    const accounts = [{ name: 'A', platform: 'glm' }, { name: 'B', platform: 'glm' }];
    const config = { enabled: true, allowPaid: false, allowDilution: false, staleAfterSeconds: 600, resetMinRemainingMinutes: 60,
        accounts: accounts.map(a => ({ name: a.name, role: 'primary', mode: 'auto', maxConcurrency: 8, quotaScale: 1 })) };
    const usage = accounts.map(a => ({ ...a, success: true, cachedAt: NOW, data: { limits: [
        { unit: 3, percentage: 20, nextResetTime: NOW + 4 * H }, { unit: 6, percentage: 40, nextResetTime: NOW + 100 * H }
    ] } }));
    return { accounts, config, usage, telemetry: Object.fromEntries(accounts.map(a => [a.name, { count: 1, current: 1, limited: false }])), now: NOW };
}
const row = (p, name) => plan(p).rows.find(r => r.name === name);

test('riskTier maps official levels and drops stale or absent reports', () => {
    assert.equal(riskTier(null), null);
    assert.equal(riskTier({}), null);
    assert.equal(riskTier({ risk: risk(1) }, NOW), null, 'payment anomaly is not a usage-pattern tier');
    assert.equal(riskTier({ risk: risk(2) }, NOW), 'calm');
    assert.equal(riskTier({ risk: risk(3) }, NOW), 'calm');
    assert.equal(riskTier({ risk: risk(4) }, NOW), 'frozen');
    assert.equal(riskTier({ risk: risk(7) }, NOW), 'frozen');
    assert.equal(riskTier({ risk: risk(9) }, NOW), 'watch');
    assert.equal(riskTier({ risk: risk(3, NOW - 26.5 * H) }, NOW), null, 'report older than 26h no longer steers scheduling');
    assert.equal(riskTier({ risk: risk(3, NOW + H) }, NOW), null, 'a future timestamp is invalid, not fresh');
    assert.equal(riskTier({ risk: risk(4, NOW - 30 * 24 * H) }, NOW), 'frozen',
        'a freeze or ban outlives report staleness: a sweeper outage must not unfreeze a banned account');
});

test('riskCalm opt-out exempts calm and watch tiers but never a freeze or ban', () => {
    assert.equal(linkableTier({ riskCalm: false }, { risk: risk(3) }, NOW), null);
    assert.equal(linkableTier({ riskCalm: false }, { risk: risk(9) }, NOW), null);
    assert.equal(linkableTier({ riskCalm: false }, { risk: risk(4) }, NOW), 'frozen');
    assert.equal(linkableTier({}, { risk: risk(3) }, NOW), 'calm');
});

test('concurrency ceiling drops to 2 for linked calm accounts', () => {
    const policy = { maxConcurrency: 8, role: 'primary' };
    assert.equal(concurrencyCeiling(policy), 4);
    assert.equal(concurrencyCeiling(policy, { risk: risk(3) }, NOW), 2);
    assert.equal(concurrencyCeiling(policy, { risk: risk(9) }, NOW), 2);
    assert.equal(concurrencyCeiling({ ...policy, riskCalm: false }, { risk: risk(3) }, NOW), 4);
    assert.equal(concurrencyCeiling({ maxConcurrency: 1, role: 'primary' }, { risk: risk(2) }, NOW), 1);
});

test('resetAllowed blocks automatic card spending on calm and frozen accounts', () => {
    const base = { autoReset: true, paused: false, mode: 'auto', role: 'primary' };
    assert.equal(resetAllowed(base, { risk: risk(3) }, NOW), false);
    assert.equal(resetAllowed(base, { risk: risk(4) }, NOW), false);
    assert.equal(resetAllowed({ ...base, riskCalm: false }, { risk: risk(3) }, NOW), true, 'an explicit opt-out re-enables cards');
    assert.equal(resetAllowed({ ...base, riskCalm: false }, { risk: risk(7) }, NOW), false);
});

test('chooseMode holds every automatic acceleration lane for calm tiers', () => {
    const hold = chooseMode({ policy: { mode: 'auto', role: 'primary', autoReset: true }, account: { risk: risk(3) },
        cards: [{ type: 'week', recordId: 1, expiresAt: NOW + 72 * H }], short: { used: 10, resetAt: NOW + 4 * H },
        week: { used: 80, resetAt: NOW + 20 * H }, shortFactor: 1, old: {}, live: {}, now: NOW, recentDemand: true,
        weekMinHours: 24, pace: { workAheadPct: 30 }, atRisk: 2 });
    assert.equal(hold.effectiveMode, 'auto');
    assert.ok(hold.modeReason.includes('风控等级 3'));
    const manual = chooseMode({ policy: { mode: 'burst', role: 'primary' }, account: { risk: risk(3) }, old: {}, live: {} });
    assert.equal(manual.effectiveMode, 'burst', 'a manual mode stays the administrator\'s call');
    const watch = chooseMode({ policy: { mode: 'auto', role: 'primary' }, account: { risk: risk(9) },
        cards: [], short: null, week: null, shortFactor: 1, old: {}, live: {}, now: NOW, recentDemand: true,
        weekMinHours: 24, pace: { workAheadPct: 30 }, atRisk: 0 });
    assert.ok(watch.modeReason.includes('观测区间'), 'watch tier reports its own label, not the calm one');
    assert.equal(watch.effectiveMode, 'auto');
});

test('plan stops scheduling frozen accounts and keeps calm accounts at minimal share', () => {
    const p = fixture();
    p.accounts[0].risk = risk(4);
    p.accounts[1].risk = risk(3);
    const frozen = row(p, 'A');
    assert.equal(frozen.state, 'risk-frozen');
    assert.equal(frozen.weight, 0);
    const calm = row(p, 'B');
    assert.ok(calm.weight > 0);
    assert.ok(calm.weight <= 1, 'calm weight is capped at 1, got ' + calm.weight);
    assert.ok(calm.concurrency <= 2);
    assert.ok(calm.reasons.some(r => r.includes('风控等级 3')));
    assert.equal(frozen.weight, 0);
});

test('calm accounts never spend cards automatically, even after exhaustion', () => {
    const p = fixture();
    p.accounts[0].risk = risk(2);
    p.config.accounts[0].autoReset = true;
    p.accounts[0].resetCards = { cards: [{ type: 'week', recordId: 5, expireTime: NOW + 72 * H }] };
    p.usage[0].data.limits[1].percentage = 100;
    const r = row(p, 'A');
    assert.equal(r.state, 'exhausted');
    assert.equal(r.reset, null);
});

test('a lifted or stale risk report returns the account to normal scheduling', () => {
    const p = fixture();
    p.accounts[0].risk = risk(3, NOW - 26.5 * H);
    assert.equal(row(p, 'A').weight, row(p, 'B').weight);
    p.accounts[0].risk = null;
    assert.ok(!plan(p).rows.some(r => r.reasons.some(x => x.includes('风控'))));
});

test('opting an account out of risk linkage restores its share while frozen stays parked', () => {
    const p = fixture();
    p.accounts[0].risk = risk(3);
    p.accounts[1].risk = risk(3);
    p.config.accounts[0].riskCalm = false;
    assert.equal(row(p, 'A').weight, row(p, 'B').weight + 9, 'uncapped account dominates the calm one');
    p.config.accounts[0].riskCalm = false;
    p.accounts[0].risk = risk(4);
    assert.equal(row(p, 'A').weight, 0);
    assert.equal(row(p, 'A').state, 'risk-frozen');
});

test('scheduler config validation keeps the riskCalm flag per account', () => {
    const accounts = [{ name: 'A', platform: 'glm' }];
    const input = { enabled: true, accountTypes: { A: 'subscription' },
        accounts: [{ name: 'A', role: 'primary', mode: 'auto', maxConcurrency: 4, quotaScale: 1, riskCalm: false }] };
    const saved = validate(input, accounts);
    assert.equal(saved.accounts[0].riskCalm, false);
    const defaulted = validate({ ...input, accounts: [{ name: 'A', role: 'primary', mode: 'auto', maxConcurrency: 4, quotaScale: 1 }] }, accounts);
    assert.equal(defaulted.accounts[0].riskCalm, true);
    assert.throws(() => validate({ ...input, accounts: [{ name: 'A', role: 'primary', mode: 'auto', maxConcurrency: 4, quotaScale: 1, riskCalm: 'x' }] }, accounts));
});
