import unittest
from quiet_images import compare


class QuietImageTests(unittest.TestCase):
    def test_equal_blank_or_failed_responses_cannot_prove_unchanged_terrain(self):
        before=[dict(tile=[i,0],sha256='same',lastModified='rendered' if i<2 else '') for i in range(3)]
        after=[dict(row) for row in before];after[1]['sha256']='changed'
        after.append(dict(tile=[3,0],error='timeout'))
        result=compare(before,after)
        self.assertEqual((result['existingComparable'],result['unchanged'],result['changed'],result['missingOrFailed']),(2,1,1,2))


if __name__=='__main__':unittest.main()
