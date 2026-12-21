// node scripts/verify-relay-merge-ui.js [截图目录]。使用临时 Chrome 配置,仅连接本机模拟 API,
// 验证中转站订阅详情「用户用量」的合并配置:管理员入口/回显/保存链路/饼图合并/脱敏跳过。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const puppeteer = require('puppeteer-core');

const KEY = 'relay-00000000-0000-0000-0000-000000000001';
const MERGES = [{ users: ['冯磊', '其他（站外估算）', '仰一鸣'], showname: '仰一鸣' }];
const periods = [{ id: '2', start: '2026-12-18T01:01:00Z', end: '2026-12-25T01:01:00Z', closed: false }];
const report = () => ({
  cycles: ['seven_day', 'month'], cycle: 'seven_day', periods, period: periods[0], asOf: '2026-12-21T05:30:00.000Z',
  users: [
    { name: '周惠珍', cost: 96.69, charged: 87.02, tokens: 560450000, images: 342, imageRequests: 325, requests: 325 },
    { name: '冯磊', cost: 32.71, charged: 29.44, tokens: 192320000, images: 0, imageRequests: 0, requests: 0 },
    { name: '肖娟', cost: 12.14, charged: 10.93, tokens: 48130000, images: 0, imageRequests: 0, requests: 0 },
    { name: '仰一鸣', cost: 9.58, charged: 8.62, tokens: 56670000, images: 0, imageRequests: 0, requests: 0 },
    { name: '杨晓晨', cost: 1.32, charged: 1.19, tokens: 4910000, images: 0, imageRequests: 0, requests: 0 }
  ],
  quotaUsed: 3, monthlyFee: null, other: { cost: 69.77, charged: 62.79, tokens: 461460000, percent: 5 },
  userMerges: MERGES
});
const usageItem = {
  key: KEY, source: 'relay', name: "yym's openai", platform: 'openai', type: 'oauth', isPublic: true,
  windows: [{ key: 'seven_day', usedPercent: 40, resetsAt: '2030-01-01T05:00:00Z' }],
  weight: 5, weightBase: 5, weightExhausted: false,
  weightConfig: { defaultWeight: 5, strategy: 'A', value: 1 }, hasUserUsage: true
};

async function verify() {
  const out = process.argv[2];
  if (out) fs.mkdirSync(out, { recursive: true });
  const app = express(), errors = [], puts = [];
  app.use((req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'");
    next();
  });
  app.use(express.json());
  app.get('/logo/:name', (req, res) => res.status(204).end());
  app.use('/api', (req, res) => {
    const p = req.path;
    if (p === '/features') {
      return res.json({ relayEnabled: true, relaySubscriptionUsageEnabled: true, relayViewerAllowed: true });
    }
    if (p === '/usage' || p === '/expire') return res.json([]);
    if (p === '/relay/subscriptions/usage') return res.json({ items: [usageItem] });
    if (p === '/relay/subscriptions/' + KEY + '/user-usage') return res.json(report());
    if (p === '/relay/subscriptions/user-merges/' + KEY) {
      if (req.method !== 'PUT') return res.status(405).json({ error: 'method' });
      puts.push(req.body);
      return res.json({ success: true });
    }
    if (p === '/weights') return res.json({});
    return res.json({});
  });
  app.use(express.static(path.resolve(__dirname, '../public')));
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await once(server, 'listening');
    browser = await puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH ||
      (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium') });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', err => errors.push(err.message));
    await page.evaluateOnNewDocument(() => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('glm_pwd', 'fixture');
    });
    await page.setViewport({ width: 1440, height: 1100 });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => document.querySelector('.card, .list-row'), { timeout: 8000 });

    // 打开订阅详情 → 用户用量按合并规则渲染(仰一鸣 = 冯磊+站外+仰一鸣)
    await page.evaluate(key => openRelaySubscriptionDetail(key), KEY);
    await page.waitForFunction(() => document.querySelector('.ru-pie'), { timeout: 8000 });
    const pieNames = await page.$$eval('.ru-slice span', els => els.map(el => el.textContent));
    assert.ok(!pieNames.includes('其他（站外估算）'), '合并后站外行不应单独出现');
    assert.ok(pieNames.includes('仰一鸣'), '合并行应显示为仰一鸣');
    assert.ok(pieNames.includes('周惠珍'), '未配置的行保持原样');
    const mergedTitle = await page.$eval('.ru-slice[title]', el => el.title);
    assert.match(mergedTitle, /合并自: 冯磊、仰一鸣、其他（站外估算）/, '合并行应悬浮显示成员');
    const splitButton = await page.$('[data-split]:not([hidden])');
    assert.ok(splitButton, '配置了合并时管理员应看到拆开开关');
    const mergeButton = await page.$('[data-merges]');
    assert.ok(mergeButton, '管理员应看到合并用户入口');
    if (out) await page.screenshot({ path: path.join(out, 'relay-merge-pie.png') });

    // 「拆开」:临时跳过合并规则看原始成员;再点恢复合并视图
    await page.click('[data-split]');
    await page.waitForFunction(() => document.querySelector('[data-split]').getAttribute('aria-pressed') === 'true', { timeout: 8000 });
    const splitNames = await page.$$eval('.ru-slice span', els => els.map(el => el.textContent));
    assert.ok(splitNames.includes('其他（站外估算）'), '拆开后站外行应恢复出现');
    assert.ok(splitNames.includes('冯磊'), '拆开后应看到原始成员');
    if (out) await page.screenshot({ path: path.join(out, 'relay-merge-split.png') });
    await page.click('[data-split]');
    await page.waitForFunction(() => {
      const names = Array.from(document.querySelectorAll('.ru-slice span')).map(el => el.textContent);
      return names.includes('仰一鸣') && !names.includes('其他（站外估算）');
    }, { timeout: 8000 });
    assert.equal(await page.$eval('[data-split]', el => el.textContent), '拆开', '切回应显示「拆开」');

    // 打开编辑器 → 回显当前配置 → 保存新配置
    await page.click('[data-merges]');
    await page.waitForSelector('#ruMergeOverlay.active', { timeout: 8000 });
    const echo = await page.$eval('#ruMergeInput', el => el.value);
    assert.equal(echo, '仰一鸣 = 冯磊, 其他（站外估算）, 仰一鸣');
    if (out) await page.screenshot({ path: path.join(out, 'relay-merge-editor.png') });
    await page.$eval('#ruMergeInput', el => { el.value = '仰一鸣 = 冯磊, 其他（站外估算）, 仰一鸣\n杨晓晨组 = 杨晓晨'; });
    await page.click('#ruMergeOverlay .btn-primary');
    await page.waitForFunction(() => !document.querySelector('#ruMergeOverlay').classList.contains('active'), { timeout: 8000 });
    assert.deepEqual(puts, [{ userMerges: [
      { users: ['冯磊', '其他（站外估算）', '仰一鸣'], showname: '仰一鸣' },
      { users: ['杨晓晨'], showname: '杨晓晨组' }
    ] }], '保存应按 key PUT 归一化后的配置');
    await page.waitForFunction(() => document.querySelectorAll('.ru-slice').length, { timeout: 8000 });

    if (errors.length) assert.fail('页面 JS 错误: ' + errors.join(' | '));
    console.log('verify-relay-merge-ui: all assertions passed');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

verify().catch(err => { console.error(err); process.exit(1); });
