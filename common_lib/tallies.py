import json
import openmc
from typing import List, Literal, Optional, Tuple
import scipy.constants as cst
from common_lib.ingaas_pmax import (
    format_pmax_lines,
    model_ingaas_atoms,
    pmax_from_damage,
)
from common_lib.ingaas_score import (
    UNKNOWN,
    IngaasScoreCorrection,
    correction_from_meta,
    format_score_scale_line,
)
from common_lib.materials import MonitoredNuclide
import numpy as np


def get_srniel_table():
    # --- 1.  Load the SR-NIEL table -----------------------------
    # Assume the first two columns are Energy [MeV] and NIEL [MeV cm2 g-1]
    E_MeV, NIEL_MeV_cm2_g = np.loadtxt(
        "scripts/srniel_GaAs_E722-19_compact.txt", usecols=(0, 1), unpack=True
    )

    # --- 2.  Convert energies to eV for OpenMC ------------------
    E_eV = E_MeV * 1.0e6

    return E_eV, NIEL_MeV_cm2_g


def create_photovoltaic_heating_absorption_tally(
    photovoltaic_cells: List[openmc.Cell],
    particle_type: Literal["neutron", "photon"],
    monitored_nuclide: MonitoredNuclide = None,
):
    tally = openmc.Tally(name="photovoltaic")
    tally.filters = [
        openmc.CellFilter(photovoltaic_cells),
        openmc.ParticleFilter(particle_type),
    ]
    if monitored_nuclide is not None:
        tally.nuclides = [monitored_nuclide.nuclide]
    tally.scores = [
        "(n,gamma)",
        "heating",
    ]  # careful, changing the order can mess up output
    return tally


def create_tritium_production_tally(
    cells: List[openmc.Cell],
    suffix: str = "",
):
    tally = openmc.Tally(name=f"tritium_production{suffix}")
    tally.filters = [
        openmc.CellFilter(cells),
        openmc.ParticleFilter("neutron"),
    ]
    tally.scores = ["H3-production"]
    return tally

def create_C14_production_tally(
    cells: List[openmc.Cell],
    suffix: str = "",
):
    tally = openmc.Tally(name=f"C14_production{suffix}")
    tally.filters = [
        openmc.CellFilter(cells),
        openmc.ParticleFilter("neutron"),
    ]
    tally.nuclides = ["N14", "O17", "N15", "O16"] # could not add C13 because not in library
    tally.scores   = ["(n,p)", "(n,a)", "(n,d)", "(n,3He)"]
    return tally


def create_O16_activation_tally(
    cells: List[openmc.Cell],
    suffix: str = "",
):
    tally = openmc.Tally(name=f"O16_activation{suffix}")
    tally.filters = [
        openmc.CellFilter(cells),
        openmc.ParticleFilter("neutron"),
    ]
    tally.nuclides = ["O16"]
    tally.scores = ["(n,p)"]
    return tally


def create_photovoltaic_gamma_heating_tally(
    photovoltaic_cells: List[openmc.Cell],
):
    """Photon kerma in every InGaAs sheet. Heating is eV per source neutron."""
    tally = openmc.Tally(name="photovoltaic_gamma_dose")
    tally.filters = [
        openmc.CellFilter(photovoltaic_cells),
        openmc.ParticleFilter("photon"),
    ]
    tally.scores = ["heating"]
    return tally


def cumulative_kgy(
    heating_ev: float,
    ev_per_joule: float,
    mass_g: float,
    source_strength: float,
    dose_time_s: float,
) -> float:
    """Cumulative kGy. ``ev_per_joule`` is the CODATA joule–eV relationship (eV/J).

    OpenMC ``heating`` is eV per source particle, summed over the InGaAs cells.
    1 kGy = 1 J/g, so joules per source × neutrons/s / grams × seconds is kGy.
    """
    if ev_per_joule <= 0 or mass_g <= 0:
        return float("nan")
    joules_per_source = heating_ev / ev_per_joule
    return joules_per_source * source_strength / mass_g * dose_time_s


def create_photovoltaic_flux_tally(
    photovoltaic_cells: List[openmc.Cell],
    particle_type: Literal["neutron", "photon"],
):
    E_eV, D_norm = get_srniel_table()
    tally = openmc.Tally(name="photovoltaic_ddd")
    tally.filters = [
        openmc.CellFilter(photovoltaic_cells),
        openmc.ParticleFilter(particle_type),
        openmc.EnergyFunctionFilter(E_eV, D_norm),
    ]
    tally.scores = [
        "flux",
    ]
    return tally


def create_ingaas_neutron_flux_tally(cells):
    tally = openmc.Tally(name="ingaas_neutron_flux")
    tally.filters = [openmc.CellFilter(cells), openmc.ParticleFilter("neutron")]
    tally.scores = ["flux"]
    return tally


def create_photovoltaic_damage_tally(
    photovoltaic_cells: List[openmc.Cell],
):
    """Total neutron damage energy in the InGaAs cells, eV per source particle.

    No energy filter: the score is ENDF MT=444 summed over the cell. Several
    InGaAs layers come back as one bin each and are added in post-processing.
    """
    tally = openmc.Tally(name="InGaAs_damage")
    tally.filters = [
        openmc.CellFilter(photovoltaic_cells),
        openmc.ParticleFilter("neutron"),
    ]
    tally.scores = ["damage-energy"]
    return tally


def create_emitter_tally(
    emitter_cells: List[openmc.Cell],
    materials_dict,
    particle_type: Literal["neutron", "photon"],
    monitored_nuclide: MonitoredNuclide = None,
):
    tally = openmc.Tally(name="emitter")
    tally.filters = [
        openmc.CellFilter(emitter_cells),
        openmc.ParticleFilter(particle_type),
    ]
    tally.scores = [
        "(n,gamma)",
    ]  # careful, changing the order can mess up output
    if monitored_nuclide is not None:
        tally.nuclides = [monitored_nuclide.nuclide]
    return tally


def get_energy_bands():
    E_bands = np.array([0.0, 0.625, 1.0e5, 2.0e7])
    return E_bands


def create_fission_energy_weighted_flux_tally(
    fuel_cells: List[openmc.Cell],
):
    E_bands = get_energy_bands()
    t_flux = openmc.Tally(name="phi_E")
    t_flux.filters = [
        openmc.CellFilter(fuel_cells),
        openmc.ParticleFilter("neutron"),
        openmc.EnergyFilter(E_bands),
    ]
    t_flux.scores = ["flux"]
    # --- build tallies ---
    t_nufi = openmc.Tally(name="nufis_E")
    t_nufi.filters = t_flux.filters
    t_nufi.scores = ["nu-fission"]

    Egrid = np.logspace(-5, np.log10(2e7), 1200)  # eV
    Efunc = openmc.EnergyFunctionFilter(Egrid, Egrid)  # y(E)=E

    t_Enufi = openmc.Tally(name="E_nufi")
    t_Enufi.filters = [
        openmc.CellFilter(fuel_cells),
        openmc.ParticleFilter("neutron"),
        Efunc,
    ]
    t_Enufi.scores = ["nu-fission"]
    return t_flux, t_nufi, t_Enufi


def create_flux_band_tally(
    cells: List[openmc.Cell],
    tally_name: str = "phi_E_cell",
):
    """
    Flux-by-energy for one cell, binned into thermal / epithermal / fast.
    Returns (t_flux, E_bands_eV).
    """
    E_bands_eV = get_energy_bands()

    t_flux = openmc.Tally(name=tally_name)
    t_flux.filters = [
        openmc.CellFilter(cells),
        openmc.ParticleFilter("neutron"),
        openmc.EnergyFilter(E_bands_eV),
    ]
    t_flux.scores = [
        "flux"
    ]  # track-length flux per energy bin (integral over each bin)

    return t_flux


def create_dpa_tally(
    cells: List[openmc.Cell],
    suffix: str = "",
):
    # all materials present in that cell (handles universes/lattices too)
    mats_in_cell = [mat for cell in cells for mat in cell.get_all_materials().values()]

    # expand to real nuclide names (e.g., "C12", "C13") and deduplicate
    nuclide_names = sorted({n for m in mats_in_cell for n in m.get_nuclides()})
    cell_filter = openmc.CellFilter(cells)  # the cell you care about
    t_dam = openmc.Tally(name=f"damage-energy_cell{suffix}")
    t_dam.filters = [cell_filter]
    t_dam.scores = ["damage-energy"]  # MT=444
    t_dam.nuclides = nuclide_names

    return t_dam


def calculate_dpa(
    sp: openmc.StatePoint,
    tally_name: str,
    source_strength: float,
    cells: List[openmc.Cell],
):
    t_dam = sp.get_tally(name=tally_name)
    T_eV_per_source = t_dam.get_values(scores=["damage-energy"], value="mean").ravel()
    T_eV = T_eV_per_source * source_strength
    Ed_eV = {
        "Fe56": 40.0,
        "Cr52": 40.0,
        "Ni58": 40.0,
        "C0": 24,
        "W182": 90.0,
        "W183": 90.0,
        "W184": 90.0,
        "W186": 90.0,
        "Mo92": 68.0,
        "Mo94": 68.0,
        "Mo95": 68.0,
        "Mo96": 68.0,
        "Mo97": 68.0,
        "Mo98": 68.0,
        "Mo100": 68.0,
        "Zr90": 40.0,
        "Zr91": 40.0,
        "Zr92": 40.0,
        "Zr94": 40.0,
        "Zr96": 40.0,
        "Ti46": 30.0,
        "Ti47": 30.0,
        "Ti48": 30.0,
        "Ti49": 30.0,
        "Ti50": 30.0,
    }
    nucs = t_dam.nuclides

    # Get number of atoms of each nuclide in the cell’s material (or number density × volume)
    mat = list(cells[0].get_all_materials().values())[0]
    atoms = mat.get_nuclide_atoms(
        volume=sum(cell.volume for cell in cells)
    )  # returns dict {nuc: atoms}
    dpa_rate_by_nuc = {}
    for nuc, Tdot in zip(nucs, T_eV):
        if nuc in Ed_eV and atoms.get(nuc, 0.0) > 0.0:
            dpa_rate_by_nuc[nuc] = (
                0.8 * Tdot / (2.0 * Ed_eV[nuc]) / atoms[nuc]
            )  # [1/s]'
        else:
            print(f"❌ Nuclide {nuc} not found in Ed_eV, aborting DPA calculation")
            return 0.0

    N_tot = sum(atoms.get(n, 0.0) for n in nucs if n in Ed_eV)
    dpa_rate_cell = (
        sum(dpa_rate_by_nuc[n] * atoms[n] for n in dpa_rate_by_nuc) / N_tot
    )  # [1/s]

    return dpa_rate_cell * 365 * 24 * 60 * 60


def flux_band_percentages(
    sp: openmc.StatePoint, tally_name: str, E_bands_eV: np.ndarray
):
    """
    Compute % of total flux in each energy band for the given tally.
    Uses tally arithmetic so uncertainties are correctly propagated.
    Returns (labels, pct_mean, pct_sd).
    """
    # Keep EnergyFilter for binwise values; remove only the CellFilter.
    phi_bins = sp.get_tally(name=tally_name).summation(
        filter_type=openmc.CellFilter, remove_filter=True
    )
    # Scalar total over all energy bins.
    phi_total = (
        sp.get_tally(name=tally_name)
        .summation(filter_type=openmc.CellFilter, remove_filter=True)
        .summation(filter_type=openmc.EnergyFilter, remove_filter=True)
    )

    # Derived tally: per-bin fraction = phi_bins / phi_total (vector / scalar)
    frac = phi_bins / phi_total

    pct_mean = 100.0 * frac.mean.ravel()
    pct_sd = 100.0 * frac.std_dev.ravel()

    # Human-friendly labels
    labels = [
        f"[{E_bands_eV[i]:.3g}, {E_bands_eV[i + 1]:.3g}) eV"
        for i in range(len(E_bands_eV) - 1)
    ]
    return labels, pct_mean, pct_sd


def create_energy_deposition_tallies(
    cells: List[openmc.Cell],
    *,
    tally_prefix: str = "dep_",
    use_heating_local: bool = False,
):
    """
    Tallies for energy deposition fractions in a set of cells.

    - dep_heat_cells: heating (or heating-local) in the specified cells
    - dep_heat_total: global heating (or heating-local)
    - dep_kapf_total: global kappa-fission (recoverable fission energy)

    Parameters
    ----------
    cells : list of openmc.Cell
        Cells where you want to measure deposited heat.
    tally_prefix : str
        Prefix for tally names.
    use_heating_local : bool
        True for neutron-only runs (credits γ energy locally).
        False when transporting photons (credits where γ actually deposits).

    Returns
    -------
    tuple[openmc.Tally, openmc.Tally, openmc.Tally]
    """
    heat_score = "heating-local" if use_heating_local else "heating"

    # Heat deposited in the target cells (all particles; don't add ParticleFilter)
    t_heat_cells = openmc.Tally(name=f"{tally_prefix}heat_cells")
    t_heat_cells.filters = [openmc.CellFilter(cells)]
    t_heat_cells.scores = [heat_score]

    # Total deposited heat over the whole geometry (no filters)
    t_heat_total = openmc.Tally(name=f"{tally_prefix}heat_total")
    t_heat_total.scores = [heat_score]

    # Total recoverable fission energy produced (no spatial filter)
    t_kapf_total = openmc.Tally(name=f"{tally_prefix}kapf_total")
    t_kapf_total.filters = [openmc.ParticleFilter("neutron")]
    t_kapf_total.scores = ["kappa-fission"]

    return t_heat_cells, t_heat_total, t_kapf_total


def deposition_percentages(sp: openmc.StatePoint, tally_prefix: str = "dep_"):
    """
    Compute deposited-heat percentages using tally arithmetic (with uncertainties).

    Returns
    -------
    dict with:
      - agg_pct_of_kapf_mean, agg_pct_of_kapf_sd
      - agg_pct_of_heat_mean, agg_pct_of_heat_sd
      - per_cell: list of (cell_id, pct_of_kapf_mean, sd, pct_of_heat_mean, sd)
    """
    name = lambda s: f"{tally_prefix}{s}"

    # Fetch tallies
    heat_cells = sp.get_tally(name=name("heat_cells"))  # has CellFilter
    heat_total = sp.get_tally(name=name("heat_total"))  # scalar
    kapf_total = sp.get_tally(name=name("kapf_total"))  # scalar

    # Aggregate over the provided cell list
    heat_cells_sum = heat_cells.summation(
        filter_type=openmc.CellFilter, remove_filter=True
    )

    # Fractions via tally arithmetic (keeps uncertainty correct)
    agg_frac_of_kapf = heat_cells_sum / kapf_total
    agg_frac_of_heat = heat_cells_sum / heat_total

    results = {
        "agg_pct_of_kapf_mean": 100.0 * agg_frac_of_kapf.mean.item(),
        "agg_pct_of_kapf_sd": 100.0 * agg_frac_of_kapf.std_dev.item(),
        "agg_pct_of_heat_mean": 100.0 * agg_frac_of_heat.mean.item(),
        "agg_pct_of_heat_sd": 100.0 * agg_frac_of_heat.std_dev.item(),
        "per_cell": [],
    }

    # Per-cell breakdown (relative to global totals)
    # Keep CellFilter to preserve one value per cell
    per_cell_frac_kapf = heat_cells / kapf_total
    per_cell_frac_heat = heat_cells / heat_total

    # Pull cell IDs from the filter for labeling
    cell_filter = next(
        f for f in heat_cells.filters if isinstance(f, openmc.CellFilter)
    )
    cell_ids = list(cell_filter.bins)

    mean_kapf = 100.0 * per_cell_frac_kapf.mean.ravel()
    sd_kapf = 100.0 * per_cell_frac_kapf.std_dev.ravel()
    mean_heat = 100.0 * per_cell_frac_heat.mean.ravel()
    sd_heat = 100.0 * per_cell_frac_heat.std_dev.ravel()

    for cid, mk, sk, mh, sh in zip(cell_ids, mean_kapf, sd_kapf, mean_heat, sd_heat):
        results["per_cell"].append(
            {
                "cell_id": int(cid),
                "pct_of_kapf_mean": float(mk),
                "pct_of_kapf_sd": float(sk),
                "pct_of_heat_mean": float(mh),
                "pct_of_heat_sd": float(sh),
            }
        )

    return results


def calculate_tritium_production(
    sp: openmc.StatePoint, source_strength, electric_power, tally_name: str
):
    """
    Calculate tritium production in Ci/year/GWe.
    """
    curie_per_mol_tritium = 2.9e4  # Ci/mol
    t_tritium_production = sp.get_tally(name=tally_name)
    # Get mean and std_dev for the tally
    mean_val = t_tritium_production.get_values(scores=["(n,Xt)"], value="mean").sum()
    std_val = t_tritium_production.get_values(scores=["(n,Xt)"], value="std_dev").sum()
    # Calculate tritium production and its standard deviation
    factor = (
        source_strength
        / electric_power
        / cst.Avogadro
        * 365
        * 24
        * 60
        * 60
        * 1e9
        * curie_per_mol_tritium
    )
    tritium_production = mean_val * factor
    tritium_production_sd = std_val * factor
    return tritium_production, tritium_production_sd

def calculate_C14_production(
    sp: openmc.StatePoint, source_strength, electric_power, tally_name: str
):
    """
    Calculate C14 production in Ci/year/GWe by summing all pathways that yield 14C.
    Assumes `tally_name` contains bins for the listed (nuclide, score) pairs.
    """

    # Specific activity of pure C-14 (Ci/mol):  lambda * N_A / 3.7e10
    # Using T_1/2 = 5730 y gives ~62.43 Ci/mol
    curie_per_mol_c14 = 62.432885931801984

    t = sp.get_tally(name=tally_name)
    # App-slice coolant can be an empty cell list (no Void-2 region). OpenMC
    # still writes the tally, but get_pandas_dataframe() divides by zero on an
    # empty CellFilter. Treat that as zero production, same as tritium.
    if any(len(getattr(filt, "bins", [])) == 0 for filt in t.filters):
        return 0.0, 0.0
    if getattr(t, "mean", None) is None or t.mean.size == 0:
        return 0.0, 0.0

    # Must match create_C14_production_tally score names (OpenMC uses (n,a)/(n,3He)).
    valid_pairs = (
        ("N14", "(n,p)"),    # 14N(n,p)14C
        ("O17", "(n,a)"),    # 17O(n,α)14C
        ("N15", "(n,d)"),    # 15N(n,d)14C
        ("O16", "(n,3He)"),  # 16O(n,3He)14C
    )  # could not add C13 because not in library

    mean_val = 0.0
    std_val = 0.0
    for nuclide, score in valid_pairs:
        mean_val += t.get_values(nuclides=[nuclide], scores=[score], value="mean").sum()
        std_val += t.get_values(nuclides=[nuclide], scores=[score], value="std_dev").sum()

    # Convert reactions/source → (Ci/year)/GWe, matching your tritium normalization
    factor = (
        source_strength        # source particles per second
        / electric_power       # per GWe (will multiply by 1e9 below)
        / cst.Avogadro
        * 365 * 24 * 60 * 60   # seconds/year
        * 1e9                  # W per GWe (keeps your existing convention)
        * curie_per_mol_c14    # Ci/mol for C-14
    )

    c14_production = mean_val * factor
    c14_production_sd = std_val * factor
    return c14_production, c14_production_sd


def calculate_N16_production(
    sp: openmc.StatePoint, source_strength, electric_power, tally_name: str
):
    """
    Calculate N16 production in MBq/s/GWe.
    """
    mbq_per_mol_N16 = 5.85e16  # MBq/mol
    N16_production = sp.get_tally(name=tally_name)
    mean_val = N16_production.get_values(scores=["(n,p)"], value="mean").sum()
    std_val = N16_production.get_values(scores=["(n,p)"], value="std_dev").sum()
    factor = source_strength / electric_power / cst.Avogadro * 1e9 * mbq_per_mol_N16
    N16_production = mean_val * factor
    N16_production_sd = std_val * factor
    return N16_production, N16_production_sd


def print_tritium_production(sp: openmc.StatePoint, source_strength, electric_power):
    """
    Print tritium production in Ci/year/GWe.
    """
    tritium_production_shield, tritium_production_shield_sd = (
        calculate_tritium_production(
            sp,
            source_strength,
            electric_power,
            "tritium_production_shield_moderator",
        )
    )
    tritium_production_moderator, tritium_production_moderator_sd = (
        calculate_tritium_production(
            sp, source_strength, electric_power, "tritium_production_moderator"
        )
    )
    tritium_production_coolant, tritium_production_coolant_sd = (
        calculate_tritium_production(
            sp, source_strength, electric_power, "tritium_production_coolant"
        )
    )

    print(
        f"tritium production moderator: {tritium_production_moderator:.2e} Ci/year/GWe ± {tritium_production_moderator_sd:.2e} Ci/year/GWe"
    )
    print(
        f"tritium production shield: {tritium_production_shield:.2e} Ci/year/GWe ± {tritium_production_shield_sd:.2e} Ci/year/GWe"
    )
    print(
        f"tritium production coolant: {tritium_production_coolant:.2e} Ci/year/GWe ± {tritium_production_coolant_sd:.2e} Ci/year/GWe"
    )

def print_C14_production(sp: openmc.StatePoint, source_strength, electric_power):
    """
    Print C14 production in Ci/year/GWe.
    """
    C14_production_shield, C14_production_shield_sd = (
        calculate_C14_production(
            sp,
            source_strength,
            electric_power,
            "C14_production_shield_moderator",
        )
    )
    C14_production_moderator, C14_production_moderator_sd = (
        calculate_C14_production(
            sp, source_strength, electric_power, "C14_production_moderator"
        )
    )
    C14_production_coolant, C14_production_coolant_sd = (
        calculate_C14_production(
            sp, source_strength, electric_power, "C14_production_coolant"
        )
    )

    print(
        f"C14 production moderator: {C14_production_moderator:.2e} Ci/year/GWe ± {C14_production_moderator_sd:.2e} Ci/year/GWe"
    )
    print(
        f"C14 production shield: {C14_production_shield:.2e} Ci/year/GWe ± {C14_production_shield_sd:.2e} Ci/year/GWe"
    )
    print(
        f"C14 production coolant: {C14_production_coolant:.2e} Ci/year/GWe ± {C14_production_coolant_sd:.2e} Ci/year/GWe"
    )


def print_N16_production(sp: openmc.StatePoint, source_strength, electric_power):
    """
    Print N16 production in MBq/s/GWe.
    """
    N16_production_moderator, N16_production_moderator_sd = calculate_N16_production(
        sp, source_strength, electric_power, "O16_activation_moderator"
    )
    N16_production_shield, N16_production_shield_sd = calculate_N16_production(
        sp, source_strength, electric_power, "O16_activation_shield_moderator"
    )
    N16_production_coolant, N16_production_coolant_sd = calculate_N16_production(
        sp, source_strength, electric_power, "O16_activation_coolant"
    )
    print(
        f"N16 production moderator: {N16_production_moderator:.2e} MBq/s/GWe ± {N16_production_moderator_sd:.2e} MBq/s/GWe"
    )
    print(
        f"N16 production shield: {N16_production_shield:.2e} MBq/s/GWe ± {N16_production_shield_sd:.2e} MBq/s/GWe"
    )
    print(
        f"N16 production coolant: {N16_production_coolant:.2e} MBq/s/GWe ± {N16_production_coolant_sd:.2e} MBq/s/GWe"
    )


def _tally_scalar(tally: openmc.Tally, scores: List[str], value: str) -> float:
    """Collapse OpenMC tally bins to one scalar (sum).

    CellFilter over multiple InGaAs layers returns one bin per cell; callers
    pass the total cell volume, so the scores must be summed first.
    """
    arr = np.asarray(tally.get_values(scores=scores, value=value), dtype=float)
    return float(arr.sum())


def _tally_scalar_mean_sd(
    tally: openmc.Tally, scores: List[str]
) -> Tuple[float, float]:
    mean = _tally_scalar(tally, scores, "mean")
    sd_arr = np.asarray(tally.get_values(scores=scores, value="std_dev"), dtype=float)
    # Uncorrelated-bin RSS; fine for a single reported CI on the sum.
    sd = float(np.sqrt(np.sum(np.square(sd_arr))))
    return mean, sd


def _json_sci(value: float) -> str:
    if value is None or not np.isfinite(value):
        return "null"
    return f"{float(value):.6e}"


def _write_ddd_resultsim(
    yearly_ddd_photovoltaic: float,
    yearly_ddd_photovoltaic_ci95_pct: float,
    batches: int,
    pmax: Optional[dict] = None,
    unresolved: bool = False,
    kind: str | None = None,
    completed_batches: int | None = None,
) -> None:
    ddd_ci95p = (
        yearly_ddd_photovoltaic_ci95_pct / 100
        if np.isfinite(yearly_ddd_photovoltaic_ci95_pct)
        else None
    )
    with open("resultsim.json", "w") as f:
        f.write("{\n")
        if kind is not None:
            f.write(f'  "kind": {json.dumps(kind)},\n')
        if completed_batches is not None:
            f.write(f'  "completed_batches_per_trial": {completed_batches},\n')
        f.write(f'  "ddd": [{yearly_ddd_photovoltaic:.4e}],\n')
        f.write(f'  "ddd_unresolved": {json.dumps(unresolved)},\n')
        if ddd_ci95p is None:
            f.write('  "ddd_ci95p": null,\n')
        else:
            f.write(f'  "ddd_ci95p": {ddd_ci95p},\n')
        if pmax is not None:
            ci = pmax["ci95_pct"]
            ci_fraction = ci / 100 if np.isfinite(ci) else None
            f.write(f'  "pmax_remaining": [{_json_sci(pmax["remaining"])}],\n')
            if ci_fraction is None:
                f.write('  "pmax_ci95p": null,\n')
            else:
                f.write(f'  "pmax_ci95p": {_json_sci(ci_fraction)},\n')
            f.write(f'  "pmax_fluence_m2": [{_json_sci(pmax["fluence_m2"])}],\n')
            f.write(
                '  "pmax_outside": '
                + ("true" if pmax["outside"] else "false")
                + ",\n"
            )
            f.write(f'  "pmax_fast": [{_json_sci(pmax["fast_remaining"])}],\n')
            f.write(
                f'  "pmax_truncated": [{_json_sci(pmax["truncated_remaining"])}],\n'
            )
        f.write(f'  "n_batches": {batches}\n')
        f.write("}\n")


def _write_gamma_resultsim(
    gamma_kgy: float,
    gamma_ci95_pct: float,
    dose_years: float,
    batches: int,
    score: IngaasScoreCorrection = UNKNOWN,
) -> None:
    ci = gamma_ci95_pct / 100 if np.isfinite(gamma_ci95_pct) else None
    payload = {
        "kind": "gamma_dose",
        "gamma_kgy": [float(f"{gamma_kgy:.4e}")],
        "gamma_ci95p": None if ci is None else float(f"{ci:.6e}"),
        "gamma_years": None if not np.isfinite(dose_years) else float(f"{dose_years:.6g}"),
        "n_batches": int(batches),
    }
    if score.applied:
        payload["ingaas_score_scale"] = float(f"{score.factor:.6g}")
        if score.reached is not None and score.voxels is not None:
            payload["ingaas_reached"] = score.reached
            payload["ingaas_voxels"] = score.voxels
    with open("resultsim.json", "w", encoding="utf-8") as handle:
        json.dump(payload, handle, indent=2)
        handle.write("\n")


def _load_ingaas_score_correction(weight_windows_on: bool) -> IngaasScoreCorrection:
    """The mesh correction for this tally. Analog runs stay at 1.

    ``weight_windows_meta.json`` is left on disk by the last build. A run
    that did not apply those windows still transports the whole sheet, so
    the missed-cell fraction must not raise that dose.
    """
    if not weight_windows_on:
        return UNKNOWN
    try:
        with open("weight_windows_meta.json", encoding="utf-8") as handle:
            meta = json.load(handle)
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return UNKNOWN
    return correction_from_meta(meta)


def _print_ingaas_score_note(
    score: IngaasScoreCorrection,
    weight_windows_on: bool,
) -> None:
    """Say how empty mesh cells were handled for the dose just printed."""
    if not weight_windows_on:
        return
    line = format_score_scale_line(score)
    if line is not None:
        print(line)
        print(
            "Empty InGaAs mesh cells scored nothing. "
            f"This dose is multiplied by {score.factor:.4g} "
            "so the scored cells stand in for the whole sheet."
        )
        return
    if score.status == "complete":
        return
    if score.status == "empty":
        print(
            "No InGaAs mesh cell was reached. "
            "The dose is left as scored."
        )
        return
    print(
        "If any InGaAs weight-window cell is empty, it scores no neutrons. "
        "This dose divides by the full InGaAs volume, so those cells bias it down."
    )


def _print_photovoltaic_gamma_dose(
    sp: openmc.StatePoint,
    source_strength,
    photovoltaic_slice_volume,
    photovoltaic_density,
    dose_time,
    batches,
    score: IngaasScoreCorrection = UNKNOWN,
    weight_windows_on: bool = False,
) -> None:
    tally = sp.get_tally(name="photovoltaic_gamma_dose")
    heating_ev, heating_sd = _tally_scalar_mean_sd(tally, ["heating"])
    mass_g = float(photovoltaic_slice_volume) * float(photovoltaic_density)
    if not np.isfinite(mass_g) or mass_g <= 0:
        raise SystemExit(
            "InGaAs gamma dose has no photovoltaic mass. "
            "The InGaAs cells have no volume."
        )
    ev_per_joule = float(cst.value("joule-electron volt relationship"))
    kgy = score.factor * cumulative_kgy(
        heating_ev, ev_per_joule, mass_g, float(source_strength), float(dose_time)
    )
    dose_years = dose_time / (365 * 24 * 60 * 60) if dose_time else float("nan")
    ci95_pct = (
        100 * 1.96 * heating_sd / heating_ev if heating_ev != 0 else float("nan")
    )
    ci_text = f"{ci95_pct:.2f}" if np.isfinite(ci95_pct) else "nan"
    print("--------------------------------")
    print(f"Keff: {sp.keff:.6e}")
    print(f"Source strength: {source_strength:.4e} neutrons/second")
    print(
        f"InGaAs mass: {mass_g:.4e} g "
        f"(photon heating summed over every sheet)"
    )
    print("--------------------------------")
    # 1 kGy = 1000 Gy. The Gy line is what the result panel shows.
    # The kGy line stays so an older reader of this log still finds the dose.
    gy = kgy * 1000.0
    print(
        f"InGaAs gamma dose: {kgy:.4e} kGy "
        f"over {dose_years:g} years "
        f"(± {ci_text}%, 95% CI)"
    )
    print(
        f"InGaAs dose: {gy:.4e} Gy "
        f"over {dose_years:g} years "
        f"(± {ci_text}%, 95% CI)"
    )
    _print_ingaas_score_note(score, weight_windows_on)
    print("--------------------------------")
    _write_gamma_resultsim(kgy, ci95_pct, dose_years, batches, score)


def _photovoltaic_pmax_report(
    sp: openmc.StatePoint,
    source_strength,
    photovoltaic_slice_volume,
    photovoltaic_density,
    dose_time,
    score: IngaasScoreCorrection = UNKNOWN,
):
    """Wang remaining Pmax from the InGaAs damage-energy tally, or None."""
    try:
        tally = sp.get_tally(name="InGaAs_damage")
    except LookupError:
        return None
    except Exception:
        return None
    td, td_sd = _tally_scalar_mean_sd(tally, ["damage-energy"])
    # Same mesh correction as the SR-NIEL dose. Mean and error scale together,
    # then the Wang curve is evaluated at the corrected fluence.
    td *= score.factor
    td_sd *= score.factor
    n_atoms = model_ingaas_atoms(
        float(photovoltaic_slice_volume), float(photovoltaic_density)
    )
    return pmax_from_damage(
        td, td_sd, float(source_strength), n_atoms, float(dose_time)
    )


def _print_photovoltaic_pmax(report, dose_years) -> Optional[dict]:
    """Print the power line next to the SR-NIEL dose. Skip a zero tally."""
    if report is None:
        return None
    if report["zero_tally"]:
        print(
            "InGaAs damage-energy tally is zero. "
            "Check that In, Ga and As have MT=444 in the library."
        )
        return None
    main, sensitivity = format_pmax_lines(report, dose_years)
    print(main)
    print(sensitivity)
    return report


def _print_photovoltaic_ddd(
    sp: openmc.StatePoint,
    source_strength,
    photovoltaic_slice_volume,
    photovoltaic_density,
    dose_time,
    batches,
    transport_incomplete: bool = False,
) -> None:
    ddd_photovoltaic = sp.get_tally(name="photovoltaic_ddd")
    normalized_ddd_photovoltaic, normalized_ddd_photovoltaic_sd = _tally_scalar_mean_sd(
        ddd_photovoltaic, ["flux"]
    )
    # EnergyFunctionFilter × flux → (MeV/g)·cm³ per source particle; /V → MeV/g/s.
    # Mesh-window coverage is not a measurement of scored sheet volume.
    absolute_ddd_photovoltaic = (
        normalized_ddd_photovoltaic
        * source_strength
        / photovoltaic_slice_volume
    )  # MeV/g/s
    # dose_time is exposure length in seconds (e.g. 10 y → 10·365·86400 s).
    # Product is cumulative DDD over that exposure, not a per-year rate.
    ddd_over_dose_time = absolute_ddd_photovoltaic * dose_time  # MeV/g
    dose_years = dose_time / (365 * 24 * 60 * 60) if dose_time else float("nan")
    yearly_ddd_photovoltaic_ci95_pct = (
        100 * 1.96 * normalized_ddd_photovoltaic_sd / normalized_ddd_photovoltaic
        if normalized_ddd_photovoltaic != 0
        else float("nan")
    )
    unresolved = transport_incomplete or not np.all(ddd_photovoltaic.mean > 0)
    print("--------------------------------")
    print(f"Keff: {sp.keff:.6e}")
    print(f"Source strength: {source_strength:.4e} neutrons/second")
    print("--------------------------------")
    print("photovoltaic")
    _print_ddd_dose(ddd_over_dose_time, dose_years, yearly_ddd_photovoltaic_ci95_pct, unresolved)
    pmax = None
    if not unresolved:
        pmax = _print_photovoltaic_pmax(
            _photovoltaic_pmax_report(
                sp, source_strength, photovoltaic_slice_volume, photovoltaic_density,
                dose_time, UNKNOWN,
            ),
            dose_years,
        )
    print("--------------------------------")
    _write_ddd_resultsim(
        ddd_over_dose_time, yearly_ddd_photovoltaic_ci95_pct, batches, pmax,
        unresolved=unresolved,
    )


def _print_ddd_dose(dose, years, ci_pct, unresolved):
    if unresolved:
        print("InGaAs DDD unresolved: insufficient sheet scores or incomplete transport.")
        return
    print(f"Displacement damage: {dose:.4e} MeV/g over {years:g} years (± {ci_pct:.2f}%, 95% CI)")


def print_tallies(
    source_strength,
    emitter_cells,
    photovoltaic_slice_volume,
    photovoltaic_density,
    emitter_slice_volume,
    electric_power,
    batches,
    dose_time,
    ddd_tallies_only: bool = False,
    gamma_dose_only: bool = False,
    weight_windows_on: bool = False,
    transport_incomplete: bool = False,
):
    sp = openmc.StatePoint(f"statepoint.{batches}.h5")
    k_eff = sp.keff  # keff (mean)
    score = _load_ingaas_score_correction(weight_windows_on)

    if gamma_dose_only:
        _print_photovoltaic_gamma_dose(
            sp,
            source_strength,
            photovoltaic_slice_volume,
            photovoltaic_density,
            dose_time,
            batches,
            score,
            weight_windows_on,
        )
        return

    if ddd_tallies_only:
        _print_photovoltaic_ddd(
            sp,
            source_strength,
            photovoltaic_slice_volume,
            photovoltaic_density,
            dose_time,
            batches,
            transport_incomplete,
        )
        return

    photovolatic = sp.get_tally(name="photovoltaic")
    ddd_photovoltaic = sp.get_tally(name="photovoltaic_ddd")
    fluence_emitter = sp.get_tally(name="emitter")
    ifp_scores = sp.get_tally(name="ifp-scores")

    results_heat_used = deposition_percentages(sp)
    print(
        f"useful heating percentages: {results_heat_used['agg_pct_of_heat_mean']:.2f}%"
    )
    results_heat_moderator = deposition_percentages(sp, tally_prefix="dep_moderator_")
    print(
        f"heating moderator percentages: {results_heat_moderator['agg_pct_of_heat_mean']:.2f}%"
    )

    print_tritium_production(sp, source_strength, electric_power)
    print_C14_production(sp, source_strength, electric_power)
    print_N16_production(sp, source_strength, electric_power)

    ###### Compute energy distribution in the fuel ######

    # --- binwise ν-fission fractions (this is the new bit) ---
    # Keep the EnergyFilter so we still have per-bin values
    nufi_byE = sp.get_tally(name="nufis_E").summation(
        filter_type=openmc.CellFilter, remove_filter=True
    )

    # Bin integrals (one per energy bin)
    nufi_vals = nufi_byE.mean.ravel()  # shape (nbins,)
    nufi_sum = nufi_vals.sum()
    nufi_pct = 100.0 * nufi_vals / nufi_sum

    # (Optional) rough 1σ on percentages via simple error propagation (ignores covariance)
    nufi_sd = nufi_byE.std_dev.ravel()
    nufi_sum_sd = np.sqrt((nufi_sd**2).sum())
    nufi_pct_sd = 100.0 * np.sqrt(
        (nufi_sd / nufi_sum) ** 2 + (nufi_vals * nufi_sum_sd / nufi_sum**2) ** 2
    )

    # Nice labels
    E_bands = get_energy_bands()
    labels = [
        f"[{E_bands[i]:.3g}, {E_bands[i + 1]:.3g}) eV" for i in range(len(E_bands) - 1)
    ]
    print("--------------------------------")
    print("Fission energy distribution")
    for lab, p in zip(labels, nufi_pct):
        print(f"{lab}: {p:.2f}%")
    print("--------------------------------")

    ######
    labels, pct_mean, pct_sd = flux_band_percentages(sp, "phi_E_photovoltaic", E_bands)
    print("--------------------------------")
    print("Flux band percentages in photovoltaic")
    for lab, p in zip(labels, pct_mean):
        print(f"{lab}: {p:.2f}%")
    print("--------------------------------")

    # Get normalized flux (MeV/g/source particle); sum over InGaAs cell bins.
    normalized_ddd_photovoltaic, normalized_ddd_photovoltaic_sd = _tally_scalar_mean_sd(
        ddd_photovoltaic, ["flux"]
    )

    # Get absorption in photovoltaic
    normalized_absorption_photovoltaic = _tally_scalar(
        photovolatic, ["(n,gamma)"], "mean"
    )
    # Get absorption in emitter
    normalized_absorption_emitter = _tally_scalar(
        fluence_emitter, ["(n,gamma)"], "mean"
    )

    # Get heating in photovoltaic
    heating_photovoltaic = (
        _tally_scalar(photovolatic, ["heating"], "mean")
        / cst.value("joule-electron volt relationship")
    )  # J/particle

    mass_photovoltaic = photovoltaic_slice_volume * photovoltaic_density  # g

    # Calculate heating rate in photovoltaic
    heating_rate_photovoltaic = (
        heating_photovoltaic * source_strength / mass_photovoltaic
    )  # kGy/s
    yearly_heating_rate_photovoltaic = (
        heating_rate_photovoltaic * dose_time * score.factor
    )  # kGy/year

    # EnergyFunctionFilter × flux → (MeV/g)·cm³ per source; /V → MeV/g/s.
    absolute_ddd_photovoltaic = (
        normalized_ddd_photovoltaic
        * source_strength
        / photovoltaic_slice_volume
    )
    # dose_time is exposure in seconds → cumulative MeV/g over that period.
    ddd_over_dose_time = absolute_ddd_photovoltaic * dose_time
    dose_years = dose_time / (365 * 24 * 60 * 60) if dose_time else float("nan")
    yearly_ddd_photovoltaic_ci95_pct = (
        100 * 1.96 * normalized_ddd_photovoltaic_sd / normalized_ddd_photovoltaic
        if normalized_ddd_photovoltaic != 0
        else float("nan")
    )
    unresolved = transport_incomplete or not np.all(ddd_photovoltaic.mean > 0)

    absorption_photovoltaic = (
        normalized_absorption_photovoltaic
        * source_strength
        / photovoltaic_slice_volume
        * score.factor
    )
    absorption_emitter = (
        normalized_absorption_emitter * source_strength / emitter_slice_volume
    )

    # Calculate beta-eff
    S_time = float(ifp_scores.get_values(scores=["ifp-time-numerator"], value="mean"))
    S_beta = float(ifp_scores.get_values(scores=["ifp-beta-numerator"], value="mean"))
    S_den = float(ifp_scores.get_values(scores=["ifp-denominator"], value="mean"))
    beta_eff = S_beta / S_den
    Lambda_eff = S_time / (S_den * k_eff)

    print("--------------------------------")
    print(f"Keff: {k_eff:.6e}")
    print(f"beta_eff: {beta_eff:.6e}")
    print(f"Lambda_eff : {Lambda_eff:.6e} seconds")
    print("--------------------------------")

    print("--------------------------------")
    print(f"Source strength: {source_strength:.4e} neutrons/second")
    print("--------------------------------")
    print("photovoltaic")
    _print_ddd_dose(ddd_over_dose_time, dose_years, yearly_ddd_photovoltaic_ci95_pct, unresolved)
    pmax = None
    if not unresolved:
        pmax = _print_photovoltaic_pmax(
            _photovoltaic_pmax_report(
                sp, source_strength, photovoltaic_slice_volume, photovoltaic_density,
                dose_time, UNKNOWN,
            ),
            dose_years,
        )
    print(
        f"Absorption: {absorption_photovoltaic * dose_time:.4e} neutrons/cm3 "
        f"over {dose_years:g} years"
    )
    print(
        f"Dose: {yearly_heating_rate_photovoltaic:.4e} kGy "
        f"over {dose_years:g} years"
    )
    print("--------------------------------")

    print("emitter")
    dpa_emitter = calculate_dpa(
        sp, "damage-energy_cell_emitter", source_strength, emitter_cells
    )
    print(f"dpa emitter: {dpa_emitter:.2e} dpa/year")
    print(
        f"Absorption: {absorption_emitter * dose_time:.4e} neutrons/cm3 "
        f"over {dose_years:g} years"
    )
    print("--------------------------------")

    _write_ddd_resultsim(
        ddd_over_dose_time, yearly_ddd_photovoltaic_ci95_pct, batches, pmax,
        unresolved=unresolved,
    )
