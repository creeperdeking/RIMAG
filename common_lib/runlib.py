from __future__ import annotations

from pathlib import Path

import openmc
import openmc.deplete
from typing import Any, List, Dict, Literal, Optional
from common_lib.fast_ddd import require_fast_ddd_engine, run_fast_ddd
from common_lib.materials import MonitoredNuclide
from common_lib.run_history import TransportReplay, archived_weight_window, remember_transport
from common_lib.simlib import (
    WW_FILE,
    add_xe135_to_geometry,
    calculate_source_strength,
    make_sim_photon_from_cells,
    make_sim_settings,
    print_core_characteristics,
    print_depletion_result,
    render_geometry,
    run_depletion_until_keff_below_one,
    run_keff_sim,
    run_sim_with_tallies,
    run_weight_window_pass,
    stochastic_volume_calculation,
    write_ww_meta,
)
from common_lib.ww_verification import (
    read_ww_meta,
    refine_scores_support_verification,
    sha256_file,
    transport_fingerprint,
    verify_saved_map,
)

type RunMode = Literal[
    "keff",
    "fast_ddd",
    "keff_notallies",
    "render",
    "depletion",
    "keff_emitter_gamma_source",
    "keff_gamma_dose",
    "norun",
]

type UseWeightWindows = Literal["use", "generate", "no", "seed", "refine"]
type ParticleType = Literal["photon", "neutron"]


def start_program(
    run_mode: RunMode,
    calculate_core_characteristics: Any,
    universe: openmc.Universe,
    geometry: openmc.Geometry,
    colors: Dict[Any, Any],
    materials_dict: Dict[str, openmc.Material],
    batches: float,
    weight_windows: UseWeightWindows,
    particle_type: ParticleType,
    tracked_cells: Dict[str, List[openmc.Cell]],
    material_choice: Dict[str, openmc.Material],
    emitter_gamma_rate: float,  # particle per cm3
    monitored_nuclide: MonitoredNuclide,
    emitter_gamma_energy_MeV: float,
    add_xe135: bool,
    dose_time: float,
    print_characteristics=True,
    deterministic=False,
    bounding_box=None,
    render_view: Optional[Dict[str, Any]] = None,
    survival_biasing: bool = True,
    ww_mesh_cm: float = 10.0,
    ww_energy_groups: int = 10,
    ddd_tallies_only: bool = False,
    material_frame=None,
    ww_autorefine_id: str | None = None,
    ww_autorefine_pass: int = 0,
    ww_verify_at_coverage: float | None = None,
    ww_required_sha256: str | None = None,
    transport_replay: TransportReplay | None = None,
):
    ### Calculate core characteristics

    def cells_for(role: str) -> List[openmc.Cell]:
        return list(tracked_cells.get(role, []))

    photovoltaic_cells = cells_for(material_choice.photovoltaic)
    if run_mode == "fast_ddd":
        require_fast_ddd_engine(batches, photovoltaic_cells)
        weight_windows = "no"
    if ww_autorefine_id and (particle_type != "neutron" or not photovoltaic_cells):
        raise SystemExit("Autorefine needs neutron transport and at least one InGaAs cell.")
    ww_path = Path(WW_FILE)
    meta_file = None
    if transport_replay is not None and transport_replay.ww_archive and weight_windows == "use":
        ww_path = archived_weight_window(transport_replay.ww_archive)
        meta_file = ww_path.with_name("weight_windows_meta.json")
        print(f"Weight windows: loading the archived map {ww_path}")
    meta = read_ww_meta(meta_file) if weight_windows != "no" else {}
    provenance = None
    use_surface_checkpoints = False
    if weight_windows != "no":
        fingerprint = transport_fingerprint(
            geometry, materials_dict, material_frame, ww_mesh_cm, ww_energy_groups
        )
        provenance = {"transport_fingerprint": fingerprint}
        saved_fingerprint = meta.get("transport_fingerprint")
        window_hash = sha256_file(ww_path) if ww_path.is_file() else None
        same_map = window_hash is not None and window_hash == meta.get("ww_sha256")
        compatible = same_map and saved_fingerprint == fingerprint
        if weight_windows == "refine" and (
            (ww_autorefine_id and not compatible)
            or (saved_fingerprint and not compatible)
        ):
            print("Weight-window map has no matching transport fingerprint. Seeding a new map.")
            weight_windows = "seed"
        if (
            weight_windows == "refine"
            and meta.get("last_pass") == "refine"
            and "ww_generated_id" not in meta
            and (meta.get("verification") or {}).get("passed") is not True
        ):
            print("Legacy refine map has no verified dose or generated-map ID. Seeding a new map.")
            weight_windows = "seed"
        if weight_windows == "use":
            verification = meta.get("verification") or {}
            if ww_required_sha256 is not None and (
                window_hash != ww_required_sha256 or not compatible or not verification.get("passed")
            ):
                raise SystemExit("The queued keff run needs its verified weight-window map and matching transport inputs.")
            if ww_required_sha256 is not None and batches < verification["batches_per_trial"]:
                raise SystemExit(
                    f"The verified map needs at least {verification['batches_per_trial']} keff batches "
                    "to match the verification history budget."
                )
            if saved_fingerprint and not compatible:
                raise SystemExit("The saved weight windows do not match these transport inputs. Seed a new map.")
            if not saved_fingerprint and window_hash is not None:
                print("Weight windows: using a legacy map without a transport fingerprint.")
            use_surface_checkpoints = (
                compatible and run_mode == "keff" and particle_type == "neutron"
                and verification.get("passed") is True
                and verification.get("surface_checkpoints") is True
            )
        if ww_autorefine_id:
            provenance.update({
                "autorefine_id": ww_autorefine_id,
                "autorefine_pass": ww_autorefine_pass,
            })

    core_characteristics = None
    if run_mode != "keff_notallies" and run_mode != "render" or print_characteristics:
        # Only material cells need volumes (mass / power). Universe-filled parents
        # (boundary_layer, column, …) are large/thin wedges of the sample box.
        material_cells = [
            cell
            for _, cell in geometry.get_all_cells().items()
            if isinstance(cell.fill, openmc.Material)
        ]
        geometry = stochastic_volume_calculation(
            material_cells,
            geometry,
            materials_dict,
            bounding_box=bounding_box,
        )

        core_characteristics = calculate_core_characteristics()

        print("Tracked cells mass:")
        for name, cells in tracked_cells.items():
            if name not in materials_dict or not cells:
                continue
            slice_volume = sum((cell.volume or 0.0) for cell in cells)
            density = materials_dict[name].density
            volume = slice_volume  # cm3 / slice
            mass = density * volume  # g / slice
            power = getattr(core_characteristics, "core_power_electric", 0.0) or 0.0
            mass_per_kW = mass / power if power else float("inf")

            print(
                f"'{name} ({', '.join([cell.name for cell in cells])})': mass per kW = {mass_per_kW:.2f} kg/kW"
            )

    if add_xe135 and core_characteristics is not None:
        add_xe135_to_geometry(
            geometry,
            materials_dict,
            material_choice,
            core_characteristics,
        )

    if print_characteristics:
        print_core_characteristics(core_characteristics)

    if run_mode == "fast_ddd":
        cells_by_name = {cell.name: cell for cell in geometry.get_all_cells().values()}
        guide_cell = cells_by_name.get("hole_shield_moderator") or cells_by_name.get("hole_moderator")
        moderator = guide_cell.fill if guide_cell else materials_dict[material_choice.neutron_shield_moderator]
        run_fast_ddd(
            geometry, materials_dict, photovoltaic_cells, moderator, int(batches),
            calculate_source_strength(core_characteristics.core_power), dose_time, deterministic,
        )
        return

    if bounding_box is None:
        raise ValueError("bounding_box is required")
    lower_left_corner, upper_right_corner = bounding_box

    if weight_windows in ("generate", "seed", "refine"):
        settings = make_sim_settings(
            deterministic=deterministic,
            batches=batches,
            weight_windows=weight_windows,
            lower_left_corner=lower_left_corner,
            upper_right_corner=upper_right_corner,
            geometry=geometry,
            particle_type=particle_type,
            survival_biasing=survival_biasing,
            ww_mesh_cm=ww_mesh_cm,
            ww_energy_groups=ww_energy_groups,
            material_frame=material_frame,
            ww_path=ww_path,
            transport_replay=transport_replay,
        )
        remember_transport(settings)
        generated_map_id, refine_scores = run_weight_window_pass(
            geometry, settings, materials_dict,
            photovoltaic_cells=photovoltaic_cells if ww_autorefine_id else (),
        )
        if refine_scores:
            provenance["ingaas_refine_scores"] = refine_scores
        meta = write_ww_meta(
            pass_kind=getattr(settings, "_rimag_ww_kind", None)
            or ("seed" if weight_windows in ("generate", "seed") else "refine"),
            generated_map_id=generated_map_id,
            mesh_cm=ww_mesh_cm,
            energy_groups=ww_energy_groups,
            batches=int(settings.batches),
            material_frame=material_frame,
            provenance=provenance,
        )
        coverage = meta.get("ingaas_reach_fraction") or 0
        if ww_autorefine_id and ww_verify_at_coverage is not None and (
            coverage >= ww_verify_at_coverage
            or refine_scores_support_verification(refine_scores)
        ):
            verify_saved_map(
                meta, geometry, materials_dict, photovoltaic_cells, bounding_box,
                material_frame, ww_mesh_cm, ww_energy_groups, batches,
            )
        # seed / refine stop here so the UI can iterate deep shields.
        # generate keeps the old one-shot behaviour: seed then tally with WW.
        if weight_windows in ("seed", "refine"):
            print(
                "Weight-window pass finished. "
                "Run refine again to push deeper, or set weight_windows=use for tallies."
            )
            return
        weight_windows = "use"

    settings = make_sim_settings(
        deterministic=deterministic,
        batches=batches,
        weight_windows=weight_windows,
        lower_left_corner=lower_left_corner,
        upper_right_corner=upper_right_corner,
        geometry=geometry,
        particle_type="neutron" if run_mode == "keff_gamma_dose" else particle_type,
        survival_biasing=survival_biasing,
        ww_mesh_cm=ww_mesh_cm,
        ww_energy_groups=ww_energy_groups,
        transport_photons=run_mode == "keff_gamma_dose",
        material_frame=material_frame,
        ww_path=ww_path,
        transport_replay=transport_replay,
    )
    if use_surface_checkpoints:
        settings.weight_window_checkpoints = {"collision": True, "surface": True}
        print("Weight windows: applying verified collision and surface checkpoints.")

    # The photon-source mode replaces these settings before it transports.
    if run_mode not in ("render", "keff_emitter_gamma_source"):
        remember_transport(
            settings,
            archive_weight_windows=weight_windows == "use",
        )

    ### Run simulation

    moderator_cells = cells_for(material_choice.moderator)

    if run_mode == "keff":
        run_sim_with_tallies(
            geometry=geometry,
            settings=settings,
            materials_dict=materials_dict,
            photovoltaic_cells=cells_for(material_choice.photovoltaic),
            photovoltaic_density=materials_dict[material_choice.photovoltaic].density,
            emitter_cells=cells_for(material_choice.emitter),
            fuel_cells=cells_for(material_choice.fuel),
            moderator_cells=moderator_cells,
            shield_moderator_cells=cells_for(material_choice.neutron_shield_moderator),
            electric_power=core_characteristics.core_power_electric,
            heat_deposition_cells=[
                *cells_for(material_choice.emitter),
                *cells_for(material_choice.fuel),
                *cells_for(material_choice.fuel_cladding),
            ],
            source_strength=calculate_source_strength(core_characteristics.core_power),
            batches=batches,
            particle_type=particle_type,
            monitored_nuclide=monitored_nuclide,
            coolant_cells=cells_for(material_choice.coolant),
            dose_time=dose_time,
            ddd_tallies_only=ddd_tallies_only,
        )

    if run_mode == "keff_gamma_dose":
        if core_characteristics is None:
            raise SystemExit("InGaAs gamma dose needs the slice thermal power.")
        run_sim_with_tallies(
            geometry=geometry,
            settings=settings,
            materials_dict=materials_dict,
            photovoltaic_cells=cells_for(material_choice.photovoltaic),
            photovoltaic_density=materials_dict[material_choice.photovoltaic].density,
            emitter_cells=cells_for(material_choice.emitter),
            fuel_cells=cells_for(material_choice.fuel),
            moderator_cells=moderator_cells,
            shield_moderator_cells=cells_for(material_choice.neutron_shield_moderator),
            electric_power=core_characteristics.core_power_electric,
            heat_deposition_cells=[
                *cells_for(material_choice.emitter),
                *cells_for(material_choice.fuel),
                *cells_for(material_choice.fuel_cladding),
            ],
            source_strength=calculate_source_strength(core_characteristics.core_power),
            batches=batches,
            particle_type="neutron",
            monitored_nuclide=monitored_nuclide,
            coolant_cells=cells_for(material_choice.coolant),
            dose_time=dose_time,
            gamma_dose_only=True,
        )

    if run_mode == "keff_notallies":
        run_keff_sim(geometry, settings, materials_dict)

    if run_mode == "keff_emitter_gamma_source":
        emitter_cells = cells_for(material_choice.emitter)
        settings = make_sim_photon_from_cells(
            emitter_cells,
            gamma_E_MeV=emitter_gamma_energy_MeV,
            deterministic=deterministic,
            batches=batches,
            transport_replay=transport_replay,
        )
        remember_transport(settings)
        run_sim_with_tallies(
            geometry=geometry,
            settings=settings,
            materials_dict=materials_dict,
            photovoltaic_cells=cells_for(material_choice.photovoltaic),
            photovoltaic_density=materials_dict[material_choice.photovoltaic].density,
            emitter_cells=emitter_cells,
            fuel_cells=cells_for(material_choice.fuel),
            moderator_cells=moderator_cells,
            shield_moderator_cells=cells_for(material_choice.neutron_shield_moderator),
            coolant_cells=cells_for(material_choice.coolant),
            electric_power=core_characteristics.core_power_electric,
            heat_deposition_cells=[
                *emitter_cells,
                *cells_for(material_choice.fuel),
                *cells_for(material_choice.fuel_cladding),
            ],
            source_strength=emitter_gamma_rate
            * sum((cell.volume or 0.0) for cell in emitter_cells),
            batches=batches,
            particle_type="photon",
            monitored_nuclide=monitored_nuclide,
            dose_time=dose_time,
            ddd_tallies_only=ddd_tallies_only,
        )

    if run_mode == "render":
        if render_view is None:
            raise ValueError("render_view is required for render")
        disk_radius = float(render_view["universe_radius"])
        universe_height = float(render_view.get("universe_height", disk_radius * 1.5))
        origin = tuple(render_view.get("origin", (0.0, 0.0, 0.0)))
        render_geometry(
            universe,
            universe_radius=disk_radius,
            universe_height=universe_height,
            pixels=(5000, 5000),
            basis="xy",
            origin=origin,
            geometry=geometry,
            colors=colors,
            materials_dict=materials_dict,
        )

    if run_mode == "depletion":
        if core_characteristics is None:
            raise SystemExit("Fuel depletion needs the slice thermal power and heavy-metal mass.")
        # Step until the mean keff stays below 1, then print inventories.
        # The summary is repeated last so the queue can read the crossing.
        depletion_line = run_depletion_until_keff_below_one(
            thermal_power=core_characteristics.core_power,
            geometry=geometry,
            settings=settings,
            materials=materials_dict.values(),
            fuel_name=material_choice.fuel,
            fuel_mass=core_characteristics.heavy_metal_mass,
        )
        print(depletion_line)
        try:
            print_depletion_result(
                materials_dict,
                material_choice,
                core_characteristics.core_power,
                core_characteristics.heavy_metal_mass,
            )
        finally:
            print(depletion_line)
