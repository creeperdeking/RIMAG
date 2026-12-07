"""Load and validate the JSON payload written by the reactor-slice web app."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, Field


class LayerRow(BaseModel):
    name: str
    cm: float


class AppSliceSetup(BaseModel):
    a: float
    absorber: float = Field(alias="abs")
    refl: float
    b_pct: float
    w: float
    ratio_pct: float
    tpv_density: float
    enrichment_pct: float
    packing_pct: float
    hm_particle_pct: float
    cylinder_diameter_mm: float
    wall_margin_mm: float
    compact_spacing_mm: float
    tpv_eff_pct: float
    # Thermodynamics-tab outputs for one transport period (every column, both
    # faces). The run uses these and does not solve its own temperature or flux.
    shell_temp_c: Optional[float] = None
    period_thermal_w: Optional[float] = Field(default=None, ge=0)
    period_electric_w: Optional[float] = Field(default=None, ge=0)
    tpv_absorbed_w_per_cm2: float = 0.0
    stack_m: float
    columns: float
    fuel_temp_c: float = 1150.0
    reload_fraction: Literal["1/2", "1/3", "1/4", "1/5"] = "1/4"
    dims: bool = True
    layers: Dict[str, List[LayerRow]]

    model_config = {"populate_by_name": True}


class SlabLayerSpec(BaseModel):
    name: str
    cm: float = Field(gt=0)
    role: Literal["reflector", "moderator", "absorber", "detector"]


class AppSliceSimulationParams(BaseModel):
    run_mode: Literal[
        "keff",
        "fast_ddd",
        "keff_notallies",
        "render",
        "depletion",
        "keff_emitter_gamma_source",
        "keff_gamma_dose",
        "norun",
        "slab",
    ] = "keff"
    n_batches: int = 200
    n_threads: int = 10
    nsm_material: str = "Graphite"
    nsm_thickness: float = 25.0
    conical_pitch: float = 15.0
    # The absorber sector is one plate through the disk. Off, that sector is
    # stacked from its own layers and the disk, like the other sectors.
    # Older queue items omit this and keep the solid plate they were built with.
    solid_shield_absorber: bool = True
    particle_type: Literal["neutron", "photon"] = "neutron"
    weight_windows: Literal["no", "use", "generate", "seed", "refine"] = "no"
    survival_biasing: bool = False
    dose_time: float = 10.0
    print_core_characteristics: bool = True
    boron_concentration_ppm: float = Field(default=0.0, ge=0)
    # Elemental boron by mass mixed into every neutron-shield material.
    # The boron-carbide wedge is unchanged. Zero leaves the shields as they are.
    shield_boron_ppm: float = Field(default=0.0, ge=0)
    # When true, keff tallies are only the photovoltaic SR-NIEL DDD flux tally.
    ddd_tallies_only: bool = True
    # MAGIC weight-window mesh / groups for seed and refine passes.
    ww_mesh_cm: float = Field(default=15.0, gt=0)
    ww_energy_groups: int = Field(default=10, ge=1, le=200)
    # Internal queue fields. A manual seed/refine still only generates a map.
    ww_autorefine_id: str | None = None
    ww_autorefine_pass: int = Field(default=0, ge=0)
    ww_verify_at_coverage: float | None = Field(default=None, ge=0, le=1)
    ww_required_sha256: str | None = None
    # Whole-stack thermal power [MW]. When set, the modeled period uses its
    # height share of this value instead of the thermodynamics-tab period heat,
    # so two geometries can be compared at the same stack power. Absent or
    # non-positive means the tab's period heat.
    thermal_power_mw: Optional[float] = None
    # Fixed-source slab. The layers are the chord drawn in the Fast simulation
    # dialog, fuel side first. The runner adds the void score itself.
    slab_particles: int = Field(default=8000, ge=1, le=1_000_000)
    slab_layers: List[SlabLayerSpec] = Field(default_factory=list)
    # Present only when a favorite re-runs a recorded transport. Absent on
    # ordinary queue items, which keep choosing these values in code.
    particles: Optional[int] = Field(default=None, ge=1)
    generations_per_batch: Optional[int] = Field(default=None, ge=1)
    inactive: Optional[int] = Field(default=None, ge=0)
    seed: Optional[int] = None
    max_history_splits: Optional[int] = Field(default=None, ge=1)
    max_generation_tracks: Optional[int] = Field(default=None, ge=0)
    ww_archive: Optional[str] = None


class AppSliceRunConfig(BaseModel):
    setup: AppSliceSetup
    simulation: AppSliceSimulationParams = Field(default_factory=AppSliceSimulationParams)


def equilibrium_enrichment_pct(fresh_pct: float, reload_fraction: str) -> tuple[float, float]:
    """U-235 weight percent for an n-batch core, linear from fresh to zero.

    ``reload_fraction`` is ``1/n``. Enrichment falls in proportion to burnup
    and is gone at discharge, and every batch makes the same power. The first
    value is the core average just after a reload. The second is the core
    average just before the next reload. Transport uses the first.
    """
    numerator, denominator = str(reload_fraction).split("/")
    n = float(denominator) / float(numerator)
    fresh = float(fresh_pct)
    after_reload = fresh * (n + 1.0) / (2.0 * n)
    before_reload = fresh * (n - 1.0) / (2.0 * n)
    return after_reload, before_reload


def load_app_slice_run_config(path: str | Path) -> AppSliceRunConfig:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return AppSliceRunConfig.model_validate(data)
