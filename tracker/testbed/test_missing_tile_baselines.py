"""Missing stored tiles are observations of unavailable imagery, not terrain edits."""
import csv
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from test_collection import png, t


class MissingTileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.scope = patch.multiple(t, TILE_CACHE=self.root/'cache', CHANGES_LOG=self.root/'changes.csv',
            BLOCK_CHANGES_LOG=self.root/'blocks.csv', COLLECTION_LOG=self.root/'collection.csv',
            IMAGE_METADATA_LOG=self.root/'metadata.csv', CHUNKS_DIR=self.root/'chunks',
            IMAGES_LOG=self.root/'images.csv')
        self.scope.start()
        self.addCleanup(self.scope.stop)
        self.name = 'flat2/0_0/0_0.png'
        self.full = png(128, bytes([20, 40, 60, 255]) * 128 * 128)
        self.blank = png(128, bytes(128 * 128 * 4))

    def rows(self, file):
        path = self.root / file
        return list(csv.DictReader(io.StringIO(path.read_text()))) if path.exists() else []

    def response(self, body, etag='"42"', modified='stored-time'):
        response = io.BytesIO(body)
        response.headers = {'ETag': etag}
        if modified:
            response.headers['Last-Modified'] = modified
        return response

    def receive(self, body, stamp, etag='"42"', modified='stored-time', archive=False):
        response = self.response(body, etag, modified)
        with patch.object(t.urllib.request, 'urlopen', return_value=response) as fetch, \
             patch.object(t, 'now', return_value=stamp):
            if archive:
                with patch.object(t, 'SAVE_IMAGES', True), patch.object(t, '_diff_geometry_ok', True):
                    worker = t.ImageWorker()
                    worker.submit('http://local/tile', self.name, stamp)
                    worker.jobs.join()
                    worker.stop.set()
                    worker.thread.join(3)
                    self.assertFalse(worker.thread.is_alive())
            else:
                t.diff_tile('http://local/tile', self.name, stamp)
            self.assertEqual(fetch.call_count, 1)

    def cache(self):
        return {p.name: p.read_bytes() for p in (self.root/'cache').glob('*')}

    def test_missing_response_preserves_baseline_and_recovery_is_not_an_edit(self):
        self.receive(self.full, 'before')
        baseline = self.cache()
        self.receive(self.blank, 'missing', '"305419896"', '')
        self.assertEqual(self.cache(), baseline)
        self.receive(self.full, 'after')
        self.assertEqual(self.rows('blocks.csv'), [])
        self.assertEqual(len(self.rows('changes.csv')), 1)
        self.assertEqual(self.rows('collection.csv')[0]['reason'], 'missing-stored-tile')
        self.assertEqual(len(self.rows('metadata.csv')), 3)

    def test_recovery_localizes_real_edit_and_retains_interval_start(self):
        self.receive(self.full, 'before')
        self.receive(self.blank, 'missing', 'W/"305419896"', '')
        rgba = bytearray(bytes([20, 40, 60, 255]) * 128 * 128)
        for y in range(16):
            for x in range(16):
                i = (y * 128 + x) * 4
                rgba[i:i+4] = bytes([255, 255, 255, 255])
        self.receive(png(128, rgba), 'after')
        rows = self.rows('blocks.csv')
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['x'], rows[0]['z']), ('0', '-8'))
        self.assertEqual((rows[0]['baseline_time'], rows[0]['image_time']), ('before', 'after'))

    def test_first_missing_image_creates_no_baseline_or_surface_measurement(self):
        self.receive(self.blank, 'missing', '"305419896"', '')
        self.assertEqual(self.cache(), {})
        self.assertEqual(self.rows('changes.csv'), [])
        self.assertEqual(self.rows('blocks.csv'), [])
        self.assertEqual(len(self.rows('collection.csv')), 1)

    def test_archive_retains_ambiguous_deletion_body_and_headers(self):
        self.receive(self.full, 'before', archive=True)
        baseline = self.cache()
        self.receive(self.blank, 'missing', '"305419896"', '', archive=True)
        self.assertEqual(self.cache(), baseline)
        self.assertEqual(self.rows('blocks.csv'), [])
        self.assertEqual(len(self.rows('metadata.csv')), 2)
        archives = self.rows('images.csv')
        self.assertEqual(len(archives), 2)
        self.assertEqual((self.root/'chunks'/archives[-1]['file']).read_bytes(), self.blank)
        self.assertEqual(self.rows('collection.csv')[0]['reason'], 'missing-stored-tile')

    def test_transparency_or_sentinel_alone_does_not_discard_real_imagery(self):
        for body, etag, modified in [(self.blank, '"42"', ''),
                                    (self.full, '"305419896"', ''),
                                    (self.blank, '"305419896"', 'stored-time'),
                                    (png(16, bytes(16*16*4)), '"305419896"', '')]:
            with self.subTest(etag=etag, modified=modified, size=len(body)):
                count = len(self.rows('metadata.csv'))
                self.receive(body, str(count), etag, modified)
                self.assertTrue(self.cache())
                self.assertEqual(self.rows('collection.csv'), [])


if __name__ == '__main__':
    unittest.main()
