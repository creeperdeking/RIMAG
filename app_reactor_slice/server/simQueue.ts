import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { formatPowerMw } from "../shared/powerDisplay";
import { translator } from "../src/i18n/catalog";
import { assignRunNumbers, positiveRunNumber } from "./runNumbers";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..");
const RUN_DIR = path.resolve(REPO_ROOT, "runs", "default");
const QUEUE_FILE = path.join(RUN_DIR, "sim_queue.json");
/** Survives history trimming, so a deleted run's number is never given out again. */
const SEQUENCE_FILE = path.join(RUN_DIR, "run_sequence.txt");
const HISTORY_DIR_ID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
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
  /** Permanent run number. Assigned once and never reused. */
  number: number;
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
  /** The next run number to hand out. Never decreases. */
  nextNumber: number;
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

function readSequence(): number {
  try {
    return positiveRunNumber(Number(fs.readFileSync(SEQUENCE_FILE, "utf8").trim())) ?? 1;
  } catch {
    return 1;
  }
}

function writeSequence(next: number): void {
  const stored = Math.max(readSequence(), next);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const body = `${stored}\n`;
  try {
    if (fs.readFileSync(SEQUENCE_FILE, "utf8") === body) return;
  } catch {
    // The file is created below.
  }
  fs.writeFileSync(SEQUENCE_FILE, body);
}

function applyRunNumbers(state: SimQueueState): boolean {
  const assigned = assignRunNumbers(state.items, state.nextNumber);
  state.nextNumber = assigned.nextNumber;
  return assigned.changed;
}

/** Record the run number beside the run's history, when that directory exists. */
export function writeRunNumberFile(id: string, number: number, create: boolean): void {
  try {
    if (!HISTORY_DIR_ID.test(id) || positiveRunNumber(number) == null) return;
    const root = path.resolve(RUN_DIR, "history");
    const directory = path.resolve(root, id);
    if (path.dirname(directory) !== root) return;
    if (!create && !fs.existsSync(directory)) return;
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "run.json");
    const body = `${JSON.stringify({ number }, null, 2)}\n`;
    try {
      if (fs.readFileSync(file, "utf8") === body) return;
    } catch {
      // Written below.
    }
    fs.writeFileSync(file, body);
  } catch {
    // The history directory can belong to the container. The queue file still has the number.
  }
}

export function loadQueue(): SimQueueState {
  if (!fs.existsSync(QUEUE_FILE)) {
    return { items: [], nextNumber: readSequence() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8")) as unknown;
  } catch {
    return { items: [], nextNumber: readSequence() };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { items: [], nextNumber: readSequence() };
  }
  const record = parsed as { items?: unknown; nextNumber?: unknown };
  const items = Array.isArray(record.items) ? record.items : [];
  const state: SimQueueState = {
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
    nextNumber: Math.max(positiveRunNumber(record.nextNumber) ?? 1, readSequence()),
  };
  const storedNext = positiveRunNumber(record.nextNumber);
  if (applyRunNumbers(state) || state.nextNumber !== storedNext) {
    for (const item of state.items) writeRunNumberFile(item.id, item.number, false);
    saveQueue(state);
  }
  return state;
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
  applyRunNumbers(state);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  writeSequence(state.nextNumber);
  fs.writeFileSync(QUEUE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function queueSnapshot(): SimQueueState {
  return loadQueue();
}

function takeNumber(state: SimQueueState): number {
  const number = state.nextNumber;
  state.nextNumber += 1;
  return number;
}

export function createQueueItem(
  payload: unknown,
  status: QueueItemStatus,
  number: number,
): QueueItem {
  const createdAt = nowIso();
  return {
    id: randomUUID(),
    number,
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
  const item = createQueueItem(payload, "queued", takeNumber(state));
  writeRunNumberFile(item.id, item.number, true);
  state.items.push(item);
  saveQueue(state);
  return item;
}

/** Insert a new running item (Start now). Keeps existing queued items after it. */
export function beginRunning(payload: unknown): QueueItem {
  const state = loadQueue();
  const item = createQueueItem(payload, "running", takeNumber(state));
  writeRunNumberFile(item.id, item.number, true);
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
  const removed = state.items[index];
  state.items.splice(index, 1);
  saveQueue(state);
  removeUnusedNumberFile(removed.id);
  return true;
}

/** A queued run that never started only has its number file. Drop that directory. */
function removeUnusedNumberFile(id: string): void {
  if (!HISTORY_DIR_ID.test(id)) return;
  const root = path.resolve(RUN_DIR, "history");
  const directory = path.resolve(root, id);
  if (path.dirname(directory) !== root || !fs.existsSync(directory)) return;
  let names: string[] = [];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return;
  }
  if (names.length === 1 && names[0] === "run.json") {
    fs.rmSync(directory, { recursive: true, force: true });
  }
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
  const item = createQueueItem(payload ?? {}, "running", takeNumber(state));
  writeRunNumberFile(item.id, item.number, true);
  item.label = payload ? labelFromPayload(payload) : "reattached run";
  state.items = [...finished, item, ...queued];
  saveQueue(state);
  return loadQueue();
}
