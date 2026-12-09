"""Sample rare forward neutron paths for the sheet-resolved InGaAs dose."""

import ctypes
import math
import os
import secrets
import shutil
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import h5py
import numpy as np
import openmc
from scipy.stats import t as student_t

from common_lib.ingaas_pmax import model_ingaas_atoms, pmax_from_damage, replica_mean_and_se
from common_lib.simlib import run_sim, ww_energy_bounds
from common_lib.tallies import (
    _print_ddd_dose,
    _print_photovoltaic_pmax,
    _write_ddd_resultsim,
    create_photovoltaic_damage_tally,
)
from common_lib.run_history import remember_fast_ddd_scores, remember_transport
from common_lib.ww_verification import (
    make_verification_tallies,
    read_trial_scores,
    summarize_trial,
    trials_agree,
)

MIN_BATCHES = 20
# Four times the original batch size, so one rare history is a smaller share
# of its batch. The 10 cm absorber was failing when a single batch held most
# of a sheet's score.
HISTORIES_PER_BATCH = 18_000
FAST_ENERGY_EV = 100_000
FORWARD_COSINE = 0.35
# Fraction of the physical collision rate used by the stretched fast flights.
# Half of the 0.18 used for the 5 cm plate, so a 10 cm plate is about the same
# number of biased mean free paths. The OpenMC mixture still keeps a 20%
# analog component, which bounds each track's weight correction by 5.
COLLISION_RATE_RATIO = 0.09
MAX_COMBINED_RELATIVE_ERROR = 0.20
MAX_BATCH_SHARE = 0.25
BIAS_ENV = "RIMAG_DDD_FLIGHT_BIAS"
TRANSPORT_COUNTERS = ("periodic_losses", "other_lost_particle_warnings", "discarded_generations")


@dataclass(frozen=True)
class DoseBatchGroup:
    scores: np.ndarray
    flux: np.ndarray
    spectrum: np.ndarray
    transport: dict
    # Cell-total damage energy for each batch, eV per source particle.
    damage: np.ndarray
    birth_scores: np.ndarray | None = None


def require_fast_ddd_engine(batches, cells):
    if batches < MIN_BATCHES:
        raise SystemExit(f"[fast-ddd] error batches {MIN_BATCHES}")
    if not cells:
        raise SystemExit("[fast-ddd] error cells")
    try:
        engine = ctypes.CDLL("libopenmc.so")
        version = engine.rimag_ddd_flight_bias_version()
    except (OSError, AttributeError):
        version = 0
    if version != 1:
        raise SystemExit("[fast-ddd] error engine")


def _column_frames(geometry):
    tables = [
        (cell.translation, cell.rotation_matrix if cell.rotation is not None else np.eye(3))
        for cell in geometry.root_universe.cells.values()
        if cell.name.startswith("column_") and cell.fill_type == "universe"
    ]
    if not tables:
        raise SystemExit("[fast-ddd] error columns")
    origins, rotations = zip(*tables, strict=True)
    return np.asarray(origins), np.asarray(rotations)


@contextmanager
def _run_directory(directory):
    directory.mkdir()
    current = Path.cwd()
    if (current / "simsettings.json").is_file():
        shutil.copyfile(current / "simsettings.json", directory / "simsettings.json")
    try:
        os.chdir(directory)
        yield
    finally:
        os.chdir(current)


def _transport_complete(diagnostics):
    return not any(diagnostics[key] for key in TRANSPORT_COUNTERS)


def _run_transport(geometry, settings, materials, tallies=None):
    settings.max_write_lost_particles = 1
    diagnostics = run_sim(geometry, settings, materials, tallies, quiet=True)
    if any(Path.cwd().glob("particle_*.h5")):
        # OpenMC writes this file for a lost track even if the warning wraps
        # across lines or uses different wording.
        diagnostics["other_lost_particle_warnings"] = max(
            1, diagnostics["other_lost_particle_warnings"],
        )
    return diagnostics


def _make_fission_bank(directory, geometry, materials, origins, rotations, seed):
    settings = openmc.Settings()
    # The origin lies in column zero's fuel. Seed the matching point in every
    # column, including when few histories can move from one column to another.
    local_fuel_point = rotations[0] @ -origins[0]
    settings.source = [
        openmc.IndependentSource(space=openmc.stats.Point(origin + rotation.T @ local_fuel_point))
        for origin, rotation in zip(origins, rotations, strict=True)
    ]
    settings.inactive = 100
    settings.batches = settings.inactive + 64
    settings.particles = 2000
    settings.generations_per_batch = 1
    settings.seed = seed
    settings.sourcepoint = {
        "batches": list(range(settings.inactive + 1, settings.batches + 1)),
        "write": True,
        "separate": True,
    }
    settings.statepoint = {"batches": [settings.batches]}
    settings.output = {"summary": False, "tallies": False}
    remember_transport(settings)
    with _run_directory(directory):
        diagnostics = _run_transport(geometry, settings, materials)
        if not _transport_complete(diagnostics):
            raise SystemExit("[fast-ddd] error bankTransport")
        banks = sorted(Path.cwd().glob("source.*.h5"))
        if len(banks) != len(settings.sourcepoint["batches"]):
            raise SystemExit("[fast-ddd] error bankFiles")
        sites = []
        for bank in banks:
            with h5py.File(bank, "r") as source:
                attrs = dict(source.attrs)
                sites.append(source["source_bank"][()])
        with openmc.StatePoint(f"statepoint.{settings.batches}.h5", autolink=False) as sp:
            keff = sp.keff
    shutil.rmtree(directory)
    return np.concatenate(sites), attrs, keff


def _source_proposal(sites, physical, origins, rotations, moderator):
    r = np.column_stack([sites["r"][axis] for axis in "xyz"])
    u = np.column_stack([sites["u"][axis] for axis in "xyz"])
    offset = r[:, None, :] - origins[None, :, :]
    nearest = np.argmin(np.sum(offset[:, :, :2] ** 2, axis=2), axis=1)
    local_y = rotations[nearest, 1, :]
    distance = np.sum(offset[np.arange(len(sites)), nearest] * local_y, axis=1)
    mu = -np.sum(u * local_y, axis=1)
    fast = (sites["E"] >= FAST_ENERGY_EV) & (mu >= FORWARD_COSINE) & (physical > 0)
    if not np.any(fast):
        return physical

    broad = physical[fast] / physical[fast].sum()
    proposal = 0.20 * physical
    if moderator is None:
        proposal[fast] += 0.80 * broad
        return proposal

    # The approximate optical depth guides the source draw only. The physical
    # transport uses the exact geometry and cross sections with p/q weights.
    library = openmc.data.DataLibrary.from_xml()
    energies = sites["E"][fast]
    sigma = np.zeros(len(energies))
    temperature = moderator.temperature or 293.6
    for name, density in moderator.get_nuclide_atom_densities().items():
        path = library.get_by_material(name, "neutron")["path"]
        neutron = openmc.data.IncidentNeutron.from_hdf5(path)
        nearest_temperature = min(neutron.temperatures, key=lambda x: abs(float(x[:-1]) - temperature))
        sigma += density * neutron[1].xs[nearest_temperature](energies)
    depth = sigma * np.maximum(distance[fast], 1.0) / mu[fast]
    optical = broad * np.exp(-0.65 * (depth - depth.min()))
    proposal[fast] += 0.30 * broad + 0.50 * optical / optical.sum()
    return proposal


def _source_birth_mesh(banks):
    # A coarse grid pools the signal across nearby fission sites. Use the same
    # grid for both banks so the learned scores can be combined.
    lower = [min(sites["r"][axis].min() for sites, _ in banks) - 1.0 for axis in "xyz"]
    upper = [max(sites["r"][axis].max() for sites, _ in banks) + 1.0 for axis in "xyz"]
    mesh = openmc.RegularMesh()
    mesh.dimension = (7, 7, 1)
    mesh.lower_left = lower
    mesh.upper_right = upper
    return mesh


def _learn_birth_response(groups):
    measured = np.asarray([group.birth_scores for group in groups])
    totals = measured.sum(axis=2)
    available = np.isfinite(measured).all(axis=2) & (totals > 0)
    if not available.any(axis=0).all():
        return None
    # Give SR-NIEL and Wang equal influence even though their units differ.
    by_response = [
        (measured[valid, response] / totals[valid, response][:, None]).mean(axis=0)
        for response, valid in enumerate(available.T)
    ]
    return np.mean(by_response, axis=0)


def _reweight_by_birth_region(sites, proposal, mesh, response):
    positions = np.column_stack([sites["r"][axis] for axis in "xyz"])
    lower, upper = np.asarray([mesh.lower_left, mesh.upper_right])
    fractions = (positions - lower) / (upper - lower)
    indices = np.floor(fractions * mesh.dimension).astype(int)
    bins = np.ravel_multi_index(indices.T, mesh.dimension, order="F")
    mass = np.bincount(bins, weights=proposal, minlength=response.size)
    boost = np.sqrt(np.divide(response, mass, out=np.zeros_like(response), where=mass > 0))
    guided = proposal * np.clip(boost[bins], 0.5, 3.0)
    # Retain half of the original proposal and limit the boost from a noisy
    # leading score. The source weight below always uses the new probability.
    return 0.5 * proposal + 0.5 * guided / guided.sum()


def _write_guided_source(path, sites, attrs, origins, rotations, moderator, seed, *, birth_guide=None):
    weights = sites["wgt"]
    if not np.all(np.isfinite(weights)) or np.any(weights < 0) or weights.sum() <= 0:
        raise SystemExit("[fast-ddd] error bankWeights")
    physical = weights / weights.sum()
    proposal = _source_proposal(sites, physical, origins, rotations, moderator)
    if birth_guide is not None:
        proposal = _reweight_by_birth_region(sites, proposal, *birth_guide)
    cumulative = np.cumsum(proposal)
    cumulative[-1] = 1.0
    count = 4 * len(sites)
    rng = np.random.default_rng(seed)
    draws = (np.arange(count) + rng.random(count)) / count
    indices = np.searchsorted(cumulative, draws, side="right")
    selected = sites[indices].copy()
    selected["wgt"] = physical[indices] / proposal[indices]
    with h5py.File(path, "w") as source:
        source.attrs.update(attrs)
        source.create_dataset("source_bank", data=selected)


def _run_dose_trial(directory, geometry, materials, cells, bias_ids, source, batches, seed, *, birth_mesh=None):
    settings = openmc.Settings()
    settings.run_mode = "fixed source"
    settings.create_fission_neutrons = False
    settings.source = openmc.FileSource(source)
    settings.batches = batches
    settings.particles = HISTORIES_PER_BATCH
    settings.seed = seed
    settings.sourcepoint = {"write": False}
    settings.output = {"summary": False, "tallies": False}
    settings.statepoint = {"batches": list(range(1, batches + 1))}
    remember_transport(settings)
    edges = ww_energy_bounds(10)
    tallies = make_verification_tallies(cells, edges)
    # MT=444, summed over the InGaAs sheets. The SR-NIEL flux tally stays the
    # MeV/g dose; this score is the Wang remaining-power estimate.
    tallies.append(create_photovoltaic_damage_tally(cells))
    birth_tallies = []
    if birth_mesh is not None:
        birth_filter = openmc.MeshBornFilter(birth_mesh)
        for name in ("photovoltaic_ddd", "InGaAs_damage"):
            detector = next(tally for tally in tallies if tally.name == name)
            tally = openmc.Tally(name=f"{name}_by_birth")
            tally.filters = [birth_filter, *detector.filters]
            tally.scores = detector.scores
            tallies.append(tally)
            birth_tallies.append(tally.name)
    with _run_directory(directory):
        os.environ[BIAS_ENV] = " ".join(map(str, (
            COLLISION_RATE_RATIO, FAST_ENERGY_EV, FORWARD_COSINE, *bias_ids,
        )))
        try:
            diagnostics = _run_transport(geometry, settings, materials, tallies)
        finally:
            del os.environ[BIAS_ENV]
        if not diagnostics["ddd_flight_bias_active"]:
            raise SystemExit("[fast-ddd] error engine")
        samples, flux, spectrum = read_trial_scores(settings, cells, len(edges) - 1)
        damage = _read_damage_batch_scores(settings)
        birth_scores = None
        if birth_tallies:
            with openmc.StatePoint(f"statepoint.{batches}.h5", autolink=False) as sp:
                birth_scores = np.asarray([
                    sp.get_tally(name=name).mean.reshape(birth_filter.num_bins, -1).sum(axis=1)
                    for name in birth_tallies
                ])
    shutil.rmtree(directory)
    return DoseBatchGroup(samples, flux, spectrum, diagnostics, damage, birth_scores)


def _read_damage_batch_scores(settings):
    """One cell-total damage-energy estimate per batch, eV per source."""
    previous = 0.0
    samples = []
    padding = len(str(settings.batches))
    inactive = settings.inactive or 0
    for batch in range(inactive + 1, settings.batches + 1):
        with openmc.StatePoint(f"statepoint.{batch:0{padding}d}.h5", autolink=False) as sp:
            tally = sp.get_tally(name="InGaAs_damage")
            if tally.num_realizations != batch - inactive:
                raise RuntimeError(f"Missing damage-energy realizations at batch {batch}.")
            total = float(np.asarray(tally.sum).sum())
            samples.append(total - previous)
            previous = total
    return np.asarray(samples, dtype=float)


def _ingaas_atoms(cells):
    total = 0.0
    for cell in cells:
        fill = cell.fill
        if not isinstance(fill, openmc.Material):
            raise SystemExit("[fast-ddd] error material")
        density = float(fill.get_mass_density())
        total += model_ingaas_atoms(float(cell.volume), density)
    if not math.isfinite(total) or total <= 0.0:
        raise SystemExit("[fast-ddd] error material")
    return total


def _combined_damage(groups):
    return replica_mean_and_se(_damage_batch_scores(groups))


def _damage_batch_scores(groups):
    return np.asarray([np.concatenate([group.damage for group in replica]) for replica in groups])


def _fast_ddd_pmax(groups, cells, source_strength, dose_time):
    """Wang remaining Pmax from the same trials as the SR-NIEL dose."""
    damage, damage_se = _combined_damage(groups)
    return pmax_from_damage(
        damage, damage_se, float(source_strength), _ingaas_atoms(cells), float(dose_time),
    )


def _batch_targets(limit):
    return sorted({min(limit, max(80, limit // divisor)) for divisor in (4, 2, 1)})


def _summarize_batch_groups(cells, groups, initial_seed):
    samples = np.concatenate([group.scores for group in groups])
    counts = [len(group.scores) for group in groups]
    flux = np.average([group.flux for group in groups], axis=0, weights=counts)
    spectrum = np.average([group.spectrum for group in groups], axis=0, weights=counts)
    diagnostics = {
        key: sum(group.transport[key] for group in groups) for key in TRANSPORT_COUNTERS
    }
    return summarize_trial(cells, samples, flux, spectrum, diagnostics, initial_seed, False), samples


def _score_metrics(samples):
    """Return pooled relative error and largest batch share in each trial."""
    mean = samples.mean(axis=(0, 1))
    se = np.sqrt(np.sum(samples.var(axis=1, ddof=1), axis=0) / samples.shape[1]) / 2
    totals = samples.sum(axis=1)
    relative_error = np.divide(se, mean, out=np.full_like(mean, np.nan), where=mean > 0)
    batch_share = np.divide(
        samples.max(axis=1), totals, out=np.full_like(totals, np.nan), where=totals > 0,
    )
    return relative_error, batch_share


def _dose_check(trials, samples, relative_error, batch_share):
    if not all(_transport_complete(trial["transport"]) for trial in trials):
        return "transport"
    if not all(trial["passed"] for trial in trials):
        return "trialPrecision"
    if not trials_agree(*trials):
        return "agreement"
    # A few huge scores can give an unstable apparent dose even when both
    # replicas have positive means. Check each sheet before combining them.
    if np.any(batch_share > MAX_BATCH_SHARE):
        return "batchConcentration"
    if not np.all(relative_error <= MAX_COMBINED_RELATIVE_ERROR):
        return "pooledPrecision"
    if np.any(np.count_nonzero(samples > 0, axis=1) < samples.shape[1] / 2):
        return "scoringBatches"
    return None


def _report_precision(cells, completed, samples, damage, relative_error, batch_share, unresolved, guided_after):
    def percent(value):
        return f"{100 * value:.1f}" if math.isfinite(value) else "unknown"

    for cell, error, share in zip(cells, relative_error, np.fmax.reduce(batch_share, axis=0), strict=True):
        print(f"[fast-ddd] nielQuality {cell.id} {percent(error)} {percent(share)}", flush=True)
    damage_error, damage_share = _score_metrics(damage[:, :, None])
    print(f"[fast-ddd] wangQuality {percent(damage_error[0])} {percent(np.fmax.reduce(damage_share.ravel()))}", flush=True)
    report = {
        "batches_per_trial": completed,
        "flight_rate_ratio": COLLISION_RATE_RATIO,
        "histories_per_batch": HISTORIES_PER_BATCH,
        "detector_guided_after_batch": guided_after,
        "cell_ids": [cell.id for cell in cells],
        "sr_niel_batch_scores": samples.tolist(),
        "damage_energy_batch_scores_ev_per_source": damage.tolist(),
        "unresolved": unresolved,
    }
    try:
        remember_fast_ddd_scores(report)
    except (OSError, ValueError):
        print("[fast-ddd] archiveUnavailable", flush=True)


def run_fast_ddd(geometry, materials, cells, moderator, batches, source_strength, dose_time, deterministic):
    if any(not cell.volume or not math.isfinite(cell.volume) or cell.volume < 0 for cell in cells):
        raise SystemExit("[fast-ddd] error volume")
    origins, rotations = _column_frames(geometry)
    bias_ids = [
        cell.id for cell in geometry.get_all_cells().values()
        if cell.fill_type == "material" and cell.name.startswith((
            "fuel_", "reflector_", "shield_moderator_", "shield_absorber_",
            "hole_moderator", "hole_shield_moderator", "hole_absorber", "hole_reflector",
        ))
    ]
    if not bias_ids:
        raise SystemExit("[fast-ddd] error shield")
    geometry.export_to_xml()
    openmc.Materials(materials.values()).export_to_xml()

    targets = _batch_targets(batches)
    seeds = (
        (70309, 70457, 70607, 70771, 70943, 71103, 71263, 71453) if deterministic
        else secrets.SystemRandom().sample(range(1, 2**31), 2 + 2 * len(targets))
    )
    groups = [[], []]
    keffs = []
    previous_bias = os.environ.pop(BIAS_ENV, None)
    try:
        with tempfile.TemporaryDirectory(prefix="rimag-fast-ddd-") as temporary:
            work = Path(temporary)
            sources = [work / f"guided-{index}.h5" for index in range(2)]
            banks = []
            for index in range(2):
                print(f"[fast-ddd] source {index + 1}", flush=True)
                sites, attrs, keff = _make_fission_bank(
                    work / "bank", geometry, materials, origins, rotations, seeds[index],
                )
                keffs.append(keff)
                banks.append((sites, attrs))
                _write_guided_source(
                    sources[index], sites, attrs, origins, rotations, moderator, seeds[index],
                )

            completed = 0
            birth_mesh = _source_birth_mesh(banks) if len(targets) > 1 else None
            guided_after = None
            for stage, target in enumerate(targets):
                print(f"[fast-ddd] {'extend' if completed else 'check'} {target} {batches}", flush=True)
                trials, samples = [], []
                for index in range(2):
                    print(f"[fast-ddd] tally {index + 1}", flush=True)
                    group = _run_dose_trial(
                        work / "tally", geometry, materials, cells, bias_ids, sources[index],
                        target - completed, seeds[2 + 2 * stage + index],
                        birth_mesh=birth_mesh if stage == 0 else None,
                    )
                    groups[index].append(group)
                    trial, scores = _summarize_batch_groups(cells, groups[index], seeds[index + 2])
                    trials.append(trial)
                    samples.append(scores)
                    for sheet in trial["sheets"]:
                        error = sheet["relative_error"]
                        error_text = "unknown" if error is None else f"{100 * error:.1f}"
                        print(f"[fast-ddd] sheet {sheet['cell_id']} {sheet['scoring_batches']} {target} {error_text}")
                completed = target
                samples = np.asarray(samples)
                relative_error, batch_share = _score_metrics(samples)
                unresolved = _dose_check(trials, samples, relative_error, batch_share)
                _report_precision(
                    cells, completed, samples, _damage_batch_scores(groups),
                    relative_error, batch_share, unresolved, guided_after,
                )
                if unresolved in (None, "transport"):
                    break
                if stage == 0 and birth_mesh is not None:
                    # The pilot batches keep their original scores. The guide
                    # only changes where subsequent batches sample each bank.
                    response = _learn_birth_response([replica[0] for replica in groups])
                    if response is not None:
                        guided_after = completed
                        print("[fast-ddd] detectorGuide", flush=True)
                        for index, (sites, attrs) in enumerate(banks):
                            _write_guided_source(
                                sources[index], sites, attrs, origins, rotations, moderator, seeds[index],
                                birth_guide=(birth_mesh, response),
                            )
    finally:
        if previous_bias is not None:
            os.environ[BIAS_ENV] = previous_bias

    keff = sum(keffs) / len(keffs)
    print(f"k-effective (Combined) = {keff.nominal_value:.6f} +/- {keff.std_dev:.6f}")
    total_scores = samples.sum(axis=2)
    mean = float(total_scores.mean())
    variances = total_scores.var(axis=1, ddof=1) / completed
    se = float(np.sqrt(variances.sum()) / 2)
    ci_pct = 0.0 if mean > 0 else float("nan")
    if mean > 0 and variances.sum() > 0:
        dof = (completed - 1) * variances.sum() ** 2 / np.sum(variances ** 2)
        # Account for the planned precision checks before stopping early.
        ci_pct = 100 * student_t.ppf(1 - 0.025 / len(targets), dof) * se / mean
    dose = mean * source_strength * dose_time / sum(cell.volume for cell in cells)
    dose_years = dose_time / (365 * 86400)
    if unresolved:
        print(f"[fast-ddd] unresolved {unresolved}")
    _print_ddd_dose(dose, dose_years, ci_pct, bool(unresolved))
    # Same rule as a keff DDD tally: a resolved dose also reports Wang Pmax.
    pmax = None
    if not unresolved:
        pmax = _print_photovoltaic_pmax(
            _fast_ddd_pmax(groups, cells, source_strength, dose_time),
            dose_years,
        )
    _write_ddd_resultsim(
        dose, ci_pct, batches, pmax, unresolved=bool(unresolved),
        kind="fast_ddd", completed_batches=completed,
    )
