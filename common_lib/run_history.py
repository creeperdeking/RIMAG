"""Record the transport settings a run actually used.

The queue snapshot stores the form. Particle count, generations, inactive
batches, split limits, and the seed are chosen when OpenMC settings are built.
A keff that loads a weight-window map also keeps a copy of that file, so a
later re-run can use the same map.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
from dataclasses import dataclass
from pathlib import Path

HISTORY_ID_ENV = "RIMAG_HISTORY_ID"
_HISTORY_ID = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def _optional_int(settings, name: str) -> int | None:
    try:
        value = getattr(settings, name)
    except Exception:
        return None
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


@dataclass
class TransportReplay:
    """Settings captured with a past run, applied when that run is queued again."""

    particles: int | None = None
    generations_per_batch: int | None = None
    inactive: int | None = None
    seed: int | None = None
    max_history_splits: int | None = None
    max_generation_tracks: int | None = None
    ww_archive: str | None = None


def transport_replay_from_mapping(raw: object) -> TransportReplay | None:
    if not isinstance(raw, dict):
        return None
    replay = TransportReplay(
        particles=_mapping_int(raw, "particles"),
        generations_per_batch=_mapping_int(raw, "generations_per_batch"),
        inactive=_mapping_int(raw, "inactive"),
        seed=_mapping_int(raw, "seed"),
        max_history_splits=_mapping_int(raw, "max_history_splits"),
        max_generation_tracks=_mapping_int(raw, "max_generation_tracks"),
        ww_archive=raw.get("ww_archive") if isinstance(raw.get("ww_archive"), str) else None,
    )
    if all(
        value is None
        for value in (
            replay.particles,
            replay.generations_per_batch,
            replay.inactive,
            replay.seed,
            replay.max_history_splits,
            replay.max_generation_tracks,
            replay.ww_archive,
        )
    ):
        return None
    return replay


def _mapping_int(raw: dict, name: str) -> int | None:
    value = raw.get(name)
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def archived_weight_window(archive: str) -> Path:
    """A keff re-run may only load a map stored under history/<run>/."""
    path = Path(archive)
    if (
        path.is_absolute()
        or ".." in path.parts
        or len(path.parts) != 3
        or path.parts[0] != "history"
        or not _HISTORY_ID.fullmatch(path.parts[1])
        or path.name != "weight_windows.h5"
    ):
        raise SystemExit("The saved weight-window archive is not a history file.")
    if not path.is_file():
        raise SystemExit(f"The saved weight-window map is missing ({path}).")
    return path


def apply_transport_replay(settings, replay: TransportReplay | None) -> None:
    """Override the defaults with the settings recorded for this run."""
    if replay is None:
        return
    if replay.particles is not None:
        settings.particles = max(1, replay.particles)
    if replay.generations_per_batch is not None:
        settings.generations_per_batch = max(1, replay.generations_per_batch)
    if replay.inactive is not None:
        settings.inactive = max(0, replay.inactive)
    if replay.max_history_splits is not None:
        settings.max_history_splits = max(1, replay.max_history_splits)
    if replay.max_generation_tracks is not None:
        settings.max_generation_tracks = max(0, replay.max_generation_tracks)
    applied = any(
        value is not None
        for value in (
            replay.particles,
            replay.generations_per_batch,
            replay.inactive,
            replay.seed,
            replay.max_history_splits,
            replay.max_generation_tracks,
        )
    )
    if replay.seed is not None:
        settings.seed = replay.seed
    if not applied:
        return
    print(
        "Run history: replaying "
        f"particles={getattr(settings, 'particles', None)}, "
        f"generations={getattr(settings, 'generations_per_batch', None)}, "
        f"inactive={getattr(settings, 'inactive', None)}, "
        f"seed={getattr(settings, 'seed', None)}, "
        f"max_history_splits={getattr(settings, 'max_history_splits', None)}, "
        f"max_generation_tracks={getattr(settings, 'max_generation_tracks', None)}",
        flush=True,
    )


def _history_dir() -> Path | None:
    history_id = os.environ.get(HISTORY_ID_ENV, "").strip()
    if not _HISTORY_ID.fullmatch(history_id):
        return None
    directory = Path("history") / history_id
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def remember_fast_ddd_scores(report: dict) -> None:
    """Keep the cumulative scoring batches from the latest completed check."""
    directory = _history_dir()
    if directory is None:
        return
    path = directory / "fast_ddd_scores.json"
    temporary = path.with_suffix(".tmp")
    temporary.write_text(f"{json.dumps(report, allow_nan=False)}\n", encoding="utf-8")
    temporary.replace(path)


def remember_transport(
    settings,
    *,
    archive_weight_windows: bool = False,
    weight_windows_path: Path = Path("weight_windows.h5"),
    weight_windows_meta_path: Path = Path("weight_windows_meta.json"),
) -> None:
    """Append one transport record for this queue item. No-op without a history id."""
    directory = _history_dir()
    if directory is None:
        return
    record = {
        "particles": _optional_int(settings, "particles"),
        "generations_per_batch": _optional_int(settings, "generations_per_batch"),
        "inactive": _optional_int(settings, "inactive"),
        "seed": _optional_int(settings, "seed"),
        "max_history_splits": _optional_int(settings, "max_history_splits"),
        "max_generation_tracks": _optional_int(settings, "max_generation_tracks"),
        "weight_windows": None,
    }
    if archive_weight_windows:
        source = Path(weight_windows_path)
        if not source.is_file():
            raise FileNotFoundError(
                f"This keff uses weight windows, but {source} is not a file."
            )
        destination = directory / "weight_windows.h5"
        shutil.copy2(source, destination)
        digest = hashlib.sha256(destination.read_bytes()).hexdigest()
        stored = {"file": destination.name, "sha256": digest}
        meta = Path(weight_windows_meta_path)
        if meta.is_file():
            shutil.copy2(meta, directory / "weight_windows_meta.json")
            stored["meta"] = "weight_windows_meta.json"
        record["weight_windows"] = stored
        print(
            "Run history: stored the weight-window map this keff used "
            f"({digest}).",
            flush=True,
        )
    path = directory / "transport.json"
    existing: list = []
    if path.is_file():
        parsed = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(parsed, list):
            existing = parsed
    existing.append(record)
    path.write_text(f"{json.dumps(existing, indent=2)}\n", encoding="utf-8")
    print(
        "Run history: "
        f"particles={record['particles']}, "
        f"generations={record['generations_per_batch']}, "
        f"inactive={record['inactive']}, "
        f"seed={record['seed']}, "
        f"max_history_splits={record['max_history_splits']}, "
        f"max_generation_tracks={record['max_generation_tracks']}",
        flush=True,
    )
