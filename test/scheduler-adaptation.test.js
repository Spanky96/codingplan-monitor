'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { plan } = require('../src/scheduler/planner');
const { resetAllowed, weeklyWaterline } = require('../src/scheduler/adaptation');
const H=3600000, NOW=Date.UTC(2026,10,16,6);
function fixture() {
    return { now:NOW, config:{accounts:[{name:'A',role:'primary',mode:'auto',autoReset:true,maxConcurrency:4,quotaScale:1}],staleAfterSeconds:600,resetWeekMinHours:24,resetMinRemainingMinutes:60},
        accounts:[{name:'A',platform:'glm',resetCards:{checkedAt:NOW,cards:[{type:'week',recordId:1,expireTime:NOW+200*H}]}}],
        usage:[{name:'A',platform:'glm',success:true,cachedAt:NOW,data:{limits:[
            {type:'TOKENS_LIMIT',unit:3,percentage:43,nextResetTime:NOW+3*H},
            {type:'TOKENS_LIMIT',unit:6,percentage:66,nextResetTime:NOW+96*H}]}}],
        telemetry:{A:{count:1,current:1,capacity:2,limited:false}} };
}
function withinBudget() {
    const p = fixture();
    const now = Date.parse('2026-11-20T17:00:00+08:00');
    p.now = p.usage[0].cachedAt = p.accounts[0].resetCards.checkedAt = now;
    p.accounts[0].resetCards.cards[0].expireTime = now + 200*H;
    p.usage[0].data.limits[0].nextResetTime = now + 3*H;
    Object.assign(p.usage[0].data.limits[1], {percentage: 77, nextResetTime: now + 75*H});
    return p;
}
const row=p=>plan(p).rows[0];
test('a far-ahead card holder burns down to its weekly reset instead of waiting it out',()=>{
    const p=fixture(), r=row(p);
    assert.equal(r.effectiveMode,'burst'); assert.equal(r.accelerationDrain,true);
    assert.equal(r.accelerationReason,'reset-card'); assert.equal(r.fast,true);
    assert.match(r.modeReason,/超水位/);
    assert.equal(r.reset,null); assert.ok(r.concurrency>1);
});
test('a moderate lead keeps the protective hold without card-backed acceleration',()=>{
    const p=fixture(); p.usage[0].data.limits[1].percentage=39;
    const r=row(p);
    assert.equal(r.effectiveMode,'auto'); assert.equal(r.fast,false);
    assert.equal(r.accelerationDrain,undefined);
    assert.match(r.reasons.join(' '),/超出工作水位/);
});
test('drain needs usable cards, fresh inventory, demand and distance from the reset',()=>{
    for (const change of [
        p=>p.config.accounts[0].autoReset=false,
        p=>p.accounts[0].resetCards.cards=[],
        p=>p.accounts[0].resetCards.checkedAt=p.now-16*60000,
        p=>p.telemetry.A.current=0,
        p=>p.accounts[0].teamEdition=true,
        p=>Object.assign(p.usage[0].data.limits[1],{percentage:96,nextResetTime:NOW+12*H}),
        p=>p.config.accounts[0].replenishAt=new Date(NOW+8*H).toISOString(),
        p=>p.accounts[0].resetCards.cards[0].expireTime=NOW+2*H
    ]) { const p=fixture();change(p);const r=row(p);
        assert.equal(r.effectiveMode,'auto'); assert.equal(r.accelerationDrain,undefined); }
});
test('manual low ceilings remain binding even during automatic acceleration',()=>{
    const p=withinBudget();p.config.accounts[0].maxConcurrency=1;assert.equal(row(p).concurrency,1);
    p.config.accounts[0].maxConcurrency=2;assert.equal(row(p).concurrency,2);
    p.config.accounts[0].maxConcurrency=64;assert.ok(row(p).concurrency<=4);assert.equal(row(p).maxConcurrency,4);
});
test('an on-budget card holder resumes acceleration near the short reset',()=>{
    const p=withinBudget();
    Object.assign(p.usage[0].data.limits[0],{percentage:87,nextResetTime:p.now+4*60000});
    p.usage[0].data.limits[1].percentage=77;
    p.previous={A:{effectiveMode:'burst',modeSource:'automatic',accelerationActive:false,shortProtection:1,adaptiveConcurrency:3}};
    const r=row(p);
    assert.equal(r.effectiveMode,'burst');assert.equal(r.accelerationActive,true);
    assert.equal(r.state,'burst');assert.equal(r.shortProtection,0);
    assert.equal(r.concurrency,4);assert.equal(r.reset,null);
    p.telemetry.A.limited=true;assert.equal(row(p).accelerationActive,false);
    p.telemetry.A.limited=false;p.config.accounts[0].mode='slow';assert.equal(row(p).state,'slow');
});
test('a card-backed carrier keeps accelerating in the last minutes of its window, but exhaustion still stops scheduling',()=>{
    const p=withinBudget();
    Object.assign(p.usage[0].data.limits[0],{percentage:99,nextResetTime:p.now+2*60000});
    let r=row(p);assert.equal(r.accelerationActive,true);assert.equal(r.shortProtection,0);
    p.usage[0].data.limits[0].percentage=100;
    r=row(p);assert.equal(r.state,'exhausted');assert.equal(r.weight,0);assert.equal(r.reset,null);
    p.usage[0].data.limits[0].percentage=87;p.usage[0].data.limits[0].nextResetTime=p.now+2*H;
    r=row(p);assert.equal(r.accelerationActive,true);assert.equal(r.state,'burst');assert.equal(r.concurrency,4);
});
test('5h factor slightly below one does not halve normal concurrency',()=>{
    const p=withinBudget();p.config.accounts[0].autoReset=false;
    assert.equal(row(p).concurrency,2);assert.equal(row(p).effectiveMode,'auto');
});
test('no permission, missing weekly stock, stale inventory and idle demand prevent card-backed promotion',()=>{
    for (const change of [
        p=>p.config.accounts[0].autoReset=false,
        p=>p.accounts[0].resetCards.cards=[],
        p=>p.accounts[0].resetCards.cards[0].type='fiveHour',
        p=>p.accounts[0].resetCards.checkedAt=p.now-16*60000,
        p=>p.telemetry.A.current=0,
        p=>p.accounts[0].teamEdition=true,
        p=>p.accounts[0].resetCards.cards[0].expireTime=p.now+H
    ]) { const p=withinBudget();change(p);assert.equal(row(p).effectiveMode,'auto'); }
});
test('near natural reset, upcoming replenishment and healthy weekly pace hold auto mode',()=>{
    for (const change of [
        p=>Object.assign(p.usage[0].data.limits[1],{percentage:96,nextResetTime:NOW+12*H}),
        p=>p.config.accounts[0].replenishAt=new Date(NOW+8*H).toISOString(),
        p=>p.usage[0].data.limits[1].percentage=39]) {
        const p=fixture();change(p);assert.equal(row(p).effectiveMode,'auto');
    }
});
test('glm5 surplus catches up without reset permission or cards, within the configured cap',()=>{
    const p=fixture();p.config.accounts[0].autoReset=false;p.config.accounts[0].maxConcurrency=2;
    p.accounts[0].resetCards={cards:[]};
    Object.assign(p.usage[0].data.limits[0],{percentage:21,nextResetTime:NOW+4*H});
    Object.assign(p.usage[0].data.limits[1],{percentage:16,nextResetTime:NOW+91*H});
    const r=row(p);assert.equal(r.effectiveMode,'burst');assert.equal(r.accelerationReason,'surplus');
    assert.equal(r.concurrency,2);assert.equal(r.reset,null);assert.match(r.modeReason,/补进度/);
    assert.ok(r.accelerationFactor>=1.5&&r.accelerationFactor<=4);
    p.usage[0].data.limits[1].percentage=100;assert.equal(row(p).reset,null);
});
test('surplus hysteresis releases when progress catches up and does not leak to card acceleration',()=>{
    const p=fixture();p.config.accounts[0].autoReset=false;p.usage[0].data.limits[1].percentage=5;
    p.previous={A:row(p)};assert.equal(p.previous.A.accelerationReason,'surplus');
    p.usage[0].data.limits[1].percentage=14;assert.equal(row(p).effectiveMode,'burst');
    p.usage[0].data.limits[1].percentage=17;assert.equal(row(p).effectiveMode,'auto');
    p.config.accounts[0].autoReset=true;p.usage[0].data.limits[1].percentage=39;
    assert.equal(row(p).effectiveMode,'auto'); // Below the drain lane, a card cannot force acceleration.
});
test('catch-up uses the visible work-time waterline and does not invent weekend deficits',()=>{
    assert.equal(weeklyWaterline(NOW+96*H,NOW),20);
    const p=fixture();p.config.accounts[0].autoReset=false;p.usage[0].data.limits[1].percentage=25;
    assert.equal(row(p).effectiveMode,'auto'); // Above 20% work waterline, below 43% calendar progress.
    assert.equal(weeklyWaterline(NOW+96*H,NOW-30*H),weeklyWaterline(NOW+96*H,NOW-18*H));
});
test('surplus acceleration obeys demand, manual modes and data freshness',()=>{
    for(const change of [p=>p.telemetry.A.current=0,
        p=>p.usage[0].data.limits[1].nextResetTime=null,
        p=>p.usage[0].cachedAt=NOW-601000]) {
        const p=fixture();p.config.accounts[0].autoReset=false;p.usage[0].data.limits[1].percentage=5;
        change(p);assert.notEqual(row(p).effectiveMode,'burst');
    }
    const p=fixture();p.usage[0].data.limits[1].percentage=16;p.config.accounts[0].mode='slow';
    assert.equal(row(p).effectiveMode,'slow');
});
test('surplus catch-up keeps 5h protection and cooldown, which remove its weight and concurrency boost',()=>{
    // A card-backed carrier is not held back by its window: see scheduler-fast-burn.test.js.
    const p=fixture();p.usage[0].data.limits[1].percentage=5;
    p.usage[0].data.limits[0].percentage=95;
    const protectedRow=row(p);
    assert.equal(protectedRow.accelerationReason,'surplus');
    assert.equal(protectedRow.effectiveMode,'burst');assert.equal(protectedRow.accelerationActive,false);
    assert.equal(protectedRow.state,'protecting');assert.equal(protectedRow.concurrency,1);
    p.config.accounts[0].mode='burst';assert.ok(row(p).weight>protectedRow.weight);
    p.config.accounts[0].mode='auto';
    p.previous={A:protectedRow};p.usage[0].data.limits[0].percentage=85;
    assert.equal(row(p).accelerationActive,false); // Paused acceleration cannot use the relaxed continuation threshold.
    p.usage[0].data.limits[0].percentage=43;
    assert.equal(row(p).accelerationActive,true);
    p.telemetry.A.limited=true;
    assert.equal(row(p).state,'cooldown');assert.equal(row(p).accelerationActive,false);
});
test('near-deadline surplus drains without a card, while glm13 waits for natural recovery',()=>{
    const p=fixture();p.config.accounts[0].autoReset=false;
    Object.assign(p.usage[0].data.limits[1],{percentage:66,nextResetTime:NOW+18*H});
    assert.equal(row(p).accelerationReason,'surplus');assert.equal(row(p).reset,null);
    p.config.accounts[0].autoReset=true;p.usage[0].data.limits[1].percentage=100;
    assert.equal(row(p).reset,null);assert.match(row(p).reasons.join('；'),/保留周卡/);
    p.usage[0].data.limits[1].percentage=99.5;assert.notEqual(row(p).effectiveMode,'burst');
    p.usage[0].data.limits[1].percentage=0;p.usage[0].data.limits[1].nextResetTime=NOW+168*H;
    assert.equal(row(p).effectiveMode,'auto');
});
test('automatic high consumption exits when the last card is spent or weekly usage resets',()=>{
    const p=withinBudget();p.previous={A:row(p)};
    p.accounts[0].resetCards.cards=[];assert.equal(row(p).effectiveMode,'auto');
    p.accounts[0].resetCards.cards=[{type:'week',recordId:2,expireTime:p.now+200*H}];
    p.usage[0].data.limits[1].percentage=0;p.usage[0].data.limits[1].nextResetTime=p.now+168*H;
    assert.equal(row(p).effectiveMode,'auto');
});
test('manual overrides stay explicit and low-speed permission never spends a card',()=>{
    const p=fixture();p.config.accounts[0].mode='burst';p.config.accounts[0].autoReset=false;
    p.accounts[0].resetCards.cards=[];assert.equal(row(p).effectiveMode,'burst');assert.equal(row(p).modeSource,'manual');
    p.config.accounts[0].mode='slow';p.config.accounts[0].autoReset=true;
    assert.equal(row(p).concurrency,1);assert.equal(resetAllowed(p.config.accounts[0],p.accounts[0]),false);
});
test('automatic mode resets only truly depleted quota and still waits near natural recovery',()=>{
    const p=fixture();p.usage[0].data.limits[1].percentage=100;assert.ok(row(p).reset);
    p.telemetry.A.current=0;assert.equal(row(p).reset,null);
    p.telemetry.A.current=1;p.usage[0].data.limits[1].nextResetTime=NOW+12*H;assert.equal(row(p).reset,null);
    p.usage[0].data.limits[1].nextResetTime=NOW+96*H;
    Object.assign(p.usage[0].data.limits[1],{usage:140000,currentValue:139999,remaining:1});assert.equal(row(p).reset,null);
});
test('glm1 waits for 5h recovery with weekly quota left, then burns the remainder before selecting a weekly card',()=>{
    for(const mode of ['auto','burst']) {
        const p=fixture();p.config.accounts[0].mode=mode;
        const [short,week]=p.usage[0].data.limits;
        short.percentage=96;short.nextResetTime=NOW+2*H;week.percentage=80;
        p.previous={A:row(p)};
        short.percentage=100;
        const waiting=row(p);
        assert.equal(waiting.state,'exhausted');assert.equal(waiting.weight,0);
        assert.equal(waiting.reset,null); // Two windows cannot borrow each other's reset cards.
        p.previous={A:waiting};p.now=short.nextResetTime+1;
        assert.equal(row(p).state,'stale');assert.equal(row(p).weight,0);assert.equal(row(p).reset,null);
        p.usage[0].cachedAt=p.now-30000; // Last reading immediately before the reset clock.
        assert.equal(row(p).state,'refreshing');assert.equal(row(p).reset,null);

        // The upstream confirms a new short window; the weekly window still has 20%.
        short.percentage=0;short.nextResetTime=p.now+5*H;
        p.usage[0].cachedAt=p.now;p.accounts[0].resetCards.checkedAt=p.now;
        const resumed=row(p);
        // A 60pp-ahead card holder now drains automatically instead of holding.
        assert.equal(resumed.effectiveMode, mode === 'auto' ? 'burst' : mode);
        assert.equal(resumed.accelerationDrain, mode === 'auto' ? true : undefined);
        assert.notEqual(resumed.accelerationActive,false);
        assert.ok(resumed.weight>0);assert.equal(resumed.reset,null);
        p.previous={A:resumed};short.percentage=60;week.percentage=99;
        assert.equal(row(p).reset,null);
        week.percentage=100;
        assert.equal(row(p).reset.type,'week');assert.equal(row(p).weight,0);
    }
});
test('a single busy reading cannot increase concurrency; consecutive busy samples can',()=>{
    const p=withinBudget();p.config.accounts[0].autoReset=false;p.telemetry.A.current=2;
    p.previous={A:{adaptiveConcurrency:2,concurrency:2,adjustedAt:p.now-300000}};
    assert.equal(row(p).concurrency,2);
    p.previous.A={...row(p),busySince:p.now-120000,plannedAt:p.now-30000};assert.equal(row(p).concurrency,3);
    p.previous.A.plannedAt=p.now-180000;assert.equal(row(p).concurrency,2);
});
test('saturation uses the executed capacity, avoiding a stale adaptive denominator',()=>{
    const p=withinBudget();p.config.accounts[0].autoReset=false;p.telemetry.A.current=1;
    p.previous={A:{adaptiveConcurrency:1,concurrency:1,busySince:p.now-120000,plannedAt:p.now-30000,adjustedAt:p.now-180000}};
    assert.equal(row(p).concurrency,2);
});
test('burst cannot bypass a rate-limit recovery period',()=>{
    const p=withinBudget();p.previous={A:{adaptiveConcurrency:4,concurrency:4,adjustedAt:p.now-180000}};
    p.telemetry.A.limited=true;const backed=row(p);assert.equal(backed.concurrency,2);
    p.previous={A:backed};p.telemetry.A.limited=false;p.now+=30000;
    assert.equal(row(p).concurrency,2);assert.match(row(p).concurrencyReason,/恢复观察/);
});
test('quota protection has separate enter and release thresholds',()=>{
    const p=withinBudget();p.config.accounts[0].autoReset=false;
    p.usage[0].data.limits[0].percentage=98;const protectedRow=row(p);assert.equal(protectedRow.concurrency,1);
    p.previous={A:protectedRow};p.usage[0].data.limits[0].percentage=65;
    assert.equal(row(p).shortProtection,1);
    p.previous={A:row(p)};p.usage[0].data.limits[0].percentage=43;
    assert.equal(row(p).shortProtection,0);assert.equal(row(p).concurrency,2);
});
test('official V3 CREDIT totals couple windows without multiplying peak billing twice',()=>{
    const p=fixture();
    Object.assign(p.usage[0].data.limits[0],{type:'CREDIT_LIMIT',usage:28000,currentValue:14000,remaining:14000});
    Object.assign(p.usage[0].data.limits[1],{type:'CREDIT_LIMIT',usage:140000,currentValue:70000,remaining:70000});
    let r=row(p);assert.equal(r.shortUsed,50);assert.equal(r.weeklyUsed,50);assert.equal(r.quotaLink.shortToWeekRatio,0.2);
    assert.equal(r.quotaLink.canFinishInCurrentShortWindow,false);
    p.usage[0].data.limits[1].currentValue=133000;p.usage[0].data.limits[1].remaining=7000;
    r=row(p);assert.equal(r.quotaLink.weeklyRemainingInShortPct,25);assert.equal(r.quotaLink.canFinishInCurrentShortWindow,true);
    p.usage[0].data.limits[1].type='TOKENS_LIMIT';assert.equal(row(p).quotaLink,null);
});
test('V2 percentages stay authoritative without guessed cross-window token ratios',()=>{
    const p=fixture();assert.equal(row(p).quotaLink,null);assert.equal(row(p).shortUsed,43);assert.equal(row(p).weeklyUsed,66);
});
test('official accelerated usage triggers proactive short-window protection after three samples',()=>{
    // Without a weekly card the account only balances: its window is still paced.
    const p=withinBudget();p.config.accounts[0].autoReset=false;p.previous={A:{cachedAt:p.now-60000,shortUsed:42,shortRatePerHour:100,shortRateSamples:3,shortResetAt:p.usage[0].data.limits[0].nextResetTime+10}};
    const r=row(p);assert.ok(r.shortForecastHours<0.75);assert.equal(r.effectiveMode,'auto');assert.ok(r.concurrency<=2);assert.match(r.reasons.join('；'),/提前收紧/);
    p.previous.A.shortRateSamples=0;assert.equal(row(p).shortForecastHours,undefined);
});
test('reset timestamp jitter preserves rates, a real new window clears them',()=>{
    const p=fixture();p.previous={A:{cachedAt:NOW-60000,shortUsed:42,shortRatePerHour:10,shortRateSamples:4,shortResetAt:p.usage[0].data.limits[0].nextResetTime+10}};
    assert.equal(row(p).shortRateSamples,5);assert.ok(row(p).shortRatePerHour>10);
    p.usage[0].data.limits[0].nextResetTime+=H;assert.equal(row(p).shortRateSamples,0);assert.equal(row(p).shortRatePerHour,0);
});
