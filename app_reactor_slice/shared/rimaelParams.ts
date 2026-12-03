/**
 * The numbers OpenModelica used to receive as `-override` flags:
 * heat capacities, radiation factors, helium conductances, arc fractions,
 * and the air-bridge table. The browser integrator consumes the same values.
 */
import { absorbedFluxWPerCm2, airbridgeOperatingPoint } from "../src/data/tpvEmpiricalLimits";
import {
  RIMAEL_N_SECTIONS,
  diskCircuitArcsFromAngles,
  diskSectionThermal,
  graphiteLumpedThermal,
  heatFromFuelToShell,
  perFaceFullWindow,
  radiationFactorM2,
  shieldGraphiteThermal,
  shieldHeliumPerFace,
  type DiskCircuitArcs,
} from "./diskThermal";
import {
  RimaelIntegrator,
  circuitArcs,
  pointFromState,
  type RimaelParams,
  type RimaelPoint,
} from "./rimaelModel";

export type RimaelGeometry = {
  fuel_temp_c?: number;
  fuel_emissivity?: number;
  disk_emissivity?: number;
  disk_thickness_cm?: number;
  disk_area_m2?: number;
  fuel_thickness_cm?: number;
  fuel_area_m2?: number;
  fuel_arc_frac?: number;
  tpv_arc_frac?: number;
  shield1_arc_frac?: number;
  shield2_arc_frac?: number;
  shell_emissivity?: number;
  fuel_gap_cm?: number;
  tpv_gap_cm?: number;
  tpv_area_m2?: number;
  tpv_cell_index?: number;
  reflector_area_m2?: number;
  moderator_area_m2?: number;
  absorber_area_m2?: number;
  reflector_thickness_cm?: number;
  moderator_thickness_cm?: number;
  absorber_thickness_cm?: number;
  run_time_min?: number;
  disk_rps?: number;
};

const DEFAULT_FUEL_START_K = 1523.15;
const DEFAULT_EPS = 0.85;
const DEFAULT_SHELL_EPS = 0.95;
const DEFAULT_DISK_THICKNESS_CM = 0.8;
const DEFAULT_FUEL_THICKNESS_CM = 1.0;
const DEFAULT_STOP_S = 700;
const DEFAULT_RPS = 0.2;
/** Fastest disk speed the reactor will turn, in revolutions per second. */
export const MAX_DISK_RPS = 0.25;
const SHELL_HEAT_CAPACITY = 100;

function num(value: number | undefined, fallback: number): number {
  return value != null && Number.isFinite(value) ? value : fallback;
}

function clampEps(value: number | undefined, fallback = DEFAULT_EPS): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0.05, value));
}

function thicknessCm(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(20, Math.max(0.01, value));
}

function areaM2(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function gapCm(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(20, value);
}

function cellIndexOf(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 0;
  return Math.min(2, Math.max(0, Math.round(value)));
}

function arcsOf(input: RimaelGeometry): DiskCircuitArcs {
  const fuel = input.fuel_arc_frac;
  const tpv = input.tpv_arc_frac;
  if (fuel != null && tpv != null && Number.isFinite(fuel) && Number.isFinite(tpv)) {
    const shield1 = input.shield1_arc_frac;
    const shield2 = input.shield2_arc_frac;
    if (shield1 != null && shield2 != null && Number.isFinite(shield1) && Number.isFinite(shield2)) {
      return { fuelArcFrac: fuel, tpvArcFrac: tpv, shield1ArcFrac: shield1, shield2ArcFrac: shield2 };
    }
    return diskCircuitArcsFromAngles(fuel * 2 * Math.PI, tpv * 2 * Math.PI);
  }
  return diskCircuitArcsFromAngles((2 / 12) * 2 * Math.PI, (6 / 12) * 2 * Math.PI);
}

/** Shell temperature [°C] and absorbed flux [W/cm²], rounded the way the Modelica table file was. */
export function airbridgeTable(cellIndex: number, shellEmissivity: number): { tempC: number[]; flux: number[] } {
  const tempC: number[] = [];
  const flux: number[] = [];
  for (let temp = 0; temp <= 1600 + 1e-9; temp += 10) {
    tempC.push(temp);
    flux.push(Number(absorbedFluxWPerCm2(cellIndex, shellEmissivity, temp).toExponential(8)));
  }
  return { tempC, flux };
}

export type BuiltReactor = {
  params: RimaelParams;
  fuelTempStartC: number;
  fuelHeatingPowerW: number;
  fuelArcFrac: number;
  tpvArcFrac: number;
  rps: number;
  /** One-line description shared with the static-sim caption. */
  summary: (stopS: number) => string;
};

export function buildRimael(input: RimaelGeometry, rps?: number): BuiltReactor {
  const fuelStartK = num(input.fuel_temp_c, DEFAULT_FUEL_START_K - 273.15) + 273.15;
  const fuelEmissivity = clampEps(input.fuel_emissivity);
  const diskEmissivity = clampEps(input.disk_emissivity);
  const shellEmissivity = clampEps(input.shell_emissivity, DEFAULT_SHELL_EPS);
  const diskThicknessCm = thicknessCm(input.disk_thickness_cm, DEFAULT_DISK_THICKNESS_CM);
  const fuelThicknessCm = thicknessCm(input.fuel_thickness_cm, DEFAULT_FUEL_THICKNESS_CM);
  const diskArea = areaM2(input.disk_area_m2);
  const fuelArea = areaM2(input.fuel_area_m2);
  const tpvArea = areaM2(input.tpv_area_m2);
  if (!(diskArea > 0)) throw new Error("disk_area_m2 must be a positive disk face area from Geometry.");
  if (!(fuelArea > 0)) throw new Error("fuel_area_m2 must be a positive fuel-sector area from Geometry.");
  if (!(tpvArea > 0)) throw new Error("tpv_area_m2 must be a positive TPV face area from Geometry.");
  const fuelGap = gapCm(input.fuel_gap_cm);
  const tpvGap = gapCm(input.tpv_gap_cm);
  const cellIndex = cellIndexOf(input.tpv_cell_index);
  const arcs = arcsOf(input);
  const point = airbridgeOperatingPoint({
    fuelTempC: fuelStartK - 273.15,
    fuelEmissivity,
    diskEmissivity,
    shellEmissivity,
    fuelAreaM2: fuelArea,
    tpvAreaM2: tpvArea,
    fuelGapCm: fuelGap,
    tpvGapCm: tpvGap,
    cellIndex,
  });
  const flow = heatFromFuelToShell({
    fuelTempC: fuelStartK - 273.15,
    shellTempC: point.shellTempC,
    fuelEmissivity,
    diskEmissivity,
    shellEmissivity,
    fuelAreaM2: fuelArea,
    tpvAreaM2: tpvArea,
    fuelGapCm: fuelGap,
    tpvGapCm: tpvGap,
  });
  if (!(point.heatW > 0)) throw new Error("TPV absorbed heat is zero — cannot set the fuel heating power.");
  const fuelHeatingPowerW = Math.min(1e9, point.heatW);
  const shield = shieldGraphiteThermal([
    { areaM2: areaM2(input.reflector_area_m2), thicknessCm: thicknessCm(input.reflector_thickness_cm, 1) },
    { areaM2: areaM2(input.moderator_area_m2), thicknessCm: thicknessCm(input.moderator_thickness_cm, 1) },
    { areaM2: areaM2(input.absorber_area_m2), thicknessCm: thicknessCm(input.absorber_thickness_cm, 1) },
  ]);
  if (!(shield.heatCapacity > 0)) {
    throw new Error("Shield graphite heat capacity is zero — check the disk-facing reflector, moderator, and absorber.");
  }
  const shieldArcSum = arcs.shield1ArcFrac + arcs.shield2ArcFrac;
  const thermal = diskSectionThermal(diskArea, diskThicknessCm, RIMAEL_N_SECTIONS);
  const fuelThermal = graphiteLumpedThermal(fuelArea, fuelThicknessCm);
  const diskK = Math.max(273.15, flow.diskTempK);
  const shellK = Math.max(273.15, flow.shellTempK);
  const table = airbridgeTable(cellIndex, shellEmissivity);
  const gFuel = perFaceFullWindow(flow.gFuelWPerK, arcs.fuelArcFrac);
  const gDiskShell = perFaceFullWindow(flow.gDiskShellWPerK, arcs.tpvArcFrac);
  const gShield = shieldHeliumPerFace(flow.gFuelWPerK, flow.gDiskShellWPerK, fuelArea, tpvArea, shield.areaM2, shieldArcSum);
  const grShield = perFaceFullWindow(2 * radiationFactorM2(shield.areaM2, diskEmissivity, diskEmissivity), shieldArcSum);
  const speed = resolveRps(rps ?? input.disk_rps);
  const params: RimaelParams = {
    cFuel: fuelThermal.heatCapacity,
    cShield: shield.heatCapacity,
    cShell: SHELL_HEAT_CAPACITY,
    cFace: thermal.heatCapacitySection / 2,
    gThrough: thermal.throughThicknessG,
    grFuel: perFaceFullWindow(flow.grFuel, arcs.fuelArcFrac),
    grShield,
    grTpv: perFaceFullWindow(flow.grDiskShell, arcs.tpvArcFrac),
    gFuel,
    gShield,
    gDiskShell,
    p0: fuelHeatingPowerW,
    rps: speed,
    fuelK: fuelStartK,
    shieldK: diskK,
    shellK,
    diskK,
    areaCm2: 2 * tpvArea * 1e4,
    tableTempC: table.tempC,
    tableFlux: table.flux,
    eps: 1e-6,
    nSections: RIMAEL_N_SECTIONS,
    ...circuitArcs(arcs.fuelArcFrac, arcs.shield1ArcFrac, arcs.tpvArcFrac, arcs.shield2ArcFrac, RIMAEL_N_SECTIONS),
  };
  return {
    params,
    fuelTempStartC: fuelStartK - 273.15,
    fuelHeatingPowerW,
    fuelArcFrac: arcs.fuelArcFrac,
    tpvArcFrac: arcs.tpvArcFrac,
    rps: speed,
    summary: (stopS: number) =>
      `In the browser · ${(stopS / 60).toFixed(2)} min · ${speed} rev/s · P0=${(fuelHeatingPowerW / 1000).toFixed(1)} kW · shell ${(shellK - 273.15).toFixed(0)} °C · fuel arc ${(100 * arcs.fuelArcFrac).toFixed(1)}% · G_fuel=${gFuel.toFixed(2)} W/K · G_shell=${gDiskShell.toFixed(2)} W/K · G_shield=${gShield.toFixed(2)} W/K · Gr_shield=${grShield.toExponential(3)} · Shield.C=${shield.heatCapacity.toFixed(0)} J/K split over the two arcs`,
  };
}

export function resolveStopSeconds(minutes: number | undefined): number {
  if (!Number.isFinite(minutes)) return DEFAULT_STOP_S;
  const seconds = Math.round((minutes as number) * 60);
  if (!(seconds > 0)) throw new Error("Run time must be a positive number of minutes.");
  return Math.min(180 * 60, seconds);
}

export function resolveRps(rps: number | undefined): number {
  if (!Number.isFinite(rps)) return DEFAULT_RPS;
  if ((rps as number) < 0) throw new Error("Disk rotation speed must be zero or positive, in revolutions per second.");
  return Math.min(MAX_DISK_RPS, rps as number);
}

/** One output sample per second, and at least about 50 samples on a short run. */
export function outputStepSeconds(stopS: number): number {
  return Math.min(1, stopS / 50);
}

export type RimaelTrace = {
  timeS: number[];
  fuelTempK: number[];
  fuelTempC: number[];
  diskTempC: number[];
  shellTempC: number[];
  section0TempC: number[];
  sectionTempsC: number[][];
  stopTimeS: number;
  fuelTempStartC: number;
  fuelHeatingPowerW: number;
  fuelArcFrac: number;
  tpvArcFrac: number;
  reusedBinary: boolean;
  message: string;
};

function traceOf(built: BuiltReactor, points: RimaelPoint[], stopS: number): RimaelTrace {
  const sectionTempsC = Array.from({ length: RIMAEL_N_SECTIONS }, () => [] as number[]);
  const timeS: number[] = [];
  const fuelTempK: number[] = [];
  const fuelTempC: number[] = [];
  const diskTempC: number[] = [];
  const shellTempC: number[] = [];
  const section0TempC: number[] = [];
  for (const point of points) {
    timeS.push(point.timeS);
    fuelTempK.push(point.fuelK);
    fuelTempC.push(point.fuelK - 273.15);
    diskTempC.push(point.diskK - 273.15);
    shellTempC.push(point.shellK - 273.15);
    section0TempC.push(point.sectionK[0] - 273.15);
    point.sectionK.forEach((kelvin, index) => sectionTempsC[index].push(kelvin - 273.15));
  }
  return {
    timeS,
    fuelTempK,
    fuelTempC,
    diskTempC,
    shellTempC,
    section0TempC,
    sectionTempsC,
    stopTimeS: timeS[timeS.length - 1] ?? stopS,
    fuelTempStartC: built.fuelTempStartC,
    fuelHeatingPowerW: built.fuelHeatingPowerW,
    fuelArcFrac: built.fuelArcFrac,
    tpvArcFrac: built.tpvArcFrac,
    reusedBinary: false,
    message: built.summary(stopS),
  };
}

/** Integrate on the main thread, yielding every few model-seconds so the page can paint. */
export async function simulateRimaelTrace(
  built: BuiltReactor,
  stopS: number,
  onProgress?: (fraction: number) => void,
): Promise<RimaelTrace> {
  const step = outputStepSeconds(stopS);
  const sim = new RimaelIntegrator(built.params);
  const points: RimaelPoint[] = [pointFromState(built.params, 0, sim.y, built.params.p0, built.params.rps)];
  let next = step;
  while (sim.t < stopS - 1e-9) {
    const chunk = Math.min(stopS, sim.t + 20);
    while (next <= chunk + 1e-9) {
      sim.advance(Math.min(stopS, next));
      points.push(pointFromState(built.params, sim.t, sim.y, built.params.p0, built.params.rps));
      next += step;
    }
    if (sim.t < chunk - 1e-12) sim.advance(chunk);
    onProgress?.(Math.min(1, sim.t / stopS));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return traceOf(built, points, stopS);
}
