import { useTranslation } from "../i18n/LanguageProvider";
import type { MessageKey } from "../i18n/catalog";
import { localizeFastDddLog, queueLabel, simulationStatus } from "../i18n/simulationLabels";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Alert, Button, Col, Modal, ProgressBar, Row } from "react-bootstrap";
import { WEIGHT_WINDOWS, type WeightWindows } from "../constants";
import { appendLiveLog, createLiveLogBuffer, MAX_LIVE_LOG_LINES, type LiveLogBuffer } from "../liveLog";
import {
  DEFAULT_SIMULATION_PARAMS,
  setupForSimulationColumns,
  simulationColumns,
  type Setup,
  type SimulationColumnCount,
  type SimulationParams,
} from "../configurations";
import FastSlabModal from "./FastSlabModal";
import RunQueueModal, {
  formatEndedAt, type QueueModalMode, type QueuedSimulation, type QueuedSimulationInput,
} from "./RunQueueModal";

export type { SimulationParams };
export { DEFAULT_SIMULATION_PARAMS };

type Props = {
  params: SimulationParams;
  onChange: (next: SimulationParams) => void;
  setup: Setup;
  /** Overview thermal power [MW] for append-modal default. */
  defaultThermalPowerMw?: number | null;
};

type WwStatus = {
  present: boolean;
  sizeBytes: number | null;
  passes: number | null;
  lastPass: string | null;
  meshCm: number | null;
  energyGroups: number | null;
  batches: number | null;
  updatedAt: string | null;
  spatialCoverage: number | null;
  energyCoverage: number | null;
  outerCoverage: number | null;
  decades: number | null;
  reachYCm: number | null;
  meshRMaxCm: number | null;
  ingaasVoxels: number | null;
  ingaasReached: number | null;
  ingaasReachFraction: number | null;
  ingaasEnergyFraction: number | null;
};

type QueueItemStatus = "queued" | "running" | "done" | "failed" | "cancelled";

type QueueItemResult = {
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

function simulationFromQueueItem(
  item: QueueItem,
): QueuedSimulationInput | null {
  const payload = item.payload;
  if (!payload || typeof payload !== "object") return null;
  const simulation = payload.simulation;
  if (!simulation || typeof simulation !== "object" || Array.isArray(simulation)) return null;
  return simulation as QueuedSimulationInput;
}

function columnsOfItem(item: QueueItem): SimulationColumnCount {
  const stored = item.payload?.setup;
  if (!stored || typeof stored !== "object") return 1;
  return simulationColumns((stored as { columns?: unknown }).columns);
}

/** The queue item the user appended most recently. Queue order can change; added time does not. */
function latestAddedItem(items: QueueItem[]): QueueItem | null {
  let best: QueueItem | null = null;
  for (const item of items) {
    if (!simulationFromQueueItem(item) || !item.createdAt) continue;
    if (!best || item.createdAt >= best.createdAt) best = item;
  }
  return best;
}

/** Restate a stack power that belonged to `basis` disks as the power of one disk. */
function thermalForOneColumn(
  thermal: number | null | undefined,
  basis: SimulationColumnCount,
): number | null {
  if (thermal == null || !Number.isFinite(thermal) || thermal <= 0) return null;
  return thermal / basis;
}

type QueueItem = {
  id: string;
  status: QueueItemStatus;
  label: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  payload?: { setup?: unknown; simulation?: unknown } | null;
  result?: QueueItemResult | null;
};

type SimQueue = {
  items: QueueItem[];
};

type QueueModalState = {
  mode: QueueModalMode;
  title: MessageKey;
  itemId: string | null;
  simulation: QueuedSimulationInput;
  /** Disks this queue item builds. A new append starts at 1. */
  columns: SimulationColumnCount;
  result?: QueueItemResult | null;
  exitCode?: number | null;
  statusLabel?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  /** Set when this view was opened from a favorite, so it can be renamed or re-run. */
  favoriteId?: string | null;
};

type KeffLive = {
  value: number | null;
  uncertainty: number | null;
  batch: number | null;
  totalBatches: number | null;
  generation: number | null;
  generationsPerBatch: number | null;
  phase: "inactive" | "active" | null;
  percent: number | null;
  eta: string | null;
  source: "progress" | "final" | null;
  finalRank: number;
};

const EMPTY_KEFF: KeffLive = {
  value: null,
  uncertainty: null,
  batch: null,
  totalBatches: null,
  generation: null,
  generationsPerBatch: null,
  phase: null,
  percent: null,
  eta: null,
  source: null,
  finalRank: -1,
};

/** Matches simlib._OpenMCProgressReporter lines. */
const OPENMC_PROGRESS_RE =
  /\[OpenMC\]\s+\|[^|]*\|\s+([\d.]+)%\s+batch\s+(\d+)\/(\d+)\s+gen\s+(\d+)\/(\d+)(?:\s+(inactive|active))?(?:\s+k=([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?:\s+\+\/-\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?))?)?(?:\s+ETA\s+(\S+))?/;

const KEFF_FINAL_RE =
  /k-effective\s+\((Combined|Collision|Track-length|Absorption)\)\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*\+\/-\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/i;

const FINAL_KEFF_RANK: Record<string, number> = {
  Combined: 4,
  Collision: 3,
  Absorption: 2,
  "Track-length": 1,
};

function stamp(at?: string): string {
  const date = at ? new Date(at) : new Date();
  const when = Number.isNaN(date.getTime()) ? new Date() : date;
  return when.toLocaleTimeString("en-GB", { hour12: false });
}

/** Paint the console at this pace. Autorefine can emit thousands of lines a second. */
const LOG_FLUSH_MS = 100;
/** Fold the pending queue into the capped tail before it grows without bound. */
const LOG_FOLD_AT = 2000;

type LiveLogHandle = {
  append(line: string): void;
  clear(): void;
  text(): string;
};

type LiveLogView = {
  text: string;
  dropped: number;
};

const LiveLog = memo(
  forwardRef<LiveLogHandle>(function LiveLog(_props, ref) {
    const { t, locale } = useTranslation();
    const nodeRef = useRef<HTMLPreElement>(null);
    const stickRef = useRef(true);
    const scrollRef = useRef(0);
    const bufferRef = useRef<LiveLogBuffer>(createLiveLogBuffer());
    const pendingRef = useRef<string[]>([]);
    const timerRef = useRef<number | null>(null);
    const epochRef = useRef(0);
    const [view, setView] = useState<LiveLogView>({ text: "", dropped: 0 });

    const paint = () => {
      const lines = bufferRef.current.lines;
      setView({
        text: lines.join("\n"),
        dropped: bufferRef.current.dropped,
      });
    };

    const flush = () => {
      timerRef.current = null;
      if (pendingRef.current.length > 0) {
        appendLiveLog(bufferRef.current, pendingRef.current);
        pendingRef.current = [];
      }
      paint();
    };

    const schedule = () => {
      if (timerRef.current != null) return;
      const epoch = epochRef.current;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (epoch !== epochRef.current) return;
        flush();
      }, LOG_FLUSH_MS);
    };

    useImperativeHandle(ref, () => ({
      append(line: string) {
        pendingRef.current.push(line);
        if (pendingRef.current.length >= LOG_FOLD_AT) {
          appendLiveLog(bufferRef.current, pendingRef.current);
          pendingRef.current = [];
        }
        schedule();
      },
      clear() {
        epochRef.current += 1;
        if (timerRef.current != null) window.clearTimeout(timerRef.current);
        timerRef.current = null;
        pendingRef.current = [];
        bufferRef.current = createLiveLogBuffer();
        stickRef.current = true;
        scrollRef.current = 0;
        setView({ text: "", dropped: 0 });
      },
      text() {
        if (pendingRef.current.length > 0) {
          appendLiveLog(bufferRef.current, pendingRef.current);
          pendingRef.current = [];
        }
        const { lines, dropped } = bufferRef.current;
        if (lines.length === 0) return "";
        const note = dropped > 0 ? t("simulation.logClipboardTail", { count: dropped.toLocaleString(locale) }) + "\n" : "";
        return note + localizeFastDddLog(lines.join("\n"), t, locale);
      },
    }), [locale, t]);

    useEffect(
      () => () => {
        if (timerRef.current != null) window.clearTimeout(timerRef.current);
      },
      [],
    );

    useLayoutEffect(() => {
      const node = nodeRef.current;
      if (!node) return;
      node.scrollTop = stickRef.current ? node.scrollHeight : scrollRef.current;
    }, [view.text]);

    const noteScroll = () => {
      const node = nodeRef.current;
      if (!node) return;
      scrollRef.current = node.scrollTop;
      const gap = node.scrollHeight - node.scrollTop - node.clientHeight;
      stickRef.current = gap <= 24;
    };

    return (
      <>
        {view.dropped > 0 && (
          <div className="small text-secondary mb-1">
            {t("simulation.logTail", {
              limit: MAX_LIVE_LOG_LINES.toLocaleString(locale),
              hidden: view.dropped.toLocaleString(locale),
            })}
          </div>
        )}
        <pre ref={nodeRef} className="simulation-output mb-0" onScroll={noteScroll}>
          {view.text
            ? view.text.includes("[fast-ddd]")
              ? localizeFastDddLog(view.text, t, locale)
              : <span lang="en">{view.text}</span>
            : t("simulation.logPlaceholder")}
        </pre>
      </>
    );
  }),
);

function formatKeff(value: number | null, uncertainty: number | null, locale: string): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const display = new Intl.NumberFormat(locale, { minimumFractionDigits: 5, maximumFractionDigits: 5 });
  const k = display.format(value);
  if (uncertainty == null || !Number.isFinite(uncertainty)) return k;
  return `${k} ± ${display.format(uncertainty)}`;
}

function parseKeffFromLine(line: string, prev: KeffLive): KeffLive | null {
  const progress = OPENMC_PROGRESS_RE.exec(line);
  if (progress) {
    const kRaw = progress[7] != null ? Number(progress[7]) : NaN;
    const uncRaw = progress[8] != null ? Number(progress[8]) : NaN;
    const phase =
      progress[6] === "inactive" || progress[6] === "active"
        ? progress[6]
        : prev.phase;
    return {
      value: Number.isFinite(kRaw) ? kRaw : prev.value,
      uncertainty: Number.isFinite(uncRaw) ? uncRaw : null,
      batch: Number(progress[2]),
      totalBatches: Number(progress[3]),
      generation: Number(progress[4]),
      generationsPerBatch: Number(progress[5]),
      phase,
      percent: Number(progress[1]),
      eta: progress[9] ?? prev.eta,
      source: "progress",
      finalRank: -1,
    };
  }

  const finalMatch = KEFF_FINAL_RE.exec(line);
  if (finalMatch) {
    const kind = finalMatch[1];
    const value = Number(finalMatch[2]);
    const uncertainty = Number(finalMatch[3]);
    if (!Number.isFinite(value)) return null;
    const rank = FINAL_KEFF_RANK[kind] ?? 0;
    if (prev.source === "final" && rank < prev.finalRank) return null;
    return {
      ...prev,
      value,
      uncertainty: Number.isFinite(uncertainty) ? uncertainty : null,
      percent: 100,
      eta: "0:00",
      source: "final",
      phase: "active",
      finalRank: rank,
    };
  }

  return null;
}

type FavoriteRun = {
  id: string;
  sourceRunId: string;
  nickname: string;
  createdAt: string;
  label: string;
  payload?: unknown;
  status?: QueueItemStatus | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  exitCode?: number | null;
  result?: QueueItemResult | null;
};

function BinButton({
  label,
  onClick,
  disabled = false,
}: {
  label: string;
  onClick: (event: React.MouseEvent) => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="simulation-run-list-remove" aria-label={label} disabled={disabled} onClick={onClick}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          fill="currentColor"
          d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0z"
        />
        <path
          fill="currentColor"
          d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4zM2.5 3h11V2h-11z"
        />
      </svg>
    </button>
  );
}

function StarButton({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: (event: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      className={`simulation-run-star${active ? " is-on" : ""}`}
      aria-pressed={active}
      aria-label={label}
      onClick={onClick}
    >
      {active ? "★" : "☆"}
    </button>
  );
}

const SimulationTab: React.FC<Props> = ({ params, onChange, setup, defaultThermalPowerMw = null }) => {
  const translation = useTranslation();
  const { t, rich, locale, formatNumber } = translation;
  const [running, setRunning] = useState(false);
  const [hasOutput, setHasOutput] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wwStatus, setWwStatus] = useState<WwStatus | null>(null);
  const [keffLive, setKeffLive] = useState<KeffLive>(EMPTY_KEFF);
  const [queue, setQueue] = useState<SimQueue>({ items: [] });
  const [queuePaused, setQueuePaused] = useState(false);
  const [queueModal, setQueueModal] = useState<QueueModalState | null>(null);
  const [queueModalError, setQueueModalError] = useState<string | null>(null);
  const [queueModalSaving, setQueueModalSaving] = useState(false);
  const [fastOpen, setFastOpen] = useState(false);
  const [fastError, setFastError] = useState<string | null>(null);
  const [fastSaving, setFastSaving] = useState(false);
  const [dragQueuedId, setDragQueuedId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [favorites, setFavorites] = useState<FavoriteRun[]>([]);
  const [favoritesOpen, setFavoritesOpen] = useState(false);
  const [favoritesError, setFavoritesError] = useState<string | null>(null);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [returnToFavorites, setReturnToFavorites] = useState(false);
  const logRef = useRef<LiveLogHandle>(null);
  const hasOutputRef = useRef(false);
  const keffRef = useRef<KeffLive>(EMPTY_KEFF);
  const sourceRef = useRef<EventSource | null>(null);

  const resetLog = () => {
    logRef.current?.clear();
    hasOutputRef.current = false;
    setHasOutput(false);
    keffRef.current = EMPTY_KEFF;
    setKeffLive(EMPTY_KEFF);
  };

  const append = (line: string, at?: string) => {
    const cleaned = line.replace(/\r/g, "");
    logRef.current?.append(`[${stamp(at)}] ${cleaned}`);
    if (!hasOutputRef.current) {
      hasOutputRef.current = true;
      setHasOutput(true);
    }
    const nextKeff = parseKeffFromLine(cleaned, keffRef.current);
    if (nextKeff) {
      keffRef.current = nextKeff;
      setKeffLive(nextKeff);
    }
  };

  const closeStream = () => {
    sourceRef.current?.close();
    sourceRef.current = null;
  };

  const refreshWwStatus = useCallback(async () => {
    try {
      const response = await fetch("/api/simulation/weight-windows");
      if (!response.ok) return;
      const data = (await response.json()) as WwStatus;
      setWwStatus(data);
    } catch {
      // leave last known status
    }
  }, []);

  const openStream = (replaceHistory: boolean) => {
    closeStream();
    let clearOnReady = replaceHistory;
    const source = new EventSource("/api/simulation/stream");
    sourceRef.current = source;
    source.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data) as {
          type: string;
          line?: string;
          at?: string;
          code?: number;
          running?: boolean;
          queuePaused?: boolean;
          queue?: SimQueue;
        };
        if (payload.queue) {
          setQueue(payload.queue);
          if (payload.queue.items.some((item) => item.status === "running")) {
            setRunning(true);
          }
        }
        if (typeof payload.queuePaused === "boolean") {
          setQueuePaused(payload.queuePaused);
        }
        if (payload.type === "ready") {
          if (clearOnReady) {
            resetLog();
            clearOnReady = false;
          }
          setRunning(Boolean(payload.running));
          return;
        }
        if (payload.type === "queue") {
          return;
        }
        if (payload.type === "log" && payload.line) {
          if (payload.line.includes("[runner] Starting next queued run:")) {
            resetLog();
            setRunning(true);
          }
          append(payload.line, payload.at);
          if (payload.line.startsWith("[runner] done exit=")) {
            setRunning(false);
            void refreshWwStatus();
          }
          return;
        }
        if (payload.type === "done") {
          const stillRunning = Boolean(
            payload.queue?.items.some((item) => item.status === "running"),
          );
          setRunning(stillRunning);
          void refreshWwStatus();
        }
      } catch {
        append(event.data);
      }
    };
    source.onerror = () => {
      if (!sourceRef.current) return;
    };
  };

  useEffect(() => {
    openStream(true);
    void refreshWwStatus();
    void fetch("/api/simulation/favorites")
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as { favorites?: FavoriteRun[] };
        if (data.favorites) setFavorites(data.favorites);
      })
      .catch(() => undefined);
    return () => closeStream();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount only
  }, []);

  const appendWith = async (
    simulation: QueuedSimulation,
    columns: SimulationColumnCount,
  ): Promise<boolean> => {
    setError(null);
    const body = { setup: setupForSimulationColumns(setup, columns), simulation };
    try {
      const response = await fetch("/api/simulation/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        error?: string;
        queue?: SimQueue;
        running?: boolean;
      };
      if (!response.ok) {
        setError(data.error || t("simulation.appendFailed", { status: response.status }));
        return false;
      }
      if (data.queue) setQueue(data.queue);
      if (data.running) {
        setRunning(true);
        openStream(false);
      }
      const ww = simulation.weight_windows ?? "no";
      const persistedWw = (WEIGHT_WINDOWS as readonly string[]).includes(ww)
        ? (ww as WeightWindows)
        : params.weight_windows;
      const isWwBuild =
        ww === "seed" || ww === "refine" || ww === "autorefine" || ww === "generate";
      // Seed/refine force keff_notallies for the job only — keep the calculator default as keff.
      onChange({
        ...simulation,
        weight_windows: persistedWw,
        run_mode: isWwBuild
          ? params.run_mode === "keff_notallies"
            ? "keff"
            : params.run_mode
          : simulation.run_mode,
        survival_biasing: isWwBuild ? params.survival_biasing : simulation.survival_biasing,
      });
      append(`[runner] Queued: ${simulation.run_mode} · ww=${ww}`);
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const appendFast = async (simulation: SimulationParams) => {
    setFastSaving(true);
    setFastError(null);
    const body = { setup, simulation };
    try {
      const response = await fetch("/api/simulation/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        error?: string;
        queue?: SimQueue;
        running?: boolean;
      };
      if (!response.ok) {
        setFastError(data.error || t("simulation.appendFailed", { status: response.status }));
        return;
      }
      if (data.queue) setQueue(data.queue);
      if (data.running) {
        setRunning(true);
        openStream(false);
      }
      append(`[runner] Queued: fast slab · ${simulation.n_batches} batches`);
      setFastOpen(false);
    } catch (err: unknown) {
      setFastError(err instanceof Error ? err.message : String(err));
    } finally {
      setFastSaving(false);
    }
  };

  const openAppendModal = async () => {
    setQueueModalError(null);
    let items = queue.items;
    try {
      const response = await fetch("/api/simulation/queue");
      if (response.ok) {
        const data = (await response.json()) as SimQueue;
        if (Array.isArray(data.items)) {
          items = data.items;
          setQueue(data);
        }
      }
    } catch {
      // The queue already on screen is enough to seed the form.
    }
    const lastAdded = latestAddedItem(items);
    const seeded = lastAdded
      ? simulationFromQueueItem(lastAdded)!
      : {
          ...params,
          // Default tally runs use keff; seed/refine presets switch to keff_notallies in the modal.
          run_mode: params.run_mode === "keff_notallies" ? "keff" : params.run_mode,
          // This host has 8 cores. Don't inherit a saved 12-thread setting into Append.
          n_threads: 8,
          thermal_power_mw:
            params.thermal_power_mw ??
            (defaultThermalPowerMw != null && defaultThermalPowerMw > 0 ? defaultThermalPowerMw : null),
        };
    // The mesh default is 15 cm. Saved setups and earlier queue items still say 40.
    const meshCm =
      !Number.isFinite(Number(seeded.ww_mesh_cm)) || Number(seeded.ww_mesh_cm) === 40
        ? DEFAULT_SIMULATION_PARAMS.ww_mesh_cm
        : seeded.ww_mesh_cm;
    // Same as the other fields: copy the last appended run. With no earlier run,
    // start at one disk and give it that disk's share of the geometry stack.
    const columns = lastAdded ? columnsOfItem(lastAdded) : 1;
    const inherited = seeded.thermal_power_mw ?? null;
    const geometryColumns = simulationColumns(setup.columns);
    const matchesGeometryStack =
      !lastAdded &&
      defaultThermalPowerMw != null &&
      defaultThermalPowerMw > 0 &&
      inherited != null &&
      Math.abs(inherited - defaultThermalPowerMw) <=
        Math.max(1e-9, 1e-3 * defaultThermalPowerMw);
    const thermal = lastAdded
      ? inherited
      : inherited == null || matchesGeometryStack
        ? thermalForOneColumn(
            inherited ??
              (defaultThermalPowerMw != null && defaultThermalPowerMw > 0 ? defaultThermalPowerMw : null),
            geometryColumns,
          )
        : inherited;
    setQueueModal({
      mode: "append",
      title: "simulation.appendRun",
      itemId: null,
      columns,
      simulation: { ...seeded, thermal_power_mw: thermal, ww_mesh_cm: meshCm },
    });
  };

  const openQueueItem = async (item: QueueItem) => {
    setQueueModalError(null);
    let full = item;
    try {
      const response = await fetch(`/api/simulation/queue/${encodeURIComponent(item.id)}`);
      if (response.ok) full = (await response.json()) as QueueItem;
    } catch {
      // use list payload
    }
    const simulationRaw =
      full.payload && typeof full.payload === "object" && full.payload.simulation
        ? (full.payload.simulation as QueuedSimulationInput)
        : { ...params };
    const editable = full.status === "queued";
    setQueueModal({
      mode: editable ? "edit" : "view",
      title: editable ? "simulation.editRun" : full.status === "running" ? "simulation.runningRun" : "simulation.pastRun",
      itemId: full.id,
      columns: columnsOfItem(full),
      simulation: simulationRaw,
      result: full.result ?? null,
      exitCode: full.exitCode,
      statusLabel: full.status,
      startedAt: full.startedAt,
      finishedAt: full.finishedAt,
    });
  };

  const onQueueModalSubmit = async (
    simulation: QueuedSimulation,
    columns: SimulationColumnCount,
  ) => {
    if (!queueModal) return;
    setQueueModalSaving(true);
    setQueueModalError(null);
    const body = { setup: setupForSimulationColumns(setup, columns), simulation };
    try {
      if (queueModal.mode === "append") {
        const ok = await appendWith(simulation, columns);
        if (!ok) {
          setQueueModalError(t("simulation.couldNotAppend"));
          return;
        }
        setQueueModal(null);
        return;
      }
      if (queueModal.mode === "edit" && queueModal.itemId) {
        const response = await fetch(
          `/api/simulation/queue/${encodeURIComponent(queueModal.itemId)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        const data = (await response.json()) as { error?: string; queue?: SimQueue };
        if (!response.ok) {
          setQueueModalError(data.error || t("simulation.saveFailed", { status: response.status }));
          return;
        }
        if (data.queue) setQueue(data.queue);
        setQueueModal(null);
      }
    } catch (err: unknown) {
      setQueueModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueModalSaving(false);
    }
  };

  const onRemoveHistory = async (id: string) => {
    try {
      const response = await fetch(`/api/simulation/queue/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      const data = (await response.json()) as SimQueue & { error?: string };
      if (!response.ok) {
        setError(data.error || t("simulation.removeFailed", { status: response.status }));
        return;
      }
      setQueue(data);
      setQueueModal((current) => (current?.itemId === id ? null : current));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onRemoveQueued = async (id: string, event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      const response = await fetch(`/api/simulation/queue/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      const data = (await response.json()) as SimQueue & { error?: string };
      if (!response.ok) {
        setError(data.error || t("simulation.removeFailed", { status: response.status }));
        return;
      }
      setQueue(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onReorderQueued = async (orderedIds: string[]) => {
    try {
      const response = await fetch("/api/simulation/queue/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: orderedIds }),
      });
      const data = (await response.json()) as SimQueue & { error?: string };
      if (!response.ok) {
        setError(data.error || t("simulation.reorderFailed", { status: response.status }));
        return;
      }
      setQueue(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onStop = async () => {
    append(t("simulation.stopRequested"));
    try {
      const response = await fetch("/api/simulation/stop", { method: "POST" });
      const data = (await response.json()) as { stopped?: boolean };
      if (!data.stopped) append(t("simulation.nothingToStop"));
    } catch (err: unknown) {
      append(err instanceof Error ? err.message : String(err));
    }
  };

  const onTogglePause = async () => {
    const nextPaused = !queuePaused;
    try {
      const response = await fetch("/api/simulation/queue/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: nextPaused }),
      });
      const data = (await response.json()) as {
        paused?: boolean;
        running?: boolean;
        queue?: SimQueue;
        error?: string;
      };
      if (!response.ok) {
        setError(data.error || t("simulation.pauseFailed", { status: response.status }));
        return;
      }
      setQueuePaused(Boolean(data.paused));
      if (data.queue) setQueue(data.queue);
      if (data.running) {
        setRunning(true);
        openStream(false);
      } else if (!nextPaused) {
        openStream(false);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const onClear = () => {
    if (running) return;
    resetLog();
    setError(null);
  };

  const onCopyOutput = async () => {
    const text = logRef.current?.text() ?? "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const favoriteFailure = (code: string | undefined, status: number, failedKey: "simulation.favoriteFailed" | "simulation.rerunFailed") => {
    if (code === "not_found") return t("simulation.favoriteMissing");
    if (code === "no_payload") return t("simulation.favoriteNoSetup");
    if (code && code !== "invalid" && code !== "unauthorized") return code;
    return t(failedKey, { status });
  };

  const starredIds = new Set(favorites.map((favorite) => favorite.sourceRunId));

  const refreshFavorites = async () => {
    const response = await fetch("/api/simulation/favorites");
    if (!response.ok) return;
    const data = (await response.json()) as { favorites?: FavoriteRun[] };
    if (!data.favorites) return;
    setFavorites(data.favorites);
  };

  const openFavorites = () => {
    setFavoritesError(null);
    setFavoritesOpen(true);
    void refreshFavorites().catch(() => undefined);
  };

  const toggleStar = async (sourceRunId: string) => {
    setFavoritesError(null);
    try {
      const response = await fetch("/api/simulation/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRunId }),
      });
      const data = (await response.json()) as { error?: string; favorites?: FavoriteRun[] };
      if (!response.ok) {
        const message = favoriteFailure(data.error, response.status, "simulation.favoriteFailed");
        setFavoritesError(message);
        setError(message);
        return;
      }
      if (data.favorites) setFavorites(data.favorites);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openFavorite = (favorite: FavoriteRun) => {
    const source = queue.items.find((item) => item.id === favorite.sourceRunId) ?? null;
    const payload = source?.payload ?? favorite.payload;
    const simulationRaw =
      payload && typeof payload === "object" && !Array.isArray(payload) && "simulation" in payload
        ? (payload as { simulation?: unknown }).simulation
        : null;
    if (!simulationRaw || typeof simulationRaw !== "object" || Array.isArray(simulationRaw)) {
      setFavoritesError(t("simulation.favoriteNoSetup"));
      return;
    }
    const asItem = {
      id: source?.id ?? favorite.sourceRunId,
      payload,
    } as QueueItem;
    setFavoritesError(null);
    setFavoritesOpen(false);
    setReturnToFavorites(true);
    setQueueModal({
      mode: "view",
      title: "simulation.pastRun",
      itemId: source ? source.id : null,
      columns: columnsOfItem(asItem),
      simulation: simulationRaw as QueuedSimulationInput,
      result: source?.result ?? favorite.result ?? null,
      exitCode: source?.exitCode ?? favorite.exitCode ?? null,
      statusLabel: source?.status ?? favorite.status ?? null,
      startedAt: source?.startedAt ?? favorite.startedAt ?? null,
      finishedAt: source?.finishedAt ?? favorite.finishedAt ?? null,
      favoriteId: favorite.id,
    });
  };

  const saveNickname = async (favorite: FavoriteRun, nickname: string) => {
    if (nickname === favorite.nickname) return;
    try {
      const response = await fetch(`/api/simulation/favorites/${encodeURIComponent(favorite.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nickname }),
      });
      const data = (await response.json()) as { error?: string; favorite?: FavoriteRun };
      if (!response.ok || !data.favorite) {
        setFavoritesError(favoriteFailure(data.error, response.status, "simulation.favoriteFailed"));
        return;
      }
      setFavorites((current) => current.map((entry) => (entry.id === data.favorite?.id ? { ...entry, nickname: data.favorite.nickname } : entry)));
    } catch (err: unknown) {
      setFavoritesError(err instanceof Error ? err.message : String(err));
    }
  };

  const removeFavorite = async (id: string) => {
    setFavoritesError(null);
    try {
      const response = await fetch(`/api/simulation/favorites/${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = (await response.json()) as { error?: string; favorites?: FavoriteRun[] };
      if (!response.ok) {
        setFavoritesError(favoriteFailure(data.error, response.status, "simulation.favoriteFailed"));
        return;
      }
      if (data.favorites) setFavorites(data.favorites);
    } catch (err: unknown) {
      setFavoritesError(err instanceof Error ? err.message : String(err));
    }
  };

  const rerunFavorite = async (id: string) => {
    setFavoriteBusy(true);
    setFavoritesError(null);
    try {
      const response = await fetch(`/api/simulation/favorites/${encodeURIComponent(id)}/rerun`, { method: "POST" });
      const data = (await response.json()) as { error?: string; queue?: SimQueue };
      if (!response.ok) {
        setFavoritesError(favoriteFailure(data.error, response.status, "simulation.rerunFailed"));
        return;
      }
      if (data.queue) setQueue(data.queue);
      setReturnToFavorites(false);
      setFavoritesOpen(false);
    } catch (err: unknown) {
      setFavoritesError(err instanceof Error ? err.message : String(err));
    } finally {
      setFavoriteBusy(false);
    }
  };

  const showKeffPanel = running || keffLive.value != null || keffLive.percent != null;
  const progressPercent =
    keffLive.percent != null && Number.isFinite(keffLive.percent)
      ? Math.max(0, Math.min(100, keffLive.percent))
      : running
        ? 0
        : null;

  const runningItems = queue.items.filter((item) => item.status === "running");
  const queuedItems = queue.items.filter((item) => item.status === "queued");
  const pastItems = queue.items
    .filter(
      (item) =>
        item.status === "done" || item.status === "failed" || item.status === "cancelled",
    )
    .slice()
    .reverse();

  const moveQueued = (fromId: string, toId: string) => {
    if (fromId === toId) return;
    const ids = queuedItems.map((item) => item.id);
    const from = ids.indexOf(fromId);
    const to = ids.indexOf(toId);
    if (from < 0 || to < 0) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    void onReorderQueued(next);
  };

  return (
    <Row className="g-3 simulation-tab">
      <Col lg={4}>
        <div className="border rounded p-3 bg-white h-100 d-flex flex-column simulation-queue-card">
          <div className="d-flex justify-content-between align-items-baseline mb-2">
            <h2 className="h6 mb-0">{t("simulation.queue")}</h2>
            <span className="small text-secondary">
              {t("simulation.activeCount", {
                count: runningItems.length + queuedItems.length,
                pause: queuePaused ? t("simulation.pausedSuffix") : "",
              })}
            </span>
          </div>
          <p className="small text-secondary mb-2">
            {rich("simulation.queueHelp", { script: <code>simulation_app_slice.py</code> })}
          </p>
          <ol className="simulation-run-list-items list-unstyled mb-2 flex-grow-1">
            {runningItems.map((item, index) => (
              <li key={item.id}>
                <div className="simulation-run-list-item is-running">
                  <button
                    type="button"
                    className="simulation-run-list-main"
                    onClick={() => void openQueueItem(item)}
                  >
                    <span className="simulation-run-list-index font-monospace">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    <span className="simulation-run-list-label">{queueLabel(item, translation)}</span>
                    <span className={`simulation-run-list-status status-${item.status}`}>
                      {simulationStatus(item.status, t)}
                    </span>
                  </button>
                  <StarButton
                    active={starredIds.has(item.id)}
                    label={t(starredIds.has(item.id) ? "simulation.unfavoriteRun" : "simulation.favoriteRun")}
                    onClick={() => void toggleStar(item.id)}
                  />
                </div>
              </li>
            ))}
            {queuedItems.map((item, index) => (
              <li
                key={item.id}
                draggable
                onDragStart={() => setDragQueuedId(item.id)}
                onDragEnd={() => setDragQueuedId(null)}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragQueuedId) moveQueued(dragQueuedId, item.id);
                  setDragQueuedId(null);
                }}
              >
                <div
                  className={`simulation-run-list-item is-queued${dragQueuedId === item.id ? " is-dragging" : ""}`}
                >
                  <button
                    type="button"
                    className="simulation-run-list-main"
                    onClick={() => void openQueueItem(item)}
                  >
                    <span className="simulation-run-list-index font-monospace">
                      {String(runningItems.length + index + 1).padStart(2, "0")}
                    </span>
                    <span className="simulation-run-list-label">{queueLabel(item, translation)}</span>
                    <span className={`simulation-run-list-status status-${item.status}`}>
                      {simulationStatus(item.status, t)}
                    </span>
                  </button>
                  <StarButton
                    active={starredIds.has(item.id)}
                    label={t(starredIds.has(item.id) ? "simulation.unfavoriteRun" : "simulation.favoriteRun")}
                    onClick={() => void toggleStar(item.id)}
                  />
                  <button
                    type="button"
                    className="simulation-run-list-remove"
                    aria-label={t("simulation.remove", { run: queueLabel(item, translation) })}
                    onClick={(event) => void onRemoveQueued(item.id, event)}
                  >
                    ×
                  </button>
                </div>
              </li>
            ))}
            {runningItems.length === 0 && queuedItems.length === 0 && (
              <li className="small text-secondary px-1">{t("simulation.emptyQueue")}</li>
            )}
          </ol>
          {pastItems.length > 0 && (
            <div className="simulation-run-list-past mb-2">
              <div className="small text-secondary mb-1">{t("simulation.pastRuns")}</div>
              <ol className="simulation-run-list-items list-unstyled mb-0">
                {pastItems.map((item) => {
                  const ended = formatEndedAt(item.finishedAt, locale);
                  return (
                    <li key={item.id}>
                      <div className="simulation-run-list-item is-past">
                        <button
                          type="button"
                          className="simulation-run-list-main"
                          onClick={() => void openQueueItem(item)}
                        >
                          <span className="simulation-run-list-index font-monospace">·</span>
                          <span className="simulation-run-list-label">
                            <span className="simulation-run-list-title">{queueLabel(item, translation)}</span>
                            {ended && (
                              <span className="simulation-run-list-ended">{t("simulation.ended", { date: ended })}</span>
                            )}
                          </span>
                          <span className={`simulation-run-list-status status-${item.status}`}>
                            {simulationStatus(item.status, t)}
                          </span>
                        </button>
                        <StarButton
                          active={starredIds.has(item.id)}
                          label={t(starredIds.has(item.id) ? "simulation.unfavoriteRun" : "simulation.favoriteRun")}
                          onClick={() => void toggleStar(item.id)}
                        />
                        <BinButton
                          label={t("simulation.deleteHistory", { run: queueLabel(item, translation) })}
                          onClick={() => void onRemoveHistory(item.id)}
                        />
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
          <div className="d-flex flex-wrap gap-2 mt-auto pt-2">
            <Button variant="outline-secondary" size="sm" onClick={openFavorites}>
              ★ {t("simulation.favorites")}
              {favorites.length > 0 ? ` (${favorites.length})` : ""}
            </Button>
            <Button variant="primary" size="sm" onClick={openAppendModal}>
              {t("simulation.append")}
            </Button>
            <Button
              variant="outline-primary"
              size="sm"
              onClick={() => {
                setFastError(null);
                setFastOpen(true);
              }}
            >
              {t("slab.title")}
            </Button>
            <Button
              variant="outline-danger"
              size="sm"
              disabled={!running}
              onClick={() => void onStop()}
            >
              {t("common.stop")}
            </Button>
            <Button
              variant={queuePaused ? "warning" : "outline-secondary"}
              size="sm"
              onClick={() => void onTogglePause()}
              title={
                queuePaused
                  ? t("simulation.resumeHint")
                  : t("simulation.pauseHint")
              }
            >
              {t(queuePaused ? "common.resume" : "common.pause")}
            </Button>
          </div>
          {error && (
            <Alert variant="danger" className="py-2 px-3 small mt-3 mb-0">
              {error}
            </Alert>
          )}
        </div>
      </Col>

      <Col lg={8}>
        <div className="border rounded p-3 bg-white h-100 d-flex flex-column simulation-output-card">
          <div className="d-flex justify-content-between align-items-baseline mb-2">
            <h2 className="h6 mb-0">{t("simulation.output")}</h2>
            <div className="d-flex align-items-center gap-2">
              <span className="small text-secondary">
                {t(running ? "simulation.liveOutput" : hasOutput ? "simulation.idleOutput" : "simulation.emptyOutput")}
                {queuePaused ? t("simulation.queuePausedSuffix") : ""}
              </span>
              <Button
                variant="outline-secondary"
                size="sm"
                disabled={!hasOutput}
                onClick={() => void onCopyOutput()}
              >
                {t(copied ? "common.copied" : "common.copy")}
              </Button>
              <Button
                variant="outline-secondary"
                size="sm"
                disabled={running || !hasOutput}
                onClick={onClear}
              >
                {t("common.clear")}
              </Button>
            </div>
          </div>
          {showKeffPanel && (
            <div className="simulation-keff-panel mb-2" aria-live="polite">
              <div className="d-flex flex-wrap justify-content-between align-items-baseline gap-2 mb-1">
                <div className="simulation-keff-value">
                  <span className="simulation-keff-label">keff</span>{" "}
                  <span className="font-monospace fw-semibold">
                    {formatKeff(keffLive.value, keffLive.uncertainty, locale)}
                  </span>
                  {keffLive.uncertainty == null && keffLive.value != null && keffLive.phase === "inactive" && (
                    <span className="small text-secondary ms-2">{t("simulation.inactiveKeff")}</span>
                  )}
                  {keffLive.source === "final" && (
                    <span className="small text-secondary ms-2">{t("simulation.final")}</span>
                  )}
                </div>
                <div className="small text-secondary font-monospace">
                  {keffLive.batch != null && keffLive.totalBatches != null && (
                    <>
                      {t("simulation.batchProgress", {
                        batch: keffLive.batch,
                        total: keffLive.totalBatches,
                        generation: keffLive.generation != null && keffLive.generationsPerBatch != null
                          ? t("simulation.generation", {
                            generation: keffLive.generation,
                            total: keffLive.generationsPerBatch,
                          })
                          : "",
                        phase: keffLive.phase
                          ? " · " + t(keffLive.phase === "active" ? "simulation.activePhase" : "simulation.inactivePhase")
                          : "",
                      })}
                    </>
                  )}
                  {keffLive.eta != null && (
                    <>
                      {(keffLive.batch != null ? " · " : "") + t("simulation.eta", { remaining: keffLive.eta })}
                    </>
                  )}
                </div>
              </div>
              <ProgressBar
                now={progressPercent ?? 0}
                animated={running && (progressPercent == null || progressPercent < 100)}
                striped={running}
                label={
                  progressPercent != null ? `${formatNumber(progressPercent)}%` : running ? "…" : undefined
                }
                className="simulation-keff-bar"
              />
            </div>
          )}
          <LiveLog ref={logRef} />
        </div>
      </Col>

      <FastSlabModal
        show={fastOpen}
        setup={setup}
        params={params}
        saving={fastSaving}
        error={fastError}
        onHide={() => {
          if (fastSaving) return;
          setFastOpen(false);
          setFastError(null);
        }}
        onAppend={(simulation) => void appendFast(simulation)}
      />

      <Modal
        show={favoritesOpen}
        onHide={() => { if (!favoriteBusy) setFavoritesOpen(false); }}
        centered
        contentClassName="simulation-favorites-modal"
      >
        <Modal.Header closeButton>
          <Modal.Title className="h5">{t("simulation.favoritesMenu")}</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {favoritesError && <Alert variant="danger">{favoritesError}</Alert>}
          {favorites.length === 0 ? (
            <p className="text-secondary mb-0">{t("simulation.favoritesEmpty")}</p>
          ) : (
            <ol className="simulation-run-list-items list-unstyled mb-0">
              {favorites.map((favorite) => {
                const source = queue.items.find((item) => item.id === favorite.sourceRunId);
                const simName = queueLabel(
                  { label: favorite.label, payload: source?.payload ?? favorite.payload },
                  translation,
                );
                const nickname = favorite.nickname.trim();
                const title = nickname || simName;
                const status = source?.status ?? favorite.status ?? null;
                return (
                  <li key={favorite.id}>
                    <div className="simulation-run-list-item is-past">
                      <button
                        type="button"
                        className="simulation-run-list-main"
                        onClick={() => openFavorite(favorite)}
                      >
                        <span className="simulation-run-list-index font-monospace">·</span>
                        <span className="simulation-run-list-label">
                          <span className="simulation-run-list-title">{title}</span>
                          {nickname && nickname !== simName.trim() && (
                            <span className="simulation-favorite-sim">{simName}</span>
                          )}
                        </span>
                        {status && (
                          <span className={`simulation-run-list-status status-${status}`}>
                            {simulationStatus(status, t)}
                          </span>
                        )}
                      </button>
                      <StarButton
                        active
                        label={t("simulation.unfavoriteRun")}
                        onClick={() => void removeFavorite(favorite.id)}
                      />
                      <BinButton
                        label={t("simulation.unfavorite")}
                        disabled={favoriteBusy}
                        onClick={() => void removeFavorite(favorite.id)}
                      />
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </Modal.Body>
      </Modal>

      {queueModal && (
        <RunQueueModal
          show
          mode={queueModal.mode}
          title={t(queueModal.title)}
          setup={setup}
          initialSimulation={queueModal.simulation}
          initialColumns={queueModal.columns}
          defaultThermalPowerMw={defaultThermalPowerMw}
          wwPresent={Boolean(wwStatus?.present)}
          result={queueModal.result}
          exitCode={queueModal.exitCode}
          statusLabel={queueModal.statusLabel}
          startedAt={queueModal.startedAt}
          finishedAt={queueModal.finishedAt}
          itemId={queueModal.itemId}
          saving={queueModalSaving}
          error={queueModalError}
          favoriteName={
            queueModal.favoriteId
              ? favorites.find((favorite) => favorite.id === queueModal.favoriteId)?.nickname ?? ""
              : null
          }
          onFavoriteName={
            queueModal.favoriteId
              ? (name) => {
                  const favorite = favorites.find((entry) => entry.id === queueModal.favoriteId);
                  if (favorite) void saveNickname(favorite, name);
                }
              : undefined
          }
          onRerun={
            queueModal.favoriteId
              ? () => {
                  const id = queueModal.favoriteId;
                  setReturnToFavorites(false);
                  setQueueModal(null);
                  if (id) void rerunFavorite(id);
                }
              : undefined
          }
          onHide={() => {
            if (queueModalSaving) return;
            const back = returnToFavorites;
            setReturnToFavorites(false);
            setQueueModal(null);
            setQueueModalError(null);
            if (back) setFavoritesOpen(true);
          }}
          onSubmit={(simulation, columns) => void onQueueModalSubmit(simulation, columns)}
        />
      )}
    </Row>
  );
};

export default SimulationTab;
