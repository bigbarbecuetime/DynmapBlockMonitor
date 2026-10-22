import itertools
import random
import unittest
from trajectory_metrics import identity_metrics


class TrajectoryMetricTests(unittest.TestCase):
    def test_perfect_geometry_allows_global_id_permutation_not_name_correctness(self):
        truth = [('Alice', f, 0, 0) for f in range(4)]+[('Bob', f, 100, 0) for f in range(4)]
        pred = [('Bob', f, 0, 0) for f in range(4)]+[('Alice', f, 100, 0) for f in range(4)]
        r = identity_metrics(truth, pred, 8)
        self.assertEqual((r['idtp'], r['idfp'], r['idfn'], r['idf1']), (8, 0, 0, 1))

    def test_fragmentation_cannot_match_one_true_track_to_both_halves(self):
        truth = [('a', f, 0, 0) for f in range(10)]
        pred = [('x' if f < 5 else 'y', f, 0, 0) for f in range(10)]
        r = identity_metrics(truth, pred, 8)
        self.assertEqual((r['idtp'], r['idfp'], r['idfn'], r['idf1']), (5, 5, 5, .5))

    def test_crowd_exchange_penalized_without_separation_exclusion(self):
        truth = [('a', f, 0, 0) for f in range(4)]+[('b', f, 2, 0) for f in range(4)]
        pred = [('x', f, 0 if f < 2 else 2, 0) for f in range(4)]
        pred += [('y', f, 2 if f < 2 else 0, 0) for f in range(4)]
        self.assertEqual(identity_metrics(truth, pred, 1)['idf1'], .5)
        # At an unresolved spatial gate, the metric cannot prove provenance.
        self.assertEqual(identity_metrics(truth, pred, 8)['idf1'], 1)

    def test_missing_false_and_duplicate_observations(self):
        self.assertEqual(identity_metrics([], [('x', 0, 0, 0)], 8)['idfp'], 1)
        self.assertEqual(identity_metrics([('a', 0, 0, 0)], [], 8)['idfn'], 1)
        self.assertEqual(identity_metrics([], [], 8)['idf1'], 0)
        with self.assertRaisesRegex(ValueError, 'Duplicate'):
            identity_metrics([], [('x', 0, 0, 0), ('x', 0, 1, 0)], 8)
        with self.assertRaises(ValueError):identity_metrics([], [], 0)

    def test_random_small_global_matches_equal_exhaustive_assignments(self):
        rng = random.Random(42)
        for _ in range(50):
            truth = [(i, f, rng.randrange(3)*10, 0) for i in range(3) for f in range(4) if rng.random() > .2]
            pred = [(i, f, rng.randrange(3)*10, 0) for i in range(3) for f in range(4) if rng.random() > .2]
            weights = [[sum(t[1] == p[1] and abs(t[2]-p[2]) <= 8 for t in truth if t[0] == i for p in pred if p[0] == j) for j in range(3)] for i in range(3)]
            best = max(sum(weights[i][j] if j < 3 else 0 for i,j in enumerate(cols)) for cols in itertools.permutations(range(6), 3))
            self.assertEqual(identity_metrics(truth, pred, 8)['idtp'], best)


if __name__ == '__main__':unittest.main()
