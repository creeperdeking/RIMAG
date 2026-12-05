import fs from "node:fs";
import path from "node:path";
import type { RunTransport } from "./simQueue";

const HISTORY_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export type RecordedRunHistory = {
  transport: RunTransport[];
  /** Path relative to the run directory. */
  weightWindowFile: string | null;
  weightWindowSha256: string | null;
};

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function weightWindow(value: unknown): RunTransport["weightWindows"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.file !== "weight_windows.h5" || typeof record.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.sha256)) {
    return null;
  }
  const stored: NonNullable<RunTransport["weightWindows"]> = { file: record.file, sha256: record.sha256 };
  if (record.meta === "weight_windows_meta.json") stored.meta = record.meta;
  return stored;
}

function transportRecord(value: unknown): RunTransport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    particles: numberOrNull(record.particles),
    generationsPerBatch: numberOrNull(record.generations_per_batch),
    inactive: numberOrNull(record.inactive),
    seed: numberOrNull(record.seed),
    maxHistorySplits: numberOrNull(record.max_history_splits),
    maxGenerationTracks: numberOrNull(record.max_generation_tracks),
    weightWindows: weightWindow(record.weight_windows),
  };
}

/** Read the transport file a run wrote under history/<id>/. */
export function readRunHistory(runDir: string, itemId: string): RecordedRunHistory | null {
  if (!HISTORY_ID.test(itemId)) return null;
  const directory = path.join(runDir, "history", itemId);
  const file = path.join(directory, "transport.json");
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const transport = rows.map(transportRecord).filter((row): row is RunTransport => row != null);
  if (transport.length === 0) return null;
  const used = [...transport].reverse().find((row) => row.weightWindows);
  const archive = used?.weightWindows ?? null;
  const archivePath = archive ? path.join(directory, archive.file) : null;
  const present = archive && archivePath && fs.existsSync(archivePath);
  return {
    transport,
    weightWindowFile: present ? path.posix.join("history", itemId, archive.file) : null,
    weightWindowSha256: present && archive ? archive.sha256 : null,
  };
}
