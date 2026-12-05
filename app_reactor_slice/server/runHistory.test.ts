import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readRunHistory } from "./runHistory.ts";

const ID = "6dce9567-f2e6-4dfc-ae71-fe53aa02f463";

test("reads transport settings and the copied keff map", () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-history-"));
  const directory = path.join(runDir, "history", ID);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "weight_windows.h5"), "map");
  fs.writeFileSync(
    path.join(directory, "transport.json"),
    `${JSON.stringify([
      {
        particles: 2000,
        generations_per_batch: 10,
        inactive: 10,
        seed: 11,
        max_history_splits: 250,
        max_generation_tracks: 2000000,
        weight_windows: null,
      },
      {
        particles: 10000,
        generations_per_batch: 10,
        inactive: 10,
        seed: 22,
        max_history_splits: 250,
        max_generation_tracks: 2000000,
        weight_windows: { file: "weight_windows.h5", sha256: "a".repeat(64), meta: "weight_windows_meta.json" },
      },
    ])}\n`,
  );
  const history = readRunHistory(runDir, ID);
  assert.ok(history);
  assert.equal(history.transport.length, 2);
  assert.equal(history.transport[1].particles, 10000);
  assert.equal(history.transport[1].generationsPerBatch, 10);
  assert.equal(history.transport[1].inactive, 10);
  assert.equal(history.transport[1].seed, 22);
  assert.equal(history.transport[1].maxHistorySplits, 250);
  assert.equal(history.weightWindowFile, `history/${ID}/weight_windows.h5`);
  assert.equal(history.weightWindowSha256, "a".repeat(64));
  assert.equal(readRunHistory(runDir, "../escape"), null);
});
