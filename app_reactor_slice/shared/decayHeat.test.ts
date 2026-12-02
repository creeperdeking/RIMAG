import assert from "node:assert/strict";
import test from "node:test";
import { decayHeatW, equilibriumDecayFraction, equilibriumDecayW } from "./decayHeat.ts";

test("steady decay matches the curve one second after shutdown", () => {
  const fraction = equilibriumDecayFraction();
  assert.ok(fraction > 0.05 && fraction < 0.08);
  assert.equal(equilibriumDecayW(1_000_000), decayHeatW(1_000_000, -1, 0));
});

test("decay heat falls after shutdown and stays positive", () => {
  const prior = 811.7e6;
  const atShutdown = decayHeatW(prior, -1, 0);
  const afterHour = decayHeatW(prior, -1, 3600);
  assert.ok(afterHour > 0);
  assert.ok(afterHour < atShutdown);
});
