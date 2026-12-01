'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { importRecord, registeredPlanLabel } = require('../src/api/relay-subscription-data');

const linkedAccount = Object.freeze({
    id: 123, name: 'Synthetic subscription', platform: 'openai', type: 'oauth',
    key: 'relay-12345678-1234-4234-9234-123456789abc', relay: 'a'.repeat(64), isPublic: false
});

test('registered plan mapping accepts only known plan types', () => {
    assert.equal(registeredPlanLabel('prolite'), 'Pro $100');
    assert.equal(registeredPlanLabel('pro'), 'Pro $200');
    assert.equal(registeredPlanLabel('promax'), 'Pro $500');
    for (const unknown of [null, '', '<script>', 'constructor', '__proto__', { value: 'prolite' }]) {
        assert.equal(registeredPlanLabel(unknown), undefined);
    }
});

test('only OpenAI OAuth stores the registered tier and raw identity fields are discarded', () => {
    const input = { ...linkedAccount, planType: 'prolite', credentials: { email: 'fixture@example.invalid' }, extra: { plan_type: 'pro' } };
    const result = importRecord(input);
    assert.equal(result.planType, 'prolite');
    assert.equal(result.credentials, undefined);
    assert.equal(result.extra, undefined);
    assert.equal(importRecord({ ...input, planType: null }).planType, undefined);
    assert.equal(importRecord({ ...input, type: 'apikey' }).planType, undefined);
    assert.equal(importRecord({ ...input, platform: 'anthropic' }).planType, undefined);
});
