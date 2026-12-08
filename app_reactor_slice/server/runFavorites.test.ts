import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { archiveReferencedByFavorite, listFavorites, payloadForRerun, toggleFavorite, type RunFavorite } from "./runFavorites.ts";
import type { QueueItem } from "./simQueue.ts";

const ID = "6dce9567-f2e6-4dfc-ae71-fe53aa02f463";

function item(extra: Partial<QueueItem> = {}): QueueItem {
  return {
    id: ID,
    number: 4,
    status: "done",
    label: "keff · 200 batches",
    createdAt: "2026-12-05T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    exitCode: 0,
    payload: {
      setup: { a: 1 },
      simulation: { run_mode: "keff", n_batches: 200, weight_windows: "use" },
    },
    ...extra,
  };
}

test("a starred keff keeps its setup, seed, and archived map", () => {
  const save = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-fav-"));
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-run-"));
  const archive = path.join(run, "history", ID);
  fs.mkdirSync(archive, { recursive: true });
  fs.writeFileSync(path.join(archive, "weight_windows.h5"), "map");
  const starred = toggleFavorite(save, "laurentgros", item({
    transport: [{
      particles: 10000,
      generationsPerBatch: 10,
      inactive: 10,
      seed: 1796400651,
      maxHistorySplits: 250,
      maxGenerationTracks: 2_000_000,
      weightWindows: { file: "weight_windows.h5", sha256: "abc" },
    }],
    weightWindowFile: `history/${ID}/weight_windows.h5`,
    weightWindowSha256: "abc",
  }), run);
  assert.equal(starred.starred, true);
  const favorite = starred.favorites[0];
  const payload = payloadForRerun(favorite) as {
    setup: { a: number };
    simulation: Record<string, unknown>;
  };
  assert.equal(payload.setup.a, 1);
  assert.equal(payload.simulation.n_batches, 200);
  assert.equal(payload.simulation.seed, 1796400651);
  assert.equal(payload.simulation.particles, 10000);
  assert.equal(payload.simulation.ww_archive, `history/${ID}/weight_windows.h5`);
  const again = toggleFavorite(save, "laurentgros", item(), run);
  assert.equal(again.starred, false);
  assert.equal(again.favorites.length, 0);
});

test("a favorite keeps its archived map from being treated as unused", () => {
  const save = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-fav-"));
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-run-"));
  const archive = `history/${ID}/weight_windows.h5`;
  fs.mkdirSync(path.join(run, "history", ID), { recursive: true });
  fs.writeFileSync(path.join(run, "history", ID, "weight_windows.h5"), "map");
  assert.equal(archiveReferencedByFavorite(save, archive), false);
  toggleFavorite(save, "laurentgros", item({
    weightWindowFile: archive,
    weightWindowSha256: "abc",
  }), run);
  assert.equal(archiveReferencedByFavorite(save, archive), true);
  assert.equal(archiveReferencedByFavorite(save, `history/${ID}/other.h5`), false);
});

test("several launches are not pinned to one seed", () => {
  const favorite = {
    id: "fav",
    sourceRunId: ID,
    nickname: "",
    createdAt: "2026-12-05T00:00:00.000Z",
    label: "refine",
    payload: { setup: {}, simulation: { run_mode: "keff", weight_windows: "refine", n_batches: 26 } },
    transport: [
      { particles: 2000, generationsPerBatch: 10, inactive: 10, seed: 1, maxHistorySplits: 250, maxGenerationTracks: 2_000_000, weightWindows: null },
      { particles: 2000, generationsPerBatch: 10, inactive: 10, seed: 2, maxHistorySplits: 250, maxGenerationTracks: 2_000_000, weightWindows: null },
    ],
    weightWindowFile: null,
    weightWindowSha256: null,
  } satisfies RunFavorite;
  const payload = payloadForRerun(favorite) as { simulation: Record<string, unknown> };
  assert.equal(payload.simulation.seed, undefined);
  assert.equal(payload.simulation.n_batches, 26);
  assert.equal(payload.simulation.weight_windows, "refine");
});

test("a favorite keeps the finished result after the history row is gone", () => {
  const save = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-fav-"));
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "rimag-run-"));
  const finished = item({
    finishedAt: "2026-12-05T16:32:08.000Z",
    result: { keff: 1.01234, keffUncertainty: 0.0002 },
  });
  toggleFavorite(save, "laurentgros", finished, run);
  const kept = listFavorites(save, "laurentgros", () => null, run);
  assert.equal(kept[0]?.status, "done");
  assert.equal(kept[0]?.finishedAt, "2026-12-05T16:32:08.000Z");
  assert.equal(kept[0]?.result?.keff, 1.01234);
});
