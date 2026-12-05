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


def _history_dir() -> Path | None:
    history_id = os.environ.get(HISTORY_ID_ENV, "").strip()
    if not _HISTORY_ID.fullmatch(history_id):
        return None
    directory = Path("history") / history_id
    directory.mkdir(parents=True, exist_ok=True)
    return directory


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
