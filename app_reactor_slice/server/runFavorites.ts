import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { QueueItem, QueueItemResult, QueueItemStatus, RunTransport } from "./simQueue";

const USERNAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const ARCHIVE =
  /^history\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/weight_windows\.h5$/;
const NICKNAME_MAX = 80;

export class FavoriteError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export type RunFavorite = {
  id: string;
  sourceRunId: string;
  nickname: string;
  createdAt: string;
  label: string;
  payload: unknown;
  status?: QueueItemStatus | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  exitCode?: number | null;
  result?: QueueItemResult | null;
  number?: number | null;
  transport: RunTransport[];
  weightWindowFile: string | null;
  weightWindowSha256: string | null;
};

export type RunFavoriteSummary = {
  id: string;
  sourceRunId: string;
  nickname: string;
  createdAt: string;
  label: string;
  payload: unknown;
  status: QueueItemStatus | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  result: QueueItemResult | null;
  number: number | null;
};

/** True when some account's favorite re-run still needs this archived map. */
export function archiveReferencedByFavorite(saveDirectory: string, archive: string): boolean {
  const root = path.resolve(saveDirectory, "users");
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return false;
  }
  return names.some((name) => {
    if (!USERNAME.test(name)) return false;
    return readAll(saveDirectory, name).some((favorite) => favorite.weightWindowFile === archive);
  });
}

export function summarizeFavorite(favorite: RunFavorite): RunFavoriteSummary {
  return {
    id: favorite.id,
    sourceRunId: favorite.sourceRunId,
    nickname: favorite.nickname,
    createdAt: favorite.createdAt,
    label: favorite.label,
    payload: favorite.payload,
    status: favorite.status ?? null,
    startedAt: favorite.startedAt ?? null,
    finishedAt: favorite.finishedAt ?? null,
    exitCode: favorite.exitCode ?? null,
    result: favorite.result ?? null,
    number: favorite.number ?? null,
  };
}

function favoritesPath(saveDirectory: string, username: string): string {
  const name = username.trim().toLowerCase();
  if (!USERNAME.test(name)) throw new FavoriteError("invalid", 400);
  const root = path.resolve(saveDirectory, "users");
  const file = path.resolve(root, name, "favorites.json");
  if (path.dirname(file) !== path.resolve(root, name)) throw new FavoriteError("invalid", 400);
  return file;
}

function readAll(saveDirectory: string, username: string): RunFavorite[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(favoritesPath(saveDirectory, username), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isFavorite);
  } catch (error: unknown) {
    if (error instanceof FavoriteError) throw error;
    return [];
  }
}

function writeAll(saveDirectory: string, username: string, favorites: RunFavorite[]): void {
  const file = favoritesPath(saveDirectory, username);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(favorites, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

function isFavorite(value: unknown): value is RunFavorite {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.sourceRunId === "string" &&
    typeof record.nickname === "string" &&
    typeof record.createdAt === "string" &&
    typeof record.label === "string" &&
    Array.isArray(record.transport)
  );
}

function storedArchive(runDir: string, file: string | null | undefined): string | null {
  if (!file || !ARCHIVE.test(file)) return null;
  const root = path.resolve(runDir);
  const full = path.resolve(root, file);
  if (full !== path.join(root, file)) return null;
  return fs.existsSync(full) ? file : null;
}

function rememberedRun(source: QueueItem): Pick<
  RunFavorite,
  "label" | "payload" | "status" | "startedAt" | "finishedAt" | "exitCode" | "result" | "number"
> {
  return {
    label: source.label,
    payload: source.payload ?? null,
    status: source.status,
    startedAt: source.startedAt ?? null,
    finishedAt: source.finishedAt ?? null,
    exitCode: source.exitCode ?? null,
    result: source.result ?? null,
    number: source.number ?? null,
  };
}

function absorb(favorite: RunFavorite, source: QueueItem | null, runDir: string): RunFavorite {
  if (!source || source.id !== favorite.sourceRunId) return favorite;
  const transport =
    Array.isArray(source.transport) && source.transport.length > 0
      ? structuredClone(source.transport)
      : favorite.transport;
  const weightWindowFile = storedArchive(runDir, source.weightWindowFile) ?? favorite.weightWindowFile;
  const weightWindowSha256 = source.weightWindowSha256 ?? favorite.weightWindowSha256;
  const remembered = rememberedRun(source);
  const sameRun =
    favorite.label === remembered.label &&
    favorite.status === remembered.status &&
    (favorite.startedAt ?? null) === remembered.startedAt &&
    (favorite.finishedAt ?? null) === remembered.finishedAt &&
    (favorite.exitCode ?? null) === remembered.exitCode &&
    JSON.stringify(favorite.payload) === JSON.stringify(remembered.payload) &&
    JSON.stringify(favorite.result ?? null) === JSON.stringify(remembered.result) &&
    (favorite.number ?? null) === remembered.number;
  if (
    sameRun &&
    JSON.stringify(transport) === JSON.stringify(favorite.transport) &&
    weightWindowFile === favorite.weightWindowFile &&
    weightWindowSha256 === favorite.weightWindowSha256
  ) {
    return favorite;
  }
  return { ...favorite, ...remembered, transport, weightWindowFile, weightWindowSha256 };
}

export function listFavorites(
  saveDirectory: string,
  username: string,
  lookup?: (id: string) => QueueItem | null,
  runDir?: string,
): RunFavorite[] {
  const favorites = readAll(saveDirectory, username);
  if (!lookup || !runDir) return favorites;
  let changed = false;
  const next = favorites.map((favorite) => {
    const updated = absorb(favorite, lookup(favorite.sourceRunId), runDir);
    if (updated !== favorite) changed = true;
    return updated;
  });
  if (changed) writeAll(saveDirectory, username, next);
  return next;
}

/** Star a run, or remove the existing star for that queue item. */
export function toggleFavorite(
  saveDirectory: string,
  username: string,
  item: QueueItem | null,
  runDir: string,
): { starred: boolean; favorites: RunFavorite[] } {
  if (!item) throw new FavoriteError("not_found", 404);
  const favorites = readAll(saveDirectory, username);
  const existing = favorites.findIndex((favorite) => favorite.sourceRunId === item.id);
  if (existing >= 0) {
    favorites.splice(existing, 1);
    writeAll(saveDirectory, username, favorites);
    return { starred: false, favorites };
  }
  if (!item.payload || typeof item.payload !== "object" || Array.isArray(item.payload)) {
    throw new FavoriteError("no_payload", 400);
  }
  const favorite: RunFavorite = {
    id: randomUUID(),
    sourceRunId: item.id,
    nickname: "",
    createdAt: new Date().toISOString(),
    label: item.label,
    payload: structuredClone(item.payload),
    status: item.status,
    startedAt: item.startedAt ?? null,
    finishedAt: item.finishedAt ?? null,
    exitCode: item.exitCode ?? null,
    result: item.result ? structuredClone(item.result) : null,
    number: item.number ?? null,
    transport: Array.isArray(item.transport) ? structuredClone(item.transport) : [],
    weightWindowFile: storedArchive(runDir, item.weightWindowFile),
    weightWindowSha256: item.weightWindowSha256 ?? null,
  };
  favorites.push(favorite);
  writeAll(saveDirectory, username, favorites);
  return { starred: true, favorites };
}

export function renameFavorite(
  saveDirectory: string,
  username: string,
  id: string,
  nickname: unknown,
): RunFavorite {
  if (typeof nickname !== "string") throw new FavoriteError("invalid", 400);
  const cleaned = nickname.replace(/[\u0000-\u001f]/g, "").trim().slice(0, NICKNAME_MAX);
  const favorites = readAll(saveDirectory, username);
  const index = favorites.findIndex((favorite) => favorite.id === id);
  if (index < 0) throw new FavoriteError("not_found", 404);
  favorites[index] = { ...favorites[index], nickname: cleaned };
  writeAll(saveDirectory, username, favorites);
  return favorites[index];
}

export function removeFavorite(saveDirectory: string, username: string, id: string): RunFavorite[] {
  const favorites = readAll(saveDirectory, username);
  const next = favorites.filter((favorite) => favorite.id !== id);
  if (next.length === favorites.length) throw new FavoriteError("not_found", 404);
  writeAll(saveDirectory, username, next);
  return next;
}

/**
 * One recorded launch can be replayed exactly. A job with several launches
 * (autorefine, fast dose, generate-then-keff) keeps the form settings and
 * draws a fresh seed for each launch.
 */
export function replayTransport(transport: RunTransport[]): RunTransport | null {
  return transport.length === 1 ? transport[0] : null;
}

export function payloadForRerun(favorite: RunFavorite): unknown {
  const root = favorite.payload;
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    throw new FavoriteError("no_payload", 400);
  }
  const record = root as Record<string, unknown>;
  const simulationRaw = record.simulation;
  if (!simulationRaw || typeof simulationRaw !== "object" || Array.isArray(simulationRaw)) {
    throw new FavoriteError("no_payload", 400);
  }
  const simulation: Record<string, unknown> = { ...(simulationRaw as Record<string, unknown>) };
  const replay = replayTransport(favorite.transport);
  if (replay) {
    if (replay.particles != null) simulation.particles = replay.particles;
    if (replay.generationsPerBatch != null) simulation.generations_per_batch = replay.generationsPerBatch;
    if (replay.inactive != null) simulation.inactive = replay.inactive;
    if (replay.seed != null) simulation.seed = replay.seed;
    if (replay.maxHistorySplits != null) simulation.max_history_splits = replay.maxHistorySplits;
    if (replay.maxGenerationTracks != null) simulation.max_generation_tracks = replay.maxGenerationTracks;
  }
  if (favorite.weightWindowFile && simulation.weight_windows === "use") {
    simulation.ww_archive = favorite.weightWindowFile;
  }
  return { ...record, simulation };
}

export function rerunFavorite(
  saveDirectory: string,
  username: string,
  id: string,
  lookup: (sourceRunId: string) => QueueItem | null,
  runDir: string,
): unknown {
  const favorites = listFavorites(saveDirectory, username, lookup, runDir);
  const favorite = favorites.find((entry) => entry.id === id);
  if (!favorite) throw new FavoriteError("not_found", 404);
  return payloadForRerun(favorite);
}
