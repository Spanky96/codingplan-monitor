// 账号亲和自动分配(仅管理员):查看当前分配规则、手动重算、固定/解除固定。
// 分配由监控端自动定期执行,这里只提供运维入口。
'use strict';
var express = require('express');
var jsonParser = express.json();
var { checkAuth } = require('../auth');

module.exports = function(app) {
    var affinity = require('../affinity');

    app.get('/api/affinity', checkAuth, async function(req, res) {
        try {
            res.set('Cache-Control', 'private, no-store').json({ success: true, ...await affinity.liveOverview() });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post('/api/affinity/today', jsonParser, checkAuth, async function(req, res) {
        try {
            var todayPriority = await affinity.setTodayPriority(req.body?.account);
            res.json({ success: true, todayPriority });
        } catch (err) {
            res.status(err instanceof affinity.PinError ? err.statusCode : 500).json({ error: err.message });
        }
    });

    app.post('/api/affinity/recompute', checkAuth, async function(req, res) {
        try {
            var result = await affinity.recompute({ force: true });
            res.json({ success: true, changed: result.changed, pushed: result.pushed, summary: result.plan.summary });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post('/api/affinity/switch-check', checkAuth, async function(req, res) {
        try {
            var result = await affinity.switchCheck();
            res.json({ success: true, changed: result.changed, changes: result.changes || [], note: result.note || '' });
        } catch (err) { res.status(500).json({ error: err.message }); }
    });

    app.post('/api/affinity/pin', jsonParser, checkAuth, async function(req, res) {
        try {
            const { ip, key = ip, account, confirmRisk } = req.body || {};
            const result = await affinity.setPin(typeof key === 'string' ? key.trim() : key, account, confirmRisk);
            res.json({ success: true, pinned: !!account, changed: result.changed, pushed: result.pushed, summary: result.plan.summary });
        } catch (err) {
            res.status(err instanceof affinity.PinError ? err.statusCode : 500).json({
                error: err.message, requiresRiskConfirmation: err.requiresRiskConfirmation
            });
        }
    });
};
