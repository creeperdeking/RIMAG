"""A zero shield-absorber thickness is left out of the transport geometry."""

from app_slice_design.geometry import _zone_phi_spans, make_app_slice_geometry
from app_slice_design.layout import compute_layout_for_ratio
from app_slice_design.materials_map import material_choice_from_setup
from app_slice_design.setup import AppSliceRunConfig, AppSliceSetup, AppSliceSimulationParams, LayerRow
from common_lib.materials import make_materials


def _setup(absorber_m: float) -> AppSliceSetup:
    return AppSliceSetup.model_validate(
        {
            "a": 2.0,
            "abs": absorber_m,
            "refl": 0.3,
            "b_pct": 50,
            "w": 1.7,
            "ratio_pct": 40,
            "tpv_density": 1,
            "enrichment_pct": 9.7,
            "packing_pct": 20,
            "hm_particle_pct": 30,
            "cylinder_diameter_mm": 10,
            "wall_margin_mm": 0.5,
            "compact_spacing_mm": 1,
            "tpv_eff_pct": 30,
            "stack_m": 1,
            "columns": 1,
            "layers": {
                "disk": [LayerRow(name="Graphite", cm=1)],
                "fuel": [LayerRow(name="Uranium Dioxide", cm=1)],
                "reflector": [LayerRow(name="Graphite", cm=1)],
                "shield_moderator": [LayerRow(name="Graphite", cm=1)],
                "shield_absorber": [LayerRow(name="Boron Carbide", cm=1)],
                "tpv": [LayerRow(name="InGaAs", cm=1)],
            },
        }
    )


def _cell_names(universe) -> list[str]:
    found: list[str] = []
    for cell in universe.cells.values():
        found.append(cell.name)
        fill = cell.fill
        if fill is not None and hasattr(fill, "cells"):
            found.extend(_cell_names(fill))
    return found


def test_zero_thickness_has_no_absorber_angle():
    present = compute_layout_for_ratio(2.0, 1.0, 1.7, 0.4, 0.3, 0.1)
    absent = compute_layout_for_ratio(2.0, 1.0, 1.7, 0.4, 0.3, 0.0)
    assert present.absorber_angle > 0
    assert absent.absorber == 0
    assert absent.absorber_angle == 0
    assert absent.absorber_area == 0
    assert absent.opposite_angle > present.opposite_angle
    assert _zone_phi_spans(absent)["shield_absorber"] == []


def test_zero_thickness_omits_absorber_cells():
    setup = _setup(0.0)
    choice = material_choice_from_setup(setup, "Graphite")
    materials, _, choice = make_materials(
        9.7,
        choice,
        borated_water_moderator_boron_ppm=0.0,
        moderator_density=1.0,
        gadolinium_oxide_in_fuel_proportion=0.0,
    )
    config = AppSliceRunConfig(
        setup=setup,
        simulation=AppSliceSimulationParams(conical_pitch=0, n_batches=1, n_threads=1),
    )
    geom = make_app_slice_geometry(config, materials, choice)
    names = _cell_names(geom.universe)
    assert any(name.startswith("fuel_") for name in names)
    assert any(name.startswith("tpv_") for name in names)
    assert not any(name == "hole_absorber" or name.startswith("shield_absorber_") for name in names)
