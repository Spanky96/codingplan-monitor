#!/usr/bin/env node
'use strict';

// 从中转站账号导出文件导入智谱账号的「用量兜底 API Key」(accounts.json 的 usageApiKey 字段)。
// 背景:网页登录态(authorization)失效且无账密的账号,fetchGLMUsage 会用该 Key 向
// open.bigmodel.cn 反查用量做兜底。本脚本按账号名精确匹配导入,导入前先实测 Key 可查用量,
// 不打印任何完整 Key。幂等:Key 未变化则跳过,校验失败保留原有 Key。
// 用法(仓库根目录):
//   node scripts/import-glm-usage-keys.js <导出文件.json>
//   docker exec -i -w /app codingplan-monitor node < scripts/import-glm-usage-keys.js <容器内文件路径>
const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
process.env.DOTENV_CONFIG_QUIET = 'true';
require(path.join(root, 'node_modules/dotenv')).config({ quiet: true });
const { readAccounts, writeAccounts } = require(path.join(root, 'src/api/accounts'));

const QUOTA_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit';
const mask = (key) => String(key).slice(0, 6) + '…' + String(key).slice(-4);

// 只认中转站里 anthropic 平台(apikey 形态)且 base_url 指向智谱的账号
function extractGlmKeys(exported) {
    const list = Array.isArray(exported) ? exported : (exported && exported.accounts) || [];
    const out = {};
    for (const acc of list) {
        const cred = acc && acc.credentials;
        const key = cred && typeof cred.api_key === 'string' ? cred.api_key.trim() : '';
        if (!key || acc.platform !== 'anthropic') continue;
        if (!/bigmodel\.cn/i.test(String(cred.base_url || ''))) continue;
        out[String(acc.name).trim()] = key;
    }
    return out;
}

async function keyWorks(key) {
    const response = await fetch(QUOTA_URL, {
        headers: { Authorization: key },
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const result = await response.json();
    if (!result || ![0, 200].includes(Number(result.code)) || !result.data) {
        throw new Error(result && (result.msg || result.message) || '返回无数据');
    }
    return true;
}

(async function() {
    const file = process.argv[2];
    if (!file) {
        console.error('用法: node scripts/import-glm-usage-keys.js <中转站导出文件.json>');
        process.exit(2);
    }
    let exported;
    try {
        exported = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        console.error('读取导出文件失败:', err.message);
        process.exit(2);
    }
    const keyMap = extractGlmKeys(exported);
    const exportNames = Object.keys(keyMap);
    if (!exportNames.length) {
        console.error('导出文件中未找到智谱(anthropic/bigmodel)账号的 api_key');
        process.exit(1);
    }

    const accounts = readAccounts();
    const matched = [];
    let changed = 0;

    for (const account of accounts) {
        if (!account || (account.platform || 'glm') !== 'glm') continue;
        const name = String(account.name || '').trim();
        if (!(name in keyMap)) continue;
        matched.push(name);
        const newKey = keyMap[name];
        const oldKey = account.usageApiKey || '';
        if (oldKey === newKey) {
            console.log('= ' + name + ' Key 未变化,跳过 (' + mask(newKey) + ')');
            continue;
        }
        try {
            await keyWorks(newKey);
        } catch (err) {
            // 新 Key 校验失败:保留原 Key(可能仍然可用),不落盘
            console.error('✗ ' + name + ' 新 Key 校验失败: ' + err.message + ',保留原值');
            continue;
        }
        account.usageApiKey = newKey;
        changed++;
        console.log('✓ ' + name + ' 已导入 Key 兜底 (' + mask(newKey) + (oldKey ? ',覆盖旧值' : '') + ')');
    }

    const unmatched = exportNames.filter((n) => !matched.includes(n));
    if (changed > 0) writeAccounts(accounts);
    console.log('---');
    console.log('匹配账号 ' + matched.length + ' 个,导入 ' + changed + ' 个');
    if (unmatched.length) console.log('监控中不存在的账号(未导入): ' + unmatched.join(', '));
    console.log(changed > 0 ? '已写入 accounts.json(usageApiKey 加密落盘)' : 'accounts.json 未变更');
})().catch((err) => { console.error('导入失败:', err.message); process.exit(1); });
