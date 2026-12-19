'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const turn = () => new Promise(resolve => setImmediate(resolve));
const read = file => readFileSync(join(__dirname, '../public', file), 'utf8');
const ok = data => ({ ok: true, json: async () => data });
const catalog = [{ id: 'gpt-5.4' }, { id: 'gpt-6.3-astra' }, { id: 'MiniMax-M2' }, { id: 'gpt-image-1' }];

async function page(getCatalog = () => catalog) {
    const storage = new Map([['minimax_api_key_v1', 'test-a']]);
    const sends = [];
    const fields = {};
    for (const [, id] of read('models.html').matchAll(/ id="([^"]+)"/g)) {
        const classes = new Set();
        fields[id] = {
            value: '', style: {}, options: [], addEventListener() {}, removeAttribute() {}, querySelector() {}, querySelectorAll: () => [],
            classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
                toggle: (c, on) => on ? classes.add(c) : classes.delete(c) }
        };
    }
    const ui = vm.createContext({
        document: { getElementById: id => fields[id] }, location: { pathname: '/models.html' },
        localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
        confirm: () => true, clearTimeout() {}, setTimeout() {},
        fetch: async (url, options) => {
            if (url === '/api/features') return ok({ modelsGatewayUrl: 'https://relay.example/v1' });
            if (url === 'https://relay.example/v1/models') return ok({ data: await getCatalog(options.headers.Authorization) });
            assert.equal(url, 'https://relay.example/v1/chat/completions');
            sends.push(JSON.parse(options.body));
            return ok({ choices: [{ message: { content: 'ok' } }] });
        }
    });
    for (const file of ['models-audio.js', 'models.js']) vm.runInContext(read(file), ui, { filename: file });
    await turn();
    fields.prompt.value = 'hi';
    function select(id) {
        fields.model_name.value = id;
        fields.model_name.onchange();
    }
    return { ui, fields, sends, select };
}

test('chat sends the explicit standard or Fast tier, omitting service_tier for account defaults', async () => {
    const { fields, select, sends, ui } = await page();
    select('gpt-5.4');
    assert.equal(fields.service_tier_field.classList.contains('hidden'), false);
    assert.equal(fields.service_tier.value, '');
    for (const tier of ['', 'default', 'priority', 'other']) {
        fields.service_tier.value = tier;
        fields.btn_generate.onclick();
        await turn();
    }
    const base = { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1024, temperature: 0.7 };
    assert.deepEqual(sends, [base, { ...base, service_tier: 'default' }, { ...base, service_tier: 'priority' }, base]);
    assert.match(ui.buildResultHTML(ui.getHistory()[1]), /请求档位 Fast/);
});

test('model and API key changes clear Fast, and unsupported models never send a stale tier', async () => {
    const unsupported = ['gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.5-pro'];
    const { fields, select, sends } = await page(() => catalog.concat(unsupported.map(id => ({ id }))));
    for (const id of unsupported) {
        select(id);
        assert.ok(fields.service_tier.disabled);
    }
    select('gpt-6.3-astra');
    fields.service_tier.value = 'priority';
    select('gpt-5.4');
    assert.equal(fields.service_tier.value, '');
    select('MiniMax-M2');
    assert.ok(fields.service_tier_field.classList.contains('hidden'));
    fields.service_tier.value = 'priority';
    fields.btn_generate.onclick();
    assert.ok(!Object.hasOwn(sends[0], 'service_tier'));
    select('gpt-6.3-astra');
    assert.equal(fields.service_tier.disabled, false);
    fields.service_tier.value = 'priority';
    fields.api_key.value = 'test-b';
    fields.api_key.oninput();
    assert.ok(fields.service_tier.disabled);
    assert.equal(fields.service_tier.value, '');
    fields.btn_generate.onclick();
    assert.equal(sends.length, 1);
});

test('the latest model catalog wins, including explicit capability limits and cleared keys', async () => {
    const slow = Promise.withResolvers();
    const { fields, select } = await page(key => key === 'Bearer test-a' ? slow.promise : [
        { id: 'gpt-5.4', service_tiers: [] }, { id: 'gpt-7', service_tiers: [{ id: 'priority' }] }
    ]);
    fields.api_key.value = 'test-b';
    fields.btn_save_config.onclick();
    await turn();
    slow.resolve(catalog);
    await turn();
    select('gpt-5.4');
    assert.ok(fields.service_tier.disabled);
    select('gpt-7');
    assert.equal(fields.service_tier.disabled, false);
    fields.service_tier.value = 'priority';
    fields.btn_clear_config.onclick();
    assert.equal(fields.service_tier.value, '');
    assert.ok(fields.service_tier_hint.classList.contains('hidden'));
});
