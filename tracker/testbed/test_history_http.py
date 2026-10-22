import gzip
import csv
import importlib.util
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

SPEC = importlib.util.spec_from_file_location('history_viewer', Path(__file__).resolve().parents[1] / 'viewer/serve.py')
viewer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(viewer)


class HistoryHTTPTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.old_root = viewer.ROOT
        self.old_overrides = viewer.OVR_DIR, viewer.OVR_FILE
        viewer.ROOT = Path(self.temp.name)
        viewer.OVR_DIR = viewer.ROOT / 'overrides'
        viewer.OVR_FILE = viewer.OVR_DIR / 'overrides.csv'
        (viewer.ROOT / 'data').mkdir()
        self.body = b'time,player\n' + b'1,Alpha\n' * 10000
        (viewer.ROOT / 'data/players.csv').write_bytes(self.body)
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(viewer.Handler, directory=str(viewer.ROOT)))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = 'http://127.0.0.1:' + str(self.server.server_port)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        viewer.ROOT = self.old_root
        viewer.OVR_DIR, viewer.OVR_FILE = self.old_overrides
        self.temp.cleanup()

    def test_compressed_snapshot_and_range_agree_exactly(self):
        request = urllib.request.Request(self.base + '/api/logs/players.csv', headers={'Accept-Encoding':'gzip'})
        with urllib.request.urlopen(request) as response:
            self.assertEqual(response.headers['Content-Encoding'], 'gzip')
            self.assertEqual(int(response.headers['X-Log-Bytes']), len(self.body))
            compressed = response.read()
            self.assertLess(len(compressed), len(self.body) // 10)
            self.assertEqual(gzip.decompress(compressed), self.body)
        with urllib.request.urlopen(urllib.request.Request(self.base + '/data/players.csv', headers={'Range':'bytes=12-19'})) as response:
            self.assertEqual(response.status, 206)
            self.assertEqual(response.read(), self.body[12:20])

    def test_only_declared_public_logs_are_exposed(self):
        for path in ('/api/logs/truth.csv', '/api/logs/../players.csv', '/api/logs/configuration.json'):
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(self.base + path)
            self.assertEqual(error.exception.code, 404)
        self.assertEqual((viewer.ROOT / 'data/players.csv').read_bytes(), self.body)

    def test_manual_assignment_survives_an_independent_get_with_provenance(self):
        payload = dict(id='manual-test-1',kind='player',scope='track',time='2026-10-18T00:00:00Z',
                       ax=0,az=0,player='Alpha',note='Known historical west-side observation',skew_ms=0,delay_ms=60000)
        request = urllib.request.Request(self.base + '/api/overrides',data=json.dumps(payload).encode(),headers={'Content-Type':'application/json'},method='POST')
        with urllib.request.urlopen(request) as response:
            self.assertEqual(response.status,200)
        with urllib.request.urlopen(self.base + '/api/overrides') as response:
            records = json.load(response)['records']
        self.assertEqual(len(records),1)
        self.assertEqual(records[0]['kind'],'player')
        self.assertEqual(records[0]['note'],payload['note'])
        self.assertTrue(records[0]['created'])
        self.assertEqual(records[0]['time'],payload['time'])
        self.assertFalse((viewer.ROOT / 'calibration').exists())

    def region_payload(self):
        return dict(id='region-test-1',kind='region',scope='region',time='2026-10-18T00:00:00Z',
                    bt='2026-10-18T01:00:00Z',ax=-100,az=-80,bx=100,bz=80,players=['Alpha','Bravo'],note='Both likely here')

    def put_override(self, payload):
        return urllib.request.urlopen(urllib.request.Request(self.base+'/api/overrides',data=json.dumps(payload).encode(),
                                      headers={'Content-Type':'application/json'},method='POST'))

    def test_region_create_reload_edit_delete_preserves_legacy_manual_assignments(self):
        viewer.OVR_DIR.mkdir()
        legacy = dict(id='old-pin-1',kind='player',scope='track',time='2026-10-17T00:00:00Z',ax='0',az='0',player='Charlie',note='Earlier manual pin',created='2026-10-17T01:00:00Z')
        with viewer.OVR_FILE.open('w',newline='',encoding='utf-8') as f:
            w=csv.DictWriter(f,fieldnames=[k for k in viewer.OVR_FIELDS if k!='players']);w.writeheader();w.writerow(legacy)
        payload=self.region_payload()
        with self.put_override(payload) as response:
            self.assertEqual(response.status,200)
        with urllib.request.urlopen(self.base+'/api/overrides') as response:
            records=json.load(response)['records']
        self.assertEqual(len(records),2)
        saved=next(r for r in records if r['kind']=='region')
        self.assertEqual(json.loads(saved['players']),['Alpha','Bravo'])
        self.assertEqual(saved['bt'],payload['bt']);self.assertEqual(float(saved['ax']),-100)
        self.assertTrue(saved['created']);self.assertEqual(saved['note'],payload['note'])
        for key,value in legacy.items():self.assertEqual(records[0][key],value)
        payload.update(players=['Alpha','Delta'],bx=150)
        with self.put_override(payload):pass
        self.assertEqual(len(viewer.Handler._read_overrides()),2)
        with urllib.request.urlopen(urllib.request.Request(self.base+'/api/overrides?id='+payload['id'],method='DELETE')):pass
        self.assertEqual(viewer.Handler._read_overrides()[0]['note'],legacy['note'])
        self.assertEqual(len(viewer.Handler._read_overrides()),1)

    def test_invalid_region_never_changes_the_store(self):
        for patch in ({'players':['Alpha']},{'players':['Alpha','alpha']},{'players':['Alpha','bad name']},
                      {'players':'Alpha, Bravo'},{'players':['Alpha']*17},{'bt':'2026-10-17T00:00:00Z'},
                      {'time':'2026-10-18T00:00:00Z','bt':'2026-10-18T99:00:00Z'},
                      {'bx':-100},{'bz':-90},{'ax':float('nan')},{'scope':'track'},{'bx':30e6+1}):
            with self.subTest(patch=patch),self.assertRaises(urllib.error.HTTPError) as error:
                self.put_override({**self.region_payload(),**patch})
            self.assertEqual(error.exception.code,400)
            self.assertFalse(viewer.OVR_FILE.exists())


if __name__ == '__main__':
    unittest.main()
