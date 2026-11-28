"""Loss and pixel accuracy regressions; no live server required."""
import importlib.util
import io
from pathlib import Path
import struct
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import zlib

spec = importlib.util.spec_from_file_location('tracker', Path(__file__).parents[1] / 'tracker.py')
t = importlib.util.module_from_spec(spec)
spec.loader.exec_module(t)


def png(width, rgba):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    raw = b''.join(b'\0' + rgba[y * width * 4:(y + 1) * width * 4] for y in range(width))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, width, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')


class CollectionTests(unittest.TestCase):
    def test_diff_only_mode_retains_headers_without_an_extra_image_request(self):
        import csv
        response=io.BytesIO(png(16,bytes([0,0,0,255]*256)))
        response.headers={'ETag':'"43"'}
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            with patch.multiple(t,SAVE_IMAGES=False,_diff_geometry_ok=True,TILE_CACHE=root/'cache',CHANGES_LOG=root/'changes.csv',BLOCK_CHANGES_LOG=root/'blocks.csv',IMAGE_METADATA_LOG=root/'metadata.csv'), patch.object(t.urllib.request,'urlopen',return_value=response) as fetch:
                worker=t.ImageWorker();worker.submit('http://local/tile','flat2/0_0/0_0.png',1234)
                worker.jobs.join();worker.stop.set();worker.thread.join(3)
                self.assertEqual(fetch.call_count,1)
                with t.IMAGE_METADATA_LOG.open(encoding='utf8') as source:rows=list(csv.DictReader(source))
                self.assertEqual(rows[0]['http_etag'],'"43"')
                self.assertEqual(rows[0]['http_last_modified'],'')
                self.assertIn('first-sight',(root/'changes.csv').read_text())

    def test_tile_headers_are_archived_with_the_same_single_download_body(self):
        import csv,hashlib
        body=png(16,bytes([0,0,0,255]*256));response=io.BytesIO(body)
        response.headers={'ETag':'"42"','Last-Modified':'Thu, 15 Oct 2026 16:00:00 GMT','Content-Length':str(len(body))}
        with tempfile.TemporaryDirectory() as directory, patch.object(t,'IMAGE_METADATA_LOG',Path(directory)/'metadata.csv'), patch.object(t,'SAVE_IMAGES',True), patch.object(t,'_diff_geometry_ok',True), patch.object(t.urllib.request,'urlopen',return_value=response) as fetch, patch.object(t,'save_chunk_image') as save, patch.object(t,'diff_tile') as diff:
            worker=t.ImageWorker();worker.submit('http://local/tile','flat2/0_0/0_0.png',1234)
            worker.jobs.join();worker.stop.set();worker.thread.join(3)
            with t.IMAGE_METADATA_LOG.open(encoding='utf8') as source:rows=list(csv.DictReader(source))
            self.assertEqual(fetch.call_count,1)
            self.assertEqual(rows[0]['sha256'],hashlib.sha256(save.call_args.kwargs['data']).hexdigest())
            self.assertEqual(diff.call_args.kwargs['data'],body)
            self.assertEqual((rows[0]['http_etag'],rows[0]['tile_ts']),('"42"','1234'))

    def test_successful_empty_feed_and_unavailable_feed_have_distinct_evidence(self):
        import csv
        with tempfile.TemporaryDirectory() as d, patch.object(t,'FEED_POLLS_LOG',Path(d)/'polls.csv'), patch.object(t,'fetch_json',side_effect=[{'timestamp':1234,'updates':[]},TimeoutError('timeout')]):
            self.assertEqual(t.fetch_feed('http://local/world/',7)['updates'],[])
            with self.assertRaises(TimeoutError):t.fetch_feed('http://local/world/',1232)
            with t.FEED_POLLS_LOG.open(encoding='utf8') as source:
                rows=list(csv.DictReader(source))
            self.assertEqual((rows[0]['updates'],rows[0]['tiles'],rows[0]['error']),('0','0',''))
            self.assertEqual((rows[0]['cursor'],rows[1]['cursor']),('7','1232'))
            self.assertTrue(rows[1]['error'])
            self.assertEqual(rows[1]['updates'],'')

    def test_equal_mean_texture_change_is_detected(self):
        a = bytes([0,0,0,255, 255,255,255,255] * 128)
        b = bytes([255,255,255,255, 0,0,0,255] * 128)
        self.assertEqual(t._png_cells(png(16,a)), t._png_cells(png(16,b)))
        self.assertEqual(t.pixel_changes(a,b,16)[0][:3], (0,0,256))

    def test_unchanged_and_transparent_rgb_are_not_changes(self):
        self.assertEqual(t.pixel_changes(bytes([0,0,0,0]*256), bytes([255,255,255,0]*256),16), [])

    def test_single_changed_cell_is_localized(self):
        a = bytes([0,0,0,255] * 32 * 32)
        b = bytearray(a)
        for y in range(16,32):
            for x in range(0,16):
                b[(y*32+x)*4:(y*32+x)*4+4] = bytes([255,255,255,255])
        self.assertEqual([x[:2] for x in t.pixel_changes(a,b,32)], [(0,1)])

    def test_negative_tile_coordinates_and_first_sight(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            a = png(16, bytes([0,0,0,255] * 256))
            b = png(16, bytes([255,255,255,255] * 256))
            with patch.multiple(t, TILE_CACHE=root/'cache', CHANGES_LOG=root/'changes.csv', BLOCK_CHANGES_LOG=root/'blocks.csv'), patch.object(t.urllib.request, 'urlopen', side_effect=[io.BytesIO(a), io.BytesIO(b)]):
                t.diff_tile('http://local/tile', 'flat2/-1_0/-1_-1.png', 1)
                self.assertFalse((root/'blocks.csv').exists())
                t.diff_tile('http://local/tile', 'flat2/-1_0/-1_-1.png', 2)
                import csv
                rows = list(csv.DictReader(io.StringIO((root/'blocks.csv').read_text())))
                self.assertEqual((rows[0]['x'], rows[0]['z']), ('-1','0'))
                self.assertEqual(len(rows), 1)

    def test_images_do_not_block_observation_submission(self):
        gate = threading.Event()
        with patch.object(t, 'diff_tile', side_effect=lambda *args: gate.wait(2)), patch.object(t, 'SAVE_IMAGES', False), patch.object(t, '_diff_geometry_ok', True):
            worker = t.ImageWorker()
            started = time.monotonic()
            for i in range(10):
                worker.submit('http://local/tile', 'flat2/0_0/0_0.png', i)
            self.assertLess(time.monotonic() - started, .2)
            worker.stop.set()
            gate.set()
            worker.thread.join(3)
            self.assertFalse(worker.thread.is_alive())

    def test_redacted_position_is_not_a_position_fix(self):
        with tempfile.TemporaryDirectory() as d, patch.object(t, 'POSITIONS_LOG', Path(d)/'positions.csv'):
            t.record_feed_details({'players':[{'account':'Alpha','world':'-some-other-bogus-world-','x':0,'y':64,'z':0}]}, set())
            self.assertFalse(t.POSITIONS_LOG.exists())

    def test_archived_and_diffed_images_share_exactly_one_response(self):
        body=png(16,bytes([0,0,0,255]*256))
        with patch.object(t,'SAVE_IMAGES',True), patch.object(t,'_diff_geometry_ok',True), patch.object(t.urllib.request,'urlopen',return_value=io.BytesIO(body)) as fetch, patch.object(t,'save_chunk_image') as save, patch.object(t,'diff_tile') as diff:
            worker=t.ImageWorker()
            worker.submit('http://local/tile','flat2/0_0/0_0.png',1)
            worker.jobs.join()
            worker.stop.set()
            worker.thread.join(3)
            self.assertEqual(fetch.call_count,1)
            self.assertEqual(save.call_args.kwargs['data'],body)
            self.assertEqual(diff.call_args.kwargs['data'],body)

    def test_image_archive_index_identifies_the_exact_causal_response(self):
        import csv
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            body=png(16,bytes([0,0,0,255]*256))
            with patch.multiple(t,CHUNKS_DIR=root/'chunks',IMAGES_LOG=root/'images.csv'),patch.object(t,'now',return_value='2026-10-15T12:00:02Z'):
                t.save_chunk_image('http://local/tile','flat2/0_0/0_0.png',1,data=body)
            rows=list(csv.DictReader(io.StringIO((root/'images.csv').read_text())))
            self.assertEqual(rows[0]['time'],'2026-10-15T12:00:02Z')
            self.assertEqual(rows[0]['sha256'],hashlib.sha256(body).hexdigest())
            self.assertEqual((root/'chunks'/rows[0]['file']).read_bytes(),body)

    def test_feed_identity_edges_are_deduplicated(self):
        with tempfile.TemporaryDirectory() as d, patch.object(t, 'FEED_EVENTS_LOG', Path(d)/'feed.csv'):
            seen = set()
            data = {'updates':[{'type':'playerjoin','account':'Alpha','timestamp':1792042212714}]}
            t.record_feed_details(data, seen)
            t.record_feed_details(data, seen)
            self.assertEqual(len(t.FEED_EVENTS_LOG.read_text().splitlines()), 2)

    def test_wrong_projection_does_not_claim_block_coordinates(self):
        cfg = {'worlds':[{'name':t.WORLD_NAME,'maps':[{'prefix':t.DIFF_MAP,'worldtomap':[16,0,0,0,0,-16]}]}]}
        self.assertTrue(t.valid_diff_geometry(cfg))
        cfg['worlds'][0]['maps'][0]['worldtomap'][4] = 14
        self.assertFalse(t.valid_diff_geometry(cfg))


if __name__ == '__main__':
    unittest.main()
