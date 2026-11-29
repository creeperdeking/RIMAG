import unittest

import numpy as np

from common_lib.weight_window_bounds import (
    clamp_weight_window_span,
    extend_weight_window_frontier,
    followable_decades,
    walkable_spatial_mask,
)


def _pair(lowers):
    lo = np.asarray(lowers, dtype=float)
    if lo.ndim == 1:
        lo = lo[:, None]
    up = np.where(lo > 0.0, lo * 3.0, 0.0)
    return lo, up


class WeightWindowBoundsTest(unittest.TestCase):
    def test_budget_leaves_two_splits_for_the_frontier(self):
        self.assertEqual(followable_decades(100, 10, 2), 8)
        self.assertEqual(followable_decades(), 23)

    def test_one_step_spends_the_decade_budget_and_unifies_groups(self):
        # One mesh step can host the whole budget, so the far cell sits on
        # the last decade. Both energy groups take that cell's window.
        lo, up = _pair([[0.5, 1e-4], [1e-30, 1e-28]])
        out_lo, out_up, moved = clamp_weight_window_span(lo, up)
        floor = 0.5 / 10**23
        self.assertEqual(moved, 3)
        self.assertAlmostEqual(out_lo[0, 0], 0.5)
        self.assertAlmostEqual(out_lo[0, 1], 0.5)
        self.assertAlmostEqual(out_lo[1, 0] / floor, 1.0, places=6)
        self.assertAlmostEqual(out_lo[1, 1] / floor, 1.0, places=6)
        self.assertAlmostEqual(out_up[1, 0] / out_lo[1, 0], 3.0)

    def test_clamp_is_idempotent(self):
        lo, up = _pair([0.5, 1e-16, 1e-30])
        once_lo, once_up, raised = clamp_weight_window_span(lo, up)
        twice_lo, twice_up, again = clamp_weight_window_span(once_lo, once_up)
        self.assertGreater(raised, 0)
        self.assertEqual(again, 0)
        self.assertTrue(np.allclose(twice_lo, once_lo))
        self.assertTrue(np.allclose(twice_up, once_up))

    def test_shallow_map_is_left_alone(self):
        lo, up = _pair([0.5, 1e-4, 1e-6])
        out_lo, out_up, raised = clamp_weight_window_span(lo, up)
        self.assertEqual(raised, 0)
        self.assertTrue(np.allclose(out_lo, lo))
        self.assertTrue(np.allclose(out_up, up))

    def test_lip_advances_one_mesh_step_and_does_not_wrap(self):
        lo, up = _pair([0.5, 0.0, 0.0, 0.0])
        out_lo, _, added = extend_weight_window_frontier(lo, up)
        self.assertEqual(added, 1)
        self.assertAlmostEqual(out_lo[1, 0], 0.05)
        self.assertEqual(out_lo[2, 0], 0.0)
        self.assertEqual(out_lo[3, 0], 0.0)

    def test_lip_grows_from_the_deep_edge_not_from_the_fuel(self):
        lo, up = _pair([0.0, 0.5, 0.05, 0.005, 0.0])
        out_lo, out_up, added = extend_weight_window_frontier(lo, up)
        self.assertEqual(added, 1)
        self.assertEqual(out_lo[0, 0], 0.0)
        self.assertAlmostEqual(out_lo[4, 0], 0.0005)
        self.assertAlmostEqual(out_up[4, 0] / out_lo[4, 0], 3.0)

    def test_lip_does_not_fill_a_hole_back_toward_the_source(self):
        lo, up = _pair([0.5, 0.0, 1e-8])
        out_lo, _, added = extend_weight_window_frontier(lo, up)
        self.assertEqual(added, 0)
        self.assertEqual(out_lo[1, 0], 0.0)

    def test_lip_is_face_neighbors_only(self):
        lo = np.zeros((3, 3, 1))
        up = np.zeros((3, 3, 1))
        lo[1, 1, 0] = 0.5
        up[1, 1, 0] = 1.5
        out_lo, _, added = extend_weight_window_frontier(lo, up)
        self.assertEqual(added, 4)
        self.assertAlmostEqual(out_lo[1, 0, 0], 0.05)
        self.assertAlmostEqual(out_lo[0, 1, 0], 0.05)
        self.assertAlmostEqual(out_lo[1, 2, 0], 0.05)
        self.assertAlmostEqual(out_lo[2, 1, 0], 0.05)
        self.assertEqual(out_lo[0, 0, 0], 0.0)
        self.assertEqual(out_lo[2, 2, 0], 0.0)

    def test_saving_a_shallow_lip_would_walk_another_cell(self):
        # A lip beside a high window sits above the clamp floor, so a later
        # clamp keeps it and the next transport call treats it as scored.
        lo, up = _pair([0.5, 0.0, 0.0])
        lip_lo, lip_up, added = extend_weight_window_frontier(lo, up)
        self.assertEqual(added, 1)
        kept_lo, kept_up, raised = clamp_weight_window_span(lip_lo, lip_up)
        self.assertEqual(raised, 0)
        self.assertAlmostEqual(kept_lo[1, 0], 0.05)
        again_lo, _, added_again = extend_weight_window_frontier(kept_lo, kept_up)
        self.assertEqual(added_again, 1)
        self.assertAlmostEqual(again_lo[2, 0], 0.005)

    def test_saving_a_deep_lip_would_count_it_as_scored(self):
        # The lip is one cell past the floor. Spreading keeps it scored, so
        # the next transport call walks another cell without a new tally.
        lo, up = _pair([0.5, 0.5 / 10**23, 0.0])
        lip_lo, lip_up, added = extend_weight_window_frontier(lo, up)
        self.assertEqual(added, 1)
        self.assertAlmostEqual(lip_lo[2, 0] / (0.5 / 10**24), 1.0, places=6)
        kept_lo, _, moved = clamp_weight_window_span(lip_lo, lip_up)
        self.assertGreater(moved, 0)
        self.assertAlmostEqual(kept_lo[1, 0] / (0.5 / 10**11.5), 1.0, places=6)
        self.assertAlmostEqual(kept_lo[2, 0] / (0.5 / 10**23), 1.0, places=6)

    def test_flat_tail_keeps_a_drop_at_every_cell(self):
        # The budget falls in the first 23 cells, then a flat tail. That is
        # the shield map that scored zero: positive windows the history
        # cannot walk. The spread puts the same decades across the chain.
        n = 30
        raw = np.zeros(n)
        for i in range(n):
            raw[i] = 0.5 / 10 ** min(i, 23)
        lo, up = _pair(raw)
        before = walkable_spatial_mask(lo)
        # The mask is spatial: the energy axis is reduced.
        self.assertEqual(before.shape, (n,))
        self.assertTrue(bool(before[0]))
        self.assertTrue(bool(before[23]))
        self.assertFalse(bool(before[24]))
        self.assertFalse(bool(before[-1]))
        out_lo, out_up, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        self.assertAlmostEqual(out_lo[0, 0], 0.5)
        self.assertAlmostEqual(out_lo[-1, 0] / (0.5 / 10**23), 1.0, places=6)
        for i in range(n - 1):
            self.assertGreater(out_lo[i, 0], out_lo[i + 1, 0])
        self.assertTrue(np.all(walkable_spatial_mask(out_lo)))
        self.assertTrue(np.allclose(out_up / out_lo, 3.0))
        again_lo, again_up, again = clamp_weight_window_span(out_lo, out_up)
        self.assertEqual(again, 0)
        self.assertTrue(np.allclose(again_lo, out_lo))
        self.assertTrue(np.allclose(again_up, out_up))

    def test_quiet_group_is_lifted_when_the_slope_already_fits(self):
        lo, up = _pair([[0.5, 1e-6], [1e-2, 1e-2]])
        out_lo, _, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        self.assertAlmostEqual(out_lo[0, 0], 0.5)
        self.assertAlmostEqual(out_lo[0, 1], 0.5)
        self.assertAlmostEqual(out_lo[1, 0], 1e-2)
        self.assertAlmostEqual(out_lo[1, 1], 1e-2)
        _, _, again = clamp_weight_window_span(out_lo, out_lo * 3.0)
        self.assertEqual(again, 0)

    def test_chain_longer_than_the_budget_keeps_a_floor(self):
        # 115 hops of a factor-of-two drop spend the 230-count budget. Cells
        # past that share the last window and a history cannot enter them.
        n = 120
        lo, up = _pair([0.5 if i == 0 else 1e-30 for i in range(n)])
        out_lo, out_up, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        floor = 0.5 / 10**23
        self.assertAlmostEqual(out_lo[0, 0], 0.5)
        self.assertAlmostEqual(out_lo[115, 0] / floor, 1.0, places=6)
        self.assertAlmostEqual(out_lo[-1, 0] / floor, 1.0, places=6)
        for i in range(115):
            self.assertGreater(out_lo[i, 0], out_lo[i + 1, 0])
        for i in range(115, n - 1):
            self.assertAlmostEqual(out_lo[i, 0], out_lo[i + 1, 0])
        walkable = walkable_spatial_mask(out_lo)
        self.assertTrue(bool(walkable[0]))
        self.assertTrue(bool(walkable[115]))
        self.assertFalse(bool(walkable[116]))
        self.assertFalse(bool(walkable[-1]))
        self.assertTrue(np.allclose(out_up / out_lo, 3.0))
        again_lo, again_up, again = clamp_weight_window_span(out_lo, out_up)
        self.assertEqual(again, 0)
        self.assertTrue(np.allclose(again_lo, out_lo))
        self.assertTrue(np.allclose(again_up, out_up))


if __name__ == "__main__":
    unittest.main()
