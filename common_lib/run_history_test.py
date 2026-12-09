import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from common_lib.run_history import (
    TransportReplay,
    apply_transport_replay,
    archived_weight_window,
    remember_fast_ddd_scores,
    remember_transport,
)

HISTORY_ID = "6dce9567-f2e6-4dfc-ae71-fe53aa02f463"


class RunHistoryTest(unittest.TestCase):
    def setUp(self):
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {}, clear=False))
        os.environ.pop("RIMAG_HISTORY_ID", None)
        self._cwd = os.getcwd()
        os.chdir(self.work)

    def tearDown(self):
        os.chdir(self._cwd)

    def test_without_a_history_id_nothing_is_written(self):
        remember_transport(SimpleNamespace(particles=10, generations_per_batch=2, inactive=1, seed=3, max_history_splits=4, max_generation_tracks=5))
        remember_fast_ddd_scores({"batches_per_trial": 20})
        self.assertFalse((self.work / "history").exists())

    def test_latest_dose_check_keeps_both_tallies(self):
        os.environ["RIMAG_HISTORY_ID"] = HISTORY_ID
        remember_fast_ddd_scores({"batches_per_trial": 20})
        latest = {
            "batches_per_trial": 40,
            "sr_niel_batch_scores": [[[1.0, 2.0]]],
            "damage_energy_batch_scores_ev_per_source": [[3.0]],
            "unresolved": "batchConcentration",
        }
        remember_fast_ddd_scores(latest)
        path = self.work / "history" / HISTORY_ID / "fast_ddd_scores.json"
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), latest)
        self.assertFalse(path.with_suffix(".tmp").exists())

    def test_settings_are_appended_and_a_keff_map_is_copied(self):
        os.environ["RIMAG_HISTORY_ID"] = HISTORY_ID
        windows = self.work / "weight_windows.h5"
        windows.write_bytes(b"map-bytes")
        (self.work / "weight_windows_meta.json").write_text('{"ww_sha256":"x"}\n', encoding="utf-8")
        settings = SimpleNamespace(
            particles=10000,
            generations_per_batch=10,
            inactive=10,
            seed=1796400651,
            max_history_splits=250,
            max_generation_tracks=2_000_000,
        )
        remember_transport(settings)
        remember_transport(settings, archive_weight_windows=True)
        stored = json.loads((self.work / "history" / HISTORY_ID / "transport.json").read_text(encoding="utf-8"))
        self.assertEqual(len(stored), 2)
        self.assertIsNone(stored[0]["weight_windows"])
        self.assertEqual(stored[1]["particles"], 10000)
        self.assertEqual(stored[1]["generations_per_batch"], 10)
        self.assertEqual(stored[1]["inactive"], 10)
        self.assertEqual(stored[1]["seed"], 1796400651)
        self.assertEqual(stored[1]["max_history_splits"], 250)
        self.assertEqual(stored[1]["max_generation_tracks"], 2_000_000)
        copied = self.work / "history" / HISTORY_ID / "weight_windows.h5"
        self.assertEqual(copied.read_bytes(), b"map-bytes")
        self.assertEqual(stored[1]["weight_windows"]["sha256"], hashlib.sha256(b"map-bytes").hexdigest())
        self.assertTrue((self.work / "history" / HISTORY_ID / "weight_windows_meta.json").is_file())

    def test_an_archived_map_must_stay_inside_history(self):
        with self.assertRaises(SystemExit):
            archived_weight_window("../weight_windows.h5")
        with self.assertRaises(SystemExit):
            archived_weight_window("/tmp/weight_windows.h5")
        relative = f"history/{HISTORY_ID}/weight_windows.h5"
        with self.assertRaises(SystemExit):
            archived_weight_window(relative)
        directory = self.work / "history" / HISTORY_ID
        directory.mkdir(parents=True)
        (directory / "weight_windows.h5").write_bytes(b"map")
        self.assertEqual(archived_weight_window(relative), Path(relative))

    def test_replay_replaces_the_recorded_settings(self):
        settings = SimpleNamespace(
            particles=1,
            generations_per_batch=1,
            inactive=0,
            seed=1,
            max_history_splits=1,
            max_generation_tracks=1,
        )
        apply_transport_replay(
            settings,
            TransportReplay(
                particles=10000,
                generations_per_batch=10,
                inactive=10,
                seed=42,
                max_history_splits=250,
                max_generation_tracks=2_000_000,
            ),
        )
        self.assertEqual(settings.particles, 10000)
        self.assertEqual(settings.seed, 42)
        self.assertEqual(settings.max_history_splits, 250)

    def test_a_history_id_with_a_path_is_ignored(self):
        os.environ["RIMAG_HISTORY_ID"] = "../escape"
        remember_transport(SimpleNamespace(particles=1, seed=2))
        self.assertFalse((self.work / "history").exists())


if __name__ == "__main__":
    unittest.main()
