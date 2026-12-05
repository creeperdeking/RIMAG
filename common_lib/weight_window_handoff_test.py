import os
import tempfile
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

import h5py
import numpy as np
import openmc

from common_lib.simlib import (
    _publish_generated_weight_windows,
    load_weight_windows_list,
    magic_realization_count,
    run_weight_window_pass,
)
from common_lib.ww_verification import refine_scores_support_verification


class WeightWindowHandoffTest(unittest.TestCase):
    def setUp(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.saved = work / "weight_windows.h5"
        raw_dir = work / "pass"
        raw_dir.mkdir()
        self.raw = raw_dir / self.saved.name
        # OpenMC initializes a void model for the HDF5 export. The index is
        # required even though no cross sections are read for this model.
        index = work / "cross_sections.xml"
        (work / "unused.h5").touch()
        index.write_text(
            '<cross_sections><library materials="H1" path="unused.h5" '
            'type="neutron"/></cross_sections>',
            encoding="utf-8",
        )
        self.enterContext(patch.dict(os.environ, {"OPENMC_CROSS_SECTIONS": str(index)}))
        openmc.reset_auto_ids()
        self.mesh = openmc.RegularMesh()
        self.mesh.dimension = (3, 1, 1)
        self.mesh.lower_left = (0.0, 0.0, 0.0)
        self.mesh.upper_right = (3.0, 1.0, 1.0)

    def export(self, path, *maps):
        windows = openmc.WeightWindowsList(
            openmc.WeightWindows(
                id=map_id,
                mesh=self.mesh,
                energy_bounds=[1e-5, 2e7],
                lower_ww_bounds=bounds,
                upper_bound_ratio=5.0,
            )
            for map_id, bounds in maps
        )
        windows.export_to_hdf5(path, args=["-s", "1"], output=False)

    def test_magic_commit_lands_on_the_last_active_batch(self):
        self.assertEqual(magic_realization_count(26, 10), 16)
        self.assertEqual(magic_realization_count(20, 0), 20)
        self.assertEqual(magic_realization_count(10, 10), 1)

    def test_early_verification_requires_a_precise_dose_on_each_sheet(self):
        good = {"flux": 1e-10, "niel_mean": 1e-15, "relative_error": 0.2}
        no_dose = {**good, "niel_mean": 0.0, "relative_error": None}
        uncertain = {**good, "relative_error": 0.9}
        self.assertTrue(refine_scores_support_verification([good, good]))
        self.assertFalse(refine_scores_support_verification([good, no_dose]))
        self.assertFalse(refine_scores_support_verification([good, uncertain]))
        self.assertFalse(refine_scores_support_verification([]))

    def test_map_10_replaces_map_9_without_saving_its_temporary_frontier(self):
        self.export(self.saved, (9, [0.5, 0.05, -1.0]))
        before = self.saved.read_bytes()
        settings = openmc.Settings()
        settings.weight_windows = load_weight_windows_list(self.saved)

        def run(*_args, cwd, tallies):
            self.assertEqual(self.saved.read_bytes(), before)
            raw = cwd / self.saved.name
            self.export(raw, (9, [0.5, 0.05, 0.005]), (10, [0.5, 0.08, -1.0]))
            with h5py.File(raw, "r") as file:
                self.assertEqual(list(file["weight_windows"]), ["weight_windows_10", "weight_windows_9"])

        with chdir(self.saved.parent), patch("common_lib.simlib.run_keff_sim", side_effect=run):
            self.assertEqual(run_weight_window_pass(None, settings, {}), (10, []))
        published, = load_weight_windows_list(self.saved)
        self.assertEqual(published.id, 10)
        np.testing.assert_array_equal(published.lower_ww_bounds.ravel(), [0.5, 0.08, -1.0])

    def test_refine_publishes_scores_beyond_the_temporary_frontier(self):
        self.export(self.saved, (9, [0.5, -1.0, -1.0]))
        settings = openmc.Settings()
        settings.weight_windows = load_weight_windows_list(self.saved)
        settings._rimag_ww_kind = "refine"

        def run(*_args, cwd, tallies):
            self.export(
                cwd / self.saved.name, (9, [0.5, 0.05, -1.0]), (10, [0.4, 0.04, 0.004])
            )

        with chdir(self.saved.parent), patch("common_lib.simlib.run_keff_sim", side_effect=run):
            self.assertEqual(run_weight_window_pass(None, settings, {}), (10, []))
        published, = load_weight_windows_list(self.saved)
        self.assertEqual(published.id, 10)
        np.testing.assert_array_equal(published.lower_ww_bounds.ravel(), [0.4, 0.04, 0.004])

    def test_legacy_multi_map_file_uses_export_order(self):
        self.export(self.raw, (9, [0.5, 0.05, -1.0]), (8, [0.5, 0.06, -1.0]), (10, [0.5, 0.08, -1.0]))
        self.assertEqual([ww.id for ww in load_weight_windows_list(self.raw)], [9, 8, 10])

    def test_failed_export_preserves_the_saved_map(self):
        self.export(self.saved, (8, [0.5, 0.05, -1.0]))
        before = self.saved.read_bytes()
        cases = (
            ("did not export", ()),
            ("found 0", ((9, [0.5, 0.05, -1.0]),)),
            ("found 2", ((10, [0.5, 0.05, -1.0]), (11, [0.5, 0.06, -1.0]))),
            ("no usable bounds", ((10, [-1.0, -1.0, -1.0]),)),
        )
        for error, maps in cases:
            with self.subTest(error=error):
                if maps:
                    self.export(self.raw, *maps)
                with self.assertRaisesRegex(RuntimeError, error):
                    _publish_generated_weight_windows(self.raw, {9}, self.saved)
                self.assertEqual(self.saved.read_bytes(), before)
