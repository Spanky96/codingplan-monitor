'use strict';

const { checkAuth } = require('../auth');
const { readAccounts } = require('../accounts');
const { ensureUsageFetch } = require('../cache');
const { requestJimengLogin, verificationLink } = require('../platforms/jimeng');

module.exports = function(app) {
    app.post('/api/jimeng/login', checkAuth, async function(req, res) {
        res.set('Cache-Control', 'no-store');
        const conflict = () => res.status(409).json({ error: '即梦账号已登录，请刷新用量。' });
        const unavailable = () => res.status(503).json({ error: '无法获取即梦授权链接，请检查网桥和授权配置。' });
        try {
            const accounts = readAccounts();
            const index = accounts.findIndex(a => a?.platform === 'jimeng');
            if (index < 0) return res.status(404).json({ error: '请先添加即梦账号。' });
            const current = await ensureUsageFetch(accounts[index], index, true);
            if (current.success || current.errorCode === 'account_mismatch') return conflict();
            if (current.errorCode !== 'login_required') return unavailable();
            const upstream = await requestJimengLogin();
            if (!upstream) return unavailable();
            if (!upstream.ok) {
                await upstream.body?.cancel();
                return upstream.status === 409 ? conflict() : unavailable();
            }
            const link = verificationLink(await upstream.json());
            return link ? res.json(link) : unavailable();
        } catch {
            return unavailable();
        }
    });
};
