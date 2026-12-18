'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-sweep-'));
process.env.ACCOUNTS_FILE = path.join(tmp, 'accounts.json');
process.env.USAGE_CACHE_FILE = path.join(tmp, 'cache.json');
process.env.ADMIN_PASSWORD = 'test-sweep-pwd';

let upstream, calls, failFirst;
const http = require('../src/lib/http');
// Must be installed before requiring the sweeper: destructured bindings are
// captured at module load, so later reassignments of http.httpsGet do nothing.
http.httpsGet = async () => {
    calls.push(true);
    if (failFirst) { const message = failFirst; failFirst = null; throw new Error(message); }
    return upstream;
};
const sweep = require('../src/api/risk-sweep');
const { readAccounts, writeAccounts } = require('../src/api/accounts');
const historyFile = path.join(tmp, 'risk-history.json');

const accounts = () => [
    { name: 'glm1-A', platform: 'glm', authorization: 't1' },
    { name: 'glm2-B', platform: 'glm', authorization: 't2' },
    { name: 'glm-team', platform: 'glm', teamEdition: true, authorization: 't3' },
    { name: 'MiniMax1', platform: 'minimax' }
];

test.beforeEach(() => {
    fs.rmSync(historyFile, { force: true });
    writeAccounts(accounts());
    calls = [];
    failFirst = null;
    upstream = { code: 200, msg: 'ok', data: 0, success: true };
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('sweep queries only GLM personal accounts and persists levels', async () => {
    upstream = { code: 200, msg: 'ok', data: 3, success: true };
    const result = await sweep.sweepOnce();
    assert.equal(calls.length, 2, 'team edition and non-GLM accounts are skipped');
    assert.equal(result.flagged, 2);
    assert.equal(readAccounts()[0].risk.level, 3);
    assert.ok(readAccounts()[0].risk.checkedAt > 0);
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.equal(history['glm1-A'][0].level, 3);
    assert.equal(history['glm2-B'][0].level, 3);
    assert.ok(!history['glm-team']);
});

test('a lifted flag clears the stored risk and records the recovery', async () => {
    upstream = { code: 200, msg: 'ok', data: 3, success: true };
    await sweep.sweepOnce();
    upstream = { code: 200, msg: 'ok', data: 0, success: true };
    await sweep.sweepOnce();
    assert.equal(readAccounts()[0].risk, undefined);
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.deepEqual(history['glm1-A'].map(e => e.level), [3, null], 'level change appends a new entry');
});

test('same level on the same Beijing day collapses into one entry', async () => {
    upstream = { code: 200, msg: 'ok', data: 2, success: true };
    await sweep.sweepOnce();
    await sweep.sweepOnce();
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.equal(history['glm1-A'].length, 1);
    assert.equal(history['glm1-A'][0].level, 2);
});

test('upstream failures are collected per account without aborting the sweep', async () => {
    failFirst = 'token expired';
    const result = await sweep.sweepOnce();
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].name, 'glm1-A');
    assert.equal(result.failed, 1, 'failed checks are reported separately from the scheduled count');
    assert.equal(result.checked, 2);
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.equal(history['glm2-B'].length, 1);
    assert.ok(!history['glm1-A'], 'a failed check writes no history entry');
});

test('history of removed accounts is pruned on the next sweep', async () => {
    await sweep.sweepOnce();
    writeAccounts(accounts().slice(0, 1));
    await sweep.sweepOnce();
    const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert.deepEqual(Object.keys(history).sort(), ['glm1-A']);
});
