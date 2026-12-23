'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { shanghaiDate } = require('../lib/util');
const { isPrivateIp, isExternalRequest } = require('./privacy');
const { hasUnlimitedFiveHour, isSubscriptionKey } = require('./relay-subscription-data');
const { CYCLES, idleWeekFragment, observePeriods, observeOther, estimate, periodReport } = require('./relay-user-periods');

const POLL_MS = 60000;
const SETTLE_DELAY = 90000;
const IDLE_MS = 15 * POLL_MS;
const iso = time => new Date(time).toISOString();
const localIp = ip => isIP(ip) && isPrivateIp(ip);

// Separate from the optional privacy mode and from any admin authorization.
// Only the direct LAN listener is intended to serve personal breakdowns.
function isLan(req) {
    if (!localIp(req.socket?.remoteAddress) || isExternalRequest(req)) return false;
    if (['forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']
        .some(key => req.headers[key] !== undefined)) return false;
    const match = /^(?:\[([\da-f:]+)\]|([\d.]+|localhost))(?::\d{1,5})?$/i.exec(req.headers.host || '');
    return !!match && (match[2] === 'localhost' || !!localIp(match[1] || match[2]));
}

function reader(baseUrl, token) {
    const url = new URL(baseUrl + '/api/account-user-usage-snapshot');
    if (!['http:', 'https:'].includes(url.protocol) || !localIp(url.hostname.replace(/^\[|\]$/g, '')) ||
        url.username || url.password || url.search || url.hash) throw new Error('需要配置中转站内网 IP 地址');
    return async function read(id, periods) {
        const ranges = periods.map(p => ({ start: iso(p.start), end: iso(p.end) }));
        const response = await fetch(url, {
            method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'X-Snapshot-Token': token },
            body: JSON.stringify({ account_id: id, ranges })
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error('Unable to read snapshot');
        }
        const { code, data } = await response.json();
        if (code !== 0 || !Number.isFinite(Date.parse(data?.generated_at)) ||
            !Array.isArray(data.results) || data.results.length !== periods.length) throw new Error('Invalid snapshot');
        return data;
    };
}

function normalizeUsers(rows) {
    if (!Array.isArray(rows)) throw new Error('Missing user totals');
    const names = new Map();
    return rows.map(({ name, cost, charged, tokens, images, imageRequests, requests }, index) => {
        if (![cost, charged].every(x => Number.isFinite(x) && x >= 0) ||
            ![tokens, images, imageRequests, requests].every(x => Number.isSafeInteger(x) && x >= 0)) {
            throw new Error('Invalid user totals');
        }
        const label = typeof name === 'string' && !name.includes('@') && name.trim().slice(0, 100) || '用户' + (index + 1);
        const count = (names.get(label) || 0) + 1;
        names.set(label, count);
        return { name: count === 1 ? label : label + ' (' + count + ')', cost, charged, tokens, images, imageRequests, requests };
    }).sort((a, b) => b.charged - a.charged);
}

async function readFile(file) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (err) {
        if (err.code === 'ENOENT') return {};
        throw err;
    }
}

async function persist(file, state) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
        await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
}

function createUserUsage({ accountsFile, ids, read, probe, monthAnchors = {}, directIds = [],
    directChargeRates = {}, monthlyFees = {}, now = Date.now }) {
    const pending = new Map();
    const lastProbe = new Map();
    function eligible(row) {
        return row?.platform === 'openai' && row.type === 'oauth' && ids.includes(row.id) && isSubscriptionKey(row.key);
    }

    // Only an explicit correction to this billing date can replace a sealed
    // month's price. Usage and direct totals remain untouched.
    function applyFees(months, id) {
        let changed = false;
        for (const p of months) {
            const dated = monthlyFees[id + '@' + shanghaiDate(p.start)];
            const fee = dated ?? (p.final ? p.monthlyFee : null) ?? monthlyFees[id] ?? null;
            if (p.monthlyFee === fee) continue;
            p.monthlyFee = fee;
            changed = true;
        }
        return changed;
    }

    async function collect(row) {
        const file = accountsFile + '.' + row.key + '.user-usage.json';
        const state = await readFile(file);
        // A direct ledger can outlive the setting that enabled its import.
        const ledger = directFile(accountsFile, row.key);
        let repaired = false;
        const fragments = new Set(state.seven_day?.filter(idleWeekFragment));
        if (fragments.size) {
            const direct = await readFile(ledger);
            const weeks = state.seven_day.filter(p => !fragments.has(p) || direct[p.start + '/' + p.end]?.tokens);
            repaired = weeks.length < state.seven_day.length;
            state.seven_day = weeks;
        }
        const monthAnchor = monthAnchors[row.id] ?? null;
        const rate = directChargeRates[row.id] ?? null, fee = monthlyFees[row.id] ?? null;
        if (now() < state.refreshAt && (state.monthAnchor ?? null) === monthAnchor &&
            state.directChargeRate === rate && state.monthlyFee === fee) {
            if (applyFees(state.month, row.id) || repaired) await persist(file, state);
            return state;
        }
        const meta = await read(row.id, []);
        const shifted = observePeriods(state, meta, hasUnlimitedFiveHour(row), monthAnchor);
        if (shifted) {
            // The previous poll cannot see calls made between probes. Keep
            // their original start if either source has already seen usage.
            const week = state.seven_day.at(-1);
            const gap = await read(row.id, [{ start: shifted.start, end: week.start }]);
            const direct = await readFile(ledger);
            if (normalizeUsers(gap.results[0]).length || direct[shifted.start + '/' + shifted.end]?.tokens) {
                week.start = shifted.start;
            }
        }
        state.observedAt = Date.parse(meta.observed_at) || null;
        const periods = CYCLES.flatMap(cycle => state[cycle].filter(p => !p.final));
        let time = Date.parse(meta.generated_at);
        for (let offset = 0; offset < periods.length; offset += 32) {
            const batch = periods.slice(offset, offset + 32);
            const totals = await read(row.id, batch);
            time = Date.parse(totals.generated_at);
            batch.forEach((p, index) => {
                p.users = normalizeUsers(totals.results[index]);
                p.asOf = Math.min(p.end, time);
            });
        }
        for (const key of ['seven_day', 'five_hour']) observeOther(state, key, meta);
        state.directChargeRate = rate;
        state.monthlyFee = fee;
        applyFees(state.month, row.id);
        for (const cycle of CYCLES) {
            for (const p of state[cycle]) {
                // Adopt the first configured rate for past imports, then keep
                // historical allocations stable across later tariff changes.
                if (!p.final || p.directChargeRate == null) p.directChargeRate = rate;
                if (p.final || p.end + SETTLE_DELAY > time) continue;
                p.other = estimate(state, cycle, p);
                if (p.sample) p.quotaUsed = p.sample.pct;
                p.final = true;
                delete p.sample;
            }
        }
        // Re-read after a short grace period for in-flight log writes. All
        // queries use [start, end) even before the final snapshot is sealed.
        state.refreshAt = Math.min(time + POLL_MS, ...periods.map(p => p.end > time ? p.end : p.end + SETTLE_DELAY)
            .filter(t => t > time));
        await persist(file, state);
        return state;
    }

    function sync(row) {
        if (!eligible(row)) throw new Error('Invalid subscription');
        if (!pending.has(row.key)) {
            pending.set(row.key, collect(row).finally(() => pending.delete(row.key)));
        }
        return pending.get(row.key);
    }

    async function report(row, cycle, id, masked) {
        const state = await sync(row);
        const result = periodReport(state, cycle, id, now(), masked);
        if (result && directIds.includes(row.id)) {
            const direct = await readFile(directFile(accountsFile, row.key));
            applyDirectUsage(result, direct);
        }
        if (result?.other) result.other = outsideCharge(result.other, result.directChargeRate);
        return result;
    }

    async function sample(row) {
        const state = await sync(row);
        if (!probe || !state.observedAt || now() - Math.max(state.observedAt, lastProbe.get(row.id) || 0) < IDLE_MS) return;
        lastProbe.set(row.id, now());
        // Sub2API persists the new reading asynchronously. Consume it at the
        // next tick, keeping quota polling out of the browser request path.
        try { await probe(row.id); }
        catch { console.warn('OpenAI 订阅空闲额度补查失败', row.id); }
    }

    function start(store, usage) {
        async function tick() {
            try {
                const rows = store.list().filter(eligible);
                const readings = await usage.get(rows);
                for (const row of rows) {
                    if (!inScope(readings.get(row.key))) continue;
                    try { await sample(row); }
                    catch { console.warn('OpenAI 订阅用量采集失败，将自动重试', row.id); }
                }
            } catch { console.warn('暂时无法读取 OpenAI 订阅关联'); }
            setTimeout(tick, POLL_MS).unref();
        }
        tick();
    }
    return { eligible, report, sample, start };
}

function inScope(reading) {
    return !!reading && (!reading.reason || reading.reason === 'no_usage');
}

function directFile(accountsFile, key) {
    return accountsFile + '.' + key + '.direct.user-usage.json';
}

function outsideCharge(other, rate) {
    const charged = other.cost > 0 && rate > 0 ? other.cost * rate : null;
    const source = other.note || ('无新增站内请求时观测到额度增加 ' + other.percent + ' 个百分点。');
    const method = charged != null ? '按普通调用倍率 ×' + rate + ' 折算，未实际扣款。'
        : '缺少金额折算依据，未计入扣费占比。';
    return { ...other, charged, note: source + method };
}

// Keep imported period totals separate from relay settlements. A delayed Mac
// can catch up after a cutoff without modifying the frozen relay figures.
function applyDirectUsage(report, direct) {
    const start = Date.parse(report.period.start), end = Date.parse(report.period.end);
    const item = direct[start + '/' + end];
    if (!item || !Number.isSafeInteger(item.tokens) || item.tokens <= 0 ||
        !Number.isFinite(item.cost) || item.cost < 0 || !(item.asOf > start && item.asOf <= end)) return;
    const clock = new Date(item.asOf).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai',
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    // Idle-quota increases can be caused by these same calls, so never add them.
    report.other = {
        cost: item.cost || null, tokens: item.tokens, percent: null,
        note: '仅统计本机 Codex 直连记录，未覆盖其他设备。'
            + (item.asOf < end ? '站外统计截至 ' + clock + '（北京时间）。' : '')
            + (item.unpriced ? '部分模型仅计入 Token。' : '')
    };
}

// 直连数据与站外估算在 report() 中已完成取舍和折算。访客只接收展示行，
// 不传成员名单、原始站外小计或配置。合并顺序与管理员预览一致。
function guestUsageReport(report, rules, masked) {
    const outside = '其他（站外估算）';
    const { other } = report;
    const absorb = other && rules.some(rule => rule.users.includes(outside));
    const result = { ...report, other: absorb ? null : other };
    let rows = report.users.slice();
    if (absorb && (other.charged > 0 || other.tokens > 0)) {
        rows.push({ name: outside, cost: other.cost, charged: other.charged, tokens: other.tokens });
        result.includesOutside = true;
    }
    for (const { users, showname } of rules) {
        const members = rows.filter(row => users.includes(row.name));
        if (!members.length) continue;
        const merged = { name: showname };
        for (const row of members) {
            for (const field of ['cost', 'charged', 'tokens', 'images', 'imageRequests', 'requests']) {
                if (Number.isFinite(row[field])) merged[field] = (merged[field] || 0) + row[field];
            }
        }
        rows = rows.filter(row => !users.includes(row.name));
        rows.push(merged);
    }
    rows.sort((a, b) => (b.charged || 0) - (a.charged || 0));
    result.users = masked ? rows.map((row, i) => ({ ...row, name: '用户' + (i + 1) })) : rows;
    return result;
}

module.exports = { createUserUsage, isLan, inScope, reader, CYCLES, directFile, persist, readFile, guestUsageReport };
