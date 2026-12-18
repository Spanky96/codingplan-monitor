// 账号亲和自动分配(仅管理员):查看当前分配规则、手动重算、固定/解除固定。
// 分配由监控端自动定期执行,这里只提供运维入口。
'use strict';
var express = require('express');
var jsonParser = express.json();
var { checkAuth } = require('../auth');

module.exports = function(app) {
    var affinity = require('../affinity');

    app.get('/api/affinity', checkAuth, function(req, res) {
        try {
            res.json({ success: true, ...affinity.overview() });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post('/api/affinity/recompute', checkAuth, async function(req, res) {
        try {
            var result = await affinity.recompute({ force: true });
            res.json({ success: true, changed: result.changed, pushed: result.pushed, summary: result.plan.summary });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post('/api/affinity/pin', jsonParser, checkAuth, async function(req, res) {
        try {
            var ip = String((req.body || {}).ip || '').trim();
            var account = (req.body || {}).account;
            if (!ip) return res.status(400).json({ error: '缺少 IP' });
            if (account != null && typeof account !== 'string') return res.status(400).json({ error: '账号名无效' });
            var result = await affinity.setPin(ip, account || null);
            res.json({ success: true, pinned: !!account, changed: result.changed, summary: result.plan.summary });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });
};
