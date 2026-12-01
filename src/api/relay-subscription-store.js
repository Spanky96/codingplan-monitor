'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { importRecord } = require('./relay-subscription-data');

function createSubscriptionStore(accountsFile, baseUrl) {
    const file = accountsFile + '.relay-subscriptions.json';
    const relay = createHash('sha256').update(baseUrl).digest('hex');

    function read() {
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!Array.isArray(data.items)) throw new Error('invalid relay subscriptions');
            const items = data.items.map(importRecord);
            if (items.includes(null)) throw new Error('invalid relay subscriptions');
            return items;
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
    }

    function write(items) {
        const temporary = file + '.' + randomUUID() + '.tmp';
        try {
            fs.writeFileSync(temporary, JSON.stringify({ items }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
            fs.renameSync(temporary, file);
        } finally {
            fs.rmSync(temporary, { force: true });
        }
    }

    function belongsToRelay(item) { return item.relay === relay; }

    return {
        list: () => read().filter(belongsToRelay),
        add(metadata, isPublic) {
            const items = read();
            const existing = items.find(item => belongsToRelay(item) && item.id === metadata.id);
            if (existing) return false;
            const next = { ...metadata, isPublic, key: 'relay-' + randomUUID(), relay };
            write([...items, next]);
            return true;
        },
        setPublic(id, isPublic) {
            const items = read();
            const existing = items.find(item => belongsToRelay(item) && item.id === id);
            if (!existing) return false;
            if (existing.isPublic !== isPublic) {
                write(items.map(item => item === existing ? { ...item, isPublic } : item));
            }
            return true;
        },
        remove(id) {
            const items = read();
            const removed = items.find(item => belongsToRelay(item) && item.id === id);
            if (!removed) return null;
            write(items.filter(item => item !== removed));
            return removed.key;
        }
    };
}

module.exports = { createSubscriptionStore };
