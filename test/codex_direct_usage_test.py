import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('direct', Path(__file__).resolve().parents[1] / 'scripts/codex-direct-usage.py')
usage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage)


class UsageTest(unittest.TestCase):
    def test_prices(self):
        row = dict(input_tokens=1000, cached_input_tokens=800, cache_write_input_tokens=100,
                   output_tokens=100, reasoning_output_tokens=70)
        self.assertEqual(usage.charge('gpt-6.3-astra', row), (1100, .00612))
        self.assertEqual(usage.charge('unknown', row), (1100, None))

    def test_per_account_incremental_replay(self):
        cutoff = usage.timestamp('2026-12-18T13:30:00+08:00')

        def msg(kind, timestamp='2026-12-18T05:29:59Z', **payload):
            return json.dumps(dict(type=kind, timestamp=timestamp, payload=payload), separators=(',', ':')) + '\n'

        def metering(total, timestamp):
            return msg('event_msg', timestamp, type='token_count', rate_limits={'limit_id': 'codex'},
                       info={'last_token_usage': {'input_tokens': 1000, 'output_tokens': 100, 'cached_input_tokens': 800},
                             'total_token_usage': {'total_tokens': total}})
        first = metering(1100, '2026-12-18T05:29:59.999Z')
        second = metering(2200, '2026-12-18T05:30:00Z')
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            directory = home / 'sessions'
            directory.mkdir()
            db = usage.database(home / 'db.sqlite')
            for index, (acct, provider) in enumerate([('target', 'openai'), ('other', 'openai'), ('target', 'relay')]):
                path = directory / f'rollout-{index}.jsonl'
                path.write_text(msg('session_meta', creator_account_id=acct, model_provider=provider)
                                + msg('turn_context', model='gpt-6.3-astra')
                                + msg('response_item', text='not-to-be-stored')
                                + first + first + second[:-10])
            for _ in range(2):
                self.assertEqual(usage.collect(db, home, usage.digest('target'), cutoff - 5000), 0)
            self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0], 1)
            for path in directory.iterdir():
                with path.open('a') as file:
                    file.write(second[-10:] + second)
            usage.collect(db, home, usage.digest('target'), cutoff - 5000)
            self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0], 2)
            self.assertNotIn('not-to-be-stored', '\n'.join(db.iterdump()))
            rows = usage.summarize(db, [dict(start=cutoff - 5000, end=cutoff, asOf=cutoff),
                                        dict(start=cutoff, end=cutoff + 5000, asOf=cutoff + 3000)])
            self.assertEqual([row['tokens'] for row in rows], [1100, 1100])
            self.assertEqual(set(rows[0]), {'start', 'end', 'asOf', 'cost', 'tokens', 'unpriced'})
            db.close()


if __name__ == '__main__':
    unittest.main()
