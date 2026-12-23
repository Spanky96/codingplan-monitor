'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { beijingMidnight } = require('../lib/util');
const { isSubscriptionKey } = require('./relay-subscription-data');

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const NEAR_MIDNIGHT = 5 * 60_000;

function nextDay(previous, window, now) {
    const day = beijingMidnight(now);
    const reset = Date.parse(window.resetsAt);
    const used = Math.min(100, window.usedPercent);
    if (!Number.isFinite(reset) || reset <= now || !Number.isFinite(used) || used < 0) return;
    const start = reset - WEEK;
    if (previous?.at > now) previous = null;
    // Codex 的倒计时会有偏移，百分比也会短暂回落。两个窗口都覆盖零点和当前时刻
    // 时，分界不随截止时间的修正而改变。
    const sameWeek = previous && (Math.abs(reset - previous.reset) < 5 * 60_000 ||
        (previous.reset > now && start < day && previous.reset - WEEK < day));
    if (sameWeek && previous.day === day) return { ...previous, at: now, used };
    const sample = { day, at: now, reset, used };
    if (start >= day && start <= now) {
        return { ...sample, from: 0, since: start, source: 'reset' };
    }
    // 零点后的第一批请求可能已计费。优先保留紧邻零点的前一晚读数。
    if (sameWeek && previous.at >= day - NEAR_MIDNIGHT) {
        return { ...sample, from: previous.used, since: day, source: 'midnight' };
    }
    return { ...sample, from: used, since: now, source: now - day < NEAR_MIDNIGHT ? 'midnight' : 'sample' };
}

function load(file) {
    const records = new Map();
    if (!file) return records;
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const [key, entry] of Object.entries(data)) {
            if (!isSubscriptionKey(key) || !entry) continue;
            const { day, at, reset, used, from, since, source } = entry;
            if (![day, at, reset, used, from, since].every(Number.isFinite) ||
                day !== beijingMidnight(at) || since < day || since > at || reset <= at ||
                used < 0 || used > 100 || from < 0 || from > 100 || !['sample', 'midnight', 'reset'].includes(source)) continue;
            records.set(key, { day, at, reset, used, from, since, source });
        }
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('订阅日用量基线读取失败，将从有效采样重新记录');
    }
    return records;
}

// 与短期读数缓存分离，只持久化不透明关联 key、时间及百分比，不保存账号或用户信息。
function createRelayDayStore(file) {
    const records = load(file);
    let scheduled = false, retry = false;
    function save() {
        if (!file || scheduled) return;
        scheduled = true;
        // 同一批订阅的变更只写一次，写入失败不影响看板或权重读取。
        queueMicrotask(() => {
            scheduled = false;
            const temp = file + '.' + randomUUID() + '.tmp';
            try {
                fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(records)), { flag: 'wx', mode: 0o600 });
                fs.renameSync(temp, file);
                retry = false;
            } catch {
                try { fs.rmSync(temp, { force: true }); } catch {}
                if (!retry) console.warn('订阅日用量基线保存失败，当前进程继续使用内存记录');
                retry = true;
            }
        });
    }
    function observe(key, windows, now) {
        const week = windows.find(w => w.key === 'seven_day');
        if (!week) return;
        const old = records.get(key);
        const next = nextDay(old, week, now);
        if (!next) return;
        records.set(key, next);
        if (retry || !old || old.since !== next.since || old.used !== next.used || old.reset !== next.reset ||
            (old.at < next.day + DAY - NEAR_MIDNIGHT && now >= next.day + DAY - NEAR_MIDNIGHT)) save();
        // 暂时低于零点读数时仅限制当次绘制范围，恢复后仍使用原始日界。
        return { from: Math.min(next.from, next.used), to: next.used, since: next.since, source: next.source };
    }
    function remove(key) {
        if (records.delete(key)) save();
    }
    return { observe, remove };
}

module.exports = { createRelayDayStore };
