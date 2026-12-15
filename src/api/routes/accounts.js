// 账号管理(增删改 + 整体排序;编辑表单不含 weightConfig,替换时保留原配置)
var express = require('express');
var jsonParser = express.json();
var { readAccounts, writeAccounts } = require('../accounts');
var { checkAuth } = require('../auth');
var { clearCache } = require('../cache');

function saveInventory(accounts, res) {
    // The bridge exposes a single account. Enforce the same rule for CRUD and bulk reorder.
    var jimeng = accounts.filter(a => a?.platform === 'jimeng');
    if (jimeng.length > 1) {
        res.status(400).json({ error: '一个即梦网桥只对应一个账号，请编辑已有账号。' });
        return false;
    }
    if (jimeng.length) {
        const a = jimeng[0];
        if (typeof a.name !== 'string' || !a.name.trim() ||
            (a.jimengAccountId != null && (typeof a.jimengAccountId !== 'string' || a.jimengAccountId.length > 256))) {
            res.status(400).json({ error: '请填写有效的即梦账号名称和可选的账号 ID。' });
            return false;
        }
        // Switching platforms must not retain another provider's credentials.
        accounts[accounts.indexOf(a)] = {
            platform: 'jimeng', name: a.name.trim(), jimengAccountId: a.jimengAccountId?.trim() || undefined,
            responsiblePerson: a.responsiblePerson, phone: a.phone, notes: a.notes, isPublic: a.isPublic === true
        };
    }
    writeAccounts(accounts);
    clearCache();
    if (require('../../scheduler/store').pruneRemoved(accounts)) {
        require('../../scheduler/service').push().catch(() => {});
    }
    return true;
}

module.exports = function(app) {
    app.get('/api/accounts', checkAuth, function(req, res) {
        try { res.json(readAccounts()); } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post('/api/accounts', jsonParser, checkAuth, function(req, res) {
        try {
            var accounts = readAccounts();
            accounts.push(req.body);
            if (!saveInventory(accounts, res)) return;
            res.json({ success: true, index: accounts.length - 1 });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.put('/api/accounts/:index', jsonParser, checkAuth, function(req, res) {
        try {
            var accounts = readAccounts();
            var idx = parseInt(req.params.index);
            if (!accounts[idx]) return res.status(404).json({ error: '未找到账号' });
            // 编辑账号表单不含 weightConfig,替换时保留原有权重配置
            if (accounts[idx].weightConfig && req.body && !('weightConfig' in req.body)) {
                req.body.weightConfig = accounts[idx].weightConfig;
            }
            if (accounts[idx].zcode && req.body && !('zcode' in req.body)) {
                req.body.zcode = accounts[idx].zcode;
            }
            // 表单同样不含 usageApiKey(网页 token 失效时的 Key 兜底查询凭证),替换时保留
            if (accounts[idx].usageApiKey && req.body && !('usageApiKey' in req.body)) {
                req.body.usageApiKey = accounts[idx].usageApiKey;
            }
            accounts[idx] = req.body;
            if (!saveInventory(accounts, res)) return;
            res.json({ success: true });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.put('/api/accounts', jsonParser, checkAuth, function(req, res) {
        try {
            if (!Array.isArray(req.body)) return res.status(400).json({ error: '参数必须是数组' });
            if (!saveInventory(req.body, res)) return;
            res.json({ success: true });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.delete('/api/accounts/:index', checkAuth, function(req, res) {
        try {
            var accounts = readAccounts();
            var idx = parseInt(req.params.index);
            if (!accounts[idx]) return res.status(404).json({ error: '未找到账号' });
            accounts.splice(idx, 1);
            if (!saveInventory(accounts, res)) return;
            res.json({ success: true });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

};
