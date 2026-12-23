// node scripts/verify-affinity-ui.js [截图目录]。使用临时 Chrome 配置，仅连接本机模拟 API。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const puppeteer = require('puppeteer-core');

const targets = '南星 青岚 林溪 远川 月白 浅秋 晴"雨"&安 暮云 江枫 白露 清泉 若水 江屿 观澜'
  .split(' ').map((label, i) => ({ name: `glm${i + 1}-${label}`, tier: i < 5 ? 'clean' : i < 7 ? 'watch' : 'calm',
    cohortLimit: i === 12 ? 0 : i < 6 ? 5 : 4, concurrency: i === 12 ? 1 : 3,
    weeklyUsed: 39.8, shortUsed: 5 + i, aheadPct: i % 2 ? -7.37 : 11.54, quotaPaced: i === 12 }));
delete targets[13].cohortLimit;
delete targets[13].aheadPct;
delete targets[13].concurrency;
const names = '周南 林知秋 顾若婷 沈之舟 邵然 江夏 唐月 陈沐 宋景 夏然 何悦 韩星 徐墨 赵予 秦朗 谢清 叶初 方可 余海 周琪 江睿 徐雨 贺舟 张旭 郝雪 林柏 田天 朱淼 马辰 赵鹏 陈海雨 王时 何小满 宋南 乔明 江白 刘月 方泽 苏禾 高风'
  .split(' ');
const details = [5, 4, 5, 5, 4, 5, 3, 3, 3, 2, 2, 1, 1, 0].flatMap((n, i) =>
  Array.from({ length: n }, (_, j) => {
    const highUsage = i < 5 && j === 0;
    const dailyTokens = highUsage ? Math.round(1800000000 / (1 + i)) : Math.round(70000000 / (i + j + 1));
    return { account: targets[i].name, highUsage, dailyTokens, todayTokens: j || i >= 4 ? 0 : Math.round(dailyTokens * 0.7),
      role: i === 3 || (i === 1 && highUsage) || (i % 2 && j === 2) ? 'pinned' : highUsage ? 'high' : 'low' };
  })).map((v, i) => ({ ...v, ip: `192.0.2.${i + 1}`, requests: 1500 - i * 23,
    label: i === 2 ? 'research-team@example.test' : i === 37 ? '秦<乐> & "明"' : names[i] || `user${i}@example.test` }));
// 两名员工共用同一出口，其中一人也在其他地址登录。保留其余旧格式 IP 绑定。
Object.assign(details[2], { key: 'user:123', ips: [details[2].ip, '203.0.113.123'], fallbacks: [targets[1].name] });
Object.assign(details[3], { key: 'user:124', ip: details[2].ip });
Object.assign(details.at(-1), { role: 'pinned' });
const unassigned = ['编组已满', '非公司网段', '访问次数过少', '访客未满一天'].map((reason, i) =>
  ({ reason, eligible: i === 0, manualEligible: i >= 2, label: `访客${i + 1}`, ip: `198.51.100.${i + 1}`,
    dailyTokens: 5200, todayTokens: i === 3 ? 100 : 0, requests: 10 }));
const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const at = Date.parse(day + 'T06:08:00Z');
const switches = {
  'user:123': { day, at, from: targets[1].name, to: targets[0].name, reason: '自动重排' },
  'user:124': { day, at, to: targets[0].name }, // 兼容早期记录
  [unassigned[3].ip]: { day, at, from: targets[6].name, to: null, reason: '账号已停用' },
  [details[4].ip]: { day: '2000-01-01', at: 946684800000, to: targets[0].name }
};
details[2].switchedToday = details[3].switchedToday = true;

// 真实消耗按请求归属，改绑后原记录不转移。员工 #123 包含缓存及本池以外的今日量。
const visitors = Object.fromEntries(details.concat(unassigned).map(v => [v.key || v.ip,
  { total: v.todayTokens, byAccount: v.account && v.todayTokens ? { [v.account]: v.todayTokens } : {} }]));
visitors['user:123'] = { total: 197100000, byAccount: { [targets[0].name]: 15100000, [targets[1].name]: 177000000 } };
visitors[details[1].ip] = { total: 8500000, byAccount: { [targets[0].name]: 6800000, [targets[1].name]: 1700000 } };
delete visitors['user:124']; // 未知不能显示为零
const accounts = Object.fromEntries(targets.slice(0, -1).map(t => [t.name, 0]));
for (const v of Object.values(visitors)) {
  for (const [account, count] of Object.entries(v.byAccount)) accounts[account] += count;
}
accounts[targets[0].name] += 20000000; // 来自非本组访客
const usage = { generatedAt: new Date().toISOString(), dayEnd: new Date(Date.now() + 3600000).toISOString(), accounts, visitors };

async function verify() {
  const out = process.argv[2];
  if (out) fs.mkdirSync(out, { recursive: true });
  const app = express(), writes = [], errors = [];
  let browser, rejectNext = false, confirmNext = false, todayPriority = null, todayPriorityError = '';
  let todayUsage = usage;
  const summary = { bound: details.length, visitors: details.length + 1, targets: targets.length };
  app.use((req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'self'");
    next();
  });
  app.use('/api', express.json(), (req, res) => {
    if (req.path === '/features') return res.json({ relayEnabled: true });
    if (!req.path.startsWith('/affinity')) return res.json([]);
    if (req.get('X-Auth-Password') !== 'fixture') return res.sendStatus(401);
    if (req.method === 'GET') return res.json({
      success: true, relayConfigured: true, autoEnabled: true, intervalHours: 24, targets,
      todayPriority, todayPriorityError, todayUsage, usageUpdatedAt: Date.now(), switches,
      config: { maxCohort: 5, windowDays: 7, highDailyTokens: 20000, minVisits: 5, companyPrefixes: [],
        fallbacks: 2, switchMarginPP: 10, switchCheckMinutes: 60, maxAutoMoves: 2 },
      current: { details, unassigned, summary }, lastRunAt: Date.now(), lastPushedAt: Date.now(), nextRunAt: Date.now() + 86400000,
      history: [{ at: Date.now(), note: '完成自动分配', summary }]
    });
    writes.push([req.path, req.body]);
    if (rejectNext) { rejectNext = false; return res.status(409).json({ error: '模拟推送失败' }); }
    if (confirmNext) {
      confirmNext = false;
      return res.status(409).json({ error: '最新快照要求确认', requiresRiskConfirmation: true });
    }
    if (req.path === '/affinity/today') {
      todayPriority = req.body.account ? { account: req.body.account, expiresAt: Date.now() + 3600000 } : null;
    }
    if (req.path === '/affinity/pin') {
      const v = details.find(v => (v.key || v.ip) === (req.body.key || req.body.ip));
      if (!v) return res.sendStatus(400);
      v.account = req.body.account || targets[0].name;
      v.role = req.body.account ? 'pinned' : 'low';
    }
    res.json({ success: true, changed: true, pinned: !!req.body.account, pushed: true, summary });
  });
  app.use(express.static(path.resolve(__dirname, '../public')));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    browser = await puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH ||
      (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium') });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', err => errors.push(err.message));
    await page.evaluateOnNewDocument(() => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('glm_pwd', 'fixture');
    });
    const click = selector => page.click(selector);
    const open = async (activeTab = 'today') => {
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForSelector('#affinityBtn', { visible: true });
      await click('#affinityBtn');
      await page.waitForSelector('.af-person', { visible: true });
      assert.equal(await page.$eval(`[data-tab=${activeTab}]`, el => el.getAttribute('aria-pressed')), 'true');
      await click('[data-tab=all]');
      await page.evaluate(() => Promise.all(document.querySelector('.af-modal').getAnimations().map(a => a.finished)));
    };
    const checkLayout = async name => {
      const overflow = await page.evaluate(() => Array.from(document.querySelectorAll(
        'html,#affinityOverlay,.af-modal,.af-header,#affinityBody,.af-board,.af-toolbar,.af-tips,.af-grid,.af-group,.af-group-usage,.af-group-limits,.af-user,.af-usage,#affinityEditor[open]'
      )).filter(el => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth + 1)
        .map(el => [el.id || el.className, el.scrollWidth, el.clientWidth]));
      if (out) await page.screenshot({ path: path.join(out, name + '.png') });
      assert.deepEqual(overflow, [], name + ' 存在横向溢出');
      const collisions = await page.$$eval('.af-user', rows => rows.filter(row => {
        const identityRight = row.querySelector('.af-identity b').getBoundingClientRect().right;
        return identityRight > row.querySelector('.af-usage').getBoundingClientRect().left;
      }).map(row => row.closest('.af-person').dataset.key));
      assert.deepEqual(collisions, [], name + ' 姓名与用量重叠');
      const overlap = await page.$$eval('.af-grid > *', cards => {
        const rects = cards.map(card => card.getBoundingClientRect());
        return rects.some((a, i) => rects.slice(0, i).some(b =>
          a.top < b.bottom && b.top < a.bottom && a.left < b.right && b.left < a.right));
      });
      assert.equal(overlap, false, name + ' 网格中的卡片重叠');
    };
    await page.setViewport({ width: 1440, height: 960 });
    await open();
    assert.equal(await page.$$eval('.af-group', groups => groups.length), targets.length);
    assert.equal(await page.$eval('.af-donut b', el => Number(el.textContent)), details.length + unassigned.length);
    const limits = i => page.$eval(`.af-group:nth-child(${i + 1}) .af-group-limits`, el => el.innerText);
    assert.match(await limits(0), /5\/5[\s\S]*常规并发\s*3[\s\S]*\+11.5/);
    const concurrency = await page.$eval('.af-group-limits span:nth-child(2)', el => el.title);
    assert.match(concurrency, /首选.*1 个.*4/);
    assert.match(concurrency, /备选.*共享池.*今日优先/);
    assert.match(await limits(1), /-7.4/);
    assert.match(await limits(12), /1\/0/);
    assert.match(await limits(13), /0\/5[\s\S]*—/);
    const employee = '.af-person[data-key="user:123"]';
    const read = selector => page.$eval(selector, el => el.textContent.trim());
    const usageRow = selector => read(selector + ' .af-usage');
    const accountUsage = i => read(`.af-group:nth-child(${i + 1}) .af-group-usage b`);
    assert.equal(await accountUsage(0), '1.3B');
    assert.equal(await accountUsage(1), '808.7M');
    assert.equal(await accountUsage(13), '—');
    assert.equal(await read('.af-index button:nth-child(2) b'), '808.7M');
    assert.equal(await usageRow(employee), '15.1M / 197.1M');
    assert.equal(await usageRow('.af-person[data-key="user:124"]'), '—');
    assert.match(await page.$eval(employee, el => el.title), /177M/);
    const switchInfo = /14:08.*glm2-青岚 → glm1-南星.*自动重排/;
    assert.match(await page.$eval(employee, el => el.title), switchInfo);
    assert.match(await page.$eval(employee + ' .af-switch', el => el.title), switchInfo);
    assert.match(await page.$eval('.af-person[data-key="user:124"]', el => el.title), /共享池 → glm1-南星.*水位切换/);
    assert.equal(await page.$(`.af-person[data-key="${details[4].ip}"] .af-switch`), null);
    for (const theme of ['dark', 'claude', 'light']) {
      await page.evaluate(theme => applyTheme(theme), theme);
      await checkLayout(theme);
    }

    const ip = details[1].ip, row = `.af-person[data-ip="${ip}"]`;
    const save = async (route, payload) => {
      const n = writes.length;
      await click('[data-af=save]');
      await page.waitForSelector('#affinityEditor[open]', { hidden: true });
      await page.waitForSelector('.af-grid .af-person', { visible: true });
      assert.deepEqual(writes.slice(n), [[route, payload]]);
    };
    const verifyBinding = async (i, pinned) => {
      await page.waitForFunction((row, group, pinned) => {
        const el = document.querySelector(row);
        return el?.closest('.af-group')?.dataset.group === group && el.classList.contains('af-pinned') === pinned;
      }, {}, row, targets[i].name, pinned);
    };
    // 用鼠标真实触发 HTML 拖放，确保按钮、拖柄和卡片之间的命中测试生效。
    const center = selector => page.$eval(selector, el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [x + width / 2, y + height / 2];
    });
    const drag = async (from, to, target) => {
      await page.mouse.move(...await center(from + ' .af-handle'));
      await page.mouse.down();
      await page.mouse.move(...await center(to), { steps: 25 });
      await page.mouse.up();
      await page.waitForSelector('#afTarget', { visible: true });
      assert.equal(await page.$eval('#afTarget', el => el.value), target.name);
    };
    await drag(row, '.af-group:nth-child(2) .af-group-title', targets[1]);
    assert.equal(writes.length, 0);
    assert.equal(await page.$eval('#afTarget', (select, name) =>
      [...select.options].find(o => o.value === name).disabled, targets[3].name), true);
    await checkLayout('edit');
    await save('/affinity/pin', { ip, account: targets[1].name });
    await verifyBinding(1, true);
    assert.equal(await usageRow(row), '1.7M / 8.5M');
    assert.equal(await accountUsage(1), '808.7M');

    await click('[data-tab=pins]');
    assert.equal(await usageRow(row), '1.7M / 8.5M');
    assert.equal(await page.$$eval('.af-person', els => els.length), details.filter(v => v.role === 'pinned').length);
    assert.equal(await page.$('.af-person:not(.af-pinned)'), null);
    await page.type('.af-search input', details[1].label);
    assert.deepEqual(await page.$$eval('.af-person', els => els.map(el => el.dataset.ip)), [ip]);
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('.af-search input', el => el.value), '');
    await click('.af-index button:nth-child(2)');
    assert.equal(await page.$$eval('.af-group', els => els.length), targets.length);
    await click(row + ' [data-af=edit]');
    await page.select('#afTarget', targets[6].name);
    await save('/affinity/pin', { ip, account: targets[6].name });
    await verifyBinding(6, true);
    assert.equal(await usageRow(row), '0 / 8.5M');
    await click(row + ' [data-af=pin]');
    await save('/affinity/pin', { ip, account: null });
    await verifyBinding(0, false);
    await click('[data-af=recompute]');
    await save('/affinity/recompute', {});
    await click('[data-af=rules]');
    assert.match(await page.$eval('#affinityEditor', el => el.innerText), /完成自动分配/);
    const rules = await read('#affinityEditor');
    assert.match(rules, /每天最多.*1 次.*每轮最多.*2 人/);
    assert.match(rules, /今日已切换\s*3 位/);
    assert.match(rules, /首选.*旧会话/);
    assert.ok(rules.includes(concurrency));
    await click('.af-rules details summary');
    assert.match(await page.$eval('.af-rules details', el => el.innerText), switchInfo);
    assert.equal(await page.$$eval('.af-rules details li', els => els.length), 3);
    await checkLayout('rules');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#affinityEditor[open]', { hidden: true });
    await click('[data-tab=shared]');
    assert.ok((await page.$eval('.af-person:last-child .af-switch', el => el.title)).includes(targets[6].name + ' → 共享池'));
    assert.equal(await usageRow('.af-person:last-child'), '100');
    assert.equal(await page.$$eval('.af-person', els => els.length), unassigned.length);
    assert.equal(await page.$$eval('.af-user:disabled', els => els.length), 1);

    await checkLayout('shared');
    await drag('.af-person:first-child', '.af-index button:first-child', targets[0]);
    await click('[data-af=cancel]');
    assert.equal(writes.length, 4);
    await click('[data-tab=today]');
    assert.equal(await page.$eval('.af-index-title span', el => el.textContent), '今日 Tokens');
    assert.equal(await page.$$eval('.af-person', els => els.length),
      Object.values(visitors).filter(v => v.total > 0).length);
    assert.equal(await usageRow(employee), '15.1M / 197.1M');
    assert.ok(await page.$(`.af-grid [data-group="${targets[11].name}"] .af-free`));
    await checkLayout('today');
    await click('.af-person[data-ip="198.51.100.4"] .af-user');
    assert.match(await read('#affinityEditor'), /→ 共享池.*账号已停用/);
    await page.select('#afTarget', targets[11].name);
    const risk = async pattern => {
      assert.match(await page.$eval('.af-risk', el => el.innerText), pattern);
      assert.equal(await page.$eval('[data-af=save]', el => el.disabled), true);
      await click('#afConfirmRisk');
      assert.equal(await page.$eval('[data-af=save]', el => el.disabled), false);
    };
    await risk(/自动分配/);
    await click('[data-af=cancel]');
    const mainRow = `.af-person[data-ip="${details[0].ip}"]`;
    const target = targets[11];
    await drag(mainRow, '.af-index button:nth-child(12)', target);
    await checkLayout('risk');
    await risk(/冷静/);
    await page.select('#afTarget', targets[1].name);
    await risk(/固定.*主用户/);
    await page.select('#afTarget', target.name);
    await risk(/冷静/);
    await save('/affinity/pin', { ip: details[0].ip, account: target.name, confirmRisk: true });
    await page.waitForSelector(`.af-group[data-group="${target.name}"] .af-pinned`);
    assert.equal(await page.$eval('[data-tab=today]', el => el.getAttribute('aria-pressed')), 'true');

    await click('[data-af=jump]:first-child');
    assert.equal(await page.$eval('.af-index-title span', el => el.textContent), '今日 Tokens');
    await click(row + ' .af-user');
    await page.select('#afTarget', targets[2].name);
    confirmNext = true;
    await click('[data-af=save]');
    await page.waitForSelector('#afConfirmRisk', { visible: true });
    await risk(/最新快照要求确认/);
    await save('/affinity/pin', { ip, account: targets[2].name, confirmRisk: true });
    await verifyBinding(2, true);
    await click(row + ' [data-af=pin]');
    await save('/affinity/pin', { ip, account: null });
    await verifyBinding(0, false);

    await page.type('.af-search input', details[2].ip);
    const sameIP = () => page.$$eval('.af-person', els => els.map(el => el.dataset.key));
    // 输入的 IP 还可能是 192.0.2.30 的前缀，检查两个独立访客均可见。
    for (const key of ['user:123', 'user:124']) assert.ok((await sameIP()).includes(key));
    await page.keyboard.press('Escape');
    await page.type('.af-search input', '203.0.113.123');
    assert.deepEqual(await sameIP(), ['user:123']);
    await page.keyboard.press('Escape');
    await drag(employee, '.af-index button:nth-child(13)', targets[12]);
    assert.match(await read('#affinityEditor'), switchInfo);
    assert.match(await read('#affinityEditor'), /15\.1M \/ 197\.1M/);
    assert.match(await read('#affinityEditor'), /177M/);
    assert.match(await page.$eval('#affinityEditor', el => el.innerText), /203\.0\.113\.123/);
    assert.match(await page.$eval('#affinityEditor', el => el.innerText), /备选/);
    await risk(/自动名额/);
    await save('/affinity/pin', { key: 'user:123', account: targets[12].name, confirmRisk: true });
    assert.equal(await usageRow(employee), '0 / 197.1M');
    assert.equal(await page.$eval('.af-person.af-focus', el => el.dataset.key), 'user:123');
    assert.equal(details[3].account, targets[0].name);
    await click(employee + ' [data-af=pin]');
    await save('/affinity/pin', { key: 'user:123', account: null });
    assert.equal(details[2].account, targets[0].name);

    const priority = '.af-group:nth-child(12) [data-af=priority]';
    await click(priority);
    assert.match(await page.$eval('#affinityEditor', el => el.innerText), /北京时间/);
    await click('[data-af=cancel]');
    assert.equal(todayPriority, null);
    await click(priority);
    rejectNext = true;
    await click('[data-af=save]');
    await page.waitForSelector('#affinityEditor[open] .af-error:not(:empty)', { visible: true });
    assert.equal(todayPriority, null);
    await save('/affinity/today', { account: target.name });
    assert.ok((await page.$eval('.af-priority-banner', el => el.innerText)).includes(target.name));
    assert.equal(await page.$eval(priority, el => el.getAttribute('aria-pressed')), 'true');
    await checkLayout('priority');
    await click('.af-priority-banner [data-af=priority]');
    await save('/affinity/today', { account: null });
    assert.equal(await page.$('.af-priority-banner'), null);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'affinityBtn');
    assert.equal(await page.$eval('#affinityBody', el => el.innerHTML), '');
    await page.setViewport({ width: 1024, height: 768 });
    todayPriorityError = '优先状态读取失败';
    await open();
    assert.ok((await page.$eval('.af-alert', el => el.innerText)).includes(todayPriorityError));
    assert.equal(await page.$('[data-af=priority]:enabled'), null);
    await checkLayout('tablet');
    todayPriorityError = '';
    for (todayUsage of [null, { ...usage, dayEnd: new Date(Date.now() - 10000).toISOString() }]) {
      await open('all');
      assert.match(await read('.af-alert'), /今日用量/);
      assert.equal(await usageRow(employee), '—');
      assert.equal(await accountUsage(0), '—');
      assert.ok(await page.$('[data-tab=today]:disabled'));
      assert.ok(await page.$(employee + ' [data-af=edit]:enabled'));
    }
    // 看板停留到跨日，旧数字应消失，已打开的改绑弹窗与选择保留。
    todayUsage = { ...usage, dayEnd: new Date(Date.now() + 1500).toISOString() };
    await click('[data-af=retry]');
    await page.waitForSelector('[data-tab=today]:enabled');
    await click(employee + ' [data-af=edit]');
    await page.select('#afTarget', targets[2].name);
    await page.waitForSelector('[data-tab=today]:disabled');
    assert.equal(await page.$eval('#afTarget', el => el.value), targets[2].name);
    assert.equal(await read('.af-edit-usage'), '今日用量暂不可用');
    assert.equal(await page.$('.af-edit-switch'), null);
    assert.equal(await page.$('.af-person .af-switch'), null);
    assert.equal(await usageRow(employee), '—');
    await click('[data-af=cancel]');
    todayUsage = usage;
    await click('[data-af=retry]');
    await page.waitForSelector('[data-tab=today]:enabled');
    assert.equal(await usageRow(employee), '15.1M / 197.1M');
    todayPriority = { account: target.name, expiresAt: Date.now() + 1500 };
    await open();
    assert.ok(await page.$('.af-priority-banner'));
    await page.waitForSelector('.af-priority-banner', { hidden: true });
    assert.equal(await page.$eval(priority, el => el.getAttribute('aria-pressed')), 'false');
    todayPriority = { account: targets[6].name, expiresAt: Date.now() + 3600000 };
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await open();
    await checkLayout('mobile');
    await page.tap(row + ' [data-af=edit]');
    await page.select('#afTarget', targets.at(-1).name);
    if (out) await new Promise(resolve => setTimeout(resolve, 350)); // 等待手机触摸高亮淡出
    await checkLayout('mobile-edit');
    rejectNext = true;
    await page.tap('[data-af=save]');
    await page.waitForSelector('#affinityEditor[open] .af-error:not(:empty)', { visible: true });
    assert.equal(await page.$eval('.af-error', el => el.textContent), '模拟推送失败');
    await verifyBinding(0, false);
    assert.deepEqual(writes.at(-1), ['/affinity/pin', { ip, account: targets.at(-1).name }]);
    await save('/affinity/pin', { ip, account: targets.at(-1).name });
    await verifyBinding(targets.length - 1, true);
    assert.equal(await usageRow(row), '— / 8.5M');
    await page.setViewport({ width: 320, height: 650, isMobile: true, hasTouch: true });
    await checkLayout('narrow');
    assert.deepEqual(errors, []);
    console.log('通过亲和看板验证（同出口员工、多 IP 搜索、旧绑定、动态名额、常规并发和周水位、换组限制和明细、拖放、风险确认、今日访客、跨账号用量、改绑、过期与刷新、今日优先、解除固定、重排、失败回退、三主题与手机布局）');
  } finally {
    await browser?.close();
    server.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
