'use strict';

// Local CLI only, invoked via SSH. No writable HTTP endpoint and no session
// identifiers, API keys or provider identities in the period exchange.
const config = require('../src/config');
const { createSubscriptionStore } = require('../src/api/relay-subscription-store');
const { CYCLES, directFile, persist, readFile } = require('../src/api/relay-user-usage');

function openWindows(state, ledger) {
    return CYCLES.flatMap(key => (state[key] || []).filter(p => p.asOf > p.start &&
        !ledger[p.start + '/' + p.end]?.sealed).slice(-48)
        .map(({ start, end, asOf, final }) => ({ start, end, asOf, final: !!final })));
}

function update(ledger, windows, rows) {
    if (!Array.isArray(rows) || rows.length > 144) throw new Error('Invalid totals');
    for (const { start, end, asOf, tokens, cost, unpriced } of rows) {
        const window = windows.find(p => p.start === start && p.end === end);
        const key = start + '/' + end;
        if (!window || !Number.isSafeInteger(asOf) || !(asOf > start && asOf <= window.asOf) ||
            !Number.isSafeInteger(tokens) || tokens <= 0 || !Number.isSafeInteger(unpriced) || unpriced < 0 ||
            !Number.isFinite(cost) || cost < 0) throw new Error('Invalid period');
        const old = ledger[key];
        if (old && (old.sealed || old.asOf > asOf || old.tokens > tokens)) continue;
        ledger[key] = { asOf, tokens, cost, unpriced, sealed: window.final && asOf === end };
    }
}

async function run() {
    const id = Number(process.argv[2]), action = process.argv[3];
    if (!config.relayDirectUsageIds.includes(id) || !config.relayUserUsageIds.includes(id)) throw new Error('Disabled');
    const store = createSubscriptionStore(config.accountsFile, config.sub2apiAccountsUrl);
    const link = store.list().find(item => item.id === id && item.platform === 'openai' && item.type === 'oauth');
    if (!link) throw new Error('Not linked');
    const file = directFile(config.accountsFile, link.key);
    const ledger = await readFile(file);
    const state = await readFile(config.accountsFile + '.' + link.key + '.user-usage.json');
    if ((state.monthAnchor ?? null) !== (config.relayMonthAnchors[id] ?? null)) throw new Error('Pending anchor update');
    const windows = openWindows(state, ledger);
    if (action === 'periods') return windows;
    if (action !== 'update') throw new Error('Invalid action');
    let body = '';
    for await (const chunk of process.stdin) {
        body += chunk;
        if (body.length > 65536) throw new Error('Oversized totals');
    }
    update(ledger, windows, JSON.parse(body));
    await persist(file, ledger);
    return { ok: true };
}

if (require.main === module) {
    run().then(data => console.log(JSON.stringify(data))).catch(() => {
        console.error('Direct usage sync unavailable');
        process.exitCode = 1;
    });
}
module.exports = { openWindows, update };
