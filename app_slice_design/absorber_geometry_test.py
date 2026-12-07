"""Shield-absorber thickness and the solid-wall experiment."""

import unittest

from app_slice_design.geometry import (
    _sector_area_cm2,
    _z_scaling,
    _zone_phi_spans,
    make_app_slice_geometry,
)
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


def _cells(universe, seen: set[int] | None = None) -> list:
    if seen is None:
        seen = set()
    found = []
    for cell in universe.cells.values():
        ident = id(cell)
        if ident in seen:
            continue
        seen.add(ident)
        found.append(cell)
        fill = cell.fill
        if fill is not None and hasattr(fill, "cells"):
            found.extend(_cells(fill, seen))
    return found


def _cell_names(universe) -> list[str]:
    return [cell.name for cell in _cells(universe)]


class AbsorberGeometryTest(unittest.TestCase):
    def test_zero_thickness_has_no_absorber_angle(self):
        present = compute_layout_for_ratio(2.0, 1.0, 1.7, 0.4, 0.3, 0.1)
        absent = compute_layout_for_ratio(2.0, 1.0, 1.7, 0.4, 0.3, 0.0)
        self.assertGreater(present.absorber_angle, 0)
        self.assertEqual(absent.absorber, 0)
        self.assertEqual(absent.absorber_angle, 0)
        self.assertEqual(absent.absorber_area, 0)
        self.assertGreater(absent.opposite_angle, present.opposite_angle)
        self.assertEqual(_zone_phi_spans(absent)["shield_absorber"], [])

    def test_absorber_sector_is_a_solid_wall_through_the_disc(self):
        """Disk void and disc stay defined. In the absorber angle they become absorber."""
        setup = _setup(0.1)
        setup.layers["disk"] = [LayerRow(name="Void", cm=0.2), LayerRow(name="Graphite", cm=0.8)]
        setup.layers["shield_absorber"] = [LayerRow(name="Boron Carbide", cm=1.0)]
        setup.layers["fuel"] = [LayerRow(name="Uranium Dioxide", cm=1.0)]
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
            simulation=AppSliceSimulationParams(conical_pitch=15, n_batches=1, n_threads=1),
        )
        geom = make_app_slice_geometry(config, materials, choice)
        cells = _cells(geom.universe)
        absorber = [cell for cell in cells if cell.name.startswith("shield_absorber_")]
        self.assertEqual(len(absorber), 1)
        self.assertEqual(absorber[0].fill.name, choice.neutron_absorber)
        fuel = [cell for cell in cells if cell.name.startswith("fuel_")]
        self.assertTrue(any(cell.fill.name == choice.fuel for cell in fuel))
        self.assertTrue(any(cell.fill.name == choice.void for cell in fuel))
        self.assertTrue(any(cell.fill.name == choice.emitter for cell in fuel))
        reflector = [cell for cell in cells if cell.name.startswith("reflector_")]
        self.assertEqual(len(reflector), 3)
        layout = geom.layout
        spans = _zone_phi_spans(layout)["shield_absorber"]
        area = _sector_area_cm2(spans, layout.r_inner * 100.0, layout.r_outer * 100.0)
        pitch_cm = 2.0
        expected = area * pitch_cm * _z_scaling(15)
        self.assertLess(abs(absorber[0].volume - expected) / expected, 1e-9)

    def test_layered_absorber_keeps_the_disk_like_the_other_sectors(self):
        setup = _setup(0.1)
        setup.layers["disk"] = [LayerRow(name="Void", cm=0.2), LayerRow(name="Graphite", cm=0.8)]
        setup.layers["shield_absorber"] = [LayerRow(name="Boron Carbide", cm=1.0)]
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
            simulation=AppSliceSimulationParams(
                conical_pitch=15, n_batches=1, n_threads=1, solid_shield_absorber=False,
            ),
        )
        geom = make_app_slice_geometry(config, materials, choice)
        cells = _cells(geom.universe)
        absorber = [cell for cell in cells if cell.name.startswith("shield_absorber_")]
        reflector = [cell for cell in cells if cell.name.startswith("reflector_")]
        self.assertEqual(len(absorber), len(reflector))
        self.assertEqual(
            [cell.fill.name for cell in absorber],
            [choice.neutron_absorber, choice.void, choice.emitter],
        )
        layout = geom.layout
        spans = _zone_phi_spans(layout)["shield_absorber"]
        area = _sector_area_cm2(spans, layout.r_inner * 100.0, layout.r_outer * 100.0)
        plate = next(cell for cell in absorber if cell.fill.name == choice.neutron_absorber)
        expected = area * 1.0 * _z_scaling(15)
        self.assertLess(abs(plate.volume - expected) / expected, 1e-9)

    def test_zero_thickness_omits_absorber_cells(self):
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
        self.assertTrue(any(name.startswith("fuel_") for name in names))
        self.assertTrue(any(name.startswith("tpv_") for name in names))
        self.assertFalse(
            any(name == "hole_absorber" or name.startswith("shield_absorber_") for name in names)
        )
