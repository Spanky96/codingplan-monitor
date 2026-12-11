'use strict';
const { readAccounts } = require('../api/accounts');
const glm = require('../api/platforms/glm');
const minimax = require('../api/platforms/minimax');
const http = require('../lib/http');
const store = require('./store');
const { timestamp, windowsOf, EXHAUSTED } = require('./planner');
const cache = require('../api/cache');
const { resetAllowed } = require('./adaptation');
const locks = new Set();

function current(index, name) {
    const account = readAccounts()[index];
    if (!account || account.name !== name) throw new Error('账号列表已变更，请刷新后重试');
    return account;
}
async function list(account, index) {
    if ((account.platform || 'glm') === 'minimax') {
        const cards = await minimax.fetchMiniMaxResetCards(account);
        current(index, account.name);
        minimax.persistMinimaxResetCards(index, cards);
        return cards;
    }
    const json = await glm.withGlmAuthRetry(account, index, a =>
        http.httpsGet(glm.resetCardsUrl(), glm.makeHeaders(a), { timeoutMs: 15000 }));
    if (!json || (json.code != null && json.code !== 200)) throw new Error('获取重置卡失败');
    const cards = glm.parseGlmResetCards(json.data);
    current(index, account.name);
    glm.persistGlmResetCards(index, cards);
    return cards;
}
function dayKey(ms) { return new Date(ms + 8 * 3600000).toISOString().slice(0, 10); }

function checkManualPermission(state, account) {
    const policy = state.config.accounts.find(p => p.name === account.name);
    // GLM gates the opt-out on the primary role; MiniMax gates it on its
    // standard subscription role (the only role its cards belong to).
    const blocked = (account.platform || 'glm') === 'minimax'
        ? policy?.role === 'standard' && policy.autoReset === false
        : policy?.role === 'primary' && policy.autoReset === false;
    if (blocked) {
        throw Object.assign(new Error('此账号已勾选「不使用重置卡」'), { status: 409 });
    }
}
// MiniMax 官方 outcome → 用户可读文案(EXPIRED/NOT_FOUND 卡不可用;其余可稍后重试)
function minimaxOutcomeMessage(outcome) {
    if (outcome === 'EXPIRED') return '官方提示：该次重置已过期';
    if (outcome === 'NOT_FOUND') return '官方提示：该次重置已不可用，请刷新卡列表';
    if (outcome === 'LOCK_BUSY') return '官方正在处理该卡（LOCK_BUSY），本轮未用卡，稍后自动重试';
    if (outcome === 'RETRYABLE_FAIL') return '官方提示重置未完成，稍后自动重试';
    return '官方返回 outcome=' + outcome + '，结果待核对';
}
async function use(index, type, recordId, automatic = false) {
    const account = readAccounts()[index];
    if (!account) throw new Error('未找到账号');
    const platform = account.platform || 'glm';
    const isMinimax = platform === 'minimax';
    if ((platform === 'glm' && account.teamEdition) || (platform !== 'glm' && !isMinimax)) {
        throw new Error('该账号不支持重置卡');
    }
    // MiniMax 只有「完全重置」一种卡,本地统一映射为 week;智谱按官方 resetType 校验
    const typeValid = isMinimax ? type === 'week' : !!glm.RESET_CARD_USE_TYPES[type];
    if (!typeValid || !Number.isInteger(recordId) || recordId <= 0) throw new Error('参数不正确，需要 type 与 recordId');
    const key = JSON.stringify([account.name, type, recordId]);
    if (locks.has(account.name)) throw new Error('该账号正在使用重置卡');
    locks.add(account.name);
    try {
        let state = store.read();
        if (!automatic) checkManualPermission(state, account);
        if (state.journal[key]) throw Object.assign(new Error('此卡已提交过使用请求，请核对官方结果；不会重复扣卡'), { status: 409 });
        const cards = await list(account, index);
        const card = cards.find(c => c.type === type && c.recordId === recordId);
        if (!card || (card.expireTime && timestamp(card.expireTime) <= Date.now())) throw Object.assign(new Error('该重置卡已使用、已过期或不存在，请刷新后重试'), { status: 409 });
        state = store.read();
        if (automatic) {
            const policy = state.config.accounts.find(p => p.name === account.name);
            if (!state.config.enabled || !resetAllowed(policy, account)) throw new Error('自动用卡已关闭');

        }
        current(index, account.name);
        const fresh = await cache.ensureUsageFetch(current(index, account.name), index, true);
        const wins = windowsOf(fresh);
        const before = wins.find(w => w.type === type);
        if (automatic && !isMinimax && (!before || !before.depleted || before.used < EXHAUSTED ||
            before.resetAt - Date.now() <= state.config.resetMinRemainingMinutes * 60000)) {
            throw new Error('最新额度已恢复或临近自然重置，取消自动用卡');
        }
        if (automatic && isMinimax) {
            // 完全重置卡可能为抢救 5h 窗口而使用:任一窗口确已耗尽、且离其自然
            // 重置还有足够距离才允许提交;周窗口本身耗尽时也走同一判据。
            const releasable = wins.filter(w => w.depleted && w.used >= EXHAUSTED &&
                w.resetAt - Date.now() > state.config.resetMinRemainingMinutes * 60000);
            if (!releasable.length) throw new Error('最新额度已恢复或临近自然重置，取消自动用卡');
        }
        if (automatic) {
            const controller = require('./service');
            await controller.telemetry();
            const latest = store.read();
            const active = latest.config.accounts.find(p => p.name === account.name);
            if (!latest.config.enabled || !resetAllowed(active, current(index, account.name))) throw new Error('自动重置已关闭');
            const decision = controller.compute(latest).rows.find(r => r.name === account.name);
            if (!decision || !decision.reset || decision.reset.type !== type || decision.reset.recordId !== recordId) {
                throw new Error(decision ? decision.reasons.join('；') : '用卡条件已变化，取消自动用卡');
            }
        }
        current(index, account.name);
        const requestId = glm.uuidV4();
        // Persist BEFORE sending. A timeout/restart leaves an uncertain entry, never an automatic retry.
        store.update(s => {
            if (!automatic) checkManualPermission(s, account);
            s.journal[key] = { at: Date.now(), account: account.name, type, recordId, requestId, automatic, status: 'pending', ...(isMinimax ? { platform: 'minimax' } : {}) };
            (s.pendingResets || (s.pendingResets = {}))[account.name] = { type, at: Date.now(),
                beforeUsed: before ? before.used : null, beforeResetAt: before && Number.isFinite(before.resetAt) ? before.resetAt : null, status: 'submitted' };
        });
        let json;
        try {
            if (isMinimax) {
                json = await minimax.useMiniMaxResetCard(current(index, account.name), card);
                // SUCCESS/REPLAYED 视为已生效;EXPIRED/NOT_FOUND 卡不可用;
                // LOCK_BUSY/RETRYABLE_FAIL 官方明确本次未执行,删除 journal 允许下轮重试(out_biz_no 幂等,重放安全)
                const verdict = minimax.classifyMinimaxResetOutcome(json.outcome);
                if (verdict !== 'used') {
                    throw Object.assign(new Error(minimaxOutcomeMessage(json.outcome)), { verdict });
                }
            } else {
                json = await glm.withGlmAuthRetry(account, index, a => http.httpsRequest('POST', glm.resetCardUseUrl(), glm.makeHeaders(a), {
                    targetType: 'PERSONAL', resetType: glm.RESET_CARD_USE_TYPES[type], recordId, requestId,
                    ...(card.grantType ? { grantType: card.grantType } : {})
                }, { timeoutMs: 20000 }));
                if (!json || json.success === false || (json.code != null && json.code !== 200)) throw new Error((json && json.msg) || '官方未确认使用成功');
            }
        } catch (err) {
            const rejected = isMinimax ? err.verdict === 'rejected'
                : json && (json.success === false || (json.code != null && json.code !== 200));
            // LOCK_BUSY / RETRYABLE_FAIL:官方明确本次未执行。清掉 journal 与 pending
            // 让下一轮调度可重试——官方以 out_biz_no 幂等,重放最多返回 REPLAYED,不会二次扣卡。
            const retry = isMinimax && (err.verdict === 'busy' || err.verdict === 'retry');
            store.update(s => {
                if (retry) {
                    delete s.journal[key];
                    delete s.pendingResets[account.name];
                } else {
                    s.journal[key].status = rejected ? 'rejected' : 'uncertain';
                    if (rejected) delete s.pendingResets[account.name];
                }
            });
            const message = retry || (rejected && isMinimax) ? err.message
                : rejected ? '官方拒绝用卡，保留原额度状态' : '用卡结果待核对，已阻止自动重试';
            store.event(rejected ? 'reset-rejected' : retry ? 'reset-skipped' : 'reset-uncertain', account.name + '：' + message);
            throw err;
        }
        store.update(s => { s.journal[key].status = 'used'; s.pendingResets[account.name].status = 'used'; });
        const usedLabel = isMinimax
            ? '完全重置卡' + (json.outcome === 'REPLAYED' ? '（官方幂等重放：此前已生效）' : '（恢复 5 小时与周限额）')
            : (type === 'week' ? '周' : '5 小时') + '重置卡';
        store.event('reset-used', account.name + '：已使用' + usedLabel, { automatic });
        let after = cards.filter(c => !(c.type === type && c.recordId === recordId));
        try { after = await list(current(index, account.name), index); } catch (_) { /* use succeeded; refresh can retry later */ }
        current(index, account.name);
        if (isMinimax) minimax.persistMinimaxResetCards(index, after);
        else glm.persistGlmResetCards(index, after);
        // Confirmation and immediate relay sync run in the shared controller, including manual resets.
        const recovery = await require('./service').afterReset(account.name, type, Date.now());
        return { success: true, cards: after, checkedAt: Date.now(), recovery };
    } finally { locks.delete(account.name); }
}
module.exports = { list, use, dayKey };
