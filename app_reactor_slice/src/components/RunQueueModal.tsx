import { useTranslation } from "../i18n/LanguageProvider";
import type { MessageKey } from "../i18n/catalog";
import { materialLabel } from "../i18n/materialLabels";
import { localizeFastDddLog, simulationMode, simulationStatus, simulationSummary, weightWindowMode } from "../i18n/simulationLabels";
import React, { useEffect, useState } from "react";
import { Alert, Button, Form, Modal } from "react-bootstrap";
import {
  FAST_DDD_INITIAL_BATCHES,
  FAST_DDD_MIN_BATCHES,
  NSM_MATERIALS,
  PARTICLE_TYPES,
  RUN_MODES,
  WEIGHT_WINDOWS_RUN,
  type NsmMaterial,
  type ParticleType,
  type RunMode,
  type WeightWindowsRun,
} from "../constants";
import {
  normalizeSetup,
  normalizeSimulation,
  simulationColumns,
  type Setup,
  type SimulationColumnCount,
  type SimulationParams,
} from "../configurations";
import { FieldLabel, InfoTip } from "./SimulationFieldLabel";
import RunGeometryPreview from "./RunGeometryPreview";

export type QueueModalMode = "append" | "edit" | "view";
export type QueuedSimulation = Omit<SimulationParams, "weight_windows"> & { weight_windows: WeightWindowsRun };
export type QueuedSimulationInput = Omit<SimulationParams, "weight_windows"> & { weight_windows?: string };

/** Local clock time a past run finished, from the stored ISO timestamp. */
export function formatEndedAt(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

type QueueResult = {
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
  ingaasReached?: number | null;
  ingaasVoxels?: number | null;
  ingaasReachFraction?: number | null;
  ingaasEnergyFraction?: number | null;
  ingaasRefineScores?: { total: number; flux: number; ddd: number } | null;
  gammaKGy?: number | null;
  gammaCi95Pct?: number | null;
  gammaYears?: number | null;
  dddMeVPerG?: number | null;
  dddUnresolved?: boolean;
  dddCi95Pct?: number | null;
  dddYears?: number | null;
  pmaxRemaining?: number | null;
  pmaxCi95Pct?: number | null;
  pmaxYears?: number | null;
  pmaxFluenceM2?: number | null;
  pmaxOutsideRange?: boolean | null;
  pmaxFastRemaining?: number | null;
  pmaxTruncatedRemaining?: number | null;
  ingaasScoreScale?: number | null;
  depletionYears?: number | null;
  depletionDays?: number | null;
  depletionBurnup?: number | null;
  depletionBelowOne?: boolean | null;
};

type Props = {
  show: boolean;
  mode: QueueModalMode;
  title: string;
  setup: Setup;
  /** Seed form from the live calculator (append) or from a queue item. */
  initialSimulation: QueuedSimulationInput;
  /** Disks this run builds. Append passes the last queued run's count. */
  initialColumns: SimulationColumnCount;
  /** Thermodynamics-tab stack thermal power [MW], shown read-only. */
  defaultThermalPowerMw?: number | null;
  /** True when runs/default already has weight_windows.h5 (needed for refine). */
  wwPresent?: boolean;
  result?: QueueResult | null;
  exitCode?: number | null;
  statusLabel?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  /** Queue item whose saved output file to show in view mode. */
  itemId?: string | null;
  saving?: boolean;
  error?: string | null;
  onHide: () => void;
  onSubmit?: (
    simulation: QueuedSimulation,
    columns: SimulationColumnCount,
  ) => void;
  /** Shown when this view was opened from a favorite. Null hides the name field. */
  favoriteName?: string | null;
  onFavoriteName?: (name: string) => void;
  onRerun?: () => void;
  /** Geometry stored with this run. Null hides the drawing. */
  geometrySetup?: unknown;
};

const WW_OPTION_LABELS: Record<WeightWindowsRun, MessageKey> = {
  no: "simulation.wwAnalog",
  use: "simulation.wwUse",
  generate: "simulation.wwGenerate",
  seed: "simulation.wwSeed",
  refine: "simulation.wwRefine",
  autorefine: "simulation.wwAutorefine",
};

function applyWwPreset(
  draft: QueuedSimulation,
  weight_windows: WeightWindowsRun,
): QueuedSimulation {
  if (weight_windows === "seed") {
    return {
      ...draft,
      weight_windows,
      run_mode: "keff_notallies",
      survival_biasing: true,
    };
  }
  if (weight_windows === "refine" || weight_windows === "autorefine") {
    return {
      ...draft,
      weight_windows,
      run_mode: "keff_notallies",
      survival_biasing: false,
    };
  }
  if (weight_windows === "no" || weight_windows === "use") {
    return {
      ...draft,
      weight_windows,
      run_mode: draft.run_mode === "keff_notallies" ? "keff" : draft.run_mode,
    };
  }
  return { ...draft, weight_windows };
}

function queueSimulationFromRaw(
  raw: QueuedSimulationInput,
): QueuedSimulation {
  const base = normalizeSimulation(raw);
  if (base.run_mode === "fast_ddd") return fastDddSimulation(base, FAST_DDD_MIN_BATCHES);
  const ww = typeof raw.weight_windows === "string" ? raw.weight_windows : base.weight_windows;
  const weight_windows = (WEIGHT_WINDOWS_RUN as readonly string[]).includes(ww)
    ? (ww as WeightWindowsRun)
    : "no";
  return { ...base, weight_windows };
}

function fastDddSimulation(base: SimulationParams | QueuedSimulation, minimum: number): QueuedSimulation {
  return {
    ...base,
    run_mode: "fast_ddd",
    n_batches: Math.max(minimum, base.n_batches),
    particle_type: "neutron",
    weight_windows: "no",
    survival_biasing: false,
    ddd_tallies_only: true,
  };
}

function formatSci(value: number, language: string): string {
  const [coef, exp] = value.toExponential(4).split("e");
  const sign = exp.startsWith("-") ? "-" : "+";
  const mag = exp.replace(/^[+-]/, "");
  return `${language === "fr" ? coef.replace(".", ",") : coef}e${sign}${mag.padStart(2, "0")}`;
}

function formatDoseDuration(years: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "unit", unit: "year", unitDisplay: "long", maximumFractionDigits: years < 1 ? 2 : 1,
  }).format(years);
}

function formatDepletionTime(years: number, days: number | null | undefined, locale: string): string {
  if (years < 0.05 && days != null && Number.isFinite(days)) {
    return new Intl.NumberFormat(locale, {
      style: "unit", unit: "day", unitDisplay: "long", maximumFractionDigits: 1,
    }).format(days);
  }
  return formatDoseDuration(years, locale);
}

type WwLive = {
  passes: number | null;
  lastPass: string | null;
  updatedAt: string | null;
  spatialCoverage: number | null;
  outerCoverage: number | null;
  reachYCm: number | null;
  meshRMaxCm: number | null;
  ingaasVoxels: number | null;
  ingaasReached: number | null;
  ingaasReachFraction: number | null;
  ingaasEnergyFraction: number | null;
  ingaasRefineScores: NonNullable<QueueResult["ingaasRefineScores"]> | null;
};

function savedWwCoverage(result: QueueResult | null | undefined): WwLive | null {
  if (!result || result.wwUpdatedAt == null) return null;
  return {
    passes: result.wwPasses ?? null,
    lastPass: result.wwLastPass ?? null,
    updatedAt: result.wwUpdatedAt,
    spatialCoverage: result.wwSpatialCoverage ?? null,
    outerCoverage: result.wwOuterCoverage ?? null,
    reachYCm: result.wwReachYCm ?? null,
    meshRMaxCm: result.wwMeshRMaxCm ?? null,
    ingaasVoxels: result.ingaasVoxels ?? null,
    ingaasReached: result.ingaasReached ?? null,
    ingaasReachFraction: result.ingaasReachFraction ?? null,
    ingaasEnergyFraction: result.ingaasEnergyFraction ?? null,
    ingaasRefineScores: result.ingaasRefineScores ?? null,
  };
}

function coverageBelongs(updatedAt: string | null, startedAt: string | null): boolean {
  if (!updatedAt || !startedAt) return false;
  const updated = Date.parse(updatedAt);
  const started = Date.parse(startedAt);
  if (!Number.isFinite(updated) || !Number.isFinite(started)) return false;
  return updated >= started - 15_000;
}

function CoverageBar({
  label,
  fraction,
  detail,
  marker,
}: {
  label: string;
  fraction: number;
  detail: string;
  marker?: number;
}) {
  const clamped = Math.min(1, Math.max(0, fraction));
  const width = 280;
  const fill = clamped * width;
  const mark = marker != null ? Math.min(1, Math.max(0, marker)) * width : null;
  return (
    <div className="mb-2">
      <div className="d-flex justify-content-between small">
        <span>{label}</span>
        <span className="font-monospace">{detail}</span>
      </div>
      <svg viewBox={`0 0 ${width} 12`} width="100%" role="img" aria-label={`${label} ${detail}`}>
        <rect x="0" y="1" width={width} height="10" rx="2" fill="#e2e8f0" />
        <rect x="0" y="1" width={fill} height="10" rx="2" fill={clamped >= 0.8 ? "#15803d" : "#0f766e"} />
        {mark != null && <line x1={mark} x2={mark} y1="0" y2="12" stroke="#b45309" strokeWidth="1.5" />}
      </svg>
    </div>
  );
}

type RunLogFile = {
  path: string;
  text: string;
  truncated: boolean;
  missing: boolean;
};

function SavedRunLog({ itemId, live }: { itemId: string; live: boolean }) {
  const { t, locale } = useTranslation();
  const [log, setLog] = useState<RunLogFile | null>(null);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const response = await fetch(`/api/simulation/queue/${encodeURIComponent(itemId)}/log`);
        if (!response.ok || stop) return;
        const data = (await response.json()) as RunLogFile;
        if (!stop) setLog(data);
      } catch {
        // keep the last copy
      }
    };
    void load();
    if (!live) return () => {
      stop = true;
    };
    const timer = window.setInterval(() => void load(), 10_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [itemId, live]);

  return (
    <div className="border rounded p-2 mb-3 bg-light-subtle">
      <div className="small text-uppercase text-secondary fw-semibold mb-1">{t("simulation.savedOutput")}</div>
      {log == null ? (
        <p className="small text-secondary mb-0">{t("simulation.readingOutput")}</p>
      ) : (
        <>
          <div className="small font-monospace text-secondary mb-2">{log.path}</div>
          {log.missing ? (
            <p className="small text-secondary mb-0">
              {t("simulation.noSavedOutput")}
            </p>
          ) : (
            <>
              {log.truncated && (
                <div className="small text-secondary mb-1">{t("simulation.fileTail")}</div>
              )}
              <pre className="simulation-output small mb-0" style={{ maxHeight: 280, overflow: "auto" }}>
                {log.text
                  ? log.text.includes("[fast-ddd]")
                    ? localizeFastDddLog(log.text, t, locale)
                    : <span lang="en">{log.text}</span>
                  : t("simulation.emptyLog")}
              </pre>
            </>
          )}
        </>
      )}
    </div>
  );
}

function formatElapsed(milliseconds: number, language: string): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days) return `${days}${language === "fr" ? "j" : "d"} ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

function LiveWwCoverage({
  startedAt,
  finishedAt,
  snapshot,
}: {
  startedAt: string | null;
  finishedAt: string | null;
  snapshot: WwLive | null;
}) {
  const { t, locale, language, formatNumber } = useTranslation();
  const [status, setStatus] = useState<WwLive | null>(snapshot);
  const [loaded, setLoaded] = useState(snapshot != null || finishedAt != null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (finishedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [finishedAt]);

  useEffect(() => {
    if (snapshot || finishedAt) return;
    let stop = false;
    const load = async () => {
      try {
        const response = await fetch("/api/simulation/weight-windows");
        if (!response.ok || stop) return;
        const data = (await response.json()) as WwLive;
        if (!stop) setStatus(data);
      } catch {
        // keep the last picture
      } finally {
        if (!stop) setLoaded(true);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 10_000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [snapshot != null, finishedAt != null]);

  const ready = status != null && (snapshot != null || coverageBelongs(status.updatedAt, startedAt));
  const startedMs = startedAt ? Date.parse(startedAt) : NaN;
  const finishedMs = finishedAt ? Date.parse(finishedAt) : NaN;
  const elapsedEnd = Number.isFinite(finishedMs) ? finishedMs : now;
  const startLabel = Number.isFinite(startedMs)
    ? new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(startedMs)
    : null;
  const elapsedLabel = Number.isFinite(startedMs)
    ? formatElapsed(elapsedEnd - startedMs, language)
    : null;
  const timing = startLabel && elapsedLabel
    ? t("simulation.elapsed", { start: startLabel, duration: elapsedLabel })
    : null;
  if (!loaded) {
    return (
      <>
        {timing && <p className="small text-secondary mb-2">{timing}</p>}
        <p className="small text-secondary mb-0">{t("simulation.readingCoverage")}</p>
      </>
    );
  }
  if (!ready || status.ingaasReachFraction == null) {
    return (
      <>
        {timing && <p className="small text-secondary mb-2">{timing}</p>}
        <p className="small text-secondary mb-0">
          {t("simulation.firstPassPending")}
        </p>
      </>
    );
  }
  const ingaas = status.ingaasReachFraction;
  const reach =
    status.reachYCm != null && status.meshRMaxCm != null && status.meshRMaxCm > 0
      ? status.reachYCm / status.meshRMaxCm
      : null;
  return (
    <div>
      {timing && <div className="small text-secondary mb-2">{timing}</div>}
      <div className="small text-secondary mb-2">
        {finishedAt ? t("simulation.finalCoverage") : t("simulation.afterPass", { pass: status.passes ?? "—" })}
        {status.passes != null ? t("simulation.passLabel", { pass: status.passes }) : ""}
        {status.lastPass ? ` (${weightWindowMode(status.lastPass, t)})` : ""}
        {status.updatedAt ? ` · ${status.updatedAt.replace("T", " ").replace("Z", " UTC")}` : ""}
      </div>
      {status.ingaasRefineScores && (
        <div className="small mb-2">
          {t("simulation.refineSheetScores", status.ingaasRefineScores)}
        </div>
      )}
      <CoverageBar
        label={t("simulation.ingaasMesh")}
        fraction={ingaas}
        marker={0.8}
        detail={
          status.ingaasReached != null && status.ingaasVoxels != null
            ? `${status.ingaasReached}/${status.ingaasVoxels} · ${formatNumber(100 * ingaas)}%`
            : `${formatNumber(100 * ingaas)}%`
        }
      />
      <div className="small text-secondary mb-2">{t("simulation.coverageThreshold")}</div>
      {status.ingaasEnergyFraction != null && (
        <CoverageBar
          label={t("simulation.reachedEnergyGroups")}
          fraction={status.ingaasEnergyFraction}
          detail={`${formatNumber(100 * status.ingaasEnergyFraction)}%`}
        />
      )}
      {status.spatialCoverage != null && (
        <CoverageBar
          label={t("simulation.cellsWithWindow")}
          fraction={status.spatialCoverage}
          detail={`${formatNumber(100 * status.spatialCoverage)}%`}
        />
      )}
      {status.outerCoverage != null && (
        <CoverageBar
          label={t("simulation.outerMesh")}
          fraction={status.outerCoverage}
          detail={`${formatNumber(100 * status.outerCoverage)}%`}
        />
      )}
      {reach != null && status.reachYCm != null && status.meshRMaxCm != null && (
        <CoverageBar
          label={t("simulation.rimReach")}
          fraction={reach}
          detail={`${formatNumber(status.reachYCm)} / ${formatNumber(status.meshRMaxCm)} cm`}
        />
      )}
    </div>
  );
}

const RunQueueModal: React.FC<Props> = ({
  show,
  mode,
  title,
  setup,
  initialSimulation,
  initialColumns,
  defaultThermalPowerMw = null,
  wwPresent = false,
  result,
  exitCode,
  statusLabel,
  startedAt = null,
  finishedAt = null,
  itemId = null,
  saving = false,
  error = null,
  onHide,
  onSubmit,
  favoriteName = null,
  onFavoriteName,
  onRerun,
  geometrySetup = null,
}) => {
  const { rich, t, locale, language, formatNumber, formatPowerMw } = useTranslation();
  const readOnly = mode === "view";
  const [draft, setDraft] = useState(() => queueSimulationFromRaw(initialSimulation));
  const [simColumns, setSimColumns] = useState<SimulationColumnCount>(initialColumns);
  const [nameDraft, setNameDraft] = useState(favoriteName ?? "");

  useEffect(() => {
    if (!show) return;
    setDraft(queueSimulationFromRaw(initialSimulation));
    setSimColumns(initialColumns);
    setNameDraft(favoriteName ?? "");
  }, [show, initialSimulation, initialColumns, mode, favoriteName]);

  const setRunColumns = (next: SimulationColumnCount) => {
    setDraft((prev) => {
      if (prev.thermal_power_mw == null || next === simColumns) return prev;
      return { ...prev, thermal_power_mw: prev.thermal_power_mw * (next / simColumns) };
    });
    setSimColumns(next);
  };

  const setField = <K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const setWeightWindows = (weight_windows: WeightWindowsRun) => {
    setDraft((prev) => applyWwPreset(prev, weight_windows));
  };

  const geometryBits = (() => {
    try {
      const normalized = normalizeSetup({ ...setup, simulation: draft });
      return t("simulation.stackInfo", { height: normalized.stack_m, moderator: normalized.a });
    } catch {
      return t("simulation.currentGeometry");
    }
  })();
  const geometryColumnCount = simulationColumns(setup.columns);
  const columnPowerFactor = simColumns / geometryColumnCount;

  const fieldDisabled = readOnly || saving;
  const fastDdd = draft.run_mode === "fast_ddd";
  const minimumBatches = fastDdd ? FAST_DDD_MIN_BATCHES : 1;
  const hasSavedResult =
    result?.keff != null ||
    result?.gammaKGy != null ||
    result?.dddMeVPerG != null ||
    result?.pmaxRemaining != null ||    result?.depletionBurnup != null ||
    result?.ingaasReachFraction != null ||
    Boolean(result?.summary);

  return (
    <Modal show={show} onHide={onHide} size="lg" centered scrollable>
      <Modal.Header closeButton closeLabel={t("common.close")}>
        <Modal.Title className="h5 mb-0">{title}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {onFavoriteName && (
          <Form.Control
            size="sm"
            className="simulation-favorite-name mb-3"
            aria-label={t("simulation.favoriteNickname")}
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={() => onFavoriteName(nameDraft)}
            onKeyDown={(event) => {
              if (event.key === "Enter") (event.target as HTMLInputElement).blur();
            }}
          />
        )}
        <p className="small text-secondary mb-3">
          {draft.run_mode === "slab"
            ? t("simulation.slabInfo")
            : mode === "append"
              ? t("simulation.appendGeometry", { geometry: geometryBits })
              : t("simulation.runGeometry", { geometry: geometryBits })}
        </p>
        {draft.run_mode === "slab" && (draft.slab_layers?.length ?? 0) > 0 && (
          <p className="small mb-3 font-monospace">
            {draft.slab_layers!.map((layer) => `${formatNumber(layer.cm)} cm ${materialLabel(layer.name, t)}`).join(" · ")}
          </p>
        )}
        {statusLabel && (
          <p className="small mb-3">
            {rich("simulation.statusLine", {
              status: <strong>{simulationStatus(statusLabel, t)}</strong>,
              exit: exitCode != null ? t("simulation.exitCode", { code: exitCode }) : "",
              ended: mode === "view" && formatEndedAt(finishedAt, locale)
              ? t("simulation.exitEnded", { date: formatEndedAt(finishedAt, locale) })
              : "",
            })}
          </p>
        )}
        {mode === "view" && itemId && <SavedRunLog itemId={itemId} live={statusLabel === "running"} />}
        {mode === "view" &&
          (draft.weight_windows === "autorefine" || draft.weight_windows === "refine") &&
          (statusLabel === "running" || savedWwCoverage(result) != null) && (
            <div className="border rounded p-2 mb-3 bg-light-subtle">
              <div className="small text-uppercase text-secondary fw-semibold mb-2">{t("simulation.coverage")}</div>
              <LiveWwCoverage
                key={`${itemId ?? "active-ww"}:${savedWwCoverage(result) ? "saved" : "live"}`}
                startedAt={startedAt}
                finishedAt={finishedAt}
                snapshot={savedWwCoverage(result)}
              />
            </div>
          )}
        {mode === "view" &&
          (hasSavedResult ||
            (draft.weight_windows !== "autorefine" && draft.weight_windows !== "refine")) && (
          <div className="border rounded p-2 mb-3 bg-light-subtle">
            <div className="small text-uppercase text-secondary fw-semibold mb-1">{t("simulation.result")}</div>
            {result?.keff != null ? (
              <div className="font-monospace">
                {t("simulation.keffResult", {
                  keff: formatNumber(result.keff, { fractionDigits: 5 }),
                  uncertainty: result.keffUncertainty != null ? ` ± ${formatNumber(result.keffUncertainty, { fractionDigits: 5 })}` : "",
                })}
              </div>
            ) : draft.weight_windows === "autorefine" || draft.weight_windows === "refine" ? null : (
              <div className="small text-secondary">{t("simulation.noKeff")}</div>
            )}
            {result?.gammaKGy != null && (
              <div className="font-monospace mt-1">
                {t("simulation.gammaResult", {
                  dose: formatSci(result.gammaKGy * 1000, language),
                  duration: result.gammaYears != null ? t("simulation.overYears", { duration: formatDoseDuration(result.gammaYears, locale) }) : "",
                  interval: result.gammaCi95Pct != null ? t("simulation.confidence95", { percentage: formatNumber(result.gammaCi95Pct) }) : "",
                })}
              </div>
            )}
            {result?.dddUnresolved || (result?.dddMeVPerG === 0 && result.dddCi95Pct == null) ? (
              <div className="font-monospace mt-1">{t("simulation.dddUnresolved")}</div>
            ) : result?.dddMeVPerG != null && (
              <div className="font-monospace mt-1">
                {t("simulation.dddResult", {
                  dose: formatSci(result.dddMeVPerG, language),
                  duration: result.dddYears != null ? t("simulation.overYears", { duration: formatDoseDuration(result.dddYears, locale) }) : "",
                  interval: result.dddCi95Pct != null ? t("simulation.confidence95", { percentage: formatNumber(result.dddCi95Pct) }) : "",
                })}
              </div>
            )}
            {result?.pmaxRemaining != null && !result.dddUnresolved && (
              <div className="font-monospace mt-1">{t("simulation.pmax", { percentage: formatNumber(100 * result.pmaxRemaining) })}{result.pmaxYears != null ? t("simulation.overYears", { duration: formatDoseDuration(result.pmaxYears, locale) }) : ""}
                {result.pmaxCi95Pct != null ? t("simulation.confidence95", { percentage: formatNumber(result.pmaxCi95Pct) }) : ""}
                {result.pmaxFluenceM2 != null
                  ? t("simulation.xpnr", { fluence: formatSci(result.pmaxFluenceM2, language) })
                  : ""}
                {result.pmaxFastRemaining != null || result.pmaxTruncatedRemaining != null ? (
                  <div className="small text-secondary">
                    {result.pmaxFastRemaining != null
                      ? t("simulation.fastFluence", { percentage: formatNumber(100 * result.pmaxFastRemaining) })
                      : ""}
                    {result.pmaxFastRemaining != null && result.pmaxTruncatedRemaining != null ? " · " : ""}
                    {result.pmaxTruncatedRemaining != null
                      ? t("simulation.truncatedSpectrum", { percentage: formatNumber(100 * result.pmaxTruncatedRemaining) })
                      : ""}
                    {result.pmaxOutsideRange ? " · " + t("simulation.outsideWang") : ""}
                  </div>
                ) : result.pmaxOutsideRange ? (
                  <div className="small text-secondary">{t("simulation.outsideWang")}</div>
                ) : null}
                <div className="small text-secondary">
                  {t("simulation.baselineKx")}
                </div>
              </div>
            )}
            {(result?.gammaKGy != null || ((result?.dddMeVPerG ?? 0) > 0 && !result?.dddUnresolved)) &&
              result?.ingaasScoreScale != null &&
              result.ingaasScoreScale > 1 && (
                <Alert variant="secondary" className="py-2 px-3 small mt-2 mb-0">
                  {t("simulation.extrapolatedDose", {
                    multiplier: formatNumber(result.ingaasScoreScale),
                    count: result.ingaasReached != null && result.ingaasVoxels != null
                    ? ` (${result.ingaasReached}/${result.ingaasVoxels}).`
                    : ".",
                  })}
                </Alert>
              )}
            {result?.gammaKGy != null &&
              !(result?.ingaasScoreScale != null && result.ingaasScoreScale > 1) &&
              !(result?.ingaasReachFraction != null && result.ingaasReachFraction >= 1) && (
                <Alert variant="warning" className="py-2 px-3 small mt-2 mb-0">
                  {t("simulation.unscoredDose", { coverage: result?.ingaasReachFraction != null
                    ? t("simulation.coverageSentence", { percentage: formatNumber(100 * result.ingaasReachFraction) })
                    : "" })}
                </Alert>
              )}
            {result?.depletionBurnup != null && result.depletionYears != null && (
              <div className="font-monospace mt-1">
                {result.depletionBelowOne
                  ? t("simulation.depletionBelow", { duration: formatDepletionTime(result.depletionYears, result.depletionDays, locale) })
                  : t("simulation.depletionAbove", { duration: formatDepletionTime(result.depletionYears, result.depletionDays, locale) })}
                {` · ${formatNumber(result.depletionBurnup)} MWd/kgHM`}
              </div>
            )}
            {result?.ingaasReachFraction != null && (
              <div className="font-monospace mt-2">
                {t("simulation.windowCoverage", {
                  percentage: formatNumber(100 * result.ingaasReachFraction),
                  cells: result.ingaasReached != null && result.ingaasVoxels != null
                  ? t("simulation.coveredCellCount", { reached: result.ingaasReached, total: result.ingaasVoxels })
                  : "",
                })}
              </div>
            )}
            {result?.ingaasEnergyFraction != null && (
              <div className="small text-secondary font-monospace">
                {t("simulation.windowEnergyGroups", { percentage: formatNumber(100 * result.ingaasEnergyFraction) })}
              </div>
            )}
            {result?.summary && (
              <div className="small text-secondary mt-1 text-break">{simulationSummary(result.summary, t)}</div>
            )}
          </div>
        )}
        {error && (
          <Alert variant="danger" className="py-2 px-3 small">
            {error}
          </Alert>
        )}

        {draft.run_mode !== "slab" && (
          <Form.Group className="simulation-field">
            <FieldLabel
              info={t("simulation.columnsHelp")}
            >
              {t("geometry.columns")}
            </FieldLabel>
            <Form.Select
              size="sm"
              value={simColumns}
              disabled={fieldDisabled}
              onChange={(event) => setRunColumns(simulationColumns(event.target.value))}
            >
              <option value={1}>1</option>
              <option value={3}>3</option>
            </Form.Select>
          </Form.Group>
        )}

        <Form.Group className="simulation-field">
          <Form.Label className="small mb-0 simulation-field-label">{t("simulation.runMode")}</Form.Label>
          <Form.Select
            size="sm"
            value={draft.run_mode}
            disabled={fieldDisabled}
            onChange={(event) => {
              const mode = event.target.value as RunMode;
              if (mode === "fast_ddd") setDraft((prev) => fastDddSimulation(prev, FAST_DDD_INITIAL_BATCHES));
              else setField("run_mode", mode);
            }}
          >
            {RUN_MODES.filter(
              (modeOption) =>
                (modeOption !== "slab" && modeOption !== "keff_emitter_gamma_source") ||
                draft.run_mode === modeOption,
            ).map((modeOption) => (
              <option key={modeOption} value={modeOption}>
                {simulationMode(modeOption, t)}
              </option>
            ))}
          </Form.Select>
        </Form.Group>
        {fastDdd && <p className="small text-secondary mb-3">{t("simulation.fastDddHelp")}</p>}
        {draft.run_mode === "keff_gamma_dose" && (
          <p className="small text-secondary mb-3">
            {t("simulation.coupledGammaHelp")}
          </p>
        )}
        {draft.run_mode === "depletion" && (
          <p className="small text-secondary mb-3">
            {t("simulation.depletionHelp")}
          </p>
        )}

        <Form.Group className="simulation-field">
          {fastDdd ? (
            <FieldLabel info={t("simulation.fastDddBatchHelp")}>{t("simulation.fastDddBatches")}</FieldLabel>
          ) : (
            <Form.Label className="small mb-0 simulation-field-label">{t("simulation.batches")}</Form.Label>
          )}
          <Form.Control
            size="sm"
            type="number"
            min={minimumBatches}
            step={1}
            value={draft.n_batches}
            disabled={fieldDisabled}
            onChange={(event) => setField("n_batches", Math.max(minimumBatches, Math.round(Number(event.target.value))))}
          />
        </Form.Group>

        <Form.Group className="simulation-field">
          <FieldLabel info={<>{rich("simulation.threadsHelp", {
            environment: <code>RIMAG_THREADS</code>,
            file: <code>simsettings.json</code>,
          })}</>}>
            {t("simulation.openMpThreads")}
          </FieldLabel>
          <Form.Control
            size="sm"
            type="number"
            min={1}
            max={256}
            step={1}
            value={draft.n_threads}
            disabled={fieldDisabled}
            onChange={(event) =>
              setField("n_threads", Math.max(1, Math.min(256, Math.round(Number(event.target.value) || 1))))
            }
          />
        </Form.Group>

        <Form.Group className="simulation-field">
          <Form.Label className="small mb-0 simulation-field-label">{t("simulation.shieldModerator")}</Form.Label>
          <Form.Select
            size="sm"
            value={draft.nsm_material}
            disabled={fieldDisabled}
            onChange={(event) => setField("nsm_material", event.target.value as NsmMaterial)}
          >
            {NSM_MATERIALS.map((name) => (
              <option key={name} value={name}>
                {materialLabel(name, t)}
              </option>
            ))}
          </Form.Select>
        </Form.Group>

        <Form.Group className="simulation-field">
          <FieldLabel info={t("simulation.shieldConfigHelp")}>
            {t("simulation.shieldThickness")}
          </FieldLabel>
          <Form.Control
            size="sm"
            type="number"
            min={0}
            step={0.1}
            value={draft.nsm_thickness}
            disabled={fieldDisabled}
            onChange={(event) => setField("nsm_thickness", Math.max(0, Number(event.target.value) || 0))}
          />
        </Form.Group>

        <Form.Group className="simulation-field">
          <FieldLabel info={t("simulation.fuelBoronHelp")}>
            {t("simulation.boron")}
          </FieldLabel>
          <Form.Control
            size="sm"
            type="number"
            min={0}
            step={1}
            value={draft.boron_concentration_ppm}
            disabled={fieldDisabled}
            onChange={(event) =>
              setField("boron_concentration_ppm", Math.max(0, Number(event.target.value) || 0))
            }
          />
        </Form.Group>

        <Form.Group className="simulation-field">
          <FieldLabel info={t("simulation.shieldBoronHelp")}>
            {t("simulation.shieldBoron")}
          </FieldLabel>
          <Form.Control
            size="sm"
            type="number"
            min={0}
            max={999999}
            step={1}
            value={draft.shield_boron_ppm}
            disabled={fieldDisabled}
            onChange={(event) =>
              setField("shield_boron_ppm", Math.max(0, Math.min(999999, Number(event.target.value) || 0)))
            }
          />
        </Form.Group>

        <Form.Group className="simulation-field">
          <FieldLabel info={t("simulation.pitchHelp")}>
            {t("simulation.pitch")}
          </FieldLabel>
          <Form.Control
            size="sm"
            type="number"
            min={0}
            max={45}
            step={0.1}
            value={draft.conical_pitch}
            disabled={fieldDisabled}
            onChange={(event) => setField("conical_pitch", Math.max(0, Number(event.target.value) || 0))}
          />
        </Form.Group>

        <Form.Check
          type="switch"
          id="queue-solid-shield-absorber"
          className="small mb-3"
          label={
            <span className="d-inline-flex align-items-center gap-1">
              {t("simulation.solidAbsorber")}
              <InfoTip text={t("simulation.solidAbsorberHelp")} />
            </span>
          }
          checked={draft.solid_shield_absorber}
          disabled={fieldDisabled}
          onChange={(event) => setField("solid_shield_absorber", event.target.checked)}
        />

        <Form.Group className="simulation-field">
          <Form.Label className="small mb-0 simulation-field-label">{t("simulation.particle")}</Form.Label>
          <Form.Select
            size="sm"
            value={draft.particle_type}
            disabled={fieldDisabled || fastDdd || draft.run_mode === "keff_gamma_dose"}
            onChange={(event) => setField("particle_type", event.target.value as ParticleType)}
          >
            {PARTICLE_TYPES.map((type) => (
              <option key={type} value={type}>
                {t(type === "neutron" ? "particles.neutron" : "particles.photon")}
              </option>
            ))}
          </Form.Select>
        </Form.Group>

        <div className="border rounded p-2 mb-3 bg-light-subtle" hidden={fastDdd}>
          <FieldLabel
            className="small mb-1 fw-semibold"
            info={
              <>
                {rich("simulation.weightWindowsHelp", {
                  autorefine: <em>{t("simulation.autorefine")}</em>,
                  use: <em>{t("simulation.wwUseShort")}</em>,
                })}
              </>
            }
          >
            {t("simulation.weightWindows")}
          </FieldLabel>
          {!readOnly && (
            <div className="d-flex flex-wrap gap-2 mb-2">
              <Button
                size="sm"
                variant={draft.weight_windows === "seed" ? "primary" : "outline-primary"}
                disabled={saving}
                onClick={() => setWeightWindows("seed")}
              >
                {t("simulation.seed")}
              </Button>
              <Button
                size="sm"
                variant={draft.weight_windows === "refine" ? "primary" : "outline-primary"}
                disabled={saving}
                title={
                  !wwPresent
                    ? t("simulation.seedFirst")
                    : undefined
                }
                onClick={() => setWeightWindows("refine")}
              >
                {t("simulation.refine")}
              </Button>
              <Button
                size="sm"
                variant={draft.weight_windows === "autorefine" ? "primary" : "outline-primary"}
                disabled={saving}
                title={t("simulation.autorefineHint")}
                onClick={() => setWeightWindows("autorefine")}
              >
                {t("simulation.autorefine")}
              </Button>
              {(draft.weight_windows === "seed" ||
                draft.weight_windows === "refine" ||
                draft.weight_windows === "autorefine") && (
                <Button
                  size="sm"
                  variant="outline-secondary"
                  disabled={saving}
                  onClick={() => setWeightWindows("no")}
                >
                  {t("simulation.clearWeightWindows")}
                </Button>
              )}
            </div>
          )}
          <Form.Group className="simulation-field mb-2">
            <Form.Label className="small mb-0 simulation-field-label">{t("simulation.weightWindowMode")}</Form.Label>
            <Form.Select
              size="sm"
              value={draft.weight_windows}
              disabled={fieldDisabled}
              onChange={(event) => setWeightWindows(event.target.value as WeightWindowsRun)}
            >
              {WEIGHT_WINDOWS_RUN.filter((value) => value !== "generate").map((value) => (
                <option key={value} value={value}>
                  {t(WW_OPTION_LABELS[value])}
                </option>
              ))}
              {draft.weight_windows === "generate" && (
                <option value="generate">{t(WW_OPTION_LABELS.generate)}</option>
              )}
            </Form.Select>
            {(draft.weight_windows === "seed" ||
              draft.weight_windows === "refine" ||
              draft.weight_windows === "autorefine") && (
              <div className="small text-secondary mt-2 mb-0">
                {rich("simulation.wwModeDetails", {
                  mode: <code>keff_notallies</code>,
                  survival: draft.weight_windows === "seed"
                  ? t("simulation.survivalOn")
                  : t("simulation.survivalOff"),
                  autorefine: draft.weight_windows === "autorefine" && t("simulation.verifyAfterRefine"),
                  refine: draft.weight_windows === "refine" &&
                  !wwPresent && rich("simulation.needsExistingWindow", { file: <code>weight_windows.h5</code> }),
                })}
              </div>
            )}
          </Form.Group>
          <Form.Group className="simulation-field">
            <FieldLabel info={t("simulation.meshHelp")}>
              {t("simulation.meshCell")}
            </FieldLabel>
            <Form.Control
              size="sm"
              type="number"
              min={0.5}
              step={0.5}
              value={draft.ww_mesh_cm}
              disabled={fieldDisabled}
              onChange={(event) => setField("ww_mesh_cm", Math.max(0.5, Number(event.target.value) || 0.5))}
            />
          </Form.Group>
          <Form.Group className="simulation-field mb-0">
            <Form.Label className="small mb-0 simulation-field-label">{t("simulation.energyGroups")}</Form.Label>
            <Form.Control
              size="sm"
              type="number"
              min={1}
              max={200}
              step={1}
              value={draft.ww_energy_groups}
              disabled={fieldDisabled}
              onChange={(event) =>
                setField(
                  "ww_energy_groups",
                  Math.max(1, Math.min(200, Math.round(Number(event.target.value) || 1))),
                )
              }
            />
          </Form.Group>
        </div>

        <Form.Check
          type="checkbox"
          id="queue-survival-biasing"
          className="small mb-3"
          label={t("simulation.survival")}
          checked={draft.survival_biasing}
          disabled={fieldDisabled || fastDdd}
          onChange={(event) => setField("survival_biasing", event.target.checked)}
        />

        <Form.Group className="simulation-field">
          <Form.Label className="small mb-0 simulation-field-label">{t("simulation.doseTime")}</Form.Label>
          <Form.Control
            size="sm"
            type="number"
            min={0}
            step={0.1}
            value={draft.dose_time}
            disabled={fieldDisabled}
            onChange={(event) => setField("dose_time", Math.max(0, Number(event.target.value) || 0))}
          />
        </Form.Group>

        <Form.Group className="simulation-field">
          <FieldLabel
            info={
              <>
                {t("simulation.thermalPowerHelp")}
              </>
            }
          >
            {t("simulation.thermalPower")}
          </FieldLabel>
          <Form.Control
            size="sm"
            type="number"
            min={0}
            step="any"
            placeholder={
              defaultThermalPowerMw != null && defaultThermalPowerMw > 0
                ? `auto ≈ ${formatPowerMw(defaultThermalPowerMw * columnPowerFactor, "thermal")}`
                : "thermodynamics-tab period"
            }
            value={draft.thermal_power_mw ?? ""}
            disabled={fieldDisabled}
            onChange={(event) => {
              const raw = event.target.value.trim();
              if (raw === "") {
                setField("thermal_power_mw", null);
                return;
              }
              const value = Number(raw);
              setField("thermal_power_mw", Number.isFinite(value) && value > 0 ? value : null);
            }}
          />
          <div className="small text-secondary mt-1">
            {t("simulation.slicePowerSummary", {
              slicePower: setup.period_thermal_w > 0
              ? t("simulation.slicePower", { power: formatPowerMw((setup.period_thermal_w * columnPowerFactor) / 1e6, "thermal") })
              : t("simulation.noTpvHeat"),
              stackPower: defaultThermalPowerMw != null && defaultThermalPowerMw > 0
              ? t("simulation.stackPower", { power: formatPowerMw(defaultThermalPowerMw * columnPowerFactor, "thermal") })
              : ".",
              shellTemp: formatNumber(setup.shell_temp_c),
            })}
          </div>
        </Form.Group>

        <Form.Check
          type="checkbox"
          id="queue-print-core-characteristics"
          className="small mb-2"
          label={t("simulation.printCharacteristics")}
          checked={draft.print_core_characteristics}
          disabled={fieldDisabled}
          onChange={(event) => setField("print_core_characteristics", event.target.checked)}
        />

        <Form.Check
          type="checkbox"
          id="queue-ddd-tallies-only"
          className="small mb-0"
          label={
            <span className="d-inline-flex align-items-center gap-1">{t("simulation.dddOnly")}<InfoTip text={t("simulation.dddOnlyHelp")} />
            </span>
          }
          checked={draft.ddd_tallies_only}
          disabled={fieldDisabled || fastDdd}
          onChange={(event) => setField("ddd_tallies_only", event.target.checked)}
        />
        {geometrySetup != null && <RunGeometryPreview setup={geometrySetup} columns={simColumns} />}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" onClick={onHide} disabled={saving}>
          {t(readOnly ? "common.close" : "common.cancel")}
        </Button>
        {onRerun && (
          <Button variant="primary" onClick={onRerun} disabled={saving}>
            {t("simulation.rerun")}
          </Button>
        )}
        {!readOnly && onSubmit && (
          <Button
            variant="primary"
            disabled={saving}
            onClick={() =>
              onSubmit({ ...draft, weight_windows: draft.weight_windows }, simColumns)
            }
          >
            {saving ? t("common.saving") : mode === "append" ? t("simulation.appendToQueue") : t("common.saveChanges")}
          </Button>
        )}
      </Modal.Footer>
    </Modal>
  );
};

export default RunQueueModal;
