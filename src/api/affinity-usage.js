'use strict';

const { beijingMidnight } = require('../lib/util');
const { isIP } = require('node:net');
const { matchKey } = require('../scheduler/channels');
const config = require('../config');

// 仅在管理员打开看板时读取，不进入调度快照或持久化的分组状态。
async function fetchTodayUsage() {
    if (!config.relayEnabled || !config.relaySnapshotToken) return null;
    const res = await fetch(config.sub2apiBaseUrl + '/api/account-token-snapshot?by_user=1', {
        headers: { 'X-Snapshot-Token': config.relaySnapshotToken },
        redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
        await res.body?.cancel();
        return null;
    }
    const { code, data } = await res.json();
    return code === 0 ? data : null;
}

const count = n => Number.isSafeInteger(n) && n >= 0;

// 全站明细只在服务端聚合。只向看板返回可见访客及亲和账号，
// 已经换组、使用备选或没有绑定的请求仍归实际承接账号。
function todayUsageOf(data, view, names) {
    const start = beijingMidnight(Date.now());
    const end = start + 86400000;
    const generated = Date.parse(data?.generated_at);
    if (!data || Date.parse(data.day_start) !== start || Date.parse(data.day_end) !== end ||
        !(generated >= start && generated < end) || !Array.isArray(data.user_rows) ||
        !data.external_tokens || typeof data.external_tokens !== 'object' || Array.isArray(data.external_tokens)) return null;

    const accounts = new Map(view.targets.map(t => [t.name, 0]));
    const visitors = new Map();
    const plan = view.current;
    for (const v of [...plan.details, ...(plan.unassigned || [])]) {
        visitors.set(v.key || v.ip, { total: 0, byAccount: new Map() });
    }
    const matches = new Map();
    for (const row of data.user_rows) {
        if (!row) return null;
        const { user_id: id, account_name: channel, ip_address: ip, total_tokens: n } = row;
        if (!count(id) || typeof channel !== 'string' || typeof ip !== 'string' || !count(n)) return null;
        // 与首页账号卡片一样按所有账号名最长前缀合并多渠道，防止 glm1 抢占 glm12。
        if (!matches.has(channel)) matches.set(channel, matchKey(names, channel));
        const name = matches.get(channel);
        if (accounts.has(name)) accounts.set(name, accounts.get(name) + n);
        // 员工按认证 ID 合并所有出口。旧 IP 固定按出口展示，不能算给该 IP 的首位员工。
        for (const visitor of [visitors.get('user:' + id), isIP(ip) && visitors.get(ip)]) {
            if (!visitor) continue;
            visitor.total += n;
            if (accounts.has(name)) visitor.byAccount.set(name, (visitor.byAccount.get(name) || 0) + n);
        }
    }
    for (const [id, n] of Object.entries(data.external_tokens)) {
        if (!count(n)) return null;
        const visitor = visitors.get('user:' + id);
        if (visitor) visitor.total += n;
    }
    for (const v of visitors.values()) v.byAccount = Object.fromEntries(v.byAccount);
    return { generatedAt: data.generated_at, dayEnd: data.day_end,
        accounts: Object.fromEntries(accounts), visitors: Object.fromEntries(visitors) };
}

module.exports = { fetchTodayUsage, todayUsageOf };
