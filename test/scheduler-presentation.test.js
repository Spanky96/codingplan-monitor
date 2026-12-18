'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
function context() {
    const c={Date,localStorage:{getItem:()=>null},setInterval:()=>{},isAdmin:()=>true,
        FEATURES:{relayEnabled:true},esc:String,getAccMaxPct:a=>a.used||0,displayName:a=>a.name,
        _privacyMode:false,schedulerFeedback:()=>{},document:{getElementById:()=>null}};
    vm.createContext(c);
    for(const name of ['glm-model','scheduler']) vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/app/'+name+'.js'),'utf8'),c);
    c.schedulerState={config:{enabled:true,allowPaid:true,allowDilution:true,accounts:[{name:'A',role:'primary',mode:'auto'}]},
        candidates:[],plan:{generatedAt:Date.now(),summary:{active:1,capacity:2},rows:[{name:'A',effectiveMode:'burst',state:'protecting'}]},
        observedAt:Date.now(),appliedFallback:{paid:false,dilution:false},resetCards:{total:3,week:2,fiveHour:1,checkedAccounts:2,accounts:3}};
    return c;
}
test('grouping follows the major mode while protection remains an account status',()=>{
    const c=context(),a={name:'A',platform:'glm'};
    assert.equal(c.scheduleCategory(a),'burst');
    c.schedulerState.plan.rows[0].state='cooldown';assert.equal(c.scheduleCategory(a),'burst');
    c.schedulerState.plan.rows[0].effectiveMode='auto';assert.equal(c.scheduleCategory(a),'balanced');
    c.schedulerState.config.accounts[0].mode='slow';assert.equal(c.scheduleCategory(a),'slow');
    a.used=100;assert.equal(c.scheduleCategory(a),'exhausted');
    a.used=99.95;assert.equal(c.scheduleCategory(a),'slow');
});
test('fallback summary distinguishes permission, standby, active and stale observations',()=>{
    const c=context();assert.equal(c.schedulerFallbackStatus('paid').label,'待命');
    assert.equal(c.schedulerFallbackStatus('dilution').label,'待命');
    c.schedulerState.config.allowPaid=false;assert.equal(c.schedulerFallbackStatus('paid').label,'未允许');
    c.schedulerState.appliedFallback.paid=true;assert.equal(c.schedulerFallbackStatus('paid').label,'已启用');
    c.schedulerState.observedAt=Date.now()-91000;assert.match(c.schedulerFallbackStatus('paid').label,/待确认/);
    assert.match(c.schedulerSummaryHTML(),/重置卡总数/);assert.match(c.schedulerSummaryHTML(),/周卡\/完全重置 2 · 5h 卡 1/);
});
test('reset card total shows today\'s confirmed usage as remaining(used)',()=>{
    const c=context();
    assert.match(c.schedulerSummaryHTML(),/<strong>3<\/strong>/);
    c.schedulerState.resetCards.usedToday={total:1,week:1,fiveHour:0};
    assert.match(c.schedulerSummaryHTML(),/<strong>3\(1\)<\/strong>/);
    assert.match(c.schedulerSummaryHTML(),/今日已用 1（周卡\/完全重置 1 · 5h 卡 0）/);
    c.schedulerState.resetCards.checkedAccounts=0;
    assert.match(c.schedulerSummaryHTML(),/<strong>—<\/strong>/);
});
test('peak indicator uses Beijing weekdays 14:00 inclusive to 18:00 exclusive, only in dashboard summary',()=>{
    const c=context();
    for(const [time,expected] of [['05:59:59',false],['06:00:00',true],['08:59:59',true],['09:00:00',true],['09:59:59',true],['10:00:00',false]]) {
        assert.equal(c.isGlmPeakNow(new Date('2026-11-16T'+time+'Z')),expected);
    }
    assert.equal(c.isGlmPeakNow(new Date('2026-11-21T06:00:00Z')),false);
    c.isGlmPeakNow=()=>true;
    assert.match(c.schedulerSummaryHTML(true),/智谱高峰/);
    assert.doesNotMatch(c.schedulerSummaryHTML(),/智谱高峰/);
    assert.doesNotMatch(c.glmFooterBadges({data:{limits:[]}}),/·高峰|plan-badge-peak/);
});

test('Token summary shows the estimated subtotal with coverage and disappears at Beijing 18:00', () => {
    const c = context(), end = Date.parse('2026-11-21T18:00:00+08:00');
    c.fmtTokensMB = String;
    c.schedulerState.tokenForecast = { sampledAt: end - 1000, until: end, covered: 5, total: 14, byTier: 2, tokens: 500 };
    const html = c.schedulerTokenForecastHTML(end - 1);
    assert.match(html, /约 500/); assert.match(html, /5\/14/); assert.match(html, /2 个参考/);
    assert.equal(c.schedulerTokenForecastHTML(end), '');
    assert.match(c.schedulerTokenForecastHTML(end + 12 * 3600000), /待采样/);
});

test('weekly bar textures only the pre-today accumulation; today’s share stays solid', () => {
    const c = context(), now = Date.now(), day = Math.floor((now + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
    c.API_PREFIX = ''; c.getLimitLabel = () => '周额度'; c.getColorClass = p => p >= 99.9 ? 'fill-exhausted' : 'fill-green';
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/app/platform-helpers.js'), 'utf8'), c);
    const l = { unit: 6, percentage: 67 }, d = { day, since: day, from: 42, to: 67, source: 'midnight' };
    const html = c.renderLimitRow(l, d);
    assert.equal((html.match(/class="seg"/g) || []).length, 5);
    // 42%起算：前两段整段为历史(全宽斜纹)，第三段斜纹到10%，今日部分(10%→100%/第三段+35%第四段)实色+充电扫光
    assert.equal((html.match(/class="seg-past"/g) || []).length, 3);
    assert.equal((html.match(/class="seg-charge"/g) || []).length, 2);
    assert.equal((html.match(/left:0;width:100%/g) || []).length, 2);
    assert.match(html, /left:0;width:10%/);
    assert.match(html, /left:10%;width:90%/); assert.match(html, /left:0%;width:35%/);
    assert.doesNotMatch(html, /week-day-label/);
    assert.match(html, /aria-label="[^"]*\+1\.25 格/);
    assert.doesNotMatch(c.renderLimitRow({ ...l, unit: 3 }, d), /seg-past/);
    // 5 小时条无今日切分,整段填充带扫光
    assert.equal((c.renderLimitRow({ ...l, unit: 3 }, d).match(/class="seg-charge"/g) || []).length, 4);
    // 日数据过期时周条退化为整段扫光(无斜纹切分)
    assert.doesNotMatch(c.renderLimitRow(l, { ...d, day: day - 86400000 }), /seg-past/);
    assert.match(c.renderLimitRow(l, { ...d, day: day - 86400000 }), /seg-charge/);
    // 今日从0格起(段首)时无历史部分不画斜纹，今日整段带扫光
    const fresh = c.renderLimitRow(l, { ...d, from: 0, to: 30 });
    assert.doesNotMatch(fresh, /seg-past/); assert.match(fresh, /seg-charge/);
    // 耗尽窗口(紫色填充)不加充电扫光;斜纹保留
    const dead = c.renderLimitRow({ ...l, percentage: 100 }, { ...d, to: 100 });
    assert.doesNotMatch(dead, /seg-charge/); assert.match(dead, /fill-exhausted/); assert.match(dead, /seg-past/);
    assert.doesNotMatch(c.renderLimitRow({ ...l, unit: 3, percentage: 100 }, d), /seg-charge/);
});

test('model policy renders one mapping choice per subscription and records the picked value', () => {
    const c = context();
    c.schedulerCandidates = [
        { name: 'A', platform: 'glm', glmModelEligible: true, channels: [{ glmFlash: true }, { glmFlash: false }] },
        { name: 'B', platform: 'glm', glmModelEligible: true, channels: [] },
        { name: 'Paid', platform: 'glm', glmModelEligible: false, channels: [] }
    ];
    c.accountsData = c.schedulerCandidates.map((a, index) => ({ ...a, index }));
    c.schedulerState.candidates = c.schedulerCandidates;
    c.glmPolicyDraft = { accounts: { B: 'original' } };
    const html = c.glmPolicyForm();
    assert.match(html, /自动判断/);
    assert.match(html, /降级 Flash/);
    assert.match(html, /原映射/);
    assert.match(html, /Flash 生效中/);
    assert.match(html, /selected>原映射/);            // B keeps its pinned choice
    assert.doesNotMatch(html, /Paid/);                 // ineligible accounts stay out
    c.setGLMChoice('A', 'flash');
    assert.equal(c.glmPolicyDraft.accounts.A, 'flash');
    assert.equal(c.glmPolicyDraft.accounts.B, 'original');
});

test('private group controls reflect partial exclusions and save independently of the draft', async () => {
    const c = context();
    const elements = {
        glmPrivateCount: {}, glmPrivateOn: {}, glmPrivateOff: {},
        glmPrivateFeedback: { classList: { remove() {}, toggle() {}, add() {} } }
    };
    c.document.getElementById = id => elements[id];
    c.captureAdminSession = () => 1;
    c.isCurrentAdminSession = session => session === 1;
    const draft = { accounts: { A: 'original' }, flashLead: -3 };
    c.glmPolicyDraft = draft;
    assert.match(c.glmPolicyForm(), /排除 private 分组/);
    c.renderGLMPrivateGroup();
    assert.ok(elements.glmPrivateOn.disabled && elements.glmPrivateOff.disabled);
    c.schedulerState.glmPrivateGroup = { total: 14, excluded: 10 };
    c.renderGLMPrivateGroup();
    assert.match(elements.glmPrivateCount.textContent, /10 \/ 14/);
    assert.ok(!elements.glmPrivateOn.disabled && !elements.glmPrivateOff.disabled);
    const requests = [];
    c.schedulerRequest = async (url, method, body) => {
        requests.push([url, method, JSON.stringify(body)]);
        return { glmPrivateGroup: { total: 14, excluded: body.excluded ? 14 : 0 }, lastPush: { synced: body.excluded } };
    };
    for (const excluded of [false, true]) {
        await c.setGLMPrivateGroup(excluded);
        assert.deepEqual(requests.at(-1), ['/glm-models/private-group', 'PUT', JSON.stringify({ excluded })]);
        assert.equal(elements.glmPrivateOn.disabled, excluded);
        assert.equal(elements.glmPrivateOff.disabled, !excluded);
        assert.match(elements.glmPrivateFeedback.textContent, excluded ? /已确认同步/ : /等待中转站同步/);
        assert.deepEqual(c.glmPolicyDraft, { accounts: { A: 'original' }, flashLead: -3 });
    }
});

test('changing an account type keeps deselected accounts out and respects mixed and paused channels', () => {
    const c = context();
    c.schedulerRenderAtScroll = () => {};
    c.schedulerCandidates = [
        { name: 'Existing', platform: 'other', channels: [
            { id: 1, suggestedMode: 'native' }, { id: 2, suggestedMode: 'fallback' }, { id: 3, suggestedMode: 'native' }
        ] },
        { name: 'Independent', platform: 'other', channels: [{ id: 4, suggestedMode: 'native' }] }
    ];
    c.schedulerDraft = { accountTypes: { Existing: 'subscription', Independent: 'subscription' },
        accounts: [{ name: 'Existing', role: 'standard', channelModes: { 1: 'native', 2: 'native', 3: 'paused' } }] };
    c.schedulerType(0, 'dilution');
    assert.deepEqual(c.schedulerDraft.accounts[0].channelModes, { 1: 'native', 2: 'fallback', 3: 'paused' });
    c.schedulerType(1, 'dilution');
    assert.equal(c.schedulerDraft.accounts.length, 1);
    assert.equal(c.schedulerPolicy(c.schedulerCandidates[1]).channelModes[4], 'fallback');
    c.schedulerState.config = c.schedulerDraft;
    assert.equal(c.scheduleCategory(c.schedulerCandidates[1]), 'reserve');
});
