import json
import hashlib
from pathlib import Path
import tempfile
import unittest
from audit_productive_gameplay import audit,inside,verify_image_archives


class ProductiveAuditTests(unittest.TestCase):
    def test_image_body_agreement_keeps_later_archive_publication_time(self):
        with tempfile.TemporaryDirectory() as directory:
            run=Path(directory);(run/'data/chunks').mkdir(parents=True)
            body=b'\x89PNG\r\n\x1a\nfixture';(run/'data/chunks/tile.png').write_bytes(body)
            image=dict(time='2026-10-15T22:00:01Z',tile_ts='123',tile='http://local/tile',sha256=hashlib.sha256(body).hexdigest(),file='tile.png',bytes=str(len(body)))
            metadata={**image,'time':'2026-10-15T22:00:00Z','http_content_length':str(len(body))}
            result=verify_image_archives(run,[image],[metadata])
            self.assertEqual(result['uniqueBodyMetadataMatches'],1)
            self.assertEqual(result['maximumArchivePublicationDelaySeconds'],1)
            self.assertEqual(image['time'],'2026-10-15T22:00:01Z')
            for changed in ({**metadata,'sha256':'wrong'},{**metadata,'http_content_length':'1'},{**metadata,'time':'2026-10-15T22:00:02Z'}):
                with self.assertRaises(ValueError):verify_image_archives(run,[image],[changed])
            with self.assertRaisesRegex(ValueError,'ambiguous'):verify_image_archives(run,[image,image],[metadata,metadata])
            (run/'data/chunks/tile.png').write_bytes(body+b'corrupt')
            with self.assertRaisesRegex(ValueError,'image differs'):verify_image_archives(run,[image],[metadata])

    def test_reserved_role_rejected_before_any_harness_read(self):
        with tempfile.TemporaryDirectory() as directory:
            run=Path(directory)
            for role in ('test','stress','validation','unspecified'):
                (run/'manifest.json').write_text(json.dumps(dict(splitRole=role)),encoding='utf8')
                with self.assertRaisesRegex(ValueError,'TRAIN only'):audit(run,dict(role='train'))
                self.assertFalse((run/'harness').exists())

    def test_public_image_paths_cannot_escape_capture(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)/'chunks';root.mkdir()
            self.assertEqual(inside(root,'tile.png'),root/'tile.png')
            for relative in ('../outside.png',str(root.parent/'absolute.png')):
                with self.assertRaisesRegex(ValueError,'escapes'):inside(root,relative)


if __name__=='__main__':unittest.main()
