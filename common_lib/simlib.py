import gc
import glob
import openmc
import openmc.deplete
import os
import tempfile
import time
from pathlib import Path
from typing import List, Dict, Literal
from tabulate import tabulate
import json
import scipy.constants as cst
from common_lib.depletion_lifetime import (
    MAX_DAYS,
    MAX_STEPS,
    XENON_STEPS_DAYS,
    find_crossing,
    format_depletion_line,
    max_step_days,
    next_step_days,
)
from common_lib.materials import MonitoredNuclide
from common_lib.run_history import apply_transport_replay
from common_lib.material_z import grids_match, lab_z_in_period
from common_lib.weight_window_bounds import (
    DEFAULT_HISTORY_SPLITS,
    DEFAULT_MAX_SPLIT,
    clamp_weight_window_span,
    extend_weight_window_frontier,
    followable_decades,
    walkable_spatial_mask,
)
import numpy as np
import h5py
import math
import re
import sys
from common_lib.tallies import (
    create_C14_production_tally,
    create_tritium_production_tally,
    create_O16_activation_tally,
    create_dpa_tally,
    create_emitter_tally,
    create_energy_deposition_tallies,
    create_fission_energy_weighted_flux_tally,
    create_flux_band_tally,
    create_ingaas_neutron_flux_tally,
    create_photovoltaic_damage_tally,
    create_photovoltaic_flux_tally,
    create_photovoltaic_gamma_heating_tally,
    create_photovoltaic_heating_absorption_tally,
    print_tallies,
)
from one_layer_disk_design.disks_core_characteristics import CoreCharacteristics


def clean_directory():
    patternlist = [
        "materials.xml",
        "settings.xml",
        "tallies.xml",
        "geometry.xml",
        "summary.h5",
        "particle*.h5",
        "particle*.h5",
        "statepoint*.h5",
        "openmc_*.h5",
    ]
    for pattern in patternlist:
        filelist = glob.glob(pattern)
        for file in filelist:
            try:
                os.remove(file)
            except OSError as e:
                pass


def clean_xml():
    patternlist = [
        "materials.xml",
        "settings.xml",
        "tallies.xml",
        "geometry.xml",
    ]
    for pattern in patternlist:
        filelist = glob.glob(pattern)
        for file in filelist:
            try:
                os.remove(file)
            except OSError as e:
                pass


def generate_XML(geometry, settings, tallies, materials_dict):
    clean_xml()
    materials = openmc.Materials(materials_dict.values())

    materials.export_to_xml()
    geometry.export_to_xml()
    settings.export_to_xml()

    if tallies is not None:
        tallies.export_to_xml()


def _get_threads_from_settings(default_threads: int = 20) -> int:
    """
    Read the number of threads from simsettings.json located in the current
    working directory (where Python was executed).
    Falls back to default_threads if the file or value is unavailable/invalid.
    """
    try:
        settings_path = "simsettings.json"
        if not os.path.exists(settings_path):
            return default_threads
        with open(settings_path, "r") as f:
            data = json.load(f)
        threads = int(data.get("threads", default_threads))
        if threads <= 0:
            return default_threads
        return threads
    except Exception:
        return default_threads


def _format_duration(seconds: float) -> str:
    seconds = max(0, int(seconds))
    hours, remainder = divmod(seconds, 3600)
    minutes, secs = divmod(remainder, 60)
    if hours:
        return f"{hours}:{minutes:02d}:{secs:02d}"
    return f"{minutes}:{secs:02d}"


class _OpenMCProgressReporter:
    # OpenMC batch table: "batch/gen  k_instant  [k_avg +/- std]"
    _BATCH_GEN_RE = re.compile(
        r"^\s*(\d+)/(\d+)\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)"
        r"(?:\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)"
        r"\s+\+/-\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?))?"
    )
    _FIXED_BATCH_RE = re.compile(r"^\s*Simulating batch (\d+)\s*$")
    # Inactive batches skip tallies and usually finish ~2× faster than active ones.
    _INACTIVE_SPEEDUP = 2.0

    def __init__(
        self,
        total_batches: int | None,
        generations_per_batch: int,
        inactive_batches: int = 0,
    ):
        self.total_batches = total_batches
        self.generations_per_batch = generations_per_batch
        self.inactive_batches = max(0, int(inactive_batches or 0))
        self.total_steps = (
            total_batches * generations_per_batch if total_batches else None
        )
        self._output = sys.__stdout__
        self._start_time = time.time()
        self._last_render = 0.0
        self._current_step = 0
        self._last_k = None
        self._last_k_unc = None
        self._active = False
        self._lost_bc_warnings = 0
        self.diagnostics = {
            "periodic_losses": 0,
            "other_lost_particle_warnings": 0,
            "discarded_generations": 0,
            "peak_secondary_tracks": 0,
            "split_limit_samples": [],
            "ddd_flight_bias_active": False,
        }

    def _step_weight(self, step: int) -> float:
        if step <= 0 or not self.generations_per_batch:
            return 1.0
        batch = (step - 1) // self.generations_per_batch + 1
        if batch <= self.inactive_batches:
            return 1.0 / self._INACTIVE_SPEEDUP
        return 1.0

    def _work_through(self, step: int) -> float:
        if not self.total_steps or step <= 0:
            return 0.0
        step = min(step, self.total_steps)
        inactive_steps = min(
            step, self.inactive_batches * self.generations_per_batch
        )
        active_steps = step - inactive_steps
        return inactive_steps / self._INACTIVE_SPEEDUP + active_steps

    def feed_line(self, line: str) -> None:
        if not line.strip():
            return
        if re.search(r"Secondary generation \d+ has \d+ tracks", line):
            self.diagnostics["discarded_generations"] += 1
        tracks = re.search(r"Secondary generation\s+\d+\s+tracks:\s*(\d+)", line)
        if tracks:
            self.diagnostics["peak_secondary_tracks"] = max(
                self.diagnostics["peak_secondary_tracks"], int(tracks[1])
            )
        if "WW split limit at" in line:
            self.diagnostics["split_limit_samples"].append(line.strip())
        if "indexes cone layers" in line:
            self._output.write(line + "\n")
        if "RIMAG DDD fast-flight bias active." in line:
            self.diagnostics["ddd_flight_bias_active"] = True
            return

        if "K EIGENVALUE SIMULATION" in line or "FIXED SOURCE TRANSPORT SIMULATION" in line:
            self._active = True
            return

        fixed_batch = self._FIXED_BATCH_RE.match(line)
        if fixed_batch and self.total_batches:
            self._current_step = (int(fixed_batch.group(1)) - 1) * self.generations_per_batch
            self._active = True
            if self._current_step:
                self._render()
            return

        match = self._BATCH_GEN_RE.match(line)
        if match and self.total_steps:
            batch = int(match.group(1))
            generation = int(match.group(2))
            # Prefer the running average once OpenMC starts printing it.
            if match.group(4) is not None:
                self._last_k = match.group(4)
                self._last_k_unc = match.group(5)
            else:
                self._last_k = match.group(3)
                self._last_k_unc = None
            self._current_step = (batch - 1) * self.generations_per_batch + generation
            self._active = True
            self._render()
            return

        # Keep non-progress OpenMC output visible (RESULTS, warnings, …).
        # Rate-limit periodic-BC lost-particle spam: each line also tends to
        # coincide with expensive particle.h5 dumps and floods the SSE UI.
        if self._active and line.strip():
            if "Couldn't find particle after hitting periodic boundary" in line:
                self._lost_bc_warnings += 1
                self.diagnostics["periodic_losses"] = self._lost_bc_warnings
                n = self._lost_bc_warnings
                if n <= 5 or n % 200 == 0:
                    self._output.write(f"{line}  [#{n}]\n")
                    self._output.flush()
            else:
                if "WARNING: " in line and (
                    "lost particle" in line.lower() or "could not locate particle" in line.lower()
                ):
                    self.diagnostics["other_lost_particle_warnings"] += 1
                self._output.write(line + "\n")
                self._output.flush()

        if self.total_steps is None:
            self._active = True
            now = time.time()
            if now - self._last_render >= 0.5:
                self._render_indeterminate()
                self._last_render = now

    def _render(self) -> None:
        if not self.total_steps:
            return

        done_work = self._work_through(self._current_step)
        total_work = self._work_through(self.total_steps)
        progress = min(done_work / total_work, 1.0) if total_work > 0 else 0.0
        elapsed = time.time() - self._start_time
        if done_work > 0:
            eta = elapsed * (total_work - done_work) / done_work
        else:
            eta = 0.0

        batch = (self._current_step - 1) // self.generations_per_batch + 1
        generation = (self._current_step - 1) % self.generations_per_batch + 1
        bar_width = 30
        filled = int(bar_width * progress)
        bar = "#" * filled + "-" * (bar_width - filled)
        phase = "inactive" if batch <= self.inactive_batches else "active"

        message = (
            f"[OpenMC] |{bar}| {progress * 100:5.1f}%  "
            f"batch {batch}/{self.total_batches}  "
            f"gen {generation}/{self.generations_per_batch}  "
            f"{phase}"
        )
        if self._last_k is not None:
            message += f"  k={self._last_k}"
            if self._last_k_unc is not None:
                message += f" +/- {self._last_k_unc}"
        message += f"  ETA {_format_duration(eta)}"
        # Newline (not \\r): the web SSE logger is line-based.
        self._output.write(message + "\n")
        self._output.flush()
        self._last_render = time.time()

    def _render_indeterminate(self) -> None:
        elapsed = time.time() - self._start_time
        self._output.write(
            f"[OpenMC] running... elapsed {_format_duration(elapsed)}\n"
        )
        self._output.flush()

    def finish(self, completed: bool = False) -> None:
        if self._lost_bc_warnings:
            self._output.write(
                f"[OpenMC] periodic-BC lost-particle warnings: "
                f"{self._lost_bc_warnings} total "
                f"(log rate-limited; see max_write_lost_particles)\n"
            )
            self._output.flush()
        if self._active:
            if completed and self.total_steps:
                self._current_step = self.total_steps
            if self.total_steps and self._current_step > 0:
                self._render()
            elif self.total_steps is None:
                self._render_indeterminate()


class _OpenMCProgressStream:
    def __init__(self, reporter: _OpenMCProgressReporter):
        self._reporter = reporter
        self._buffer = ""

    def write(self, data: str) -> int:
        if not data:
            return 0
        self._buffer += data
        while "\n" in self._buffer:
            line, self._buffer = self._buffer.split("\n", 1)
            self._reporter.feed_line(line)
        return len(data)

    def flush(self) -> None:
        if self._buffer:
            self._reporter.feed_line(self._buffer)
            self._buffer = ""

    def isatty(self) -> bool:
        return False


def run_sim(geometry, settings, materials_dict, tallies=None, quiet=False,
            split_diagnostics=False, *, cwd: Path | None = None):
    generate_XML(geometry, settings, tallies, materials_dict)
    if settings.run_mode == "volume":
        print("[OpenMC] Running stochastic volume calculations...")
    threads = _get_threads_from_settings(default_threads=20)
    geometry_debug = settings.run_mode == "volume"
    run_options = {"threads": threads, "geometry_debug": geometry_debug}
    if cwd is not None:
        run_options.update(cwd=cwd, path_input=Path.cwd())
    if quiet:
        total_batches = getattr(settings, "batches", None)
        generations_per_batch = settings.generations_per_batch or 1
        inactive_batches = getattr(settings, "inactive", 0) or 0
        reporter = _OpenMCProgressReporter(
            total_batches, generations_per_batch, inactive_batches=inactive_batches
        )
        progress_stream = _OpenMCProgressStream(reporter)
        old_stdout = sys.stdout
        old_stderr = sys.stderr
        sys.stdout = progress_stream
        sys.stderr = progress_stream
        completed = False
        try:
            split_diagnostics_env = "RIMAG_WW_SPLIT_DIAGNOSTICS"
            previous = os.environ.get(split_diagnostics_env)
            if split_diagnostics:
                os.environ[split_diagnostics_env] = "1"
            try:
                openmc.run(**run_options)
                completed = True
            finally:
                if split_diagnostics:
                    if previous is None:
                        os.environ.pop(split_diagnostics_env, None)
                    else:
                        os.environ[split_diagnostics_env] = previous
        except RuntimeError as exc:
            msg = str(exc).split("Abort(")[0].strip()
            raise RuntimeError(msg) from exc
        finally:
            sys.stdout = old_stdout
            sys.stderr = old_stderr
            reporter.finish(completed)
        return reporter.diagnostics
    else:
        openmc.run(**run_options)
    # clean_directory()


WeightWindows = Literal["generate", "use", "no", "seed", "refine"]

WW_META_FILE = "weight_windows_meta.json"
WW_FILE = "weight_windows.h5"
# Leave max_lower_bound_ratio at 1. OpenMC turns a ratio above 1 into one
# scale factor, taken from the first window that deep, and applies it to every
# later window, which stops the splits that score the next InGaAs cell.
# max_history_splits stays at DEFAULT_HISTORY_SPLITS. The saved map is clamped
# into that budget and a one-split lip is added only in memory at transport.
# A secondary generation above this is a split cascade. Discard it and keep
# the tracks already run in that fission generation. OpenMC reads the number
# from settings.xml on every run, so change this constant, or set
# RIMAG_MAX_GENERATION_TRACKS, and the next run picks it up. Zero disables
# the limit. Neither change needs another OpenMC build.
WW_MAX_GENERATION_TRACKS = 2_000_000


def generation_track_limit() -> int:
    raw = os.environ.get("RIMAG_MAX_GENERATION_TRACKS", "").strip()
    if not raw:
        return WW_MAX_GENERATION_TRACKS
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(
            f"RIMAG_MAX_GENERATION_TRACKS must be an integer, got {raw!r}"
        ) from exc
    if value < 0:
        raise ValueError(
            "RIMAG_MAX_GENERATION_TRACKS must be zero or positive, "
            f"got {value}"
        )
    return value


def _window_split_factor(ww) -> int:
    try:
        factor = int(ww.max_split)
    except (TypeError, ValueError):
        factor = 10
    return max(2, factor)


def _lower_bound_decades(lower) -> float | None:
    vals = np.asarray(lower, dtype=float)
    vals = vals[np.isfinite(vals) & (vals > 0.0)]
    if vals.size == 0:
        return None
    lo = float(vals.min())
    hi = float(vals.max())
    if lo <= 0.0 or hi <= 0.0:
        return None
    return float(math.log10(hi / lo))


def _publish_generated_weight_windows(
    raw_path: Path, applied_ids: set[int], destination: Path
) -> int:
    """Publish the single map generated by this pass and return its ID."""
    if not raw_path.is_file():
        raise RuntimeError("OpenMC did not export a weight-window map for this pass.")
    generated = [ww for ww in load_weight_windows_list(raw_path) if ww.id not in applied_ids]
    if len(generated) != 1:
        raise RuntimeError(
            f"Expected one newly generated weight-window map, found {len(generated)} "
            f"(applied map IDs: {sorted(applied_ids)})."
        )
    ww = generated[0]
    lower = ww.lower_ww_bounds
    upper = ww.upper_ww_bounds
    valid = np.isfinite(lower) & (lower > 0) & np.isfinite(upper) & (upper > lower)
    if not np.any(valid):
        raise RuntimeError(f"Generated weight-window map {ww.id} contains no usable bounds.")

    factor = _window_split_factor(ww)
    lower, upper, raised = clamp_weight_window_span(
        lower,
        upper,
        history_splits=DEFAULT_HISTORY_SPLITS,
        max_split=factor,
    )
    ww.lower_ww_bounds = lower
    ww.upper_ww_bounds = upper
    staged = raw_path.with_name("generated_weight_windows.h5")
    openmc.WeightWindowsList([ww]).export_to_hdf5(staged)
    staged.replace(destination)
    print(f"Weight windows: saved newly generated map {ww.id}.")
    if raised:
        decades = _lower_bound_decades(lower)
        span = f" ({decades:.2f} decades end to end)" if decades is not None else ""
        print(
            f"Weight windows: moved {raised} bins onto a slope that spends "
            f"{followable_decades(DEFAULT_HISTORY_SPLITS, factor)} decades "
            f"across the scored mesh{span}."
        )
    return ww.id


def prepare_weight_windows_for_transport(ww):
    """Clamp the loaded map and add a one-split lip on its deep edge.

    The lip lives on this object only. The file on disk stays without it.
    """
    factor = _window_split_factor(ww)
    lower, upper, raised = clamp_weight_window_span(
        ww.lower_ww_bounds,
        ww.upper_ww_bounds,
        history_splits=DEFAULT_HISTORY_SPLITS,
        max_split=factor,
    )
    decades = _lower_bound_decades(lower)
    lower, upper, added = extend_weight_window_frontier(
        lower, upper, max_split=factor
    )
    ww.lower_ww_bounds = lower
    ww.upper_ww_bounds = upper
    span = f", span {decades:.2f} decades" if decades is not None else ""
    print(
        "Weight windows: slope spends "
        f"{followable_decades(DEFAULT_HISTORY_SPLITS, factor)} decades "
        f"across the scored mesh "
        f"(moved {raised} bins{span}) and added a one-split lip on "
        f"{added} empty neighbor bins."
    )
    return ww


def _uniform_edges(start: float, end: float, cell: float) -> np.ndarray:
    count = max(int(math.ceil((end - start) / cell)), 1)
    return np.linspace(float(start), float(end), count + 1)


def mesh_axis_edges(mesh, axis: int) -> np.ndarray:
    """Grid edges along x, y, or z. Regular meshes are uniform."""
    grids = ("x_grid", "y_grid", "z_grid")
    grid = getattr(mesh, grids[axis], None)
    if grid is not None:
        return np.asarray(grid, dtype=float)
    lower = float(np.asarray(mesh.lower_left, dtype=float)[axis])
    upper = float(np.asarray(mesh.upper_right, dtype=float)[axis])
    count = int(np.asarray(mesh.dimension)[axis])
    return np.linspace(lower, upper, count + 1)


def saved_map_matches_frame(saved_mesh, fresh_mesh) -> bool:
    """True when the file was built on this layer mesh, not a one-bin lab map."""
    for axis in (0, 1, 2):
        if not grids_match(mesh_axis_edges(saved_mesh, axis), mesh_axis_edges(fresh_mesh, axis)):
            return False
    return True


def attach_material_frame(mesh, frame) -> None:
    """Write the cone frame onto the mesh element OpenMC reads back.

    The lookup lives in the OpenMC binary. It reads conical_pitch, material_pitch,
    and column_axes from the mesh XML. Pitch 0 leaves the lookup as lab z.
    """
    if frame is None:
        return
    mesh._rimag_material_frame = frame
    if getattr(mesh, "_rimag_frame_wrapped", False):
        return
    original = mesh.to_xml_element

    def to_xml_element():
        element = original()
        _write_frame_xml(element, mesh._rimag_material_frame)
        return element

    mesh.to_xml_element = to_xml_element
    mesh._rimag_frame_wrapped = True


def _write_frame_xml(element, frame) -> None:
    from lxml import etree

    for child in list(element):
        if child.tag in ("conical_pitch", "material_pitch", "column_axes"):
            element.remove(child)
    values = {
        "conical_pitch": f"{float(frame.pitch_deg):.12g}",
        "material_pitch": f"{float(frame.pitch_cm):.12g}",
        "column_axes": " ".join(
            f"{float(v):.12g}" for axis in frame.axes for v in axis
        ),
    }
    for tag, text in values.items():
        node = etree.SubElement(element, tag)
        node.text = text


def make_ww_mesh(
    lower_left_corner: tuple,
    upper_right_corner: tuple,
    cell_dimension: float = 10.0,
    material_frame=None,
):
    cell = max(0.5, float(cell_dimension))
    if material_frame is None:
        ww_mesh = openmc.RegularMesh()
        dimension_x = max(
            int(math.ceil((upper_right_corner[0] - lower_left_corner[0]) / cell)), 1
        )
        dimension_y = max(
            int(math.ceil((upper_right_corner[1] - lower_left_corner[1]) / cell)), 1
        )
        dimension_z = max(
            int(math.ceil((upper_right_corner[2] - lower_left_corner[2]) / cell)), 1
        )
        ww_mesh.dimension = (dimension_x, dimension_y, dimension_z)
        ww_mesh.lower_left = lower_left_corner
        ww_mesh.upper_right = upper_right_corner
        print(
            f"Weight-window mesh {ww_mesh.dimension} "
            f"(~{cell:.2f} cm cells over "
            f"[{lower_left_corner[0]:.1f},{upper_right_corner[0]:.1f}] × "
            f"[{lower_left_corner[1]:.1f},{upper_right_corner[1]:.1f}] × "
            f"[{lower_left_corner[2]:.1f},{upper_right_corner[2]:.1f}] cm)"
        )
        return ww_mesh

    ww_mesh = openmc.RectilinearMesh()
    ww_mesh.x_grid = _uniform_edges(lower_left_corner[0], upper_right_corner[0], cell)
    ww_mesh.y_grid = _uniform_edges(lower_left_corner[1], upper_right_corner[1], cell)
    ww_mesh.z_grid = np.asarray(material_frame.edges_cm, dtype=float)
    attach_material_frame(ww_mesh, material_frame)
    nz = int(ww_mesh.dimension[2])
    sheets = len(material_frame.ingaas_cm)
    print(
        f"Weight-window mesh {ww_mesh.dimension[0]}×{ww_mesh.dimension[1]}×{nz} "
        f"(xy ~{cell:.2f} cm, {nz} material layers, conical pitch "
        f"{float(material_frame.pitch_deg):.4g}°). "
        f"z is the layer coordinate over ±{0.5 * float(material_frame.pitch_cm):.4g} cm. "
        f"InGaAs has {sheets} sheet{'s' if sheets != 1 else ''} of its own."
    )
    return ww_mesh


def ww_energy_bounds(n_groups: int) -> np.ndarray:
    """Log-spaced neutron energy group edges from 1e-5 eV to 20 MeV."""
    groups = max(1, int(n_groups))
    return np.logspace(-5.0, math.log10(2.0e7), groups + 1)


def load_weight_windows_list(ww_path: str | Path = WW_FILE):
    """Load weight-window maps in OpenMC's recorded export order."""
    path = Path(ww_path)
    if not path.is_file():
        raise FileNotFoundError(f"{path} not found")
    try:
        wws = openmc.WeightWindowsList.from_hdf5(str(path))
    except Exception:
        wws = openmc.hdf5_to_wws(str(path))
    if len(wws) > 1:
        # HDF5 group names sort lexically, so weight_windows_10 comes before _9.
        with h5py.File(path, "r") as file:
            ids = file["weight_windows"].attrs.get("ids")
        if ids is None:
            wws.sort(key=lambda ww: ww.id)
        else:
            by_id = {ww.id: ww for ww in wws}
            if len(ids) != len(wws) or set(ids) != by_id.keys():
                raise ValueError(f"{path} has inconsistent weight-window export IDs.")
            wws[:] = [by_id[map_id] for map_id in ids]
    return wws


def latest_weight_windows(ww_path: str | Path = WW_FILE):
    """Load the published map, or the latest export from a legacy multi-map file."""
    wws = load_weight_windows_list(ww_path)
    if not wws:
        raise ValueError(f"{ww_path} contains no weight windows")
    return wws[-1]


def summarize_weight_windows(ww_path: str | Path = WW_FILE) -> dict:
    """Coverage / dynamic-range stats for a MAGIC weight-windows file.

    Used after seed/refine to judge how far windows have pushed into the shield:
    empty outer voxels and a small log-span mean another refine is needed.
    """
    path = Path(ww_path)
    wws = load_weight_windows_list(path)
    if not wws:
        raise ValueError(f"{path} contains no weight windows")

    ww = wws[-1]
    n_sets = len(wws)
    lo = np.asarray(ww.lower_ww_bounds, dtype=float)
    mesh = ww.mesh
    ll = np.asarray(mesh.lower_left, dtype=float)
    ur = np.asarray(mesh.upper_right, dtype=float)
    nx, ny, nz = (int(v) for v in mesh.dimension)
    # OpenMC stores (nx, ny, nz, n_energy).
    if lo.ndim != 4:
        lo = lo.reshape(nx, ny, nz, -1)
    positive = np.isfinite(lo) & (lo > 0.0)
    spatial_any = np.any(positive, axis=3)
    spatial_coverage = float(spatial_any.mean()) if spatial_any.size else 0.0
    energy_coverage = float(positive.mean()) if positive.size else 0.0

    decades = None
    lo_min = None
    lo_max = None
    if np.any(positive):
        vals = lo[positive]
        lo_min = float(vals.min())
        lo_max = float(vals.max())
        if lo_min > 0.0:
            decades = float(math.log10(lo_max / lo_min))

    # Outer-third of the XY mesh (by radius from mesh centre): proxy for shield/TPV.
    cx = 0.5 * (ll[0] + ur[0])
    cy = 0.5 * (ll[1] + ur[1])
    dx = (ur[0] - ll[0]) / max(nx, 1)
    dy = (ur[1] - ll[1]) / max(ny, 1)
    xs = ll[0] + (np.arange(nx) + 0.5) * dx
    ys = ll[1] + (np.arange(ny) + 0.5) * dy
    xx, yy = np.meshgrid(xs, ys, indexing="ij")
    radius = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
    # Broadcast over z if needed.
    if nz > 1:
        radius = np.repeat(radius[:, :, np.newaxis], nz, axis=2)
    else:
        radius = radius[:, :, np.newaxis]
    r_max = float(radius.max()) if radius.size else 0.0
    outer_mask = radius >= (2.0 / 3.0) * r_max if r_max > 0 else np.zeros_like(spatial_any, dtype=bool)
    outer_total = int(outer_mask.sum())
    outer_hit = int(np.logical_and(outer_mask, spatial_any).sum()) if outer_total else 0
    outer_coverage = float(outer_hit / outer_total) if outer_total else 0.0

    # Lineout along +y through mesh centre (fuel mid ≈ world origin for app-slice).
    ix = nx // 2
    iz = 0
    line_lo = []
    line_r = []
    for iy in range(ny):
        cell_vals = lo[ix, iy, iz, :]
        cell_pos = cell_vals[np.isfinite(cell_vals) & (cell_vals > 0.0)]
        line_r.append(float(ys[iy] - cy))
        line_lo.append(float(cell_pos.max()) if cell_pos.size else 0.0)
    # How far along +y do we still have windows?
    reach_y = None
    for r_cm, w in zip(reversed(line_r), reversed(line_lo)):
        if w > 0.0:
            reach_y = float(r_cm)
            break

    return {
        "n_sets": n_sets,
        "spatial_coverage": spatial_coverage,
        "energy_coverage": energy_coverage,
        "lower_min": lo_min,
        "lower_max": lo_max,
        "decades": decades,
        "outer_coverage": outer_coverage,
        "outer_hit": outer_hit,
        "outer_total": outer_total,
        "reach_y_cm": reach_y,
        "mesh_r_max_cm": r_max,
        "voxels_hit": int(spatial_any.sum()),
        "voxels_total": int(spatial_any.size),
        "lineout_y_r_cm": line_r,
        "lineout_y_lower": line_lo,
    }


def _probe_material_layer_hits(
    ll, ur, nx, ny, nz, z_edges, frame, walkable, lo, n_e, mats
) -> tuple[int, int, list[float]]:
    """InGaAs voxels when z bins are material layers, not lab slices.

    One find_cell per sheet at the lab z of that material coordinate. A hit
    counts every z bin of that column that overlaps the sheet.
    """
    dx = (ur[0] - ll[0]) / nx
    dy = (ur[1] - ll[1]) / ny
    xy_offsets = (-0.35, 0.0, 0.35)
    total = 0
    reached = 0
    energy_fracs: list[float] = []
    intervals = list(frame.ingaas_cm)
    if not intervals:
        return 0, 0, []

    def _name(cell) -> str:
        fill = cell.fill
        name = getattr(fill, "name", "") or ""
        if name:
            return name
        mid = getattr(fill, "id", None)
        mat = mats.get(mid) if mid is not None else None
        return getattr(mat, "name", "") if mat is not None else ""

    for ix in range(nx):
        for iy in range(ny):
            x0 = float(ll[0] + (ix + 0.5) * dx)
            y0 = float(ll[1] + (iy + 0.5) * dy)
            hit_bins: set[int] = set()
            for ox in xy_offsets:
                for oy in xy_offsets:
                    x = x0 + ox * dx
                    y = y0 + oy * dy
                    if x < ll[0] or x > ur[0] or y < ll[1] or y > ur[1]:
                        continue
                    for start, end in intervals:
                        s = 0.5 * (float(start) + float(end))
                        z = lab_z_in_period(
                            x, y, s, frame.pitch_deg, frame.pitch_cm, frame.axes
                        )
                        try:
                            cell, _ = openmc.lib.find_cell((x, y, z))
                        except Exception:
                            continue
                        if "InGaAs" not in _name(cell):
                            continue
                        for iz in range(nz):
                            z0 = float(z_edges[iz])
                            z1 = float(z_edges[iz + 1])
                            if z1 > float(start) + 1e-9 and z0 < float(end) - 1e-9:
                                hit_bins.add(iz)
            for iz in hit_bins:
                total += 1
                if not bool(walkable[ix, iy, iz]):
                    continue
                cell_vals = lo[ix, iy, iz, :]
                pos = cell_vals[np.isfinite(cell_vals) & (cell_vals > 0.0)]
                if pos.size:
                    reached += 1
                    energy_fracs.append(float(pos.size / n_e) if n_e else 0.0)
    return total, reached, energy_fracs


def summarize_ingaas_weight_windows(
    ww_path: str | Path = WW_FILE, material_frame=None
) -> dict:
    """How many WW mesh voxels overlap InGaAs, and how many a history can enter.

    A positive lower bound on the flat floor does not count. The slope has to
    reach that voxel within the split budget. Mesh centers miss the 0.02 cm
    sheets, so each voxel is sampled on a small xy stencil and a dense z
    ladder inside the period. Uses a temp cwd with a minimal settings.xml so a
    leftover refine settings (WW generators on) cannot break openmc.lib.init
    after the transport run.
    """
    import shutil
    import openmc.lib

    path = Path(ww_path).resolve()
    wws = load_weight_windows_list(path)
    if not wws:
        raise ValueError(f"{path} contains no weight windows")
    ww = wws[-1]
    lo = np.asarray(ww.lower_ww_bounds, dtype=float)
    mesh = ww.mesh
    ll = np.asarray(mesh.lower_left, dtype=float)
    ur = np.asarray(mesh.upper_right, dtype=float)
    nx, ny, nz = (int(v) for v in mesh.dimension)
    if lo.ndim != 4:
        lo = lo.reshape(nx, ny, nz, -1)
    n_e = int(lo.shape[3])
    # A positive floor is not coverage. Only cells the split budget can walk
    # into count, which is what the 80% autorefine stop compares.
    try:
        mesh_split = max(2, int(ww.max_split))
    except (TypeError, ValueError):
        mesh_split = DEFAULT_MAX_SPLIT
    walkable = walkable_spatial_mask(lo, max_split=mesh_split)
    dx = (ur[0] - ll[0]) / nx
    dy = (ur[1] - ll[1]) / ny
    dz = (ur[2] - ll[2]) / nz
    z_samples = 41
    xy_offsets = (-0.35, 0.0, 0.35)

    def _mat_name(cell, mats) -> str:
        fill = cell.fill
        name = getattr(fill, "name", "") or ""
        if name:
            return name
        mid = getattr(fill, "id", None)
        mat = mats.get(mid) if mid is not None else None
        return getattr(mat, "name", "") if mat is not None else ""

    run_dir = path.parent
    geom_src = run_dir / "geometry.xml"
    mats_src = run_dir / "materials.xml"
    if not geom_src.is_file() or not mats_src.is_file():
        raise FileNotFoundError(
            f"Need {geom_src.name} and {mats_src.name} beside {path.name}"
        )

    prev_cwd = Path.cwd()
    stage = Path(tempfile.mkdtemp(prefix="ingaas_ww_"))
    try:
        shutil.copy2(geom_src, stage / "geometry.xml")
        shutil.copy2(mats_src, stage / "materials.xml")
        # Tiny eigenvalue settings: geometry probe only, no weight windows.
        probe = openmc.Settings()
        probe.run_mode = "eigenvalue"
        probe.particles = 1
        probe.batches = 1
        probe.inactive = 0
        probe.source = openmc.IndependentSource(
            space=openmc.stats.Point((0.0, 0.0, 0.0))
        )
        probe.output = {"summary": False, "tallies": False}
        os.chdir(stage)
        probe.export_to_xml()
        if getattr(openmc.lib, "is_initialized", False):
            openmc.lib.finalize()
        openmc.lib.init(args=[])
        try:
            mats = {m.id: m for m in openmc.lib.materials.values()}
            total = 0
            reached = 0
            energy_fracs: List[float] = []
            if material_frame is not None:
                total, reached, energy_fracs = _probe_material_layer_hits(
                    ll,
                    ur,
                    nx,
                    ny,
                    nz,
                    mesh_axis_edges(mesh, 2),
                    material_frame,
                    walkable,
                    lo,
                    n_e,
                    mats,
                )
            else:
                for ix in range(nx):
                    for iy in range(ny):
                        for iz in range(nz):
                            x0 = float(ll[0] + (ix + 0.5) * dx)
                            y0 = float(ll[1] + (iy + 0.5) * dy)
                            hit = False
                            for ox in xy_offsets:
                                for oy in xy_offsets:
                                    x = x0 + ox * dx
                                    y = y0 + oy * dy
                                    if x < ll[0] or x > ur[0] or y < ll[1] or y > ur[1]:
                                        continue
                                    for jz in range(z_samples):
                                        z = float(
                                            ll[2]
                                            + (iz + (jz + 0.5) / z_samples) * dz
                                        )
                                        try:
                                            cell, _ = openmc.lib.find_cell((x, y, z))
                                        except Exception:
                                            continue
                                        if "InGaAs" in _mat_name(cell, mats):
                                            hit = True
                                            break
                                    if hit:
                                        break
                                if hit:
                                    break
                            if not hit:
                                continue
                            total += 1
                            if not bool(walkable[ix, iy, iz]):
                                continue
                            cell_vals = lo[ix, iy, iz, :]
                            pos = cell_vals[
                                np.isfinite(cell_vals) & (cell_vals > 0.0)
                            ]
                            if pos.size:
                                reached += 1
                                energy_fracs.append(
                                    float(pos.size / n_e) if n_e else 0.0
                                )
        finally:
            if getattr(openmc.lib, "is_initialized", False):
                openmc.lib.finalize()
    finally:
        os.chdir(prev_cwd)
        shutil.rmtree(stage, ignore_errors=True)

    return {
        "ingaas_voxels": int(total),
        "ingaas_reached": int(reached),
        "ingaas_missed": int(total - reached),
        "ingaas_reach_fraction": (reached / total) if total else 0.0,
        "ingaas_energy_fraction": (
            float(np.mean(energy_fracs)) if energy_fracs else 0.0
        ),
    }


def print_weight_windows_depth_summary(stats: dict, ingaas: dict | None = None) -> None:
    """Human-readable InGaAs / shield-penetration summary for the Simulation log."""
    print("-------- Weight-window depth --------")
    if ingaas is not None:
        voxels = int(ingaas.get("ingaas_voxels") or 0)
        hit = int(ingaas.get("ingaas_reached") or 0)
        frac = 100.0 * float(ingaas.get("ingaas_reach_fraction") or 0.0)
        efrac = 100.0 * float(ingaas.get("ingaas_energy_fraction") or 0.0)
        print(
            f"InGaAs WW coverage: {hit}/{voxels} mesh cells "
            f"({frac:.1f}%); energy groups when reached {efrac:.1f}%"
        )
        print("Mesh coverage reports available windows. Dose readiness requires scoring the InGaAs sheets.")
    else:
        spat = 100.0 * float(stats.get("spatial_coverage") or 0.0)
        outer = 100.0 * float(stats.get("outer_coverage") or 0.0)
        decades = stats.get("decades")
        print(f"Spatial coverage: {spat:.1f}% · outer {outer:.1f}%")
        if decades is not None:
            print(f"Lower-bound span: {decades:.2f} decades")
        print(
            "Tip: refine again to push into the TPV; "
            "then run keff with weight_windows=use for DDD."
        )
    print("------------------------------------")


_LAYER_MAP_REQUIRED = (
    "Weight windows on disk are a single lab-z column, so each InGaAs sheet "
    "shares its bin with the disc and the void around it. Seed a new map: "
    "z bins now follow the material layers, and the cone lookup gives the "
    "sheet its own window."
)


def write_ww_meta(
    *,
    pass_kind: str,
    generated_map_id: int,
    mesh_cm: float,
    energy_groups: int,
    batches: int,
    material_frame=None,
    provenance: dict | None = None,
) -> dict:
    """Record how weight_windows.h5 was produced (read by the Simulation tab)."""
    previous = 0
    path = Path(WW_META_FILE)
    if path.is_file():
        try:
            previous = int(json.loads(path.read_text(encoding="utf-8")).get("passes", 0))
        except (json.JSONDecodeError, TypeError, ValueError):
            previous = 0
    passes = previous + 1 if pass_kind == "refine" else 1
    payload = {
        "passes": passes,
        "last_pass": pass_kind,
        "ww_generated_id": generated_map_id,
        "mesh_cm": float(mesh_cm),
        "energy_groups": int(energy_groups),
        "batches": int(batches),
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "file": WW_FILE,
    }
    if material_frame is not None:
        payload["material_z"] = True
        payload["conical_pitch_deg"] = float(material_frame.pitch_deg)
        payload["material_pitch_cm"] = float(material_frame.pitch_cm)
        payload["material_z_bins"] = max(0, len(material_frame.edges_cm) - 1)
    if provenance:
        payload.update(provenance)
    try:
        depth = summarize_weight_windows(WW_FILE)
        payload["spatial_coverage"] = depth["spatial_coverage"]
        payload["energy_coverage"] = depth["energy_coverage"]
        payload["outer_coverage"] = depth["outer_coverage"]
        payload["decades"] = depth["decades"]
        payload["lower_min"] = depth["lower_min"]
        payload["lower_max"] = depth["lower_max"]
        payload["reach_y_cm"] = depth["reach_y_cm"]
        payload["mesh_r_max_cm"] = depth["mesh_r_max_cm"]
        ingaas = None
        try:
            ingaas = summarize_ingaas_weight_windows(
                WW_FILE, material_frame=material_frame
            )
            payload["ingaas_voxels"] = ingaas["ingaas_voxels"]
            payload["ingaas_reached"] = ingaas["ingaas_reached"]
            payload["ingaas_missed"] = ingaas["ingaas_missed"]
            payload["ingaas_reach_fraction"] = ingaas["ingaas_reach_fraction"]
            payload["ingaas_energy_fraction"] = ingaas["ingaas_energy_fraction"]
        except Exception as ingaas_exc:
            import traceback

            print(f"InGaAs WW coverage skipped: {ingaas_exc}")
            traceback.print_exc()
        print_weight_windows_depth_summary(depth, ingaas)
    except Exception as exc:
        print(f"Weight-window depth summary skipped: {exc}")
    if provenance:
        import hashlib

        with open(WW_FILE, "rb") as stream:
            payload["ww_sha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
    save_ww_meta(payload)
    print(
        f"Weight windows: {pass_kind} pass #{passes} → {WW_FILE} "
        f"(mesh {mesh_cm:g} cm, {energy_groups} energy groups)"
    )
    return payload


def save_ww_meta(payload: dict) -> None:
    path = Path(WW_META_FILE)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    temporary.replace(path)


def check_ww_mesh_is_inside_geometry(mesh, geometry, *, material_z_axis: bool = False):
    # App-slice vacuum planes leave OpenMC's auto bbox at ±inf in z.
    # Compare only finite coordinates against the mesh we built from bounding_box.
    ll_geom = np.asarray(geometry.bounding_box[0], dtype=float)
    ur_geom = np.asarray(geometry.bounding_box[1], dtype=float)
    mesh_ll = np.asarray(mesh.lower_left, dtype=float)
    mesh_ur = np.asarray(mesh.upper_right, dtype=float)
    finite = np.isfinite(ll_geom) & np.isfinite(ur_geom)
    if material_z_axis and finite.shape[0] >= 3:
        # Mesh z is the material pitch, not the lab period of the bounding box.
        finite = finite.copy()
        finite[2] = False
        print("Weight-window z axis is the material layer coordinate.")
    if not np.any(finite):
        print("Weight-window mesh: geometry bbox is unbounded; using the run bounding box")
        return
    inside = bool(
        np.all(mesh_ll[finite] <= ll_geom[finite])
        and np.all(mesh_ur[finite] >= ur_geom[finite])
    )
    if inside:
        print("✅  mesh covers the finite geometry extents")
    else:
        print("❌  mesh misses part of the geometry")
        print("    geometry ll:", ll_geom, "  mesh ll:", mesh_ll)
        print("    geometry ur:", ur_geom, "  mesh ur:", mesh_ur)


def magic_realization_count(batches: int, inactive: int) -> int:
    """Active batches the MAGIC tally actually records.

    Eigenvalue tallies stay off during inactive batches, so the generator's
    realization counter stops at the active-batch count. The commit has to
    land on that count. A later batch number never arrives, the update is
    skipped, and the exported map is empty.
    """
    return max(1, int(batches) - max(0, int(inactive)))


def make_sim_settings(
    deterministic: bool = True,
    batches: int = 1500,
    weight_windows: WeightWindows = "no",
    lower_left_corner: tuple = (0, 0, 0),
    upper_right_corner: tuple = (0, 0, 0),
    geometry: openmc.Geometry = None,
    particle_type: Literal["neutron", "photon"] = "neutron",
    survival_biasing: bool = True,
    ww_mesh_cm: float = 10.0,
    ww_energy_groups: int = 10,
    *,
    transport_photons: bool = False,
    material_frame=None,
    ww_path: str | Path | None = None,
    transport_replay=None,
):
    # Define neutron source
    source = openmc.IndependentSource(space=openmc.stats.Point((0, 0, 0)))
    # Define simulation settings
    settings = openmc.Settings()
    settings.inactive = 10
    if transport_replay is not None and transport_replay.inactive is not None:
        settings.inactive = max(0, int(transport_replay.inactive))
    settings.max_history_splits = 5000  # cap long histories
    # Pass length only. MAGIC commits once, on the last batch, rather than on
    # this cadence: an earlier commit resets the tally and the saved map then
    # misses visits from the rest of the pass.
    UPDATE_INTERVAL = 8
    settings.photon_transport = particle_type == "photon" or transport_photons
    if transport_photons and particle_type != "photon":
        print(
            "Photon transport: on, coupled to the neutron eigenvalue. "
            "Photons are analog."
        )
    settings.source = source
    building_ww = weight_windows in ("generate", "seed", "refine")
    # Periodic z-cones + WW particle splits (on-the-fly MAGIC or applied
    # windows) lose particles after boundary jumps in this geometry. Seed uses
    # offline MAGIC (tally then generate). Refine/use keep applied windows but
    # also keep offline generation so splits are only from the loaded windows.
    if building_ww:
        # MAGIC needs active batches after fission source convergence.
        ww_active = max(2 * UPDATE_INTERVAL, 16)
        settings.batches = settings.inactive + ww_active
        if int(batches) > settings.batches:
            settings.batches = int(batches)
        WEIGHT_WINDOWS_BATCHES = settings.batches
    else:
        WEIGHT_WINDOWS_BATCHES = max(8, int(batches / 10))
        settings.batches = batches
    print(
        f"batches {settings.batches} "
        f"(inactive {settings.inactive}, active {settings.batches - settings.inactive})"
    )

    settings.particles = 10000
    settings.generations_per_batch = 10
    settings.seed = 42
    settings.survival_biasing = survival_biasing
    if survival_biasing:
        settings.cutoff = {
            "weight": 0.25,                  # w_c: roulette threshold
            "weight_avg": 1.0,               # w_s: post-survival weight
            # If you want cutoffs relative to starting weight instead of current weight:
            # "survival_normalization": True
        }

    settings.rel_max_lost_particles = 0.01
    settings.confidence_intervals = True

    if 1 / (settings.particles * settings.generations_per_batch) >= 1 / (math.sqrt(settings.batches)):
        raise ValueError("The number of particles per generation per batch is too low to achieve the desired confidence interval. Increase the number of particles per generation per batch or increase the number of batches.")

    if not deterministic:
        settings.seed = int(time.time())

    if building_ww:
        # Seed/refine are for window shape, not final tallies: fewer histories
        # and a coarser mesh keep runtime hours → minutes.
        settings.particles = min(settings.particles, 2000)
        # Periodic z-cone landings are nudged inside the cell in OpenMC.
        # Keep a modest lost-particle margin; dumps stay off (they dominate runtime).
        settings.rel_max_lost_particles = 0.05
        settings.max_write_lost_particles = 1
        # Analog seed, and refine with the previous map. The history cap and
        # the saved-map clamp share DEFAULT_HISTORY_SPLITS. Leave
        # max_lower_bound_ratio at 1 so OpenMC does not rescale later windows.
        settings.max_history_splits = DEFAULT_HISTORY_SPLITS
        settings.max_generation_tracks = generation_track_limit()
        ww_mesh = make_ww_mesh(
            lower_left_corner,
            upper_right_corner,
            cell_dimension=ww_mesh_cm,
            material_frame=material_frame,
        )
        check_ww_mesh_is_inside_geometry(
            ww_mesh, geometry, material_z_axis=material_frame is not None
        )
        # on_the_fly=False: tally during analog/biased transport, write WW at
        # end. on_the_fly=True + periodic z-cones aborts with lost particles.
        # A bin visited once has relative error 1. Rounding puts some of those
        # just over the default threshold of 1, and OpenMC then stores them empty.
        magic_batches = magic_realization_count(settings.batches, settings.inactive)
        wwg = openmc.WeightWindowGenerator(
            method="magic",
            mesh=ww_mesh,
            energy_bounds=ww_energy_bounds(ww_energy_groups),
            max_realizations=magic_batches,
            update_interval=magic_batches,
            on_the_fly=False,
        )
        wwg.update_parameters = {"threshold": 1.0e6}
        settings.weight_window_generators = wwg
        settings._rimag_ww_kind = "seed"
        apply_saved = weight_windows == "refine"
        if apply_saved and not Path(WW_FILE).is_file():
            raise FileNotFoundError(
                f"{WW_FILE} not found. Run a seed pass before refine."
            )
        if apply_saved and material_frame is not None:
            saved = latest_weight_windows(WW_FILE)
            if not saved_map_matches_frame(saved.mesh, ww_mesh):
                print(_LAYER_MAP_REQUIRED)
                print("Weight windows: that file cannot be refined. Starting a material-layer seed.")
                apply_saved = False
        if apply_saved:
            saved = latest_weight_windows(WW_FILE)
            if material_frame is not None:
                attach_material_frame(saved.mesh, material_frame)
            # Apply the previous windows while MAGIC regenerates deeper ones.
            settings.weight_window_checkpoints = {
                "collision": True,
                "surface": False,
            }
            settings.weight_windows_on = True
            settings.weight_windows = [
                prepare_weight_windows_for_transport(saved)
            ]
            settings.survival_biasing = False
            settings.cutoff = {"weight": 1e-4, "weight_avg": 1.0}
            settings._rimag_ww_kind = "refine"
            print(f"Weight windows: refining from latest set in {WW_FILE}")
        else:
            print("Weight windows: seeding MAGIC (offline, after analog transport)")
        print(
            f"Weight windows: {settings.particles} particles/gen, "
            f"rel_max_lost={settings.rel_max_lost_particles}, "
            f"max_splits={settings.max_history_splits}, "
            f"max_generation_tracks={settings.max_generation_tracks}, "
            f"on_the_fly=False, magic commit after {magic_batches} active batches"
        )
    elif weight_windows == "use":
        window_file = Path(ww_path) if ww_path is not None else Path(WW_FILE)
        if not window_file.is_file():
            raise FileNotFoundError(
                f"{window_file} not found. Seed (and refine) weight windows first."
            )
        settings.weight_window_checkpoints = {
            "collision": True,
            "surface": False,
        }
        saved = latest_weight_windows(window_file)
        if material_frame is not None:
            fresh = make_ww_mesh(
                lower_left_corner,
                upper_right_corner,
                cell_dimension=ww_mesh_cm,
                material_frame=material_frame,
            )
            if not saved_map_matches_frame(saved.mesh, fresh):
                print(_LAYER_MAP_REQUIRED)
                raise SystemExit(1)
            attach_material_frame(saved.mesh, material_frame)
        settings.weight_windows_on = True
        settings.weight_windows = [
            prepare_weight_windows_for_transport(saved)
        ]
        settings.survival_biasing = False  # WW handles weights
        settings.cutoff = {"weight": 1e-4, "weight_avg": 1.0}  # RR safety
        settings.max_history_splits = DEFAULT_HISTORY_SPLITS
        settings.max_generation_tracks = generation_track_limit()
        settings.rel_max_lost_particles = 0.05
        settings.max_write_lost_particles = 1

    apply_transport_replay(settings, transport_replay)
    return settings


def make_sim_photon_from_cells(
    source_cells: List[openmc.Cell],
    gamma_E_MeV: float = 1.27,  # MeV
    deterministic: bool = True,
    batches: int = 1500,
    transport_replay=None,
):
    settings = make_sim_settings(
        deterministic, batches, "no", (0, 0, 0), (0, 0, 0), None, "photon",
        transport_replay=transport_replay,
    )
    sources = []
    for c in source_cells:
        # Bounding box gives something to sample in; rejection via constraints keeps it inside
        ll, ur = c.bounding_box
        space_dist = openmc.stats.Box(ll, ur)  # uniform in the box
        energy_dist = openmc.stats.delta_function(gamma_E_MeV * 1e6)  # eV input
        angle_dist = openmc.stats.Isotropic()

        src = openmc.IndependentSource(
            particle="photon",
            space=space_dist,
            energy=energy_dist,
            angle=angle_dist,
            constraints={"domains": [c]},  # << keeps points inside cell
        )
        sources.append(src)
    settings.run_mode = "fixed source"
    settings.source = sources

    return settings


def run_keff_sim(
    geometry: openmc.Geometry,
    settings: openmc.Settings,
    materials_dict: Dict[str, openmc.Material],
    quiet: bool = True,
    *,
    cwd: Path | None = None,
    tallies: openmc.Tallies | None = None,
):
    print()
    mode = getattr(settings, "run_mode", None) or "eigenvalue"
    title = (
        "Fixed-source simulation"
        if str(mode).startswith("fixed")
        else "Criticality simulation"
    )
    print(f"-------- {title} --------")
    print()
    print("Seed :", settings.seed, "\n")
    run_sim(geometry, settings, materials_dict, tallies, quiet=quiet, cwd=cwd)


def _read_refine_scores(settings, cells):
    """Read the physical sheet tallies before publishing the new map."""
    batches = settings.batches
    output = Path(settings.output["path"])
    with openmc.StatePoint(output / f"statepoint.{batches}.h5", autolink=False) as sp:
        flux = sp.get_tally(name="ingaas_neutron_flux")
        niel = sp.get_tally(name="photovoltaic_ddd")
        expected = [cell.id for cell in cells]
        if sp.current_batch != batches or sp.seed != settings.seed or any(
            tally.num_realizations != batches - settings.inactive
            or tally.find_filter(openmc.CellFilter).bins.tolist() != expected
            for tally in (flux, niel)
        ):
            raise RuntimeError("InGaAs tally statepoint does not match the refinement pass.")
        scores = []
        for cell, flux_mean, niel_mean, niel_sd in zip(
            cells, flux.mean.ravel(), niel.mean.ravel(), niel.std_dev.ravel(), strict=True
        ):
            relative = niel_sd / niel_mean if niel_mean > 0 else None
            scores.append({
                "cell_id": cell.id,
                "flux": float(flux_mean),
                "niel_mean": float(niel_mean),
                "relative_error": float(relative) if relative is not None and math.isfinite(relative) else None,
            })
        return scores


def run_weight_window_pass(
    geometry, settings, materials_dict, *, photovoltaic_cells=()
) -> tuple[int, list[dict]]:
    """Run MAGIC with a fresh export path, then publish its generated map."""
    run_dir = Path.cwd()
    applied_ids = {ww.id for ww in settings.weight_windows or ()}
    # OpenMC writes its weight-window export in its working directory. Keep
    # statepoints and summary files in the usual output directory.
    output = dict(settings.output or {})
    output["path"] = str(Path(output.get("path", ".")).resolve())
    settings.output = output
    tallies = None
    if photovoltaic_cells:
        tallies = openmc.Tallies([
            create_ingaas_neutron_flux_tally(photovoltaic_cells),
            create_photovoltaic_flux_tally(photovoltaic_cells, "neutron"),
        ])
    with tempfile.TemporaryDirectory(prefix=".rimag-ww-", dir=run_dir) as directory:
        work = Path(directory)
        try:
            run_keff_sim(geometry, settings, materials_dict, cwd=work, tallies=tallies)
        finally:
            for restart in work.glob("particle_*.h5"):
                restart.replace(run_dir / restart.name)
        scores = _read_refine_scores(settings, photovoltaic_cells) if tallies is not None else []
        generated_id = _publish_generated_weight_windows(work / WW_FILE, applied_ids, run_dir / WW_FILE)
        return generated_id, scores


def render_geometry(
    universe,
    universe_radius,
    pixels,
    basis,
    origin,
    geometry,
    colors,
    materials_dict,
    universe_height=None,
):
    if universe_height is None:
        universe_height = universe_radius * 2
    materials = openmc.Materials(materials_dict.values())
    materials.export_to_xml()
    geometry.export_to_xml()
    print("Rendering geometry")
    plot = openmc.Plot()
    plot.width = [universe_radius * 2, universe_height]
    plot.pixels = pixels
    plot.basis = basis
    plot.color_by = "material"
    plot.colors = colors
    plot.origin = origin
    plot.show_overlaps = True
    plot.overlap_color = "red"
    image = plot.to_ipython_image()

    # Save the image to a local file
    with open("plot.png", "wb") as f:
        f.write(image.data)


def stochastic_volume_calculation(
    cells: List[openmc.Cell],
    geometry: openmc.Geometry,
    materials_dict: Dict[str, openmc.Material],
    samples: int = 10000000,
    bounding_box=None,
):
    """
    Stochastic volume calculation, adds volume information to the cells
    """
    # Annulus sheets already carry an exact volume. Sampling them inside the
    # tilted-shell box misses thin gaps (a 0.05 cm absorber void is ~1e-5 of the box).
    pending = [cell for cell in cells if cell.volume is None]
    if pending:
        if bounding_box is None:
            raise ValueError("bounding_box is required when a cell has no volume")
        lower_left_corner, upper_right_corner = bounding_box
        # 1e5 samples per cell is usually enough for <1 % error
        volcalc = openmc.VolumeCalculation(
            domains=pending,
            samples=samples,
            lower_left=lower_left_corner,
            upper_right=upper_right_corner,
        )
        settings = openmc.Settings()
        settings.volume_calculations = [volcalc]
        settings.run_mode = "volume"
        settings.export_to_xml()
        run_sim(geometry, settings, materials_dict, quiet=True)

        # Read uncertainty directly from HDF5 file
        all_ok = True
        with h5py.File("volume_1.h5", "r") as f:
            for cell in pending:
                cell_id = cell.id
                vol_data = f[f"domain_{cell_id}/volume"][:]
                volume = vol_data[0]
                std_dev = vol_data[1]
                rel_uncertainty = std_dev / volume * 100 if volume > 0 else float("inf")
                # Universe fills (boundary_layer / column parents) are not used for mass;
                # their regions can be thin wedges of a large sample box.
                fill = cell.fill
                is_universe_fill = fill is not None and not isinstance(
                    fill, openmc.Material
                )
                if (
                    rel_uncertainty == float("inf")
                    or "boundary_layer" in (cell.name or "")
                    or is_universe_fill
                ):
                    cell.volume = 0.0
                    continue
                if rel_uncertainty > 5.0:
                    all_ok = False
                    raise ValueError(
                        f"❌ Volume calculation uncertainty too high ({rel_uncertainty:.1f}%) for cell '{cell.name}' (ID {cell_id}).\n"
                        f"    Increase number of samples or check geometry."
                    )
        if all_ok:
            print("✅ All volume calculation uncertainties are below 5%.")

        vol_calc = openmc.VolumeCalculation.from_hdf5("volume_1.h5")
        geometry.add_volume_information(vol_calc)  # attaches .volume to each cell
    return geometry


def compute_burnup(
    thermal_power: float,  # W
    time_table: List[float],  # d
    fuel_mass: float,  # kg
) -> List[float]:
    burnup = []
    for time in time_table:
        burnup.append(thermal_power / 1e6 * time / fuel_mass)
    return burnup


def print_depletion_result(materials_dict, material_choice, thermal_power, fuel_mass):
    results = openmc.deplete.Results("depletion_results.h5")
    time, keff = results.get_keff(time_units="d")
    uranium_burnups = compute_burnup(thermal_power, time, fuel_mass)
    results.export_to_materials(burnup_index=1)
    hm_results_table = [
        ["Time (year)"] + [round(t / 365, 3) for t in time],
        ["Keff"] + [round(a[0], 3) for a in keff],
        ["Uranium Burnup (MWd/kgHM)"] + [round(a, 3) for a in uranium_burnups],
        ["U232 (mol)"]
        + [
            round(a / cst.Avogadro, 3)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="U232", time_units="d"
            )[1]
        ],
        ["U233 (mol)"]
        + [
            round(a / cst.Avogadro, 3)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="U233", time_units="d"
            )[1]
        ],
        ["U234 (mol)"]
        + [
            round(a / cst.Avogadro, 3)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="U234", time_units="d"
            )[1]
        ],
        ["U235 (mol)"]
        + [
            round(a / cst.Avogadro, 3)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="U235", time_units="d"
            )[1]
        ],
        ["U236 (mol)"]
        + [
            round(a / cst.Avogadro, 3)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="U236", time_units="d"
            )[1]
        ],
        ["Np237 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Np237", time_units="d"
            )[1]
        ],
        ["Pu238 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Pu238", time_units="d"
            )[1]
        ],
        ["U238 (mol)"]
        + [
            round(a / cst.Avogadro, 3)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="U238", time_units="d"
            )[1]
        ],
        ["Pu239 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Pu239", time_units="d"
            )[1]
        ],
        ["Pu240 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Pu240", time_units="d"
            )[1]
        ],
        ["Pu241 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Pu241", time_units="d"
            )[1]
        ],
        ["Pu242 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Pu242", time_units="d"
            )[1]
        ],
    ]
    fission_products_results_table = [
        ["Time (year)"] + [round(t / 365, 3) for t in time],
        ["Keff"] + [round(a[0], 3) for a in keff],
        ["Uranium Burnup (MWd/kgHM)"] + [round(a, 3) for a in uranium_burnups],
        ["Xe135 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Xe135", time_units="d"
            )[1]
        ],
        ["Sm149 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Sm149", time_units="d"
            )[1]
        ],
        ["Gd157 (mol)"]
        + [
            round(a / cst.Avogadro, 5)
            for a in results.get_atoms(
                mat=materials_dict[material_choice.fuel], nuc="Gd157", time_units="d"
            )[1]
        ],
    ]
    print("Heavy metals")
    print(tabulate(hm_results_table))
    print("Notable fission products")
    print(tabulate(fission_products_results_table))


# Recoverable energy per fission, eV. U233 and Pu239 matter once bred.
FISSION_Q_EV = {"U235": 202.5e6, "U233": 200.1e6, "Pu239": 211.5e6}


def depletion_chain_path() -> str:
    """Chain file shipped with RIMAG, or a full ENDF/B-VII.1 chain placed beside the run."""
    candidates = [
        Path("chain_endfb71_pwr.xml"),
        Path("chain_casl_thermal.xml"),
        Path(__file__).resolve().parent / "data" / "chain_endfb71_pwr.xml",
        Path(__file__).resolve().parent / "data" / "chain_casl_thermal.xml",
        Path("/data/chain_endfb71_pwr.xml"),
        Path("/data/chain_casl_thermal.xml"),
    ]
    for path in candidates:
        if path.is_file():
            return str(path)
    raise FileNotFoundError(
        "Fuel depletion needs a chain file. Expected common_lib/data/chain_casl_thermal.xml "
        "or chain_endfb71_pwr.xml in the run directory."
    )


def _is_fuel_material(name: str, fuel_name: str) -> bool:
    if not fuel_name or not name:
        return False
    if name == fuel_name:
        return True
    prefix = fuel_name + " "
    suffix = name[len(prefix) :] if name.startswith(prefix) else ""
    return suffix.isdigit()


def mark_fuel_depletable(materials, fuel_name: str) -> int:
    marked = 0
    for mat in materials:
        name = getattr(mat, "name", "") or ""
        if _is_fuel_material(name, fuel_name):
            mat.depletable = True
            marked += 1
    if marked == 0:
        raise RuntimeError(f"No fuel material named '{fuel_name}' to deplete.")
    return marked


def run_depletion_until_keff_below_one(
    thermal_power: float,
    geometry,
    settings,
    materials,
    fuel_name: str,
    fuel_mass: float,
) -> str:
    """Deplete at constant power until the mean keff stays below 1.

    Returns the one-line summary (time and MWd/kgHM). The caller prints it
    again after the inventory tables so it stays at the end of the log.
    """
    if thermal_power <= 0.0:
        raise SystemExit("Fuel depletion needs a positive slice thermal power.")
    if fuel_mass <= 0.0:
        raise SystemExit("Fuel depletion needs a positive heavy-metal mass.")

    chain = depletion_chain_path()
    mats = list(materials)
    marked = mark_fuel_depletable(mats, fuel_name)
    results_path = "depletion_results.h5"
    if os.path.exists(results_path):
        os.remove(results_path)

    model = openmc.Model(geometry, mats, settings)
    steps: List[float] = []

    def make_operator(prev=None):
        return openmc.deplete.CoupledOperator(
            model, chain, prev_results=prev, fission_q=FISSION_Q_EV
        )

    operator = make_operator()
    print(
        f"Fuel depletion of {marked} material(s) named '{fuel_name}' at {thermal_power:.6g} W. "
        f"OpenMC heavy metal {float(operator.heavy_metal):.6g} g, slice inventory {fuel_mass:.6g} kg. "
        f"Chain {chain}."
    )

    def advance(extra: List[float]) -> None:
        nonlocal operator
        continuing = len(steps) > 0
        steps.extend(extra)
        prev = openmc.deplete.Results(results_path) if continuing else None
        operator = make_operator(prev)
        print(
            f"Fuel depletion advancing {' '.join(f'{step:.6g}' for step in extra)} d "
            f"(schedule {sum(steps):.6g} d, {len(steps)} steps)."
        )
        openmc.deplete.CECMIntegrator(
            operator,
            list(steps),
            thermal_power,
            timestep_units="d",
            continue_timesteps=continuing,
        ).integrate()

    advance(list(XENON_STEPS_DAYS))
    while len(steps) < MAX_STEPS:
        time, keff = openmc.deplete.Results(results_path).get_keff(time_units="d")
        latest = float(keff[-1][0])
        elapsed = float(time[-1])
        print(
            f"Depletion keff {latest:.5f} +/- {float(keff[-1][1]):.5f} "
            f"at {elapsed:.6g} d."
        )
        if float(keff[0][0]) < 1.0 or latest < 1.0 or elapsed >= MAX_DAYS - 1.0e-6:
            break
        nxt = next_step_days(latest, elapsed)
        if nxt is None:
            break
        cap = max_step_days(float(operator.heavy_metal), thermal_power)
        if cap > 0.0 and nxt > cap:
            print(
                f"Fuel depletion step {nxt:.4g} d exceeds the 2 MWd/kgHM guide ({cap:.4g} d)."
            )
        advance([nxt])
    else:
        print(f"Fuel depletion stopped after {len(steps)} steps.")

    time, keff = openmc.deplete.Results(results_path).get_keff(time_units="d")
    crossing = find_crossing(
        [float(t) for t in time],
        [float(row[0]) for row in keff],
        [float(row[1]) for row in keff],
        thermal_power,
        fuel_mass,
    )
    return format_depletion_line(crossing)


def run_depletion_sim(
    thermal_power: float,
    geometry,
    settings,
    materials,
    sim_steps: List[float] = [],
    steps_units: str = "d",
):
    fission_q = FISSION_Q_EV
    model = openmc.Model(geometry, materials, settings)
    op = openmc.deplete.CoupledOperator(
        model, depletion_chain_path(), fission_q=fission_q
    )
    max_step = 2 * op.heavy_metal / thermal_power * 1e3
    # Check if any timestep exceeds the maximum allowed step size
    for step in sim_steps:
        if step > max_step:
            print(
                f"Timestep {step} {steps_units} exceeds maximum allowed step size of {max_step:.2f} {steps_units}. "
                f"This limit is based on the heavy metal content and thermal power."
            )

    openmc.deplete.CECMIntegrator(
        op, sim_steps, thermal_power, timestep_units=steps_units
    ).integrate()


def calculate_source_strength(
    power_output_watts,
):
    # Calculate neutrons per second based on power output
    # Average energy released per fission: ~200 MeV = 3.2e-11 Joules
    energy_per_fission = 200 * 1.6e-13  # Joules
    neutrons_per_fission = 2.4  # Average number of neutrons per fission

    # Calculate fissions per second based on power
    fissions_per_second = power_output_watts / energy_per_fission

    # Calculate source strength (neutrons/second)
    source_strength = fissions_per_second * neutrons_per_fission

    return source_strength


def run_sim_with_tallies(
    geometry: openmc.Geometry,
    settings: openmc.Settings,
    materials_dict: Dict[str, openmc.Material],
    photovoltaic_cells: List[openmc.Cell],
    photovoltaic_density: float,
    emitter_cells: List[openmc.Cell],
    fuel_cells: List[openmc.Cell],
    moderator_cells: List[openmc.Cell],
    shield_moderator_cells: List[openmc.Cell],
    coolant_cells: List[openmc.Cell],
    electric_power: float,
    heat_deposition_cells: List[openmc.Cell],
    source_strength: float,
    batches: int,
    dose_time: float,
    particle_type: Literal["neutron", "photon"] = "neutron",
    monitored_nuclide: MonitoredNuclide = None,
    ddd_tallies_only: bool = False,
    gamma_dose_only: bool = False,
):
    if gamma_dose_only:
        if not photovoltaic_cells:
            raise SystemExit("InGaAs gamma dose found no InGaAs cells.")
        print(
            "Tallies: InGaAs photon heating only "
            "(coupled fission and capture gammas, both sheets summed)."
        )
        tallies = openmc.Tallies(
            [create_photovoltaic_gamma_heating_tally(photovoltaic_cells)]
        )
        run_sim(geometry, settings, materials_dict, tallies, quiet=True)
        print_tallies(
            source_strength,
            emitter_cells,
            sum(cell.volume for cell in photovoltaic_cells),
            photovoltaic_density,
            sum(cell.volume for cell in emitter_cells),
            electric_power,
            int(settings.batches),
            dose_time,
            gamma_dose_only=True,
            weight_windows_on=bool(getattr(settings, "weight_windows_on", False)),
        )
        return

    # A photon keff with "DDD tallies only" has no neutron damage score.
    # Heating in the InGaAs sheets is the absorbed dose, reported in Gy.
    if ddd_tallies_only and particle_type == "photon":
        if not photovoltaic_cells:
            raise SystemExit("InGaAs photon dose found no InGaAs cells.")
        print(
            "Tallies: InGaAs photon heating "
            "(absorbed dose in Gy, both sheets summed)."
        )
        tallies = openmc.Tallies(
            [create_photovoltaic_gamma_heating_tally(photovoltaic_cells)]
        )
        run_sim(geometry, settings, materials_dict, tallies, quiet=True)
        print_tallies(
            source_strength,
            emitter_cells,
            sum(cell.volume for cell in photovoltaic_cells),
            photovoltaic_density,
            sum(cell.volume for cell in emitter_cells),
            electric_power,
            int(settings.batches),
            dose_time,
            gamma_dose_only=True,
            weight_windows_on=bool(getattr(settings, "weight_windows_on", False)),
        )
        return

    photovoltaic_flux_tally = create_photovoltaic_flux_tally(
        photovoltaic_cells, particle_type
    )
    # MT=444 is a neutron score. Photon runs keep the SR-NIEL tally alone.
    damage_tally = (
        create_photovoltaic_damage_tally(photovoltaic_cells)
        if particle_type == "neutron"
        else None
    )

    if ddd_tallies_only:
        if damage_tally is not None:
            print("Tallies: photovoltaic DDD and InGaAs damage-energy.")
            tally_list = [photovoltaic_flux_tally, damage_tally]
        else:
            print("Tallies: photovoltaic DDD only (SR-NIEL flux on InGaAs cells).")
            tally_list = [photovoltaic_flux_tally]
        tallies = openmc.Tallies(tally_list)
    else:
        tally_photovoltaic = create_photovoltaic_heating_absorption_tally(
            photovoltaic_cells, particle_type, monitored_nuclide
        )
        tally_tritium_production_moderator = create_tritium_production_tally(
            moderator_cells, suffix="_moderator"
        )
        tally_tritium_production_shield = create_tritium_production_tally(
            shield_moderator_cells, suffix="_shield_moderator"
        )
        tally_tritium_production_coolant = create_tritium_production_tally(
            coolant_cells, suffix="_coolant"
        )
        tally_C14_production_moderator = create_C14_production_tally(
            moderator_cells, suffix="_moderator"
        )
        tally_C14_production_shield = create_C14_production_tally(
            shield_moderator_cells, suffix="_shield_moderator"
        )
        tally_C14_production_coolant = create_C14_production_tally(
            coolant_cells, suffix="_coolant"
        )
        tally_O16_activation_moderator = create_O16_activation_tally(
            moderator_cells, suffix="_moderator"
        )
        tally_O16_activation_shield = create_O16_activation_tally(
            shield_moderator_cells, suffix="_shield_moderator"
        )
        tally_O16_activation_coolant = create_O16_activation_tally(
            coolant_cells, suffix="_coolant"
        )
        t_flux, t_nufi, t_Enufi = create_fission_energy_weighted_flux_tally(fuel_cells)
        tally_emitter = create_emitter_tally(
            emitter_cells, materials_dict, particle_type, monitored_nuclide
        )
        tally_photovoltaic_flux_band = create_flux_band_tally(
            photovoltaic_cells, "phi_E_photovoltaic"
        )
        t_heat_cells, t_heat_total, t_kapf_total = create_energy_deposition_tallies(
            heat_deposition_cells, use_heating_local=particle_type != "photon"
        )
        dpa_emitter = create_dpa_tally(emitter_cells, suffix="_emitter")
        t_heat_moderator_cells, t_heat_moderator_total, t_kapf_moderator_total = (
            create_energy_deposition_tallies(
                moderator_cells,
                use_heating_local=particle_type != "photon",
                tally_prefix="dep_moderator_",
            )
        )
        # IFP tally: no filters -> global; three scores in one tally
        tally_ifp = openmc.Tally(name="ifp-scores")
        tally_ifp.scores = ["ifp-time-numerator", "ifp-beta-numerator", "ifp-denominator"]

        tallies = openmc.Tallies(
            [
                tally_photovoltaic,
                photovoltaic_flux_tally,
                tally_emitter,
                tally_ifp,
                t_flux,
                t_nufi,
                t_Enufi,
                tally_photovoltaic_flux_band,
                t_heat_cells,
                t_heat_total,
                t_kapf_total,
                t_heat_moderator_cells,
                t_heat_moderator_total,
                t_kapf_moderator_total,
                tally_tritium_production_moderator,
                tally_tritium_production_shield,
                tally_tritium_production_coolant,
                tally_C14_production_moderator,
                tally_C14_production_shield,
                tally_C14_production_coolant,
                tally_O16_activation_moderator,
                tally_O16_activation_shield,
                tally_O16_activation_coolant,
                dpa_emitter,
            ]
            + ([damage_tally] if damage_tally is not None else [])
        )
    diagnostics = run_sim(geometry, settings, materials_dict, tallies, quiet=True)
    print_tallies(
        source_strength,
        emitter_cells,
        sum(cell.volume for cell in photovoltaic_cells),
        photovoltaic_density,
        sum(cell.volume for cell in emitter_cells),
        electric_power,
        batches,
        dose_time,
        ddd_tallies_only=ddd_tallies_only,
        weight_windows_on=bool(getattr(settings, "weight_windows_on", False)),
        transport_incomplete=bool(
            diagnostics["discarded_generations"]
            or diagnostics["periodic_losses"]
            or diagnostics["other_lost_particle_warnings"]
        ),
    )

    # clean_directory()


def xe135_peak_mass_g(
    P_th_W,
    # --- defaults (SI) ---
    thermal_flux=3.7e17,  # n·m^-2·s^-1  (≈3.7e13 n·cm^-2·s^-1 typical PWR)
    E_f_J=200e6 * 1.602176634e-19,  # J per fission (~200 MeV)
    y_I=6.28968e-2,  # I-135 cumulative yield per fission (U-235, thermal)
    t12_I_s=6.57 * 3600.0,  # I-135 half-life (s)
    t12_Xe_s=9.14 * 3600.0,  # Xe-135 half-life (s)
    M_Xe135_kg_per_mol=134.9072075e-3,  # kg·mol^-1
    N_A=6.02214076e23,  # mol^-1
):
    """
    Return the total mass (kg) of Xe-135 in the core at its post-shutdown maximum,
    assuming long full-power operation (I-135 at equilibrium) followed by shutdown.
    Inputs are SI; P_th_W is thermal power in watts.
    """

    # decay constants
    lam_I = math.log(2) / t12_I_s
    lam_Xe = math.log(2) / t12_Xe_s

    # fission rate (#/s)
    F = P_th_W / E_f_J

    # Xe-135 absorption removal rate during full power, r=0.02 is the epithermal index
    sigma_a_xe135 = 2.65e-22
    sigmaPhi = thermal_flux * sigma_a_xe135

    # Equilibrium inventories at power:
    # I0 = y_I * F / lam_I ; Xe0 not needed explicitly for the peak formula below
    I0 = y_I * F / lam_I

    # Time-to-peak after shutdown (Φ → 0) for the long-run steady state:
    # t_peak = ln[ (lam_Xe/lam_I)*((lam_I+sigmaPhi)/(lam_Xe+sigmaPhi)) ] / (lam_Xe - lam_I)
    bracket = (lam_Xe / lam_I) * ((lam_I + sigmaPhi) / (lam_Xe + sigmaPhi))
    t_peak = math.log(bracket) / (lam_Xe - lam_I)

    # At the peak, Xe = (lam_I/lam_Xe)*I(t_peak)
    I_tp = I0 * math.exp(-lam_I * t_peak)
    N_Xe_peak = (lam_I / lam_Xe) * I_tp  # atoms

    # convert atoms -> mass (g)
    m_g = (N_Xe_peak / N_A) * M_Xe135_kg_per_mol * 1e3
    return m_g


def add_xe135_to_geometry(
    geometry, materials_dict, material_choice, core_characteristics
):
    # For all cells in the geometry that have the same material as material_choice.fuel,
    # print their volume and change their composition to add 5% Xenon135 by weight

    # Find the material object for the fuel
    fuel_material = materials_dict[material_choice.fuel]

    # Get all cells in the geometry
    all_cells = [cell for _, cell in geometry.get_all_cells().items()]

    found_cells = []

    # Loop through all cells and find those with the same material as the fuel
    for cell in all_cells:
        # cell.fill can be a Material or a Universe; we want only Material
        if hasattr(cell, "fill") and isinstance(cell.fill, type(fuel_material)):
            if cell.fill is fuel_material:
                xe135 = openmc.Material(name="Xe135")
                xe135.add_nuclide("Xe135", 1.0, "wo")
                xe135.set_density("g/cm3", 12)
                weight_xe135 = xe135_peak_mass_g(core_characteristics.core_power)
                weight_fuel = cell.volume * fuel_material.density
                weight_total = weight_fuel + weight_xe135
                weight_xe135_fraction = weight_xe135 / weight_total
                new_material = openmc.Material.mix_materials(
                    [fuel_material, xe135],
                    [1 - weight_xe135_fraction, weight_xe135_fraction],
                    "wo",
                )
                new_material.name = "Fuel + Xe135"
                materials_dict[new_material.name] = new_material
                cell.fill = new_material
                found_cells.append(cell)
    if len(found_cells) > 1:
        raise ValueError("Found multiple cells with the same fuel material")


def print_core_characteristics(
    core_characteristics: CoreCharacteristics,
):
    print(
        "rotary axle diameter",
        round(core_characteristics.rotary_axle_radius * 2),
        "cm",
    )
    print(
        "vertical core height",
        round(core_characteristics.vertical_core_height, 2),
        "cm",
    )
    print(
        "cold temp",
        round(core_characteristics.cold_temp - 273),
        "°C",
    )
    print(
        "emissive_surface",
        round(core_characteristics.fuel_emissive_area / 1e4, 2),
        "m2",
    )
    print(
        "Radiative flux",
        round(
            core_characteristics.radiative_flux,
        ),
        "W/m2",
    )
    print("core power", round(core_characteristics.core_power / 1e6, 2), "MWth")
    print(
        "core power electric",
        round(core_characteristics.core_power_electric / 1e6, 2),
        "MWe",
    )
    print(
        "photovoltaic power",
        round(core_characteristics.photovoltaic_power / 1e6, 2),
        "MWe",
    )

    print(
        "photovoltaic power density",
        round(core_characteristics.photovoltaic_power_density * 1e4, 2),
        "W/m2",
    )
    print(
        "photovoltaic power per m",
        round(core_characteristics.photovoltaic_power_per_m / 1e6, 2),
        "MWe/m",
    )

    print(
        "photovoltaic area",
        round(core_characteristics.photovoltaic_area / 1e4, 2),
        "m2",
    )

    print("fuel lifetime", core_characteristics.fuel_lifetime, "years")
    print("fuel thickness", round(core_characteristics.fuel_thickness*10, 2), "mm")
