'use strict';

function relayAccountBaseUrl(raw, { allowLoopback = false } = {}) {
    try {
        const url = new URL(raw);
        const isLoopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
        if (url.protocol !== 'https:' && !(allowLoopback && isLoopback && url.protocol === 'http:')) return '';
        if (url.username || url.password || /[?#]/.test(url.href)) return '';
        return url.href.replace(/\/+$/, '');
    } catch (_) {
        return '';
    }
}

module.exports = { relayAccountBaseUrl };
