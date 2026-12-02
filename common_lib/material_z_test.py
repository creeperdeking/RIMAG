import math
import unittest

from common_lib.material_z import (
    fold_period,
    grids_match,
    ingaas_intervals,
    lab_z_in_period,
    lab_z_on_center_shell,
    material_layer_edges,
    material_z,
    round_half_away,
)


# The queued small-reactor stack, thicknesses in cm. Disk is appended to each zone.
_DISK = [("Void", 0.2), ("Disk", 0.8), ("Void", 0.2)]
_TPV = [
    ("TZM", 0.02),
    ("Void", 0.03),
    ("InGaAs", 0.02),
    ("Stainless Steel", 0.1),
    ("Light Water", 0.66),
    ("Stainless Steel", 0.1),
    ("InGaAs", 0.02),
    ("Void", 0.03),
    ("TZM", 0.02),
] + _DISK
_FUEL = [("Graphite", 0.4896), ("Uranium Dioxide", 0.0208), ("Graphite", 0.4896)] + _DISK
_PITCH = 2.2
_AXIS = ((0.0, -340.0),)


class MaterialZTest(unittest.TestCase):
    def test_round_half_away_matches_cpp_std_round(self):
        self.assertEqual(round_half_away(0.5), 1.0)
        self.assertEqual(round_half_away(-0.5), -1.0)
        self.assertEqual(round_half_away(1.5), 2.0)
        self.assertEqual(fold_period(_PITCH / 2.0, _PITCH), -_PITCH / 2.0)

    def test_pitch_zero_is_lab_z(self):
        self.assertEqual(material_z(10.0, -340.0, 0.4, 0.0, _PITCH, _AXIS), 0.4)
        self.assertEqual(
            lab_z_in_period(10.0, -340.0, 0.4, 0.0, _PITCH, _AXIS), 0.4
        )

    def test_cone_point_round_trips_and_the_next_shell_folds_back(self):
        pitch = 15.0
        s = -0.04
        x, y = 250.0, -340.0 + 80.0
        z = lab_z_on_center_shell(x, y, s, pitch, _AXIS)
        self.assertAlmostEqual(material_z(x, y, z, pitch, _PITCH, _AXIS), s, places=9)
        period = _PITCH / math.cos(math.radians(pitch))
        self.assertAlmostEqual(
            material_z(x, y, z + 3.0 * period, pitch, _PITCH, _AXIS), s, places=9
        )
        folded = lab_z_in_period(x, y, s, pitch, _PITCH, _AXIS)
        self.assertAlmostEqual(
            material_z(x, y, folded, pitch, _PITCH, _AXIS), s, places=9
        )
        self.assertLess(abs(folded), period / 2.0 + 1e-9)

    def test_ingaas_and_disc_at_the_same_xy_are_different_layers(self):
        pitch = 15.0
        x, y = 300.0, -340.0
        sheet = -1.04
        disc = 0.5
        self.assertNotAlmostEqual(sheet, disc, places=3)
        z_sheet = lab_z_on_center_shell(x, y, sheet, pitch, _AXIS)
        z_disc = lab_z_on_center_shell(x, y, disc, pitch, _AXIS)
        self.assertAlmostEqual(
            material_z(x, y, z_sheet, pitch, _PITCH, _AXIS), sheet, places=9
        )
        self.assertAlmostEqual(
            material_z(x, y, z_disc, pitch, _PITCH, _AXIS), disc, places=9
        )
        self.assertGreater(abs(z_sheet - z_disc), 0.2)

    def test_nearest_column_axis_is_used(self):
        axes = ((0.0, 0.0), (100.0, 0.0))
        # Closer to the second column. rho is 5, so a flat pitch stays put.
        self.assertAlmostEqual(
            material_z(105.0, 0.0, 0.2, 0.0, 2.2, axes), 0.2, places=9
        )
        z = lab_z_on_center_shell(105.0, 0.0, 0.2, 15.0, axes)
        self.assertAlmostEqual(
            material_z(105.0, 0.0, z, 15.0, 2.2, axes), 0.2, places=9
        )

    def test_ingaas_sheets_are_their_own_edges(self):
        stacks = [_TPV, _FUEL]
        edges = material_layer_edges(
            [[cm for _, cm in stack] for stack in stacks], _PITCH
        )
        self.assertAlmostEqual(edges[0], -_PITCH / 2.0)
        self.assertAlmostEqual(edges[-1], _PITCH / 2.0)
        intervals = ingaas_intervals(stacks, _PITCH)
        self.assertEqual(len(intervals), 2)
        for start, end in intervals:
            self.assertAlmostEqual(end - start, 0.02)
            inside = [z for z in edges if start + 1e-8 < z < end - 1e-8]
            self.assertEqual(inside, [])
            self.assertTrue(any(abs(z - start) <= 1e-8 for z in edges))
            self.assertTrue(any(abs(z - end) <= 1e-8 for z in edges))

    def test_grid_match_rejects_a_one_bin_map(self):
        edges = material_layer_edges(
            [[cm for _, cm in _TPV], [cm for _, cm in _FUEL]], _PITCH
        )
        self.assertFalse(grids_match([-1.1, 1.1], edges))
        self.assertTrue(grids_match(edges, list(edges)))
