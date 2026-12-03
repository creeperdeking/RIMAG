# Reactor slice app

React calculator for one hollow-disk reactor slice. Same stack as FV-0: React 18, TypeScript, Vite, Bootstrap. `README.md` only explains how to run the app. Trust `src/geometry.ts` for the layout math.

Run from this directory: `npm start` (http://localhost). `src/App.tsx` is the entry UI: title and config toolbar in the main header, then the tabs (Geometry, Fuel setup, Layer designer, Thermodynamic, Neutronics, Visualisation). Geometry zone sliders live inside the Geometry tab. Shared helpers live under `src/`. Charts are SVG. Configurations use `GET`/`PUT /api/setups` against `save/setups.json`. Copy 3D model posts to `/api/blender-clipboard`, which runs Blender in the background and writes `copybuffer.blend` so Ctrl+V in Blender's 3D View pastes one cylinder per column (diameter = disk diameter, height = stack height, 64 side faces). Routes are Vite middleware in `vite.config.ts`.

The Simulation tab (`src/components/SimulationTab.tsx`) starts a real RIMAG run from the current calculator setup. Start posts `{ setup, simulation }` to `/api/simulation/start`. The Vite middleware (`server/rimagRunner.ts`) writes `runs/default/app_slice_run.json`, syncs `app_slice_design/`, `simulation_app_slice.py`, `plot_geometry_slice.py`, and related Python packages into the run directory, then runs `docker compose run --rm rimag python simulation_app_slice.py app_slice_run.json`. stdout/stderr stream over `/api/simulation/stream` (SSE). Stop hits `/api/simulation/stop`. Requires Docker Desktop and image `rimag:research-paper` (rebuild after Python geometry changes if you are not relying on the sync copy). App-slice OpenMC geometry is built by `app_slice_design/` (flat hollow-disk sectors + layer stacks). `start_program` takes `bounding_box` and `render_view` from that geometry.

Weight windows for deep shields (InGaAs DDD): the WW panel’s **Build steps** submenu runs intermediate MAGIC passes. **Seed** posts `weight_windows: "seed"` (eigenvalue analog transport, then offline MAGIC → `weight_windows.h5`). **Refine once** posts `"refine"` (apply previous windows, tally, offline MAGIC overwrite). On-the-fly MAGIC is disabled here: with periodic z-cones it loses particles after boundary jumps. Both build steps use `keff_notallies` and stop after writing the file plus `weight_windows_meta.json`. After each pass the log prints an **InGaAs WW coverage** summary (mesh cells overlapping InGaAs that have a window) and stores it in the meta for the WW status line. Then set tally mode to **use** and Start for the full tally run. `GET`/`DELETE /api/simulation/weight-windows` report or clear the file in `runs/default`. Mesh cell size (`ww_mesh_cm`) and energy groups (`ww_energy_groups`) are sent with every pass. Legacy `"generate"` still means seed-then-tally in one shot (paper path).

**Autorefine** repeats the build steps and checks the saved map once mesh coverage reaches 80%. It reloads the same window file with two independent seeds and scores neutron flux and NIEL on each InGaAs sheet. The queue checks the map hash and transport inputs for the following neutron DDD runs. If verification fails at the 70-pass limit, the queue pauses. The verification report in `weight_windows_meta.json` includes the energy spectrum, per-batch NIEL scores, and transport diagnostics. The OpenMC image patch records sample locations where the history runs out of splits.

The Visualisation tab (`src/components/VisualisationTab.tsx`) plots the latest exported OpenMC model in `runs/default` (needs `geometry.xml` + `materials.xml` from a prior sim/render). Sims also write `plot_defaults.json` (finite bbox). `GET /api/geometry/status` reports readiness, `fingerprint`, and per-basis suggested origin/width/height that envelope the reactor. Changing basis (or Fit reactor) applies those sizes—important for xz/yz where Z is only one pitch (~2 cm), so a square 1800 cm window looked blank. `POST /api/geometry/plot` runs `plot_geometry_slice.py` (min 48 px on the short axis) and returns `image/png`. The tab caches PNGs by view; cache clears when `fingerprint` changes. Plotting is allowed during a simulation: the plot reads copies of the XML in `runs/default/.plot_stage` and, while a run is active, refreshes only `plot_geometry_slice.py` rather than the whole Python tree.

## Layout

The disk is an annulus. Inner diameter is `a + reflector + absorber + b`, rim width is `w`.

```
R_i = (a + reflector + absorber + b) / 2
R_o = R_i + w
```

The curved absorber in the hole already has radial thickness `absorber`, so the diameter is not grown further.

Around the rim, fuel is centered at the top. On each side the order is fuel, reflector, shield moderator, shield absorber, TPV. TPV is the zone opposite the fuel. When the reflector and shield moderator layer stacks use the same materials, the core drops the separate reflector sector and adds the reflector thickness to the shield moderator thickness instead.

`a` is the shield moderator thickness. `absorber` is the shield absorber thickness (slider `abs`, 0–0.5 m). Zero drops the shield absorber from the transport geometry: no rim sectors and no hole liner. `reflector` is the reflector thickness (slider `refl`, 0.1–1 m). `b` is a percentage of `a` (slider `b_pct`, 1–200). The fuel/TPV slider (`ratio_pct`, 10–50) is the fuel area divided by the TPV area, not a share of the whole disk. `percentFuelForRatio` turns that ratio into the fuel angle at the diameter being solved.

Reflector, shield moderator, and shield absorber angles come from their thicknesses. The chord between a sector's two inner corners equals that thickness:

```
2 * R_i * sin(phi / 2) = thickness
```

Fuel and TPV share whatever angle is left. Reported areas are the annular sectors only. The filled hole is not added to them.

## Hole

Moderator and reflector fills are flat chords, drawn in the local frame with fuel at +y, then rotated. The fuel side of the inner disk sits above a horizontal line. `centerCuts` is the source of those chord positions. Draw the moderator, then the reflector, then the absorber so the absorber's curved front is not covered.

**Shield moderator.** The edge is the line further toward the TPV of these two:

- the chord through the inner-rim points where the absorber meets the shield moderator
- a parallel line whose distance to the nearest fuel point (the fuel inner corners) is shield moderator thickness plus reflector thickness

```
y_fuel = R_i * cos(fuel_angle / 2)
y_mod = -R_i * cos(opposite_angle / 2 + absorber_angle)
y_shield = min(y_fuel - (a + reflector), y_mod)
```

The edge is never short of that absorber junction. When the clearance line is the further one, it crosses the inner rim past the junction. Do not pull it back toward the fuel, and do not use `a` alone as the clearance.

**Shield absorber.** `absorberFront` is the outline. It is every point of the inner disk within distance `absorber` of the TPV inner arc, so a ray from a TPV cell that stays in the hole crosses at least that much absorber. The far edge is the concentric arc of radius `R_i - absorber`. Each corner is a circular arc of radius `absorber` centered on the TPV corner, and that arc meets the inner circle where the absorber rim meets the moderator. With zero absorber, skip the region. Do not replace this outline with a flat chord.

**Reflector.** A straight chord through the two inner-rim points where the reflector meets the shield moderator. It sits against the fuel and has no clearance of its own. Do not inset it by the reflector thickness, and do not turn it into a wedge.

```
y_refl = R_i * cos(fuel_angle / 2 + reflector_angle)
```

## Power and columns

The Fuel setup tab takes enrichment in percent, a packing fraction from 1% to 30%, an HM fraction per particle from 20% to 60%, and a reload fraction of 1/2, 1/3, 1/4, or 1/5. The fuel is cylinders. Cylinder diameter, default 10 mm, is the fuel-layer thickness. A wall margin keeps particles inside the cylinder, and compact spacing, default 1 mm, is the gap between cylinders. The packing fraction applies in the inner circle. Heavy metal in the simplified stack is that particle volume times the HM fraction per particle, spread over a cell one diameter thick and one diameter plus the spacing wide. The two graphite layers share the rest. The fuel tab shows a to-scale compact cross section and the smeared stack on the right. Burnup in MWd/kgHM is the enrichment fraction times 1200, rounded to the nearest integer. The Thermodynamic tab has TPV efficiency (10–50%), cell power density (0.01–3 W/cm², electrical), and fuel temperature (°C). Slice power uses both TPV faces: `2 * density * 10 * TPV area * columns`, with area in m² so the result stays in kW. The layer designer edits the disk once, plus the reflector, shield moderator, shield absorber, and TPV stacks. The fuel stack is set from the Fuel setup tab, where burnup and burnup time share one card, and it still appears in the thickness chart. Layer colors, compositions, and densities come from `src/data/materials.json` (exported from `common_lib/materials.py`) via `src/materials.ts`. The bar chart and each stack list them. Uranium mass uses that same composition and density. The disk is added on top of each stack. Those five composed thicknesses must match. That shared thickness, in cm, is the slice pitch. If the totals differ, warn and do not treat a sum or a single stack as the pitch. Stack power is the slice power times `stack height / pitch`. Results show that stack power and the core thermal power, which is the stack power divided by the TPV efficiency. They also show the thermal power of one layer, the core thermal power divided by the number of slices.

Columns are 1, 2, or 3 disks whose fuel zones point at a shared center and whose rims touch. Two disks are stacked and face each other. Three sit on an equilateral triangle. Copy 3D model writes those cylinders onto Blender's clipboard.

## UI choices already made

Keep these unless the user asks to change them.

- Title sits in the main header next to the configuration toolbar. Geometry sliders (shield moderator, absorber, reflector, b, rim width, fuel/TPV, stack height, columns, dimension lines) live in the Geometry tab as a left panel; the drawing is in the center and the compact results panel is on the right.
- Names are Fuel, Reflector, TPV, Shield moderator, and Shield absorber. Results omit angles and the fuel/TPV ratio. They include disk diameter `2 * R_o`.
- Slider values live in the page address so a reload restores them. Fuel enrichment, packing fraction, HM fraction per particle, cylinder diameter, wall margin, compact spacing, reload fraction, TPV settings, fuel temperature, simulation run parameters, and the open tab are stored the same way. Those fields are also stored in saved configurations under each setup (including `simulation`).
- TPV power density, TPV efficiency, and fuel temperature stay on the Thermodynamic tab. Fuel enrichment, packing fraction, HM fraction per particle, cylinder diameter, wall margin, compact spacing, and the reload fraction stay on the Fuel setup tab.
- Left-panel sliders stay compact: the value is on the right of the label, and the track sits directly underneath.
- The red thickness chords follow "Show dimension lines", same as the other dimension marks.
- Match FV-0 Bootstrap styling (`#f3f0e8` page background, white control cards, compact `Form.Range`).
