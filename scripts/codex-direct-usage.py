#!/usr/bin/env python3
"""Aggregate direct Codex usage locally. Only numerical period totals leave this Mac."""
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

# USD per million ordinary input / cached input / short write / output tokens.
# Subscription requests are exempt from the API-key long-context surcharge.
ASTRA = (8, .40, 10, 40)
SOL = (2, .10, 2.5, 10)
PRICES = {
    'gpt-6.3-astra': ASTRA, 'gpt-6.2-astra': ASTRA,
    'gpt-6.2-sol': SOL, 'gpt-6.1-sol': SOL, 'gpt-6.1-terra': (1, .05, 1.25, 5),
    'gpt-6-luna': (.10, .01, .125, .50), 'codex-auto-review': (.20, .02, .20, 1.20)
}


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def timestamp(text):
    return round(datetime.datetime.fromisoformat(text.replace('Z', '+00:00')).timestamp() * 1000)


def charge(model, usage):
    incoming, output = usage['input_tokens'], usage['output_tokens']
    cached, writes = usage.get('cached_input_tokens', 0), usage.get('cache_write_input_tokens', 0)
    if any(type(x) is not int or x < 0 for x in (incoming, output, cached, writes)):
        raise ValueError('invalid counts')
    if not model or model not in PRICES:
        return incoming + output, None
    i, r, w, o = PRICES[model]
    usd = (max(0, incoming - cached - writes) * i + cached * r + writes * w + output * o) / 1e6
    return incoming + output, usd


def database(path):
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS events (
            fingerprint TEXT PRIMARY KEY, at INTEGER, tokens INTEGER, cost REAL
        );
        CREATE INDEX IF NOT EXISTS direct_time ON events(at);
        CREATE TABLE IF NOT EXISTS files (
            hash TEXT PRIMARY KEY, inode INTEGER, size INTEGER, mtime INTEGER,
            offset INTEGER, matched INTEGER, model TEXT, last_total INTEGER
        );
    """)
    return db


@contextlib.contextmanager
def stream(path, offset):
    if path.suffix == '.zst':
        with subprocess.Popen(['/opt/homebrew/bin/zstd', '-qdc', '--', str(path)],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p:
            yield p.stdout
            if p.wait():
                raise ValueError('compressed session unavailable')
    else:
        with path.open('rb') as f:
            f.seek(offset)
            yield f


def scan(db, path, account_hash, since):
    info = path.stat()
    if info.st_mtime * 1000 < since:
        return
    key = digest(str(path))
    old = db.execute('SELECT * FROM files WHERE hash=?', (key,)).fetchone()
    if old and old[1:4] == (info.st_ino, info.st_size, info.st_mtime_ns):
        return
    offset, matched, model, last_total = 0, False, '', 0
    if old and path.suffix != '.zst' and old[1] == info.st_ino and old[2] < info.st_size:
        offset, matched, model, last_total = old[4:]
    with db, stream(path, offset) as lines:
        for line in lines:
            if not line.endswith(b'\n'):
                break  # Still being appended. Retry from the last full record.
            offset += len(line)
            # Do not parse messages, tool output, user prompts or response bodies.
            if b'"type":"session_meta"' in line[:100]:
                meta = json.loads(line)['payload']
                matched = (meta.get('model_provider') == 'openai' and
                           digest(meta.get('creator_account_id') or '') == account_hash)
                model, last_total = '', 0
                continue
            if not matched:
                continue
            if b'"type":"turn_context"' in line[:100]:
                model = json.loads(line)['payload'].get('model') or ''
                continue
            if b'"type":"event_msg"' not in line[:100] or b'"type":"token_count"' not in line[:200]:
                continue
            event = json.loads(line)
            payload = event['payload']
            if event['type'] != 'event_msg' or payload.get('type') != 'token_count':
                continue
            counts = payload.get('info') or {}
            total = (counts.get('total_token_usage') or {}).get('total_tokens')
            usage = counts.get('last_token_usage')
            if not total or not usage or total == last_total:
                continue
            last_total = total
            at = timestamp(event['timestamp'])
            if at < since or (payload.get('rate_limits') or {}).get('limit_id') != 'codex':
                continue
            tokens, cost = charge(model, usage)
            fingerprint = digest(f'{at}:{total}:{tokens}:{usage["output_tokens"]}')
            db.execute('INSERT OR IGNORE INTO events VALUES(?,?,?,?)', (fingerprint, at, tokens, cost))
        db.execute('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?,?)',
                   (key, info.st_ino, info.st_size, info.st_mtime_ns, offset, matched, model, last_total))


def collect(db, home, account_hash, since):
    errors = 0
    for directory in ('sessions', 'archived_sessions'):
        for path in (home / directory).rglob('rollout-*.jsonl*'):
            if path.suffix not in ('.jsonl', '.zst') or path.is_symlink():
                continue
            try:
                scan(db, path, account_hash, since)
            except (OSError, KeyError, ValueError, TypeError):
                errors += 1
    return errors


def summarize(db, periods):
    result = []
    for window in periods:
        start, end, through = (window[k] for k in ('start', 'end', 'asOf'))
        if not start < through <= end:
            continue
        tokens, cost, missing = db.execute(
            'SELECT SUM(tokens),SUM(cost),COUNT(*)-COUNT(cost) FROM events WHERE at>=? AND at<?',
            (start, through)).fetchone()
        if tokens:
            result.append(dict(start=start, end=end, asOf=through, tokens=tokens,
                               cost=round(cost or 0, 8), unpriced=missing))
    return result


def remote(config, action, data=None):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]*', config['host']):
        raise ValueError('invalid SSH alias')
    account = int(config['id'])
    cmd = ['/usr/bin/ssh', '-oBatchMode=yes', '-oConnectTimeout=8', config['host'],
           'docker', 'exec', '-i', '-e', 'DOTENV_CONFIG_QUIET=true', 'codingplan-monitor',
           'node', 'scripts/codex-direct-report.js', str(account), action]
    return json.loads(subprocess.check_output(cmd, input=json.dumps(data).encode(),
                                              timeout=35, stderr=subprocess.DEVNULL))


def main():
    os.umask(0o077)
    base = Path(sys.argv[1]).resolve()
    config = json.loads((base / 'config.json').read_text())
    account_hash = config['accountHash']
    if not re.fullmatch('[0-9a-f]{64}', account_hash):
        raise ValueError('invalid account fingerprint')
    db = database(base / (account_hash + '.sqlite'))
    since = timestamp(config['since'])
    errors = collect(db, Path.home() / '.codex', account_hash, since)
    if '--index-only' in sys.argv:
        print('Unprocessed files:', errors)
        return
    windows = remote(config, 'periods')
    totals = summarize(db, windows)
    if errors:
        raise RuntimeError('incomplete scan')
    if totals:
        remote(config, 'update', totals)
    (base / 'last-sync').write_text(str(int(time.time())))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Never log commands, account identifiers, request payloads or session contents.
        print('Direct usage sync failed:', type(exc).__name__, file=sys.stderr)
        sys.exit(1)
