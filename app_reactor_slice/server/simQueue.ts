import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { formatPowerMw } from "../shared/powerDisplay";
import { translator } from "../src/i18n/catalog";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..");
const RUN_DIR = path.resolve(REPO_ROOT, "runs", "default");
const QUEUE_FILE = path.join(RUN_DIR, "sim_queue.json");
const MAX_HISTORY = 100;

export type QueueItemStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type QueueItemResult = {
  summary?: string | null;
  keff?: number | null;
  keffUncertainty?: number | null;
  wwPasses?: number | null;
  wwLastPass?: string | null;
  wwUpdatedAt?: string | null;
  wwSpatialCoverage?: number | null;
  wwOuterCoverage?: number | null;
  wwReachYCm?: number | null;
  wwMeshRMaxCm?: number | null;
  /** InGaAs MAGIC mesh coverage after seed/refine (fraction 0–1). */
  ingaasReached?: number | null;
  ingaasVoxels?: number | null;
  ingaasReachFraction?: number | null;
  ingaasEnergyFraction?: number | null;
  ingaasRefineScores?: { total: number; flux: number; ddd: number } | null;
  /** Cumulative photon heating in the InGaAs, kGy over gammaYears. */
  gammaKGy?: number | null;
  gammaCi95Pct?: number | null;
  gammaYears?: number | null;
  /** Cumulative InGaAs displacement damage, MeV/g over dddYears. */
  dddMeVPerG?: number | null;
  dddCi95Pct?: number | null;
  dddYears?: number | null;
  dddUnresolved?: boolean;
  /** Wang remaining Pmax/Pmax0 over the same exposure. */
  pmaxRemaining?: number | null;
  pmaxCi95Pct?: number | null;
  pmaxYears?: number | null;
  pmaxFluenceM2?: number | null;
  pmaxOutsideRange?: boolean | null;
  pmaxFastRemaining?: number | null;
  pmaxTruncatedRemaining?: number | null;
  /** voxels/reached applied to this item's InGaAs dose. Absent when the dose was not raised. */
  ingaasScoreScale?: number | null;
  /** Fuel lifetime at this item's slice power, until mean keff stays below 1. */
  depletionYears?: number | null;
  depletionDays?: number | null;
  depletionBurnup?: number | null;
  depletionBelowOne?: boolean | null;
};

export type QueueItem = {
  id: string;
  status: QueueItemStatus;
  label: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  payload: unknown;
  result?: QueueItemResult | null;
  /** Docker container created for this item, when the run was launched. */
  containerName?: string | null;
  /** Autorefine passes that already finished. Survives a server reload. */
  refinePassesDone?: number;
  /** Map approved by the preceding autorefine item for this DDD run. */
  requiredWwSha256?: string;
  /** Settings each OpenMC launch of this item actually used. */
  transport?: RunTransport[];
  /** Weight-window map a keff launch loaded, relative to the run directory. */
  weightWindowFile?: string | null;
  weightWindowSha256?: string | null;
};

export type RunTransport = {
  particles: number | null;
  generationsPerBatch: number | null;
  inactive: number | null;
  seed: number | null;
  maxHistorySplits: number | null;
  maxGenerationTracks: number | null;
  weightWindows: { file: string; sha256: string; meta?: string } | null;
};

export type SimQueueState = {
  items: QueueItem[];
};

const PAUSE_FILE = path.join(RUN_DIR, "queue.paused");

function nowIso() {
  return new Date().toISOString();
}

/** Pause survives a Vite reload. The queue file is rewritten by older processes, so this is a separate file. */
export function readQueuePaused(): boolean {
  try {
    return fs.readFileSync(PAUSE_FILE, "utf8").trim() === "1";
  } catch {
    return false;
  }
}

export function writeQueuePaused(paused: boolean): void {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const next = paused ? "1\n" : "0\n";
  let current = "";
  try {
    current = fs.readFileSync(PAUSE_FILE, "utf8");
  } catch {
    current = "";
  }
  if (current === next) return;
  fs.writeFileSync(PAUSE_FILE, next);
}

export function labelFromPayload(payload: unknown): string {
  const root =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const simulation =
    root.simulation && typeof root.simulation === "object" && !Array.isArray(root.simulation)
      ? (root.simulation as Record<string, unknown>)
      : root;
  const mode = String(simulation.run_mode ?? "keff");
  const t = translator("en");
  const modeLabel =
    mode === "fast_ddd"
      ? t("modes.fastDdd")
      : mode === "keff_gamma_dose"
        ? "InGaAs gamma dose"
        : mode === "slab"
          ? "fast slab"
          : mode === "depletion"
            ? "fuel depletion"
            : mode;
  const ww = String(simulation.weight_windows ?? "no");
  const batches = simulation.n_batches;
  const pitch = simulation.conical_pitch;
  const bits = [modeLabel];
  if (mode !== "fast_ddd" && ww && ww !== "no") {
    bits.push(`ww=${ww}`);
  }
  if (typeof batches === "number" && Number.isFinite(batches)) {
    bits.push(t(mode === "fast_ddd" ? "simulation.fastDddTrialBatches" : "simulation.batchCount", { count: batches }));
  }
  if (typeof pitch === "number" && Number.isFinite(pitch)) bits.push(`${pitch}°`);
  const setup =
    root.setup && typeof root.setup === "object" && !Array.isArray(root.setup)
      ? (root.setup as Record<string, unknown>)
      : {};
  const overrideMw = simulation.thermal_power_mw;
  const thermalW = setup.period_thermal_w;
  if (typeof overrideMw === "number" && Number.isFinite(overrideMw) && overrideMw > 0) {
    bits.push(formatPowerMw(overrideMw, "thermal"));
  } else if (typeof thermalW === "number" && Number.isFinite(thermalW) && thermalW > 0) {
    bits.push(`${formatPowerMw(thermalW / 1e6, "thermal")}/period`);
  }
  return bits.join(" · ");
}

export function loadQueue(): SimQueueState {
  try {
    if (!fs.existsSync(QUEUE_FILE)) return { items: [] };
    const parsed = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { items: [] };
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) return { items: [] };
    return {
      items: items.filter(
        (item): item is QueueItem =>
          !!item &&
          typeof item === "object" &&
          typeof (item as QueueItem).id === "string" &&
          typeof (item as QueueItem).status === "string",
      ).map((item) =>
        typeof item.label === "string" && item.label.includes("MWₜₕ")
          ? { ...item, label: item.label.replaceAll("MWₜₕ", "MWth") }
          : item,
      ),
    };
  } catch {
    return { items: [] };
  }
}

function trimHistory(state: SimQueueState) {
  const finished = state.items.filter(
    (entry) =>
      entry.status === "done" || entry.status === "failed" || entry.status === "cancelled",
  );
  if (finished.length <= MAX_HISTORY) return;
  const drop = new Set(finished.slice(0, finished.length - MAX_HISTORY).map((entry) => entry.id));
  state.items = state.items.filter((entry) => !drop.has(entry.id));
}

export function saveQueue(state: SimQueueState) {
  trimHistory(state);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(QUEUE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function queueSnapshot(): SimQueueState {
  return loadQueue();
}

export function createQueueItem(payload: unknown, status: QueueItemStatus = "queued"): QueueItem {
  const createdAt = nowIso();
  return {
    id: randomUUID(),
    status,
    label: labelFromPayload(payload),
    createdAt,
    startedAt: status === "running" ? createdAt : null,
    finishedAt: null,
    exitCode: null,
    payload,
    result: null,
  };
}

export function appendQueued(payload: unknown): QueueItem {
  const state = loadQueue();
  const item = createQueueItem(payload, "queued");
  state.items.push(item);
  saveQueue(state);
  return item;
}

/** Insert a new running item (Start now). Keeps existing queued items after it. */
export function beginRunning(payload: unknown): QueueItem {
  const state = loadQueue();
  const item = createQueueItem(payload, "running");
  const queued = state.items.filter((entry) => entry.status === "queued");
  const finished = state.items.filter((entry) => entry.status !== "queued" && entry.status !== "running");
  // Drop stale "running" rows from a crashed server; keep history + remaining queue.
  state.items = [...finished, item, ...queued];
  saveQueue(state);
  return item;
}

export function markRunning(id: string): QueueItem | null {
  const state = loadQueue();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) return null;
  item.status = "running";
  item.startedAt = item.startedAt ?? nowIso();
  item.finishedAt = null;
  item.exitCode = null;
  saveQueue(state);
  return item;
}

export function markFinished(
  id: string | null,
  exitCode: number,
  status: Extract<QueueItemStatus, "done" | "failed" | "cancelled">,
  result?: QueueItemResult | null,
): QueueItem | null {
  const state = loadQueue();
  const item =
    (id ? state.items.find((entry) => entry.id === id) : null) ??
    state.items.find((entry) => entry.status === "running") ??
    null;
  if (!item) {
    saveQueue(state);
    return null;
  }
  item.status = status;
  item.exitCode = exitCode;
  item.finishedAt = nowIso();
  if (result !== undefined) item.result = result;
  saveQueue(state);
  return item;
}

export function removeQueued(id: string): boolean {
  const state = loadQueue();
  const index = state.items.findIndex((entry) => entry.id === id);
  if (index < 0) return false;
  if (state.items[index].status !== "queued") {
    throw new Error("Only queued runs can be removed.");
  }
  state.items.splice(index, 1);
  saveQueue(state);
  return true;
}

const FINISHED_STATUS = new Set<QueueItemStatus>(["done", "failed", "cancelled"]);

/** Drop one finished row from the visible history. Running and queued rows stay. */
export function removeFinished(id: string): boolean {
  const state = loadQueue();
  const index = state.items.findIndex((entry) => entry.id === id);
  if (index < 0) return false;
  const status = state.items[index].status;
  if (status === "running") throw new Error("A running simulation cannot be deleted.");
  if (!FINISHED_STATUS.has(status)) throw new Error("Only finished runs can be deleted from the history.");
  state.items.splice(index, 1);
  saveQueue(state);
  return true;
}

export function updateQueuedPayload(id: string, payload: unknown): QueueItem {
  const state = loadQueue();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) throw new Error("Queue item not found.");
  if (item.status !== "queued") throw new Error("Only queued runs can be edited.");
  item.payload = payload;
  item.label = labelFromPayload(payload);
  saveQueue(state);
  return item;
}

/**
 * Reorder queued items. `orderedQueuedIds` must be a permutation of current queued ids.
 * Running and finished rows keep their relative blocks.
 */
export function reorderQueued(orderedQueuedIds: string[]): SimQueueState {
  const state = loadQueue();
  const queued = state.items.filter((entry) => entry.status === "queued");
  const queuedIds = new Set(queued.map((entry) => entry.id));
  if (orderedQueuedIds.length !== queued.length) {
    throw new Error("Reorder list must include every queued run once.");
  }
  for (const id of orderedQueuedIds) {
    if (!queuedIds.has(id)) throw new Error(`Unknown or non-queued id ${id}`);
  }
  if (new Set(orderedQueuedIds).size !== orderedQueuedIds.length) {
    throw new Error("Reorder list has duplicate ids.");
  }
  const byId = new Map(queued.map((entry) => [entry.id, entry]));
  const reordered = orderedQueuedIds.map((id) => byId.get(id)!);
  const finished = state.items.filter(
    (entry) =>
      entry.status === "done" || entry.status === "failed" || entry.status === "cancelled",
  );
  const running = state.items.filter((entry) => entry.status === "running");
  state.items = [...finished, ...running, ...reordered];
  saveQueue(state);
  return state;
}

export function getQueueItem(id: string): QueueItem | null {
  return loadQueue().items.find((entry) => entry.id === id) ?? null;
}

export function peekNextQueued(): QueueItem | null {
  const state = loadQueue();
  return state.items.find((entry) => entry.status === "queued") ?? null;
}

export function setRefinePassesDone(id: string, count: number): void {
  const state = loadQueue();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) return;
  item.refinePassesDone = count;
  saveQueue(state);
}

export function setRunTransport(
  id: string,
  transport: RunTransport[],
  weightWindowFile: string | null,
  weightWindowSha256: string | null,
): void {
  const state = loadQueue();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) return;
  item.transport = transport;
  item.weightWindowFile = weightWindowFile;
  item.weightWindowSha256 = weightWindowSha256;
  saveQueue(state);
}

export function rememberContainer(id: string, containerName: string): void {
  const state = loadQueue();
  const item = state.items.find((entry) => entry.id === id);
  if (!item) return;
  item.containerName = containerName;
  saveQueue(state);
}

/**
 * A container is still transporting. Show that queue item as running instead of
 * leaving a finished row up while the process continues.
 */
export function showLiveContainer(containerName: string): QueueItem | null {
  const state = loadQueue();
  const owned = [...state.items].reverse().find((entry) => entry.containerName === containerName);
  if (owned?.status === "cancelled") return null;
  const item = owned ?? state.items.find((entry) => entry.status === "running") ?? null;
  if (!item) return null;
  const wasRunning = item.status === "running";
  item.status = "running";
  item.containerName = containerName;
  if (!wasRunning) {
    item.finishedAt = null;
    item.exitCode = null;
  }
  saveQueue(state);
  return item;
}

/** After a Vite restart: demote orphan "running" rows if the container is gone. */
export function reconcileAfterRestart(containerAlive: boolean): SimQueueState {
  const state = loadQueue();
  let changed = false;
  for (const item of state.items) {
    if (item.status !== "running") continue;
    if (containerAlive) continue;
    item.status = "queued";
    item.startedAt = null;
    changed = true;
  }
  if (changed) saveQueue(state);
  return loadQueue();
}

/** If Docker is still transporting but the queue has no running row, add one. */
export function ensureRunningPlaceholder(payload: unknown | null, containerAlive: boolean): SimQueueState {
  const state = loadQueue();
  if (!containerAlive) return state;
  if (state.items.some((item) => item.status === "running")) return state;
  const finished = state.items.filter(
    (entry) =>
      entry.status === "done" || entry.status === "failed" || entry.status === "cancelled",
  );
  const queued = state.items.filter((entry) => entry.status === "queued");
  const item = createQueueItem(payload ?? {}, "running");
  item.label = payload ? labelFromPayload(payload) : "reattached run";
  saveQueue({ items: [...finished.slice(-20), item, ...queued] });
  return loadQueue();
}
