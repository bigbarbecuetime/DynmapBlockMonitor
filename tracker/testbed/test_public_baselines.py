import builtins
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zlib
import numpy as np
from seed_public_baselines import tile_names,encoded_pixels,cache_response,seed
from test_collection import png,t


class PublicBaselineTests(unittest.TestCase):
    def test_world_zero_and_negative_quadrants_map_to_correct_public_tiles(self):
        self.assertEqual(list(tile_names(0,0,0)),['flat2/0_-1/0_-1.png'])
        self.assertEqual(list(tile_names(-1,-1,0)),['flat2/-1_0/-1_0.png'])
        self.assertEqual(len(list(tile_names(712,1448,192))),49*49)

    def test_fast_cache_pixels_and_cell_means_exactly_match_collector_decoder(self):
        rng=np.random.default_rng(23);rgba=rng.integers(0,256,(128*128*4,),dtype=np.uint8).tobytes()
        body=png(128,rgba);cells,pixels=encoded_pixels(body)
        n,expected=t._png_cells(body)
        self.assertEqual(n,8);self.assertEqual(cells,bytes(v for c in expected for v in c))
        self.assertEqual(pixels,t._png_cells(body,full_pixels=True)[1])
        with tempfile.TemporaryDirectory() as directory:
            cache=Path(directory);r=cache_response('flat2/0_-1/0_-1.png',body,{'last-modified':'Thu, 15 Oct 2026 00:00:00 GMT','etag':'"abc"'},cache,'2026-10-15T00:01:00Z')
            self.assertEqual(r['etag'],'"abc"');self.assertEqual(r['pngSha256'],hashlib.sha256(body).hexdigest())
            p=cache/r['cache'];self.assertEqual(p.read_bytes(),cells)
            self.assertEqual(zlib.decompress(p.with_suffix('.rgba.z').read_bytes()),pixels)
            self.assertEqual(p.with_suffix('.source.png').read_bytes(),body)
        with self.assertRaisesRegex(ValueError,'stored-tile'):
            cache_response('tile',body,{},Path('unused'),'now')

    def test_bootstrap_uses_public_configuration_and_one_body_get_without_truth(self):
        cfg=dict(worlds=[dict(name='world',center=dict(x=0,z=0),maps=[dict(prefix='flat2',worldtomap=[16,0,0,0,0,-16])])])
        body=png(128,bytes([1,2,3,255]*128*128));calls=[]
        def get(request,**kwargs):
            url=request.full_url if hasattr(request,'full_url') else request;calls.append(url)
            response=io.BytesIO(json.dumps(cfg).encode() if url.endswith('/configuration') else body)
            response.headers={'Last-Modified':'Thu, 15 Oct 2026 00:00:00 GMT','ETag':'"abc"'}
            return response
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);original=Path.open;opener=builtins.open
            def guard(path,*args,**kwargs):
                self.assertNotIn('harness',Path(path).parts);self.assertFalse(str(path).endswith('.npz'))
                return original(path,*args,**kwargs)
            with patch('seed_public_baselines.urllib.request.urlopen',side_effect=get),patch.object(Path,'open',guard):
                summary=seed(root/'cache',root/'index.json',0)
            self.assertEqual(summary['stored'],1)
            self.assertEqual(calls,['http://127.0.0.1:8124/up/configuration','http://127.0.0.1:8124/tiles/world/flat2/0_-1/0_-1.png'])


if __name__=='__main__':unittest.main()
