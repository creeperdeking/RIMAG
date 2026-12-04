import type { RunMode, WeightWindowsRun } from "../constants";
import type { Translation } from "./LanguageProvider";
import type { MessageKey, Translate } from "./catalog";

const modeKeys: Record<RunMode, MessageKey> = {
  keff: "modes.keff",
  keff_notallies: "modes.keffNoTallies",
  render: "modes.render",
  depletion: "modes.depletion",
  keff_emitter_gamma_source: "modes.gammaSource",
  keff_gamma_dose: "modes.gammaDose",
  norun: "modes.noRun",
  slab: "modes.slab",
};

const statusKeys: Readonly<Record<string, MessageKey>> = {
  queued: "runs.queued",
  running: "runs.running",
  done: "runs.done",
  failed: "runs.failed",
  cancelled: "runs.cancelled",
};

const windowKeys: Record<WeightWindowsRun, MessageKey> = {
  no: "simulation.wwAnalog",
  use: "simulation.wwUseShort",
  generate: "simulation.wwGenerateShort",
  seed: "simulation.seed",
  refine: "simulation.refine",
  autorefine: "simulation.autorefine",
};

function label(keys: Readonly<Record<string, MessageKey>>, value: string, t: Translate): string {
  return Object.hasOwn(keys, value) ? t(keys[value]) : value;
}

export function simulationMode(value: string, t: Translate): string {
  return label(modeKeys, value, t);
}

export function simulationStatus(value: string, t: Translate): string {
  return label(statusKeys, value, t);
}

export function weightWindowMode(value: string, t: Translate): string {
  return label(windowKeys, value, t);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Compose the label from the stored inputs, including for runs saved before localization. */
export function queueLabel(item: { label: string; payload?: unknown }, translation: Translation): string {
  if (translation.language === "en") return item.label;
  const { t, formatNumber, formatPowerMw } = translation;
  const payload = record(item.payload);
  const sim = record(payload?.simulation) ?? payload;
  if (!sim || typeof sim.run_mode !== "string") return item.label;
  const bits = [simulationMode(sim.run_mode, t)];
  if (typeof sim.weight_windows === "string" && sim.weight_windows && sim.weight_windows !== "no") {
    bits.push(t("simulation.wwCountLabel", { mode: weightWindowMode(sim.weight_windows, t) }));
  }
  const batches = readNumber(sim.n_batches);
  const pitch = readNumber(sim.conical_pitch);
  const overrideMw = readNumber(sim.thermal_power_mw);
  const periodW = readNumber(record(payload?.setup)?.period_thermal_w);
  if (batches != null) {
    bits.push(t(batches === 1 ? "simulation.singleBatch" : "simulation.batchCount", {
      count: formatNumber(batches, { fractionDigits: 0 }),
    }));
  }
  if (pitch != null) bits.push(`${formatNumber(pitch)}°`);
  if (overrideMw != null && overrideMw > 0) {
    bits.push(formatPowerMw(overrideMw, "thermal"));
  } else if (periodW != null && periodW > 0) {
    bits.push(t("simulation.byPeriod", { power: formatPowerMw(periodW / 1e6, "thermal") }));
  }
  return bits.join(" · ");
}

/** Localize app-generated summaries. Preserve diagnostic text emitted by OpenMC. */
export function simulationSummary(summary: string, t: Translate): string {
  if (summary === "Stopped by user") return t("simulation.stoppedByUser");
  if (summary === "Autorefine did not save a map for this pass. Queue paused.") {
    return t("simulation.mapMissingSummary");
  }
  const verified = /^InGaAs dose verified on every sheet with (collision(?: and surface)?) checkpoints after (\d+) passes\.$/.exec(summary);
  if (verified) {
    return t("simulation.verifiedSummary", {
      checkpoints: t(verified[1] === "collision" ? "simulation.collisionCheckpoints" : "simulation.surfaceCheckpoints"),
      passes: verified[2],
    });
  }
  const unresolved = /^InGaAs dose unresolved after (\d+) passes\. Mesh coverage (.+)\. Queue paused\.$/.exec(summary);
  if (unresolved) return t("simulation.unresolvedSummary", { passes: unresolved[1], coverage: unresolved[2] });
  const failed = /^Autorefine failed \(exit (.*?)\) · InGaAs mesh coverage (.+)$/.exec(summary);
  if (failed) return t("simulation.refineFailedSummary", { code: failed[1], coverage: failed[2] });
  return summary;
}
