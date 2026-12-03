"""The material-z inverse matches the cone sheets the geometry builds."""

import math
import unittest

from app_slice_design.geometry import (
    _layer_surface,
    _zone_phi_spans,
    make_app_slice_geometry,
    material_frame_for,
)
from app_slice_design.materials_map import material_choice_from_setup
from app_slice_design.setup import (
    AppSliceRunConfig,
    AppSliceSetup,
    AppSliceSimulationParams,
    LayerRow,
)
from common_lib.material_z import lab_z_on_center_shell, material_z
from common_lib.materials import make_materials


def _setup() -> AppSliceSetup:
    disk = [LayerRow(name="Void", cm=0.2), LayerRow(name="Graphite", cm=0.8), LayerRow(name="Void", cm=0.2)]
    tpv = [
        LayerRow(name="Void", cm=0.05),
        LayerRow(name="InGaAs", cm=0.02),
        LayerRow(name="Graphite", cm=0.93),
        LayerRow(name="InGaAs", cm=0.02),
    ]
    # 0.05+0.02+0.93+0.02 = 1.02, plus disk 1.2 = 2.22. Fuel must match.
    fuel = [LayerRow(name="Uranium Dioxide", cm=1.02)]
    return AppSliceSetup.model_validate(
        {
            "a": 2.0,
            "abs": 0.05,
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
                "disk": disk,
                "fuel": fuel,
                "reflector": [LayerRow(name="Graphite", cm=1.02)],
                "shield_moderator": [LayerRow(name="Graphite", cm=1.02)],
                "shield_absorber": [LayerRow(name="Boron Carbide", cm=1.02)],
                "tpv": tpv,
            },
        }
    )


def _local_point(rho: float, phi: float, z: float) -> tuple[float, float, float]:
    return (rho * math.cos(phi), rho * math.sin(phi), z)


class MaterialZGeometryTest(unittest.TestCase):
    def test_cone_inverse_lands_on_the_sheet_the_surface_uses(self):
        pitch = 15.0
        rho = 320.0
        phi = 0.4
        x, y = _local_point(rho, phi, 0.0)[:2]
        axes = ((0.0, 0.0),)
        for s in (-0.9, -0.04, 0.0, 0.55):
            z = lab_z_on_center_shell(x, y, s, pitch, axes)
            point = _local_point(rho, phi, z)
            # Just below this sheet is the negative side of its cone, just above is not.
            self.assertIn(point, -_layer_surface(s + 1e-4, pitch))
            self.assertNotIn(point, -_layer_surface(s - 1e-4, pitch))
            self.assertAlmostEqual(
                material_z(x, y, z, pitch, 2.22, axes), s, places=8
            )

    def test_ingaas_cell_contains_its_layer_and_not_the_disc(self):
        setup = _setup()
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
        frame = material_frame_for(config, geom.layout)
        sheets = frame.ingaas_cm
        self.assertEqual(len(sheets), 2)
        self.assertTrue(all(abs((b - a) - 0.02) < 1e-9 for a, b in sheets))

        spans = _zone_phi_spans(geom.layout)["tpv"]
        phi0, phi1 = spans[0]
        phi = 0.5 * (phi0 + phi1)
        rho = 0.5 * (geom.layout.r_inner + geom.layout.r_outer) * 100.0
        axis = frame.axes[0]
        cells = []
        seen: set[int] = set()

        def walk(universe):
            for cell in universe.cells.values():
                if id(cell) in seen:
                    continue
                seen.add(id(cell))
                cells.append(cell)
                fill = cell.fill
                if fill is not None and hasattr(fill, "cells"):
                    walk(fill)

        walk(geom.universe)
        ingaas = [
            cell
            for cell in cells
            if cell.name.startswith("tpv_") and getattr(cell.fill, "name", "") == choice.photovoltaic
        ]
        disc = [
            cell
            for cell in cells
            if cell.name.startswith("tpv_") and getattr(cell.fill, "name", "") == choice.emitter
        ]
        self.assertGreaterEqual(len(ingaas), 1)
        self.assertGreaterEqual(len(disc), 1)

        def place(s: float) -> tuple[float, float, float]:
            wx = axis[0] + rho * math.cos(phi)
            wy = axis[1] + rho * math.sin(phi)
            z = lab_z_on_center_shell(wx, wy, s, frame.pitch_deg, frame.axes)
            self.assertAlmostEqual(
                material_z(wx, wy, z, frame.pitch_deg, frame.pitch_cm, frame.axes),
                s,
                places=8,
            )
            # Cell regions live in the slice, whose origin is the column axis.
            return (rho * math.cos(phi), rho * math.sin(phi), z)

        sheet_s = 0.5 * (sheets[0][0] + sheets[0][1])
        disc_s = frame.edges_cm[0] + 1.02 + 0.2 + 0.4  # middle of the 0.8 cm disc
        sheet_point = place(sheet_s)
        disc_point = place(disc_s)
        self.assertTrue(any(sheet_point in cell.region for cell in ingaas))
        self.assertFalse(any(sheet_point in cell.region for cell in disc))
        self.assertTrue(any(disc_point in cell.region for cell in disc))
        self.assertFalse(any(disc_point in cell.region for cell in ingaas))
        self.assertGreater(abs(sheet_s - disc_s), 0.2)
