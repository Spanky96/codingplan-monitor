// node scripts/verify-glm-invite-ui.js [截图目录]。使用临时 Chrome 配置,仅连接本机模拟 API,
// 验证智谱详情「拼好模邀请」区块:有邀请码展示链接与复制,无邀请码整节隐藏。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const puppeteer = require('puppeteer-core');

const INVITE_CODE = 'HX44VX6Q0S';
const EXPECT_URL = 'https://www.bigmodel.cn/glm-coding?ic=' + INVITE_CODE;
const REWARDS = [
  { nickname: 'v****2', inviteTime: '2026-06-12 10:02', amount: 38.22, status: '已发放', issued: true },
  { nickname: 'x****9', inviteTime: '2026-05-20 10:02', amount: 1.78, status: '待发放', issued: false }
];

const accounts = [
  { name: 'glm1-拼模有码', platform: 'glm', weeklyDay: null,
    data: { limits: [{ type: 'TOKEN_LIMIT', unit: 3, percentage: 35.5, nextResetTime: Date.now() + 3600000 }] } },
  { name: 'glm2-拼模无码', platform: 'glm', weeklyDay: null,
    data: { limits: [{ type: 'TOKEN_LIMIT', unit: 3, percentage: 12, nextResetTime: Date.now() + 3600000 }] } }
];
const expires = [
  { expireTime: '2027-01-28 10:00:00', autoRenew: false,
    campaign: { inviteCode: INVITE_CODE, inviteUrl: EXPECT_URL,
      invitedTotal: 2, rewardTotal: 40, rewardIssued: 38.22, rewards: REWARDS }, success: true, cachedAt: Date.now() },
  { expireTime: '2027-02-08 10:00:00', success: true, cachedAt: Date.now() }
];

async function verify() {
  const out = process.argv[2];
  if (out) fs.mkdirSync(out, { recursive: true });
  const app = express(), errors = [];
  app.use((req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'");
    next();
  });
  app.use('/api', (req, res) => {
    const p = req.path;
    if (p === '/features') return res.json({ relayEnabled: false });
    if (p === '/usage') return res.json(accounts);
    if (p === '/expire') return res.json(expires);
    if (p === '/weights') return res.json({ weights: {}, detail: [] });
    if (p === '/risk/0' || p === '/risk/1') return res.json({});
    if (p === '/keys/0' || p === '/keys/1') return res.json([]);
    if (p === '/customer-id/0' || p === '/customer-id/1') return res.json({ customerId: '10012345' });
    if (p === '/reset-cards/0/refresh' || p === '/reset-cards/1/refresh') return res.json({ cards: [], checkedAt: Date.now() });
    if (p.startsWith('/model-usage/')) return res.json({ data: null });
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
    await page.setViewport({ width: 1440, height: 960 });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForSelector('#card-0 .detail-btn', { visible: true });

    // 账号 0:有邀请码 → 区块展示,链接/邀请码/复制按钮齐全
    await page.click('#card-0 .detail-btn');
    await page.waitForFunction(() => document.querySelector('#glmInviteUrl-0'), { timeout: 8000 });
    const url0 = await page.$eval('#glmInviteUrl-0', el => el.value);
    assert.equal(url0, EXPECT_URL, '邀请链接拼装错误');
    const code0 = await page.evaluate(() => {
      const sec = document.querySelector('#glmInviteUrl-0').closest('.info-section');
      return sec ? (sec.querySelector('.info-value') || {}).textContent : null;
    });
    assert.equal(code0, INVITE_CODE, '邀请码展示错误');
    const btn0 = await page.$$eval('.btn-primary', btns => btns.map(b => b.textContent));
    assert.ok(btn0.some(t => t === '复制链接'), '缺少复制链接按钮');
    const overflow0 = await page.evaluate(() => Array.from(document.querySelectorAll('#modalBody,.info-section,#modalOverlay'))
      .filter(el => el.scrollWidth > el.clientWidth + 1));
    assert.deepEqual(overflow0, [], '详情弹窗存在横向溢出');

    // 复制链路:拦截剪贴板写入后触发按钮,确认写入的是完整链接
    await page.evaluate(() => {
      window.__copied = [];
      navigator.clipboard.writeText = t => { window.__copied.push(t); return Promise.resolve(); };
    });
    await page.evaluate(() => copyGlmInvite(0));
    const copied = await page.evaluate(() => window.__copied);
    assert.deepEqual(copied, [EXPECT_URL], '复制内容与链接不一致');

    // 邀请人数/累计赠金摘要 + 底部「邀请情况」标签页
    const summary = await page.evaluate(() => {
      const sec = document.querySelector('#glmInviteUrl-0').closest('.info-section');
      return sec.querySelector('.info-grid').textContent;
    });
    assert.match(summary, /邀请人数/, '应展示邀请人数');
    assert.match(summary, /2 人/, '人数取自台账 total');
    assert.match(summary, /¥40\.00/, '赠金为逐笔求和');
    assert.match(summary, /已发放 ¥38\.22/, '待发放金额应带已发放说明');
    const invitesTab = await page.$('#dtab-invites-0');
    assert.ok(invitesTab, '有台账时应出现「邀请情况」标签');
    assert.equal(await page.$eval('#dpanel-invites-0', el => el.style.display), 'none', '台账面板默认隐藏');
    await page.click('#dtab-invites-0');
    await page.waitForFunction(() => document.getElementById('dpanel-invites-0').style.display !== 'none', { timeout: 8000 });
    const tableText = await page.$eval('#dpanel-invites-0', el => el.textContent);
    assert.match(tableText, /共 2 人.*¥40\.00.*¥38\.22/s, '台账头部应带汇总');
    assert.match(tableText, /v\*\*\*\*2.*2026-06-12 10:02.*¥38\.22.*已发放/s, '台账行应完整展示');
    assert.match(tableText, /x\*\*\*\*9.*¥1\.78.*待发放/s, '待发放状态应展示');
    if (out) await page.screenshot({ path: path.join(out, 'glm-invite-detail.png') });

    // 账号 1:expire 无 inviteCode → 整节隐藏
    await page.evaluate(() => closeModal('modalOverlay'));
    await page.click('#card-1 .detail-btn');
    await page.waitForFunction(() => document.querySelector('#modalOverlay').classList.contains('active'), { timeout: 8000 });
    const hasInvite1 = await page.evaluate(() => document.body.textContent.includes('拼好模邀请'));
    assert.equal(hasInvite1, false, '无邀请码账号不应展示拼好模区块');
    const noInput1 = await page.evaluate(() => !document.querySelector('#glmInviteUrl-1'));
    assert.ok(noInput1, '无邀请码账号不应渲染邀请链接输入框');

    if (errors.length) assert.fail('页面 JS 错误: ' + errors.join(' | '));
    console.log('verify-glm-invite-ui: all assertions passed');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

verify().catch(err => { console.error(err); process.exit(1); });
