import assert from "node:assert/strict";
import test from "node:test";
import { assignRunNumbers } from "./runNumbers.ts";

function item(id: string, createdAt: string, number?: number) {
  return { id, createdAt, number };
}

test("saved runs without a number get the next ids in creation order", () => {
  const items = [
    item("b", "2026-12-02T00:00:00.000Z"),
    item("a", "2026-12-01T00:00:00.000Z"),
  ];
  const assigned = assignRunNumbers(items, 1);
  assert.equal(assigned.changed, true);
  assert.equal(items.find((entry) => entry.id === "a")?.number, 1);
  assert.equal(items.find((entry) => entry.id === "b")?.number, 2);
  assert.equal(assigned.nextNumber, 3);
});

test("a new run continues past numbers already stored", () => {
  const items = [
    item("old", "2026-12-01T00:00:00.000Z", 7),
    item("fresh", "2026-12-03T00:00:00.000Z"),
  ];
  const assigned = assignRunNumbers(items, 4);
  assert.equal(items.find((entry) => entry.id === "old")?.number, 7);
  assert.equal(items.find((entry) => entry.id === "fresh")?.number, 8);
  assert.equal(assigned.nextNumber, 9);
});

test("the counter does not go backwards", () => {
  const items = [item("kept", "2026-12-01T00:00:00.000Z", 2)];
  const assigned = assignRunNumbers(items, 6);
  assert.equal(assigned.changed, false);
  assert.equal(assigned.nextNumber, 6);
});
