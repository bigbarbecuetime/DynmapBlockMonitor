import tempfile
from pathlib import Path
import unittest
from liveness import HeartbeatWatchdog


class LivenessTests(unittest.TestCase):
    def test_missing_or_unchanged_heartbeat_times_out_outside_client_event_loop(self):
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'heartbeat';now=[0.]
            guard=HeartbeatWatchdog(file,60,lambda:now[0]);now[0]=61
            with self.assertRaisesRegex(RuntimeError,'heartbeat stalled'):guard.check()
            file.write_text('tick');guard.check();now[0]=122
            with self.assertRaises(RuntimeError):guard.check()

    def test_changed_heartbeat_extends_deadline_using_monotonic_time(self):
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'heartbeat';now=[0.]
            guard=HeartbeatWatchdog(file,60,lambda:now[0])
            file.write_text('tick1');now[0]=50;guard.check()
            file.write_text('tick2');now[0]=100;guard.check()
            now[0]=159;guard.check()


if __name__=='__main__':unittest.main()
