// ============ 智谱 GLM 账号（bigmodel.cn）============
// 公共 helpers(请求头/URL 构造/风控文案/重置卡解析)+ 抓取 + 401 自动重登回写。
var { httpsGet, httpsRequest } = require('../../lib/http');
var { readAccounts, writeAccounts } = require('../accounts');
var { setCache, setExpireCache, patchCachedResult } = require('../cache');
function makeHeaders(account) {
    // 仅 Key 接入的账号没有 authorization/organization/project:undefined 头会让请求直接抛错,按需携带
    var headers = { 'accept': 'application/json, text/plain, */*' };
    if (account.authorization) headers['authorization'] = account.authorization;
    if (account.organization) headers['bigmodel-organization'] = account.organization;
    if (account.project) headers['bigmodel-project'] = account.project;
    return headers;
}

function keysUrl(account, suffix) {
    return 'https://bigmodel.cn/api/biz/v1/organization/' + account.organization
        + '/projects/' + account.project + '/api_keys' + (suffix || '');
}

// 智谱账号 IP 白名单接口(用户中心 / 安全管理)
function ipWhitelistUrl(account, suffix) {
    return 'https://bigmodel.cn/api/paas/userIpWhiteList' + (suffix || '');
}

// 智谱账号(个人版)风控/异常提示接口
function riskInfoUrl() {
    return 'https://bigmodel.cn/api/biz/customer/risk/info';
}

// 智谱账号(个人版)重置卡列表接口(Coding Plan 用量页)
function resetCardsUrl() {
    return 'https://bigmodel.cn/api/biz/customer-package-reset/list?targetType=PERSONAL';
}

// 智谱账号订阅列表接口(到期时间兜底 / 用户 customerId 均取自这里)
function subscriptionListUrl() {
    return 'https://bigmodel.cn/api/biz/subscription/list';
}

// 拼好模活动邀请码接口(官方 Coding Plan 页「新用户邀请」弹层同源):
// GET /api/biz/fission/invite-code/<campaignCode> → data.inviteUrl 即官方分享链接
// (https://www.bigmodel.cn/glm-coding?ic=<码>)。活动下线时接口报错,按软失败处理。
var FISSION_CAMPAIGN_CODE = 'fission_glmcode_sub_v1';
function fissionInviteUrl() {
    return 'https://bigmodel.cn/api/biz/fission/invite-code/' + FISSION_CAMPAIGN_CODE;
}

// 拼好模邀请奖励台账:total=邀请人数,rows=逐笔赠金(inviteeNickname 官方已脱敏)。
// 人数超限暂不翻页(pageSize=300 一次取全,足够当前规模)。
function fissionRewardUrl() {
    return 'https://bigmodel.cn/api/biz/reward/page?campaignCode=' + FISSION_CAMPAIGN_CODE + '&page=1&pageSize=300';
}

// rewardStatus → 文案;未知状态原样展示
var FISSION_REWARD_STATUS = { ISSUED: '已发放', PENDING: '待发放' };

// 台账响应 → {invitedTotal, rewardTotal, rewardIssued, rewards[]};空台账返回 null(前端不渲染统计)。
// inviteTime 形如 "2026-06-12T10:02:01.000+08:00",截到分钟。
function parseGlmCampaignRewards(json) {
    var rows = json && Array.isArray(json.rows) ? json.rows : null;
    if (!rows || !rows.length) return null;
    var rewards = rows.map(function(r) {
        var status = r && r.rewardStatus;
        return {
            nickname: r && r.inviteeNickname ? String(r.inviteeNickname) : '-',
            inviteTime: r && typeof r.inviteTime === 'string' ? r.inviteTime.slice(0, 16).replace('T', ' ') : null,
            amount: Number(r && r.rewardAmount) || 0,
            status: FISSION_REWARD_STATUS[status] || String(status || '-'),
            issued: status === 'ISSUED'
        };
    });
    return {
        invitedTotal: Number(json.total) || rewards.length,
        rewardTotal: rewards.reduce(function(s, r) { return s + r.amount; }, 0),
        rewardIssued: rewards.filter(function(r) { return r.issued; }).reduce(function(s, r) { return s + r.amount; }, 0),
        rewards: rewards
    };
}

// 智谱账号(个人版)重置卡使用接口(官方请求体需 targetType/resetType/recordId/requestId)
function resetCardUseUrl() {
    return 'https://bigmodel.cn/api/biz/customer-package-reset/use';
}

// 本地卡类型 → 官方 use 接口 resetType 取值(week 有官方抓包佐证;fiveHour 按列表字段 fiveHourResets 的命名惯例推断)
var RESET_CARD_USE_TYPES = { fiveHour: 'FIVE_HOUR', week: 'WEEK' };

// 风控等级 → 提示文案映射(data 值 1~9)
var RISK_TIPS = {
    1: '检测到当前支付方式短期内多次购买套餐，存在异常使用风险，部分权益已被限制。详情参阅《订阅服务协议》',
    2: '检测到账号存在多人使用行为，部分订阅权益已被限制。恢复正常使用后，系统将在2天内自动解除。详情参阅《订阅服务协议》',
    3: '检测到账号存在多人使用行为，部分订阅权益已被限制。恢复正常使用后，系统限制将在14天后自动解除。详情参阅《订阅服务协议》，如处理有误可申请解除。',
    4: '检测到账号存在多人使用行为，违规使用已导致套餐权益冻结（为期30天）。详情参阅《订阅服务协议》',
    5: '检测到账号在非官方许可范围内使用订阅服务，违规使用已导致套餐权益冻结（为期30天）。详情参阅《订阅服务协议》',
    6: '检测到账号短时间内发起大量重复请求，存在异常调用风险，违规使用已导致套餐权益冻结（为期30天）。详情参阅《订阅服务协议》',
    7: '检测到账号存在多人使用行为，且多次违反平台规则。当前套餐权益已被封禁，无法恢复使用。详情参阅《订阅服务协议》',
    8: '检测到账号多次违反平台规则。当前套餐权益已被封禁，无法恢复使用。详情参阅《订阅服务协议》',
    9: '您好，当前账号已进入风险观测区间，请您按照《订阅服务协议》规范使用，及时核查并纠正相关行为，避免系统升级触发限制'
};
// 未知风控等级的兜底文案
var RISK_TIPS_FALLBACK = '检测到账号存在异常使用风险，部分权益可能已被限制。详情参阅《订阅服务协议》';

// 风控响应 → {level, text}:详情页路由与后台批量巡检共用,保证文案与等级口径一致
function parseGlmRisk(json) {
    var level = (json && json.data != null) ? json.data : null;
    var text = '';
    if (level) text = '(' + level + ')' + (RISK_TIPS[level] || RISK_TIPS_FALLBACK);
    return { level: level, text: text };
}

// 把解析后的风控结果落到 accounts.json 与内存用量缓存(详情页与巡检共用)。
// 账号已删除或改名时放弃写入,返回 null。
function persistGlmRisk(index, account, parsed, now) {
    var accounts = readAccounts();
    if (!accounts[index] || accounts[index].name !== account.name) return null;
    if (parsed.text) {
        accounts[index].risk = { level: parsed.level, text: parsed.text, checkedAt: now };
    } else {
        delete accounts[index].risk;
    }
    writeAccounts(accounts);
    patchCachedResult(index, { risk: parsed.text ? accounts[index].risk : undefined });
    return accounts[index].risk || null;
}

// 解码智谱 JWT(authorization) 取 user_type:PERSONAL=个人版(非团队)、ENTERPRISE=团队版
function decodeJwtUserType(authorization) {
    try {
        var token = String(authorization || '').replace(/^Bearer\s+/, '');
        var parts = token.split('.');
        if (parts.length < 2) return null;
        var payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        while (payload.length % 4) payload += '=';
        var json = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
        return json.user_type || null;
    } catch (e) { return null; }
}

// 解析重置卡列表:合并 5小时/周两类卡,仅保留 available 的有效卡
// recordId 供 use 接口定位具体卡片;grantType(GLOBAL 全员老卡 / DIRECT 定向新卡)
// 官方 use 接口已强制要求透传,缺失时报「指定的重置次数不可用,请刷新后重试」
function parseGlmResetCards(data) {
    var cards = [];
    var groups = [['fiveHourResets', 'fiveHour'], ['weekResets', 'week']];
    groups.forEach(function(g) {
        var list = (data && data[g[0]]) || [];
        if (!Array.isArray(list)) return;
        list.forEach(function(c) {
            if (c && c.available) {
                cards.push({
                    type: g[1],
                    recordId: c.recordId != null ? c.recordId : null,
                    grantType: c.grantType || null,
                    expireTime: c.expireTime || null
                });
            }
        });
    });
    return cards;
}

// 官方 use 接口要求 requestId 为 UUID v4(幂等键),示例 2a867e62-849e-4d90-87f3-f094ef0687d2
function uuidV4() {
    return crypto.randomUUID();
}

// 把最新重置卡列表落到 accounts.json 与内存用量缓存(列表接口与使用接口共用)
function persistGlmResetCards(i, cards) {
    var accounts = readAccounts();
    if (!accounts[i]) return null;
    // Keep a confirmed empty inventory distinct from one we have never checked.
    accounts[i].resetCards = { count: cards.length, cards: cards, checkedAt: Date.now() };
    writeAccounts(accounts);
    // 同步刷新内存用量缓存里的 resetCards,避免 /api/usage 仍返回旧值
    patchCachedResult(i, { resetCards: cards.length ? accounts[i].resetCards : undefined });
    return accounts[i].resetCards;
}

// 批量设置白名单的变更计划:目标列表去重保序后与现存行(rows=[{id,ipAddress}])做 diff。
// mode='replace'(默认)替换——不在目标里的现存 IP 全删;'append' 仅补缺,不删任何现存 IP。
// kept 返回目标中已存在的 IP(无需操作的交集),供前端展示「已保持 N 条」。
function planIpWhitelistChanges(rows, targetIps, mode) {
    var seen = {};
    var targets = [];
    (Array.isArray(targetIps) ? targetIps : []).forEach(function(ip) {
        var v = String(ip || '').trim();
        if (!v || seen[v]) return;
        seen[v] = true;
        targets.push(v);
    });
    var list = (Array.isArray(rows) ? rows : []).filter(function(r) { return r && r.ipAddress; });
    var existing = {};
    list.forEach(function(r) { existing[r.ipAddress] = true; });
    return {
        toAdd: targets.filter(function(ip) { return !existing[ip]; }),
        toRemove: mode === 'append' ? [] : list.filter(function(r) { return !seen[r.ipAddress]; }),
        kept: targets.filter(function(ip) { return existing[ip]; })
    };
}

// 校验 IP 地址格式:支持 IPv4 或 IPv4/CIDR(如 1.2.3.4 / 10.0.0.0/8)
function isValidIp(ip) {
    var m = String(ip).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/(\d{1,2}))?$/);
    if (!m) return false;
    for (var i = 1; i <= 4; i++) {
        var n = parseInt(m[i], 10);
        if (n < 0 || n > 255) return false;
    }
    if (m[6] != null) {
        var cidr = parseInt(m[6], 10);
        if (cidr < 0 || cidr > 32) return false;
    }
    return true;
}

// ============ GLM 账号 ============

function genAnonymousId() {
    function hex(n) {
        var s = '';
        for (var i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
        return s;
    }
    return hex(12) + '-' + hex(13) + '-' + hex(8) + '-' + hex(6) + '-' + hex(12);
}

function isGlmAuthError(err) {
    var msg = String((err && err.message) || err || '');
    // 参考抢号脚本：preview 失效常见 401/405；用量接口也可能 401/403。
    // 「登录(状态)已过期」覆盖业务 code 401 装在 HTTP 200 信封里的失效响应
    return /\bHTTP\s+(401|403|405)\b/.test(msg)
        || /认证失败|token.*(?:失效|过期)|未登录|登录.*(?:失效|过期)|unauthorized/i.test(msg);
}

function hasGlmLoginCredentials(account) {
    return !!(account && String(account.glm_username || '').trim() && String(account.glm_password || '') !== '');
}

// 参考 glm-coding-grabber/index-v3.js：POST /api/auth/login 刷新 access_token
async function loginGlm(username, password) {
    var body = {
        phoneNumber: '',
        countryCode: '',
        username: String(username || '').trim(),
        smsCode: '',
        password: String(password || ''),
        loginType: 'password',
        grantType: 'customer',
        userType: 'PERSONAL',
        userCode: '',
        appId: '',
        anonymousId: genAnonymousId()
    };
    var json = await httpsRequest('POST', 'https://bigmodel.cn/api/auth/login', {
        'accept': 'application/json, text/plain, */*',
        'content-type': 'application/json;charset=UTF-8'
    }, body);
    var token = json && json.data && json.data.access_token;
    if (!(json && (json.code === 200 || json.code === 0) && token)) {
        throw new Error('智谱登录失败: ' + ((json && (json.msg || json.message)) || '未知错误'));
    }
    // 面板存的是裸 JWT；请求头 makeHeaders 直接塞 authorization
    return String(token).replace(/^Bearer\s+/i, '');
}

function saveGlmToken(index, newAuth, expectedName) {
    try {
        var accounts = readAccounts();
        if (!accounts[index] || (expectedName && accounts[index].name !== expectedName)) return;
        var platform = accounts[index].platform || 'glm';
        if (platform !== 'glm') return;
        accounts[index].authorization = newAuth;
        writeAccounts(accounts);
    } catch (e) { /* ignore write errors */ }
}

async function withGlmAuthRetry(account, index, requestFn) {
    try {
        return await requestFn(account);
    } catch (authErr) {
        if (!isGlmAuthError(authErr) || !hasGlmLoginCredentials(account)) throw authErr;
        var newAuth = await loginGlm(account.glm_username, account.glm_password);
        saveGlmToken(index, newAuth, account.name);
        // 本进程内后续请求立即用新 token（accounts.json 也可能被其他写覆盖，以内存更新为准）
        account.authorization = newAuth;
        return await requestFn(account);
    }
}

// ============ GLM 凭证兜底(网页 JWT → API Key)============
// 实测(2026-12-11):bigmodel.cn 上除 API Key 管理接口(/api/biz/v1/.../api_keys,对 Key 返回 403)
// 外,用量/模型用量曲线/订阅/到期/重置卡(list+use)/风控/IP 白名单(增删查)等接口均接受
// API Key 鉴权——Authorization 头直接放完整 Key(id.secret 形态,不加 Bearer),其余请求头不变。
// 网页登录态失效且无法自动重登的账号,配置 usageApiKey 后这些功能全部可用。

// 业务信封认证失败:HTTP 200 + body {"code":401,"msg":"登录状态已过期"} 形态(网页 token 失效常态)
function glmEnvelopeAuthFailed(json) {
    return !!json && typeof json === 'object' && (json.code === 401 || json.code === 403);
}

// 统一请求封装:先走网页 JWT(withGlmAuthRetry 自动重登回写);仍认证失败且账号配了
// usageApiKey 时,把鉴权头换成 Key 重试同一请求(URL 不变)。返回 { json, viaKey } 标记来源。
// 非认证类错误(网络/超时/业务 code 非 401/403)不触发 Key 重试,原样抛出。
async function withGlmCredentialFallback(account, index, requestFn) {
    var validate = function(json) {
        if (glmEnvelopeAuthFailed(json)) {
            throw new Error('智谱认证失败(code ' + json.code + '): ' + (json.msg || json.message || ''));
        }
        return json;
    };
    var viaKey = function() {
        return requestFn(Object.assign({}, account, { authorization: account.usageApiKey })).then(validate);
    };
    // 仅 Key 接入(无网页 Token):跳过注定 401 的网页请求直接走 Key
    if (!account.authorization && account.usageApiKey) {
        try {
            return { json: await viaKey(), viaKey: true };
        } catch (keyErr) {
            throw new Error('API Key 请求失败: ' + keyErr.message);
        }
    }
    try {
        var json = await withGlmAuthRetry(account, index, function(acc) {
            return Promise.resolve(requestFn(acc)).then(validate);
        });
        return { json: json, viaKey: false };
    } catch (webErr) {
        if (!isGlmAuthError(webErr) || !account.usageApiKey) throw webErr;
        try {
            return { json: await viaKey(), viaKey: true };
        } catch (keyErr) {
            throw new Error(webErr.message + ';Key 兜底失败: ' + keyErr.message);
        }
    }
}

// withGlmCredentialFallback 的便捷封装:直接返回响应体(多数路由只关心 json)
async function glmApiJson(account, index, requestFn) {
    var r = await withGlmCredentialFallback(account, index, requestFn);
    return r.json;
}

// 用量结果的公共骨架(成功/失败/Key 兜底三路共用,保证字段一致)
function glmUsageResultShell(account, index) {
    var userType = decodeJwtUserType(account.authorization);
    return {
        index: index,
        name: account.name,
        platform: 'glm',
        responsiblePerson: account.responsiblePerson,
        phone: account.phone,
        notes: account.notes,
        keyCount: account.keyCount,
        teamEdition: account.teamEdition || undefined,
        personalEdition: userType ? userType === 'PERSONAL' : !account.teamEdition,
        isPublic: account.isPublic,
        risk: account.risk || undefined,
        resetCards: account.resetCards || undefined
    };
}

async function fetchGLMUsage(account, index) {
    try {
        var r = await withGlmCredentialFallback(account, index, function(acc) {
            var url = 'https://bigmodel.cn/api/monitor/usage/quota/limit';
            if (acc.teamEdition) url += '?type=2';
            return httpsGet(url, makeHeaders(acc), { timeoutMs: 15000 });
        });
        if (!r.json || !r.json.data) throw new Error('智谱用量接口返回无数据');
        // viaApiKey 标记让前端展示「Key 兜底」徽章,提醒网页 token 需要修复
        var result = Object.assign(glmUsageResultShell(account, index), { data: r.json.data, viaApiKey: r.viaKey || undefined, success: true, cachedAt: Date.now() });
        setCache(index, result, account);
        return result;
    } catch (err) {
        return Object.assign(glmUsageResultShell(account, index), { error: err.message, success: false });
    }
}

// 从订阅对象中提取「当前周期到期时间」。
// valid 形如 "2026-10-28 10:00:00-2027-01-28 10:00:00"，起始即当前周期结束（= nextRenewTime）。
function glmSubscriptionExpireTime(sub) {
    if (!sub) return null;
    if (typeof sub.valid === 'string') {
        var m = sub.valid.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
        if (m) return m[1] + ' ' + m[2];
    }
    if (sub.nextRenewTime) return String(sub.nextRenewTime);
    return null;
}

// 从订阅列表响应中取当前生效订阅(status VALID 优先,兜底第一条);无订阅返回 null。
function glmActiveSubscription(json) {
    var list = (json && json.data) || [];
    if (!Array.isArray(list) || !list.length) return null;
    return list.find(function(s) { return s && s.status === 'VALID'; }) || list[0];
}

// 拉取订阅列表:积分制(新版)套餐的到期兜底 + 自动续费标记(autoRenew 0/1,体验卡接口不含该字段);软失败返回 null。
async function glmSubscriptionInfo(account, index) {
    try {
        var json = await glmApiJson(account, index, function(acc) {
            return httpsGet(subscriptionListUrl(), makeHeaders(acc));
        });
        return glmActiveSubscription(json);
    } catch (err) {
        return null;
    }
}

// 拉取拼好模活动邀请码 + 奖励台账:返回 {inviteCode, inviteUrl, invitedTotal?,
// rewardTotal?, rewardIssued?, rewards?} 或 null。inviteUrl 用官方返回值原样
// (勿自拼——活动页路径/参数名官方可能调整)。
// 任一请求失败(含 Key 兜底也失败——reward/page 只认网页登录态,Key 接入账号
// 权限不足)即整体返回 null,前端不渲染该功能;台账成功但 0 人则只展示码和链接。
// 两个请求串行:token 过期时由邀请码请求触发一次自动重登并回写,台账直接复用新
// token——并行会触发双重重登,登录接口被限流时台账会白白失败。
async function glmCampaign(account, index) {
    var inviteJson;
    try {
        inviteJson = await glmApiJson(account, index, function(acc) {
            return httpsGet(fissionInviteUrl(), makeHeaders(acc));
        });
    } catch (err) { return null; }
    var data = inviteJson && inviteJson.data;
    if (!data || !data.inviteCode || !data.inviteUrl) return null;
    var rewards;
    try {
        rewards = parseGlmCampaignRewards(await glmApiJson(account, index, function(acc) {
            return httpsGet(fissionRewardUrl(), makeHeaders(acc));
        }));
    } catch (err) { return null; }
    var campaign = { inviteCode: String(data.inviteCode), inviteUrl: String(data.inviteUrl) };
    if (rewards) {
        campaign.invitedTotal = rewards.invitedTotal;
        campaign.rewardTotal = rewards.rewardTotal;
        campaign.rewardIssued = rewards.rewardIssued;
        campaign.rewards = rewards.rewards;
    }
    return campaign;
}

async function fetchGLMExpire(account, index) {
    try {
        var json = await glmApiJson(account, index, function(acc) {
            return httpsGet('https://bigmodel.cn/api/biz/trial-cards/current-user', makeHeaders(acc));
        });
        var expireTime = json.data && json.data.expireTime;
        var inviteCode = json.data && json.data.inviteCode;
        // 订阅列表(到期兜底+自动续费)与拼好模邀请(码+台账)并行;两者都软失败不影响到期展示
        var both = await Promise.all([
            glmSubscriptionInfo(account, index),
            glmCampaign(account, index)
        ]);
        var sub = both[0];
        var campaign = both[1];
        // 体验卡接口对积分制套餐返回「暂不支持体验卡」→ 回退到订阅列表取到期时间
        if (!expireTime) {
            expireTime = glmSubscriptionExpireTime(sub);
        }
        var result = { expireTime: expireTime, inviteCode: inviteCode, autoRenew: !!(sub && sub.autoRenew),
            campaign: campaign, success: true, cachedAt: Date.now() };
        setExpireCache(index, result);
        return result;
    } catch (err) {
        return { error: err.message, success: false, cachedAt: Date.now() };
    }
}


module.exports = {
    makeHeaders: makeHeaders,
    keysUrl: keysUrl,
    ipWhitelistUrl: ipWhitelistUrl,
    riskInfoUrl: riskInfoUrl,
    resetCardsUrl: resetCardsUrl,
    subscriptionListUrl: subscriptionListUrl,
    fissionInviteUrl: fissionInviteUrl,
    fissionRewardUrl: fissionRewardUrl,
    resetCardUseUrl: resetCardUseUrl,
    RESET_CARD_USE_TYPES: RESET_CARD_USE_TYPES,
    RISK_TIPS: RISK_TIPS,
    RISK_TIPS_FALLBACK: RISK_TIPS_FALLBACK,
    parseGlmRisk: parseGlmRisk,
    persistGlmRisk: persistGlmRisk,
    decodeJwtUserType: decodeJwtUserType,
    parseGlmResetCards: parseGlmResetCards,
    glmActiveSubscription: glmActiveSubscription,
    persistGlmResetCards: persistGlmResetCards,
    isValidIp: isValidIp,
    planIpWhitelistChanges: planIpWhitelistChanges,
    uuidV4: uuidV4,
    isGlmAuthError: isGlmAuthError,
    hasGlmLoginCredentials: hasGlmLoginCredentials,
    loginGlm: loginGlm,
    saveGlmToken: saveGlmToken,
    withGlmAuthRetry: withGlmAuthRetry,
    glmEnvelopeAuthFailed: glmEnvelopeAuthFailed,
    withGlmCredentialFallback: withGlmCredentialFallback,
    glmApiJson: glmApiJson,
    glmUsageResultShell: glmUsageResultShell,
    fetchGLMUsage: fetchGLMUsage,
    glmCampaign: glmCampaign,
    parseGlmCampaignRewards: parseGlmCampaignRewards,
    fetchGLMExpire: fetchGLMExpire
};
