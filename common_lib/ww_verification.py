"""Verify saved neutron windows against the physical InGaAs dose tallies."""

import hashlib
import json
import math
import os
import secrets
import shutil
import tempfile
from dataclasses import asdict
from pathlib import Path

from lxml import etree
import numpy as np
import openmc

from common_lib.simlib import (
    WW_FILE,
    WW_META_FILE,
    generation_track_limit,
    make_sim_settings,
    run_sim,
    save_ww_meta,
    ww_energy_bounds,
)
from common_lib.tallies import create_ingaas_neutron_flux_tally, create_photovoltaic_flux_tally
from common_lib.weight_window_bounds import DEFAULT_HISTORY_SPLITS

MIN_SCORING_BATCHES = 3
MAX_RELATIVE_ERROR = 0.5


def sha256_file(path):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_ww_meta(path=None):
    target = Path(path) if path else Path(WW_META_FILE)
    try:
        meta = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return meta if isinstance(meta, dict) else {}


def transport_fingerprint(geometry, materials, frame, mesh_cm, energy_groups):
    """Hash the transport inputs before any stochastic volumes are attached."""
    digest = hashlib.sha256()
    digest.update(etree.tostring(geometry.to_xml_element()))
    for material in sorted(materials.values(), key=lambda material: material.id):
        digest.update(etree.tostring(material.to_xml_element()))
    transport = {
        "version": 1,
        "frame": asdict(frame) if frame is not None else None,
        "mesh_cm": mesh_cm,
        "energy_groups": energy_groups,
        "generation_track_limit": generation_track_limit(),
        "history_split_limit": DEFAULT_HISTORY_SPLITS,
        "openmc_version": openmc.__version__,
    }
    for key, path in (
        ("openmc_binary", "/usr/local/lib/libopenmc.so"),
        ("cross_section_index", os.environ.get("OPENMC_CROSS_SECTIONS")),
        ("niel_table", "scripts/srniel_GaAs_E722-19_compact.txt"),
    ):
        if path and Path(path).is_file():
            transport[key] = sha256_file(path)
    digest.update(json.dumps(transport, sort_keys=True).encode())
    return digest.hexdigest()


def make_verification_tallies(cells, energy_edges):
    flux = create_ingaas_neutron_flux_tally(cells)
    spectrum = openmc.Tally(name="ingaas_neutron_spectrum")
    spectrum.filters = [*flux.filters, openmc.EnergyFilter(energy_edges)]
    spectrum.scores = ["flux"]
    return openmc.Tallies([
        flux, spectrum, create_photovoltaic_flux_tally(cells, "neutron")
    ])


def refine_scores_support_verification(scores):
    return bool(scores) and all(
        sheet["flux"] > 0
        and sheet["niel_mean"] > 0
        and sheet["relative_error"] is not None
        and sheet["relative_error"] <= MAX_RELATIVE_ERROR
        for sheet in scores
    )


def summarize_trial(cells, batch_scores, flux, spectrum, diagnostics, seed, surface):
    means = batch_scores.mean(axis=0)
    errors = batch_scores.std(axis=0, ddof=1) / math.sqrt(len(batch_scores))
    sheets = []
    for index, cell in enumerate(cells):
        mean = float(means[index])
        error = float(errors[index])
        relative = error / mean if mean > 0 else None
        scores = batch_scores[:, index]
        sheets.append({
            "cell_id": cell.id,
            "name": cell.name,
            "flux": float(flux[index]),
            "flux_by_energy": spectrum[index].tolist(),
            "niel_batch_scores": scores.tolist(),
            "niel_mean": mean,
            "niel_standard_error": error,
            "relative_error": relative,
            "scoring_batches": int(np.count_nonzero(scores > 0)),
            "total_batches": len(scores),
        })
    usable = not (
        diagnostics["periodic_losses"]
        or diagnostics["other_lost_particle_warnings"]
        or diagnostics["discarded_generations"]
    )
    passed = usable and all(
        sheet["flux"] > 0
        and sheet["scoring_batches"] >= MIN_SCORING_BATCHES
        and sheet["relative_error"] is not None
        and sheet["relative_error"] <= MAX_RELATIVE_ERROR
        for sheet in sheets
    )
    return {
        "seed": seed,
        "surface_checkpoints": surface,
        "passed": passed,
        "transport": diagnostics,
        "sheets": sheets,
    }


def read_trial_scores(settings, cells, energy_groups):
    previous = np.zeros(len(cells))
    samples = []
    padding = len(str(settings.batches))
    inactive = settings.inactive or 0
    for batch in range(inactive + 1, settings.batches + 1):
        with openmc.StatePoint(f"statepoint.{batch:0{padding}d}.h5", autolink=False) as sp:
            tally = sp.get_tally(name="photovoltaic_ddd")
            if tally.num_realizations != batch - inactive:
                raise RuntimeError(f"Missing NIEL tally realizations at batch {batch}.")
            total = tally.sum.ravel()
            samples.append(total - previous)
            previous = total
            if batch == settings.batches:
                flux = sp.get_tally(name="ingaas_neutron_flux").mean.ravel()
                spectrum = sp.get_tally(name="ingaas_neutron_spectrum").mean.reshape(
                    len(cells), energy_groups
                )
    return np.asarray(samples), flux, spectrum


def run_trial(geometry, materials, cells, bounds, frame, mesh_cm, energy_groups,
              batches, surface, seed):
    # Resolve the saved map and production settings before entering the private
    # directory. Verification statepoints must not replace the refine artifacts.
    settings = make_sim_settings(
        deterministic=True,
        batches=batches,
        weight_windows="use",
        lower_left_corner=bounds[0],
        upper_right_corner=bounds[1],
        geometry=geometry,
        particle_type="neutron",
        ww_mesh_cm=mesh_cm,
        ww_energy_groups=energy_groups,
        material_frame=frame,
    )
    settings.seed = seed
    settings.weight_window_checkpoints = {"collision": True, "surface": surface}
    settings.output = {"summary": False, "tallies": False}
    settings.sourcepoint = {"write": False}
    active_batches = range(settings.inactive + 1, settings.batches + 1)
    settings.statepoint = {"batches": list(active_batches)}
    edges = ww_energy_bounds(energy_groups)
    tallies = make_verification_tallies(cells, edges)

    original_directory = Path.cwd()
    with tempfile.TemporaryDirectory(prefix="ingaas-verify-") as work:
        try:
            os.chdir(work)
            thread_settings = original_directory / "simsettings.json"
            if thread_settings.exists():
                shutil.copyfile(thread_settings, "simsettings.json")
            diagnostics = run_sim(
                geometry, settings, materials, tallies, quiet=True, split_diagnostics=True
            )
            samples, flux, spectrum = read_trial_scores(settings, cells, energy_groups)
        finally:
            os.chdir(original_directory)
    return summarize_trial(cells, samples, flux, spectrum, diagnostics, seed, surface)


def trials_agree(first, second):
    for a, b in zip(first["sheets"], second["sheets"], strict=True):
        uncertainty = math.hypot(a["niel_standard_error"], b["niel_standard_error"])
        if abs(a["niel_mean"] - b["niel_mean"]) > 3 * uncertainty:
            return False
    return True


def verify_saved_map(meta, geometry, materials, cells, bounds, frame, mesh_cm,
                     energy_groups, batches):
    """Try collision checkpoints and, if needed, compare surface checkpoints."""
    window_hash = sha256_file(WW_FILE)
    if window_hash != meta.get("ww_sha256"):
        raise SystemExit("Weight-window map changed before verification.")
    attempts = []
    approved_surface = None
    trial_batches = max(20, min(int(batches), 30))
    seeds = [secrets.randbelow(2**62 - 1) + 1 for _ in range(2)]
    for surface in (False, True):
        checkpoints = "collision and surface" if surface else "collision only"
        confirmed = []
        for index, seed in enumerate(seeds):
            print(f"InGaAs verification: {checkpoints}, trial {index + 1}, seed {seed}.")
            try:
                trial = run_trial(
                    geometry, materials, cells, bounds, frame, mesh_cm, energy_groups,
                    trial_batches, surface, seed,
                )
            except (OSError, RuntimeError) as error:
                attempts.append({
                    "seed": seed, "surface_checkpoints": surface,
                    "passed": False, "error": str(error),
                })
                print(f"InGaAs verification transport failed: {error}")
                break
            attempts.append(trial)
            for sheet in trial["sheets"]:
                rel = sheet["relative_error"]
                uncertainty = f"{rel:.0%}" if rel is not None else "unresolved"
                print(
                    f"  {sheet['name']} (cell {sheet['cell_id']}): "
                    f"flux {sheet['flux']:.3e}, NIEL {sheet['niel_mean']:.3e}, "
                    f"{sheet['scoring_batches']}/{sheet['total_batches']} scoring batches, "
                    f"relative error {uncertainty}."
                )
            print(f"InGaAs verification trial: {json.dumps(trial, allow_nan=False)}")
            if not trial["passed"]:
                break
            confirmed.append(trial)
        if len(confirmed) == 2 and trials_agree(*confirmed):
            approved_surface = surface
            break
    if sha256_file(WW_FILE) != window_hash:
        raise SystemExit("Weight-window map changed during verification.")
    meta["verification"] = {
        "passed": approved_surface is not None,
        "surface_checkpoints": approved_surface,
        "batches_per_trial": trial_batches,
        "energy_edges_eV": ww_energy_bounds(energy_groups).tolist(),
        "trials": attempts,
    }
    save_ww_meta(meta)
    print("InGaAs verification passed." if approved_surface is not None
          else "InGaAs dose unresolved in verification.")
