import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from prepared_collection_resources_v1 import POLICY, PreparedCollectionResources, ResourcePressure
import run_gameplay


PREPARED = dict(kind='independent-generated-world', completed=True, sceneX=0, sceneZ=0)
HIGH = dict(freeDiskBytes=4*2**30, availableRamBytes=6*2**30)


class PreparedCollectionResourceTests(unittest.TestCase):
    def test_only_completed_prepared_productive_train_is_admitted(self):
        with tempfile.TemporaryDirectory() as folder:
            for prepared, role, profile, behavior in [(None, 'train', 'varied-terrain', 'productive'),
                ({**PREPARED, 'completed': False}, 'train', 'varied-terrain', 'productive'),
                (PREPARED, 'test', 'varied-terrain', 'productive'), (PREPARED, 'train', 'varied', 'productive'),
                (PREPARED, 'train', 'varied-terrain', 'legacy')]:
                with self.assertRaisesRegex(ValueError, 'prepared productive TRAIN'):
                    PreparedCollectionResources(folder, prepared, role, profile, behavior, probe=lambda: HIGH)
            guard = PreparedCollectionResources(folder, PREPARED, 'train', 'varied-terrain', 'productive', probe=lambda: HIGH)
            self.assertEqual(guard.admit()['freeDiskBytes'], HIGH['freeDiskBytes'])
            self.assertEqual(guard.policy()['startDiskBytes'], 3*2**30)

    def test_admission_and_runtime_pressure_keep_metadata_and_reject_bad_measurements(self):
        with tempfile.TemporaryDirectory() as folder:
            run = Path(folder)
            for value in [dict(HIGH, freeDiskBytes=POLICY['startDiskBytes']-1),
                          dict(HIGH, availableRamBytes=POLICY['startRamBytes']-1)]:
                guard = PreparedCollectionResources(run, PREPARED, 'train', 'varied-terrain', 'productive', probe=lambda: value)
                with self.assertRaises(ResourcePressure): guard.admit()
            values = iter([HIGH, dict(HIGH, freeDiskBytes=POLICY['runtimeDiskBytes']-1)])
            guard = PreparedCollectionResources(run, PREPARED, 'train', 'varied-terrain', 'productive', probe=lambda: next(values))
            guard.admit(); path = run/'resources.jsonl'; guard.attach(path)
            with self.assertRaises(ResourcePressure): guard.check('clients-running', force=True)
            rows = [json.loads(v) for v in path.read_text().splitlines()]
            self.assertEqual([v['stage'] for v in rows], ['admission', 'clients-running'])
            self.assertTrue(all('player' not in v for v in rows))
            with self.assertRaisesRegex(ValueError, 'Fresh resource log'): guard.attach(path)
            bad = PreparedCollectionResources(run, PREPARED, 'train', 'varied-terrain', 'productive', probe=lambda: dict(HIGH, availableRamBytes=None))
            with self.assertRaisesRegex(ValueError, 'measurements'): bad.admit()

    def test_throttled_checks_do_not_hide_forced_pressure_or_escape_log_path(self):
        with tempfile.TemporaryDirectory() as folder:
            run = Path(folder); calls = []
            def measure(): calls.append(1); return HIGH
            guard = PreparedCollectionResources(run, PREPARED, 'train', 'varied-terrain', 'productive', probe=measure)
            with patch('prepared_collection_resources_v1.time.monotonic', return_value=100):
                guard.admit(); guard.check('throttled'); self.assertEqual(len(calls), 1)
                guard.check('forced', force=True); self.assertEqual(len(calls), 2)
            with self.assertRaisesRegex(ValueError, 'inside owned'): guard.attach(run.parent/'outside.jsonl')

    def test_resource_pressure_inside_runner_stops_owned_server_and_records_failed_capture(self):
        class FakeGuard:
            def __init__(self, *a, **kw): self.samples = []
            def admit(self): pass
            def attach(self, file): pass
            def policy(self): return dict(kind='test-only')
            def check(self, stage, force=False):
                if stage == 'server-startup': raise ResourcePressure('simulated owned QA pressure')
        class Server:
            def __init__(self): self.stdin = io.StringIO(); self.waited = False
            def poll(self): return 0 if self.waited else None
            def wait(self, timeout): self.waited = True; return 0
        with tempfile.TemporaryDirectory() as folder:
            here = Path(folder)/'testbed'; run = here/'run/owned'; run.mkdir(parents=True)
            paths = ['cache/PhantomTestbed.jar', 'run_gameplay.py', 'run.py', 'setup.py',
                'prepared_collection_resources_v1.py', 'crowd_turnover_v1.py', 'liveness.py', 'quiet_images.py', 'seed_public_baselines.py',
                'portal_fixture.py', 'gameplay/portal_play.cjs', 'harness/src/phantom/testbed/TransferRecorder.java',
                'gameplay/play.js', 'gameplay/plan.js', 'gameplay/crowd_plan_v1.js', 'gameplay/health.js', 'gameplay/productive.js',
                'gameplay/protocol_compat.js', 'gameplay/package.json', 'gameplay/package-lock.json',
                'harness/src/phantom/testbed/TestbedPlugin.java', 'harness/src/plugin.yml', 'scenarios/gameplay.yml',
                'run/owned/paper.jar', 'run/owned/server.properties', 'run/owned/plugins/dynmap/worlds.txt',
                'run/owned/plugins/dynmap/configuration.txt']
            for name in paths:
                p = here/name; p.parent.mkdir(parents=True, exist_ok=True); p.write_text('fixture')
            (here.parent/'tracker.py').write_text('fixture')
            (run/'world-preparation.json').write_text(json.dumps(PREPARED))
            server = Server(); args = ['run_gameplay.py', '--name', 'owned', '--seconds', '600', '--profile',
                'varied-terrain', '--behavior', 'productive', '--layout', 'dense', '--heap', '2G', '--prepared-resource-guard']
            with patch.object(run_gameplay, 'HERE', here), patch.object(run_gameplay, 'PreparedCollectionResources', FakeGuard), \
                 patch.object(run_gameplay, 'port_in_use', return_value=False), patch.object(run_gameplay, 'wait_for', side_effect=lambda fn, *a: fn()), \
                 patch.object(run_gameplay.subprocess, 'Popen', return_value=server) as started, patch('sys.argv', args):
                with self.assertRaisesRegex(ResourcePressure, 'simulated'): run_gameplay.main()
            self.assertEqual(started.call_count, 1); self.assertTrue(server.waited)
            self.assertEqual(server.stdin.getvalue(), 'stop\n')
            outcomes = list((run/'runs').glob('*/collection-outcome.json')); self.assertEqual(len(outcomes), 1)
            self.assertEqual(json.loads(outcomes[0].read_text())['status'], 'failed')


if __name__ == '__main__': unittest.main()
