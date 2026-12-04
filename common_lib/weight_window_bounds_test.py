import unittest

import numpy as np

from common_lib.weight_window_bounds import (
    clamp_weight_window_span,
    extend_weight_window_frontier,
    followable_decades,
    keep_scored_frontier,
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

    def test_one_step_is_one_split_and_unifies_groups(self):
        # A cliff is raised to one split. It does not receive the whole
        # decade budget, and both energy groups take that cell's window.
        lo, up = _pair([[0.5, 1e-4], [1e-30, 1e-28]])
        out_lo, out_up, moved = clamp_weight_window_span(lo, up)
        self.assertEqual(moved, 3)
        self.assertAlmostEqual(out_lo[0, 0], 0.5)
        self.assertAlmostEqual(out_lo[0, 1], 0.5)
        self.assertAlmostEqual(out_lo[1, 0], 0.05)
        self.assertAlmostEqual(out_lo[1, 1], 0.05)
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
        lo, up = _pair([0.5, 0.05, 0.01])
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

    def test_scored_lip_is_kept_and_a_farther_visit_is_dropped(self):
        previous, previous_up = _pair([0.5, 0.0, 0.0, 0.0])
        generated, generated_up = _pair([0.4, 0.04, 0.004, 0.0])
        kept_lo, kept_up, kept_lip, dropped = keep_scored_frontier(
            previous, previous_up, generated, generated_up
        )
        self.assertEqual(kept_lip, 1)
        self.assertEqual(dropped, 1)
        self.assertGreater(kept_lo[0, 0], 0.0)
        self.assertGreater(kept_lo[1, 0], 0.0)
        self.assertLessEqual(kept_lo[2, 0], 0.0)
        self.assertLessEqual(kept_up[2, 0], 0.0)
        self.assertLessEqual(kept_lo[3, 0], 0.0)

    def test_a_missed_cell_is_not_filled_from_the_previous_map(self):
        previous, previous_up = _pair([0.5, 0.05, 0.0])
        generated, generated_up = _pair([0.4, 0.0, 0.0])
        kept_lo, _, kept_lip, dropped = keep_scored_frontier(
            previous, previous_up, generated, generated_up
        )
        self.assertEqual(kept_lip, 0)
        self.assertEqual(dropped, 0)
        self.assertGreater(kept_lo[0, 0], 0.0)
        self.assertLessEqual(kept_lo[1, 0], 0.0)

    def test_a_scored_hole_back_toward_the_source_stays_empty(self):
        previous, previous_up = _pair([0.5, 0.0, 1e-8])
        generated, generated_up = _pair([0.5, 0.05, 1e-8])
        kept_lo, _, kept_lip, dropped = keep_scored_frontier(
            previous, previous_up, generated, generated_up
        )
        self.assertEqual(kept_lip, 0)
        self.assertEqual(dropped, 1)
        self.assertLessEqual(kept_lo[1, 0], 0.0)
        self.assertGreater(kept_lo[2, 0], 0.0)

    def test_frontier_filter_rejects_a_different_mesh(self):
        previous, previous_up = _pair([0.5, 0.0])
        generated, generated_up = _pair([0.5, 0.05, 0.0])
        with self.assertRaisesRegex(ValueError, "differ in shape"):
            keep_scored_frontier(previous, previous_up, generated, generated_up)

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
        # The saved cliff is raised to one split per cell, peak included.
        self.assertAlmostEqual(kept_lo[0, 0], 0.5)
        self.assertAlmostEqual(kept_lo[1, 0], 0.05)
        self.assertAlmostEqual(kept_lo[2, 0], 0.005)

    def test_one_cell_peak_spread_over_the_mesh_returns_to_the_plateau(self):
        # Walkable by the split counter, and fatal for the secondary bank:
        # the only high window is one cell, and the rest of the core is decades
        # below a birth weight of 1.
        n = 30
        raw = np.zeros(n)
        for i in range(n):
            raw[i] = 0.5 / 10 ** min(i, 23)
        lo, up = _pair(raw)
        before = walkable_spatial_mask(lo)
        self.assertEqual(before.shape, (n,))
        self.assertTrue(bool(before[0]))
        self.assertTrue(bool(before[23]))
        self.assertFalse(bool(before[24]))
        out_lo, out_up, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        self.assertTrue(np.allclose(out_lo, 0.5))
        self.assertTrue(np.all(walkable_spatial_mask(out_lo)))
        self.assertTrue(np.allclose(out_up / out_lo, 3.0))
        again_lo, again_up, again = clamp_weight_window_span(out_lo, out_up)
        self.assertEqual(again, 0)
        self.assertTrue(np.allclose(again_lo, out_lo))
        self.assertTrue(np.allclose(again_up, out_up))

    def test_fuel_plateau_keeps_its_window_and_a_cliff_is_one_split(self):
        lo, up = _pair([0.5] * 10 + [1e-8])
        out_lo, _, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        self.assertTrue(np.allclose(out_lo[:10, 0], 0.5))
        self.assertAlmostEqual(out_lo[10, 0], 0.05)

    def test_quiet_group_is_lifted_when_the_slope_already_fits(self):
        lo, up = _pair([[0.5, 1e-6], [1e-2, 1e-2]])
        out_lo, _, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        self.assertAlmostEqual(out_lo[0, 0], 0.5)
        self.assertAlmostEqual(out_lo[0, 1], 0.5)
        self.assertAlmostEqual(out_lo[1, 0], 0.05)
        self.assertAlmostEqual(out_lo[1, 1], 0.05)
        _, _, again = clamp_weight_window_span(out_lo, out_lo * 3.0)
        self.assertEqual(again, 0)

    def test_chain_longer_than_the_budget_keeps_a_floor(self):
        # A one-cell peak with the decade ceiling at the far end is the slope
        # that overflows the secondary bank. It goes back to the peak.
        n = 120
        lo, up = _pair([0.5 if i == 0 else 0.5 / 10**23 for i in range(n)])
        out_lo, out_up, moved = clamp_weight_window_span(lo, up)
        self.assertGreater(moved, 0)
        self.assertTrue(np.allclose(out_lo, 0.5))
        self.assertTrue(np.all(walkable_spatial_mask(out_lo)))
        self.assertTrue(np.allclose(out_up / out_lo, 3.0))
        again_lo, again_up, again = clamp_weight_window_span(out_lo, out_up)
        self.assertEqual(again, 0)
        self.assertTrue(np.allclose(again_lo, out_lo))
        self.assertTrue(np.allclose(again_up, out_up))


if __name__ == "__main__":
    unittest.main()
