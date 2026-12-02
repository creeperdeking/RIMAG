import assert from "node:assert/strict";
import fs from "node:fs";
import {
  RimaelIntegrator,
  circuitArcs,
  liveFuelPowerW,
  mod360,
  overlapArcLenDeg,
  pointFromState,
  viewFraction,
  type RimaelParams,
} from "./rimaelModel.ts";

/**
 * OpenModelica `RIMAEL.Reactor` at 0.2 rev/s with the override recorded in
 * `run_reactor_override.mos` and the air-bridge table in the fixture.
 * Temperatures are kelvin. Sections are `disk.T_section[1]` through `[12]`.
 * The browser gives each shield arc its own heat capacity, so the fuel, shell,
 * and disk stay near that shared-capacitor run without matching it to 0.01 K.
 */
const REFERENCE: { t: number; fuel: number; shell: number; disk: number; sections: number[] }[] = [
  {
    t: 1,
    fuel: 1523.215838743044,
    shell: 1436.323256605953,
    disk: 1453.716162559671,
    sections: [1455.86399047832, 1453.964428407442, 1453.289758077611, 1452.860658022401, 1452.4532083049, 1452.354113817162, 1452.375245222805, 1452.716208746952, 1453.160671717465, 1453.571804972763, 1455.212079876057, 1456.77178307218],
  },
  {
    t: 10,
    fuel: 1523.803721350568,
    shell: 1439.601737514947,
    disk: 1456.131300667726,
    sections: [1455.84712192493, 1456.63896065887, 1456.799905947082, 1456.650782245563, 1456.539799375654, 1456.365302153515, 1456.183278225179, 1455.997304188872, 1455.798767822612, 1455.690448508954, 1455.591166883778, 1455.472770077711],
  },
  {
    t: 60,
    fuel: 1531.42216427988,
    shell: 1448.360275645028,
    disk: 1465.425180114886,
    sections: [1464.810518148269, 1466.574298490561, 1466.989890601188, 1466.720381317041, 1466.505634524796, 1466.075098147707, 1465.559319211551, 1465.05021732454, 1464.545823586343, 1464.240843890817, 1464.08860401612, 1463.9415321197],
  },
];

const arcs = circuitArcs(0.14705905360853766, 0.24264665618505912, 0.3676476340213441, 0.24264665618505912, 12);

function loadTable(): { tempC: number[]; flux: number[] } {
  const text = fs.readFileSync(new URL("./fixtures/tpv_absorbed_ref.txt", import.meta.url), "utf8");
  const tempC: number[] = [];
  const flux: number[] = [];
  for (const line of text.split(/\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("double")) continue;
    const [a, b] = line.trim().split(/\s+/);
    const t = Number(a);
    const q = Number(b);
    if (Number.isFinite(t) && Number.isFinite(q)) {
      tempC.push(t);
      flux.push(q);
    }
  }
  return { tempC, flux };
}

const table = loadTable();
const params: RimaelParams = {
  cFuel: 158237.55714063018,
  cShield: 508207.1461654255,
  cShell: 100,
  cFace: 71734.24700612632 / 2,
  gThrough: 13685.562997200532,
  grFuel: 2.47643520901724,
  grShield: 2.410158633211241,
  grTpv: 2.47643520901724,
  gFuel: 647.1187520030865,
  gShield: 622.4133616415985,
  gDiskShell: 631.9392669110903,
  p0: 615284.6057369594,
  rps: 0.2,
  fuelK: 1523.15,
  shieldK: 1453.4111772069928,
  shellK: 1423.1363556306023,
  diskK: 1453.4111772069928,
  areaCm2: 241510.31309619988,
  tableTempC: table.tempC,
  tableFlux: table.flux,
  eps: 1e-6,
  nSections: 12,
  ...arcs,
};

assert.equal(mod360(-10), 350);
assert.equal(overlapArcLenDeg(0, 90, 0, 30), 30);
assert.equal(overlapArcLenDeg(0, 90, 80, 110), 10);
assert.equal(overlapArcLenDeg(350, 20, 0, 10), 10);
const fuelView = viewFraction(arcs.fuelArc, 0, 30, 0);
assert.ok(fuelView > 0.9 && fuelView <= 1);
const shieldView = viewFraction(arcs.shield1Arc, 0, 30, arcs.fuelArc.len);
assert.ok(shieldView > 1);

const steady = liveFuelPowerW({ cmdW: 1000, tS: 0, p0: 5000, eps: 1e-6, pLive: 0, pRef: 0, tOff: -1 });
assert.ok(steady.powerW > 1000);
assert.equal(steady.pRef, 1000);
assert.equal(steady.tOff, -1);
const cold = liveFuelPowerW({ cmdW: 0, tS: 0, p0: 5000, eps: 1e-6, pLive: 0, pRef: 0, tOff: -1, useP0Fallback: false });
assert.equal(cold.powerW, 0);
assert.equal(cold.pRef, 0);
const hotScram = liveFuelPowerW({ cmdW: 0, tS: 0, p0: 5000, eps: 1e-6, pLive: 0, pRef: 1000, tOff: 0 });
assert.equal(hotScram.pRef, 1000);
assert.ok(hotScram.powerW > 0 && hotScram.powerW < 1000);

const sim = new RimaelIntegrator(params);
for (const ref of REFERENCE) {
  sim.advance(ref.t);
  const point = pointFromState(params, sim.t, sim.y, params.p0, params.rps);
  assert.ok(Math.abs(point.fuelK - ref.fuel) < 0.1, `fuel at ${ref.t}s`);
  assert.ok(Math.abs(point.shellK - ref.shell) < 0.1, `shell at ${ref.t}s`);
  assert.ok(Math.abs(point.diskK - ref.disk) < 0.05, `disk at ${ref.t}s`);
  ref.sections.forEach((kelvin, index) => {
    assert.ok(Math.abs(point.sectionK[index] - kelvin) < 0.5, `section ${index} at ${ref.t}s`);
  });
  if (ref.t === 60) {
    assert.ok(Math.abs(point.shield1K - point.shield2K) > 1, "the two shield arcs keep separate temperatures");
  }
}

const spin = new RimaelIntegrator(params, { rps: 0.2 });
spin.advance(2);
const held = spin.thetaDeg();
assert.ok(Math.abs(held - 360 * 0.2 * 2) < 1e-6);
spin.setDrive(spin.heatW, 0.05);
assert.ok(Math.abs(spin.thetaDeg() - held) < 1e-6, "a new disk speed keeps the current angle");
spin.advance(2.5);
assert.ok(Math.abs(spin.thetaDeg() - (held + 360 * 0.05 * 0.5)) < 1e-3);
spin.setDrive(spin.heatW, 0);
const stopped = spin.thetaDeg();
spin.advance(4);
assert.ok(Math.abs(spin.thetaDeg() - stopped) < 1e-6, "a stopped disk stays where it stopped");
