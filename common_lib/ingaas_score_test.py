"""Mesh-cell compensation for the InGaAs dose. No OpenMC."""

import unittest

from common_lib.ingaas_score import (
    correction_from_counts,
    correction_from_meta,
    format_score_scale_line,
)


class IngaasScoreTest(unittest.TestCase):
    def test_missed_cells_raise_the_dose_by_voxels_over_reached(self):
        correction = correction_from_counts(633, 728)
        self.assertEqual(correction.status, "applied")
        self.assertAlmostEqual(correction.factor, 728 / 633)
        self.assertEqual(
            format_score_scale_line(correction),
            f"InGaAs score scale: {728 / 633:.6g} (633/728 mesh cells)",
        )

    def test_full_coverage_leaves_the_score(self):
        correction = correction_from_counts(728, 728)
        self.assertEqual(correction.status, "complete")
        self.assertEqual(correction.factor, 1.0)
        self.assertIsNone(format_score_scale_line(correction))

    def test_nothing_reached_is_not_an_infinite_scale(self):
        correction = correction_from_counts(0, 728)
        self.assertEqual(correction.status, "empty")
        self.assertEqual(correction.factor, 1.0)
        self.assertIsNone(format_score_scale_line(correction))

    def test_meta_counts_win_over_the_fraction(self):
        correction = correction_from_meta(
            {
                "ingaas_reached": 633,
                "ingaas_voxels": 728,
                "ingaas_reach_fraction": 0.5,
            }
        )
        self.assertAlmostEqual(correction.factor, 728 / 633)

    def test_fraction_is_the_fallback(self):
        correction = correction_from_meta({"ingaas_reach_fraction": 0.8})
        self.assertEqual(correction.status, "applied")
        self.assertAlmostEqual(correction.factor, 1.25)
        self.assertEqual(format_score_scale_line(correction), "InGaAs score scale: 1.25")

    def test_missing_meta_does_not_scale(self):
        correction = correction_from_meta(None)
        self.assertEqual(correction.status, "unknown")
        self.assertEqual(correction.factor, 1.0)


if __name__ == "__main__":
    unittest.main()
