from pathlib import Path
import tempfile
import unittest
from run_gameplay import set_status_cap,heap_limit,scene_origin,gameplay_behavior


class StatusConfigTests(unittest.TestCase):
    def test_productive_behavior_requires_explicit_terrain_profile(self):
        self.assertEqual(gameplay_behavior('legacy','quiet'),'legacy')
        self.assertEqual(gameplay_behavior('productive','varied-terrain'),'productive')
        for value,profile in [('productive','quiet'),('productive','varied'),('unknown','varied-terrain')]:
            with self.assertRaises(ValueError):gameplay_behavior(value,profile)

    def test_heap_and_origin_validate_before_server_start_and_keep_legacy_defaults(self):
        self.assertEqual(heap_limit('2g'),'2G');self.assertEqual(heap_limit('3G'),'3G')
        for value in ('512M','4G','2G -bad','0G'):
            with self.assertRaises(ValueError):heap_limit(value)
        self.assertIsNone(scene_origin(None,None,'varied-terrain'))
        self.assertEqual(scene_origin(712,1448,'varied-terrain'),dict(x=712,z=1448))
        for x,z,profile in [(1,None,'varied'),(9000,0,'varied'),(0,0,'quiet')]:
            with self.assertRaises(ValueError):scene_origin(x,z,profile)

    def test_cap_change_preserves_other_settings_and_refuses_ambiguous_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'spigot.yml'
            file.write_text('settings:\n  sample-count: 30\n  bungeecord: false\n')
            set_status_cap(file,8)
            self.assertEqual(file.read_text(),'settings:\n  sample-count: 8\n  bungeecord: false\n')
            duplicate=file.read_text()+'  sample-count: 12\n';file.write_text(duplicate)
            with self.assertRaisesRegex(ValueError,'one existing'):set_status_cap(file,4)
            self.assertEqual(file.read_text(),duplicate)


if __name__=='__main__':unittest.main()
