import assert from "node:assert/strict";
import test from "node:test";
import { scramCommandW } from "./scramCommand.ts";

test("a scram falls linearly across 3 seconds of model time", () => {
  assert.equal(scramCommandW(120_000, 0), 120_000);
  assert.equal(scramCommandW(120_000, 1.5), 60_000);
  assert.equal(scramCommandW(120_000, 3), 0);
  assert.equal(scramCommandW(120_000, 9), 0);
});

test("model time is wall time multiplied by the simulation time scale", () => {
  const at = (wallS: number, scale: number) => scramCommandW(120_000, wallS * scale);
  assert.equal(at(1.5, 1), 60_000);
  assert.equal(at(0.15, 10), 60_000);
  assert.equal(at(0.025, 60), 60_000);
  assert.equal(at(3, 1), 0);
  assert.equal(at(0.05, 60), 0);
});
