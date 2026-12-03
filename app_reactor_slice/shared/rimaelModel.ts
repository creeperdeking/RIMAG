/**
 * Browser transcription of `RIMAEL.Reactor`.
 *
 * Twenty-four disk sections, two faces each, plus the fuel plate, two shield
 * arcs, and the vacuum shell. Each shield arc keeps its own share of the
 * graphite heat capacity. Overlap, radiation, helium conduction, the through-thickness
 * link, and the air-bridge table follow the Modelica equations. The Modelica
 * disk has twelve sections; this one uses the same laws on windows half as wide.
 * The integrator is Dormand–Prince 5(4). Shield full-view switches are located,
 * because those `if` expressions are state events in OpenModelica.
 */
import { RIMAEL_N_SECTIONS } from "./diskThermal.ts";

/** Stefan–Boltzmann constant, Modelica.Constants.sigma = 2 π⁵ k⁴ / (15 h³ c²). */
const PI = 2 * Math.asin(1);
const BOLTZMANN = 1.380649e-23;
const PLANCK = 6.62607015e-34;
const LIGHT = 299792458;
export const RIMAEL_SIGMA = (2 * PI ** 5 * BOLTZMANN ** 4) / (15 * PLANCK ** 3 * LIGHT ** 2);

export const RIMAEL_SECTIONS = RIMAEL_N_SECTIONS;
export const SECTION_DEG = 360 / RIMAEL_SECTIONS;
const FUEL = 0;
const SHIELD1 = 1;
const SHIELD2 = 2;
const SHELL = 3;
const FACE1 = 4;

function sectionCount(params: { nSections?: number }): number {
  const n = params.nSections ?? RIMAEL_SECTIONS;
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : RIMAEL_SECTIONS;
}

function face2At(n: number): number {
  return FACE1 + n;
}

function stateCount(n: number): number {
  return 4 + n * 2;
}

/** The graphite ring is one inventory, split between the two arcs by angle. */
function shieldHeatCapacities(params: RimaelParams): [number, number] {
  const first = Math.max(0, params.shield1Arc.len);
  const second = Math.max(0, params.shield2Arc.len);
  const sum = first + second;
  const total = Math.max(0, params.cShield);
  if (!(sum > 0)) return [total / 2, total / 2];
  return [(total * first) / sum, (total * second) / sum];
}

const ARC_EPS = 1e-6;
const FULL_VIEW_SLACK = 1e-3;
const FULL_VIEW_COVER = 1e-6;

export type ArcDeg = { a: number; b: number; len: number; slack: number; fullView: boolean };

export type RimaelParams = {
  cFuel: number;
  cShield: number;
  cShell: number;
  /** Heat capacity of one face of one section. Modelica uses C/2 per face. */
  cFace: number;
  /** Through-thickness conductance between the two faces of one section [W/K]. */
  gThrough: number;
  grFuel: number;
  grShield: number;
  grTpv: number;
  gFuel: number;
  gShield: number;
  gDiskShell: number;
  /** Stationary fission power [W]. Live runs add decay on top of the command. */
  p0: number;
  rps: number;
  fuelK: number;
  shieldK: number;
  shellK: number;
  diskK: number;
  /** Both cell faces [cm²]. */
  areaCm2: number;
  /** Shell temperature samples [°C] and absorbed flux [W/cm²], linear, hold ends. */
  tableTempC: ArrayLike<number>;
  tableFlux: ArrayLike<number>;
  fuelArc: ArcDeg;
  shield1Arc: ArcDeg;
  tpvArc: ArcDeg;
  shield2Arc: ArcDeg;
  eps: number;
  /** Sections around the disk. The browser disk uses 24. The Modelica comparison uses 12. */
  nSections?: number;
};

export type RimaelPoint = {
  timeS: number;
  fuelK: number;
  shellK: number;
  /** Temperature of the shield arc that follows the fuel [K]. */
  shield1K: number;
  /** Temperature of the shield arc that follows the shell [K]. */
  shield2K: number;
  /** Capacity-weighted mean of the two shield arcs [K]. */
  shieldK: number;
  /** Mean of the face-1 temperatures. This is `disk.T_mean`. */
  diskK: number;
  /** Face 1 of each section, the temperature `disk.T_section` reports. */
  sectionK: number[];
  /** Fission plus decay [W]. A batch run reports P0. */
  powerW: number;
  rps: number;
};

/** Modelica `mod360`: range [0, 360). */
export function mod360(deg: number): number {
  return deg - 360 * Math.floor(deg / 360);
}

export function overlapInterval(a: number, b: number, c: number, d: number): number {
  return Math.max(0, Math.min(b, d) - Math.max(a, c));
}

/** Modelica `overlapArcLenDeg`. */
export function overlapArcLenDeg(a1: number, b1: number, a2: number, b2: number): number {
  const a1n = mod360(a1);
  const b1n = mod360(b1);
  const a2n = mod360(a2);
  const b2n = mod360(b2);
  const l1 = mod360(b1n - a1n);
  if (l1 <= 0) return 0;
  const a = mod360(a2n - a1n);
  const b = mod360(b2n - a1n);
  if (b >= a) return overlapInterval(0, l1, a, b);
  return overlapInterval(0, l1, a, 360) + overlapInterval(0, l1, 0, b);
}

/**
 * View fraction of one section window against one static arc.
 * Fuel and the shell use the covered share of the window. Each shield uses
 * 0 until the window lies fully inside the arc, then `arc / (arc − window)`.
 */
export function viewFraction(arc: ArcDeg, secA: number, secB: number, thetaDeg: number): number {
  const msLen = mod360(secB - secA);
  const lovl = overlapArcLenDeg(arc.a, arc.b, secA + thetaDeg, secB + thetaDeg);
  const covered = msLen > 0 ? Math.max(0, Math.min(1, lovl / msLen)) : 0;
  if (!arc.fullView) return covered;
  if (arc.slack > FULL_VIEW_SLACK) return lovl >= msLen - FULL_VIEW_COVER ? arc.len / arc.slack : 0;
  return covered;
}

export function arcFromFraction(startDeg: number, frac: number, fullView: boolean, sectionDeg = SECTION_DEG): ArcDeg {
  const len = Math.max(ARC_EPS, frac * 360);
  return { a: startDeg, b: startDeg + len, len, slack: len - sectionDeg, fullView };
}

/** Fuel, shield 1, shell, shield 2, laid out from 0° in that order. */
export function circuitArcs(
  fuel: number,
  shield1: number,
  tpv: number,
  shield2: number,
  nSections = RIMAEL_SECTIONS,
): {
  fuelArc: ArcDeg;
  shield1Arc: ArcDeg;
  tpvArc: ArcDeg;
  shield2Arc: ArcDeg;
} {
  const width = 360 / sectionCount({ nSections });
  const fuelArc = arcFromFraction(0, fuel, false, width);
  const shield1Arc = arcFromFraction(fuelArc.b, shield1, true, width);
  const tpvArc = arcFromFraction(shield1Arc.b, tpv, false, width);
  const shield2Arc = arcFromFraction(tpvArc.b, shield2, true, width);
  return { fuelArc, shield1Arc, tpvArc, shield2Arc };
}

export function initialState(params: RimaelParams): Float64Array {
  const n = sectionCount(params);
  const face2 = face2At(n);
  const y = new Float64Array(stateCount(n));
  y[FUEL] = params.fuelK;
  y[SHIELD1] = params.shieldK;
  y[SHIELD2] = params.shieldK;
  y[SHELL] = params.shellK;
  for (let i = 0; i < n; i += 1) {
    y[FACE1 + i] = params.diskK;
    y[face2 + i] = params.diskK;
  }
  return y;
}

function fluxAt(params: RimaelParams, tempC: number): number {
  const temp = params.tableTempC;
  const flux = params.tableFlux;
  const n = temp.length;
  if (n === 0) return 0;
  if (tempC <= temp[0]) return flux[0];
  if (tempC >= temp[n - 1]) return flux[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (temp[mid] <= tempC) lo = mid;
    else hi = mid;
  }
  const span = temp[hi] - temp[lo];
  if (!(span > 0)) return flux[lo];
  const w = (tempC - temp[lo]) / span;
  return flux[lo] + w * (flux[hi] - flux[lo]);
}

function shieldInside(arc: ArcDeg, secA: number, thetaDeg: number, width: number): boolean {
  if (!(arc.slack > FULL_VIEW_SLACK)) return false;
  const lovl = overlapArcLenDeg(arc.a, arc.b, secA + thetaDeg, secA + width + thetaDeg);
  return lovl >= width - FULL_VIEW_COVER;
}

/** Bit i is shield 1 of section i. Bit i+n is shield 2. The mask changes at a full-view event. */
function shieldMask(params: RimaelParams, thetaDeg: number): bigint {
  const n = sectionCount(params);
  const width = 360 / n;
  let mask = 0n;
  for (let i = 0; i < n; i += 1) {
    const secA = i * width;
    if (shieldInside(params.shield1Arc, secA, thetaDeg, width)) mask |= 1n << BigInt(i);
    if (shieldInside(params.shield2Arc, secA, thetaDeg, width)) mask |= 1n << BigInt(i + n);
  }
  return mask;
}

/**
 * dy/dt. `heatW` is the fuel power actually applied (fission plus decay).
 * `thetaDeg` is the disk angle. At a constant speed it is `360 · rps · time`.
 */
function exchangeZone(
  y: ArrayLike<number>,
  out: Float64Array,
  thetaDeg: number,
  envIndex: number,
  gr: number,
  g: number,
  arc: ArcDeg,
  t4a: Float64Array,
  t4b: Float64Array,
  n: number,
): number {
  const face2 = face2At(n);
  const width = 360 / n;
  const env = y[envIndex];
  const env4 = env * env * env * env;
  const sigma = RIMAEL_SIGMA;
  let leave = 0;
  for (let i = 0; i < n; i += 1) {
    const secA = i * width;
    const f = viewFraction(arc, secA, secA + width, thetaDeg);
    if (!(f > 0)) continue;
    const t1 = y[FACE1 + i];
    const t2 = y[face2 + i];
    const qRad1 = gr > 0 ? f * gr * sigma * (env4 - t4a[i]) : 0;
    const qRad2 = gr > 0 ? f * gr * sigma * (env4 - t4b[i]) : 0;
    const qCond1 = g > 0 ? f * g * (env - t1) : 0;
    const qCond2 = g > 0 ? f * g * (env - t2) : 0;
    out[FACE1 + i] += qRad1 + qCond1;
    out[face2 + i] += qRad2 + qCond2;
    leave += qRad1 + qRad2 + qCond1 + qCond2;
  }
  return leave;
}

export function reactorDerivative(
  params: RimaelParams,
  y: ArrayLike<number>,
  thetaDeg: number,
  heatW: number,
  out: Float64Array,
  t4a?: Float64Array,
  t4b?: Float64Array,
): void {
  const n = sectionCount(params);
  const face2 = face2At(n);
  const a = t4a && t4a.length === n ? t4a : new Float64Array(n);
  const b = t4b && t4b.length === n ? t4b : new Float64Array(n);
  out.fill(0);
  for (let i = 0; i < n; i += 1) {
    const t1 = y[FACE1 + i];
    const t2 = y[face2 + i];
    a[i] = t1 * t1 * t1 * t1;
    b[i] = t2 * t2 * t2 * t2;
    const through = params.gThrough * (t1 - t2);
    out[FACE1 + i] = -through;
    out[face2 + i] = through;
  }
  const intoFuel =
    heatW -
    exchangeZone(y, out, thetaDeg, FUEL, params.grFuel, params.gFuel, params.fuelArc, a, b, n);
  const [cShield1, cShield2] = shieldHeatCapacities(params);
  const intoShield1 = -exchangeZone(y, out, thetaDeg, SHIELD1, params.grShield, params.gShield, params.shield1Arc, a, b, n);
  const intoShield2 = -exchangeZone(y, out, thetaDeg, SHIELD2, params.grShield, params.gShield, params.shield2Arc, a, b, n);
  const intoShell =
    -params.areaCm2 * fluxAt(params, y[SHELL] - 273.15) -
    exchangeZone(y, out, thetaDeg, SHELL, params.grTpv, params.gDiskShell, params.tpvArc, a, b, n);
  for (let i = 0; i < n; i += 1) {
    out[FACE1 + i] /= params.cFace;
    out[face2 + i] /= params.cFace;
  }
  out[FUEL] = intoFuel / params.cFuel;
  out[SHIELD1] = cShield1 > 0 ? intoShield1 / cShield1 : 0;
  out[SHIELD2] = cShield2 > 0 ? intoShield2 / cShield2 : 0;
  out[SHELL] = intoShell / params.cShell;
}

const A_STAGE: readonly (readonly number[])[] = [
  [1 / 5],
  [3 / 40, 9 / 40],
  [44 / 45, -56 / 15, 32 / 9],
  [19372 / 6561, -25360 / 2187, 64448 / 6561, -212 / 729],
  [9017 / 3168, -355 / 33, 46732 / 5247, 49 / 176, -5103 / 18656],
  [35 / 384, 0, 500 / 1113, 125 / 192, -2187 / 6784, 11 / 84],
];
const C_STAGE = [0, 1 / 5, 3 / 10, 4 / 5, 8 / 9, 1, 1];
const B4 = [5179 / 57600, 0, 7571 / 16695, 393 / 640, -92097 / 339200, 187 / 2100, 1 / 40];
const B5 = [35 / 384, 0, 500 / 1113, 125 / 192, -2187 / 6784, 11 / 84, 0];

/**
 * ANS-like decay heat, the expression in `RIMAEL.decayPower`.
 * `tau` is hours since `tOff`.
 */
export function decayPowerW(priorW: number, tOffS: number, tS: number, epsH = 1e-6): number {
  const tau = Math.max((tS - tOffS) / 3600, epsH);
  return 0.0128 * priorW * (tau ** -0.2 - (7200 + tau) ** -0.2);
}

/**
 * One live communication sample. Fission is `cmdW`. Decay is added the way
 * `RIMAEL.liveStep` adds it, and the returned power is what the fuel receives
 * until the next sample.
 */
export function liveFuelPowerW(input: {
  cmdW: number;
  tS: number;
  p0: number;
  eps: number;
  pLive: number;
  pRef: number;
  tOff: number;
  /** A zero command with no history decays `p0`, unless this is set false for a cold start. */
  useP0Fallback?: boolean;
}): { powerW: number; pLive: number; pRef: number; tOff: number } {
  const { cmdW: cmd, tS: t, p0, eps } = input;
  let pRef = input.pRef;
  let tOff = input.tOff;
  let qDecay: number;
  if (cmd > 0 && cmd + 1e-3 >= pRef) {
    pRef = cmd;
    tOff = t - 1;
    qDecay = decayPowerW(cmd, tOff, t, eps);
  } else if (cmd > 0) {
    qDecay = decayPowerW(cmd, t - 1, t, eps) + decayPowerW(pRef - cmd, tOff, t, eps);
  } else if (pRef > 0) {
    qDecay = decayPowerW(pRef, tOff, t, eps);
  } else if (input.pLive > 0) {
    pRef = input.pLive;
    tOff = t - 1;
    qDecay = decayPowerW(pRef, tOff, t, eps);
  } else if (input.useP0Fallback === false) {
    qDecay = 0;
  } else {
    pRef = p0;
    tOff = t - 1;
    qDecay = decayPowerW(pRef, tOff, t, eps);
  }
  return { powerW: cmd + qDecay, pLive: cmd, pRef, tOff };
}

export function pointFromState(params: RimaelParams, t: number, y: ArrayLike<number>, powerW: number, rps: number): RimaelPoint {
  const n = sectionCount(params);
  const sectionK = Array.from({ length: n }, (_, i) => y[FACE1 + i]);
  const diskK = sectionK.reduce((sum, value) => sum + value, 0) / n;
  const [cShield1, cShield2] = shieldHeatCapacities(params);
  const shieldMass = cShield1 + cShield2;
  const shieldK = shieldMass > 0 ? (cShield1 * y[SHIELD1] + cShield2 * y[SHIELD2]) / shieldMass : (y[SHIELD1] + y[SHIELD2]) / 2;
  return {
    timeS: t,
    fuelK: y[FUEL],
    shellK: y[SHELL],
    shield1K: y[SHIELD1],
    shield2K: y[SHIELD2],
    shieldK,
    diskK,
    sectionK,
    powerW,
    rps,
  };
}

type Drive = { heatW: number; rps: number };

/**
 * Integrates one reactor. Heat and disk speed stay constant between live samples.
 * Call `setDrive` at each sample, then `advance` up to the next one.
 */
export class RimaelIntegrator {
  readonly y: Float64Array;
  readonly params: RimaelParams;
  t = 0;
  heatW: number;
  rps: number;
  /** Added to `360 · rps · time` so a speed change does not jump the disk. */
  private angleOffsetDeg = 0;
  steps = 0;
  private h: number;
  private readonly nState: number;
  private readonly k: Float64Array[];
  private readonly yStage: Float64Array;
  private readonly y5: Float64Array;
  private readonly t4a: Float64Array;
  private readonly t4b: Float64Array;
  private readonly rtol: number;
  private readonly atol: number;

  constructor(params: RimaelParams, drive?: Partial<Drive>) {
    const n = sectionCount(params);
    const nState = stateCount(n);
    this.params = params;
    this.nState = nState;
    this.y = initialState(params);
    this.heatW = drive?.heatW ?? params.p0;
    this.rps = drive?.rps ?? params.rps;
    this.h = 1e-3;
    this.rtol = 1e-8;
    this.atol = 1e-6;
    this.k = Array.from({ length: 7 }, () => new Float64Array(nState));
    this.yStage = new Float64Array(nState);
    this.y5 = new Float64Array(nState);
    this.t4a = new Float64Array(n);
    this.t4b = new Float64Array(n);
  }

  /** Disk angle [deg]. A new speed continues from the angle the disk already has. */
  thetaDeg(time = this.t): number {
    return 360 * this.rps * time + this.angleOffsetDeg;
  }

  setDrive(heatW: number, rps: number): void {
    this.heatW = heatW;
    if (rps !== this.rps) {
      const theta = this.thetaDeg(this.t);
      this.rps = rps;
      this.angleOffsetDeg = theta - 360 * rps * this.t;
    }
    this.h = Math.min(this.h, 1e-3);
  }

  advance(tEnd: number): void {
    const hMin = 1e-12;
    const hMax = 0.2;
    while (this.t < tEnd - 1e-12) {
      let h = Math.min(this.h, hMax, tEnd - this.t);
      const theta0 = this.thetaDeg(this.t);
      const mask0 = this.rps > 0 ? shieldMask(this.params, theta0) : 0n;
      if (this.rps > 0) {
        const theta1 = this.thetaDeg(this.t + h);
        if (shieldMask(this.params, theta1) !== mask0) {
          let lo = this.t;
          let hi = this.t + h;
          for (let i = 0; i < 50; i += 1) {
            const mid = 0.5 * (lo + hi);
            if (shieldMask(this.params, this.thetaDeg(mid)) !== mask0) hi = mid;
            else lo = mid;
          }
          if (hi - this.t <= 1e-10) {
            this.t = hi;
            continue;
          }
          h = (hi - this.t) * (1 - 1e-12);
        }
      }
      const err = this.step(h);
      this.steps += 1;
      if (this.steps > 8_000_000) throw new Error("The reactor integrator did not reach the end of the step.");
      const accept = err <= 1 || h <= hMin * 10;
      if (accept) {
        this.y.set(this.y5);
        this.t += h;
      }
      const scale = err === 0 ? 5 : Math.min(5, Math.max(0.2, 0.9 * err ** -0.2));
      this.h = Math.min(hMax, Math.max(hMin, h * scale));
      if (!accept) continue;
    }
  }

  /** One Dormand–Prince step. The 5th-order result is left in `y5`. Returns the RMS scaled error. */
  private step(h: number): number {
    const { y, k, yStage, y5, params } = this;
    const heat = this.heatW;
    const t = this.t;
    reactorDerivative(params, y, this.thetaDeg(t), heat, k[0], this.t4a, this.t4b);
    for (let stage = 1; stage <= 5; stage += 1) {
      yStage.set(y);
      const row = A_STAGE[stage - 1];
      for (let j = 0; j < row.length; j += 1) {
        const coeff = h * row[j];
        const kj = k[j];
        for (let n = 0; n < this.nState; n += 1) yStage[n] += coeff * kj[n];
      }
      reactorDerivative(params, yStage, this.thetaDeg(t + C_STAGE[stage] * h), heat, k[stage], this.t4a, this.t4b);
    }
    y5.set(y);
    for (let j = 0; j < 6; j += 1) {
      const coeff = h * B5[j];
      if (coeff === 0) continue;
      const kj = k[j];
      for (let n = 0; n < this.nState; n += 1) y5[n] += coeff * kj[n];
    }
    reactorDerivative(params, y5, this.thetaDeg(t + h), heat, k[6], this.t4a, this.t4b);
    let sum = 0;
    for (let n = 0; n < this.nState; n += 1) {
      let y4 = y[n];
      for (let j = 0; j < 7; j += 1) y4 += h * B4[j] * k[j][n];
      const scale = this.atol + this.rtol * Math.max(Math.abs(y[n]), Math.abs(y5[n]));
      const e = (y5[n] - y4) / scale;
      sum += e * e;
    }
    return Math.sqrt(sum / this.nState);
  }
}

/** Batch run. Samples include t = 0 and then every `stepS`, through `stopS`. */
export function simulateRimael(params: RimaelParams, stopS: number, stepS: number): RimaelPoint[] {
  const sim = new RimaelIntegrator(params);
  const points: RimaelPoint[] = [pointFromState(params, 0, sim.y, params.p0, params.rps)];
  if (!(stopS > 0)) return points;
  const step = Math.max(stepS, stopS / 1e7);
  for (let t = step; t <= stopS + 1e-9; t += step) {
    const target = Math.min(stopS, t);
    sim.advance(target);
    points.push(pointFromState(params, sim.t, sim.y, params.p0, params.rps));
    if (target >= stopS - 1e-12) break;
  }
  return points;
}

export type LiveClock = {
  pLive: number;
  pRef: number;
  tOff: number;
  /** Next model time at which the command is read. */
  nextSample: number;
  stepS: number;
};

export type LiveStartClock = {
  /** Prior fission [W] already stored when the session opens. */
  pRef?: number;
  /** Shutdown time [s] for that prior fission. */
  tOff?: number;
  /** Cold start: a zero command with no history stays at zero power. */
  useP0Fallback?: boolean;
};

/** Live session. The command is sampled on the same grid as `sample(0, liveStepS)`. */
export class RimaelLive {
  readonly sim: RimaelIntegrator;
  readonly clock: LiveClock;
  private readonly useP0Fallback: boolean;

  constructor(params: RimaelParams, commandW: number, rps: number, stepS: number, start?: LiveStartClock) {
    this.sim = new RimaelIntegrator(params, { heatW: commandW, rps });
    this.useP0Fallback = start?.useP0Fallback !== false;
    this.clock = {
      pLive: commandW,
      pRef: start?.pRef ?? 0,
      tOff: start?.tOff ?? -1,
      nextSample: 0,
      stepS,
    };
    this.readCommand(commandW, rps);
    this.clock.nextSample = stepS;
  }

  readCommand(commandW: number, rps: number): void {
    const next = liveFuelPowerW({
      cmdW: commandW,
      tS: this.sim.t,
      p0: this.sim.params.p0,
      eps: this.sim.params.eps,
      pLive: this.clock.pLive,
      pRef: this.clock.pRef,
      tOff: this.clock.tOff,
      useP0Fallback: this.useP0Fallback,
    });
    this.clock.pLive = next.pLive;
    this.clock.pRef = next.pRef;
    this.clock.tOff = next.tOff;
    this.sim.setDrive(next.powerW, rps);
  }

  point(): RimaelPoint {
    return pointFromState(this.sim.params, this.sim.t, this.sim.y, this.sim.heatW, this.sim.rps);
  }

  /**
   * Advance `dt` seconds of model time. Commands are read at each sample with
   * the functions given here, so a scram ramp is what the solver sees at the
   * sample and is then held until the next one.
   */
  advance(dt: number, commandW: () => number, rps: () => number): RimaelPoint[] {
    const tEnd = this.sim.t + Math.max(0, dt);
    const out: RimaelPoint[] = [];
    while (this.clock.nextSample <= tEnd + 1e-12) {
      this.sim.advance(this.clock.nextSample);
      this.readCommand(commandW(), rps());
      out.push(this.point());
      this.clock.nextSample += this.clock.stepS;
    }
    if (this.sim.t < tEnd - 1e-12) this.sim.advance(tEnd);
    return out;
  }
}

/** Same communication step the live Modelica run is started with. */
export function liveStepSeconds(scale: number): number {
  const clamped = Math.min(60, Math.max(1, Number.isFinite(scale) ? scale : 1));
  return Math.min(2, Math.max(0.25, 0.25 * clamped));
}
