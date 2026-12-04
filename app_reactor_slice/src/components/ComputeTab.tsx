import { useTranslation } from "../i18n/LanguageProvider";
import React, { useEffect, useMemo, useState } from "react";
import { Form } from "react-bootstrap";
import ChartHover, { interpolateSeries, type ChartTip } from "./ChartHover";

type PowerComponent = {
  id: string;
  label: string;
  watts: number | null;
  available: boolean;
  detail: string | null;
};

type PowerSample = {
  t: number;
  watts: Record<string, number | null>;
  /** Mean busy share of the logical processors. Null until a second sample exists. */
  cpuPercent?: number | null;
};

type DailyComponent = {
  label: string;
  wh: number;
};

type DailyRecord = {
  date: string;
  components: Record<string, DailyComponent>;
};

type ProcessorUsage = {
  id: string;
  label: string;
  percent: number | null;
};

type MemoryUsage = {
  usedBytes: number;
  totalBytes: number;
  percent: number;
};

type PowerSnapshot = {
  intervalMs: number;
  components: PowerComponent[];
  samples: PowerSample[];
  days: DailyRecord[];
  processors?: ProcessorUsage[];
  memory?: MemoryUsage | null;
};

const WINDOWS = [
  { id: "5", label: "5 min", ms: 5 * 60 * 1000 },
  { id: "15", label: "15 min", ms: 15 * 60 * 1000 },
  { id: "60", label: "60 min", ms: 60 * 60 * 1000 },
] as const;

const COLORS = ["#c2410c", "#1d4ed8", "#0f766e", "#7c3aed"];
const CPU_COLOR = "#111827";
const OTHER_ID = "rest";

/** Other sits on the baseline, the graphics card above it, and the processor on top. */
function graphRank(id: string): number {
  if (id === OTHER_ID) return 0;
  if (id.startsWith("gpu")) return 1;
  return 2;
}

function graphOrder<T extends { id: string }>(items: T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => graphRank(a.item.id) - graphRank(b.item.id) || a.index - b.index)
    .map((entry) => entry.item);
}
const PRICE_KEY = "rimag.compute.electricityEurPerKwh";
type UnitMode = "power" | "cost";

function storedPrice(): string {
  try {
    const stored = window.localStorage.getItem(PRICE_KEY) ?? "";
    return /^\d*\.?\d*$/.test(stored) ? stored : "";
  } catch {
    return "";
  }
}

function rememberPrice(value: string): void {
  try {
    if (value === "") window.localStorage.removeItem(PRICE_KEY);
    else window.localStorage.setItem(PRICE_KEY, value);
  } catch {
    /* storage may be unavailable */
  }
}

function pricePerKwh(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Continuous draw, priced as energy over a day: W × 24 h / 1000 × €/kWh. */
function eurosPerDay(watts: number, eurPerKwh: number): number {
  return (watts * 24 * eurPerKwh) / 1000;
}

function eurosFromWh(wh: number, eurPerKwh: number): number {
  return (wh * eurPerKwh) / 1000;
}

function formatClock(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const scaled = value / pow;
  const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 5 ? 5 : 10;
  return step * pow;
}

function formatDay(iso: string, locale: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  if (!year || !month || !day) return iso;
  return new Date(year, month - 1, day).toLocaleDateString(locale, { month: "short", day: "numeric" });
}

const ComputeTab: React.FC = () => {
  const { t, formatNumber, locale, language } = useTranslation();
  function formatPercent(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return "—";
    return `${formatNumber(value)}${language === "fr" ? " %" : "%"}`;
  }

  function formatGigabytes(bytes: number): string {
    return `${formatNumber(bytes / 1024 ** 3)} ${t("compute.gigabytes")}`;
  }

  function formatWatts(watts: number | null): string {
    if (watts == null || !Number.isFinite(watts)) return "—";
    return `${formatNumber(watts)} W`;
  }

  function formatMoney(value: number, suffix: string): string {
    return `${formatNumber(value)} ${suffix}`;
  }

  function formatWh(wh: number): string {
    if (!Number.isFinite(wh)) return "—";
    return `${formatNumber(wh)} Wh`;
  }

  function formatEnergy(wh: number, money: boolean, eurPerKwh: number | null): string {
    if (money) {
      if (eurPerKwh == null) return "—";
      return formatMoney(eurosFromWh(wh, eurPerKwh), "€");
    }
    return formatWh(wh);
  }

  const [snapshot, setSnapshot] = useState<PowerSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [windowId, setWindowId] = useState<(typeof WINDOWS)[number]["id"]>("15");
  const [priceText, setPriceText] = useState(storedPrice);
  const [unitMode, setUnitMode] = useState<UnitMode>("power");
  const eurPerKwh = pricePerKwh(priceText);
  const showCost = unitMode === "cost" && eurPerKwh != null && eurPerKwh > 0;

  useEffect(() => {
    let stopped = false;
    const pull = async () => {
      try {
        const response = await fetch("/api/compute/power");
        if (!response.ok) throw new Error(t("compute.historyFailed", { status: response.status }));
        const body = (await response.json()) as PowerSnapshot;
        if (!stopped) {
          setSnapshot(body);
          setError(null);
        }
      } catch (err: unknown) {
        if (!stopped) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, []);

  const windowMs = WINDOWS.find((item) => item.id === windowId)?.ms ?? WINDOWS[1].ms;
  const displayLabel = (label: string) => {
    switch (label) {
      case "Processor": return t("compute.processor");
      case "Graphics card": return t("compute.graphicsCard");
      case "Other": return t("compute.other");
      default: return label;
    }
  };
  const components = snapshot?.components ?? [];
  const samples = useMemo(() => {
    const all = snapshot?.samples ?? [];
    if (all.length === 0) return [];
    const newest = all[all.length - 1].t;
    return all.filter((sample) => newest - sample.t <= windowMs);
  }, [snapshot, windowMs]);

  const powerScale = (watts: number) => (showCost && eurPerKwh != null ? eurosPerDay(watts, eurPerKwh) : watts);
  const energyScale = (wh: number) => (showCost && eurPerKwh != null ? eurosFromWh(wh, eurPerKwh) : wh);
  const chart = useMemo(
    () =>
      buildChart(components, samples, {
        toDisplay: powerScale,
        formatY: (value) => (showCost ? formatMoney(value, t("compute.eurosPerDay")) : `${formatNumber(value)} W`),
        formatPercent: (value) =>
          `${formatNumber(value, { fractionDigits: 0 })}${language === "fr" ? " %" : "%"}`,
        left: showCost ? 100 : 56,
      }),
    [components, samples, showCost, eurPerKwh, formatNumber, language, t],
  );
  const days = snapshot?.days ?? [];
  const bars = useMemo(
    () =>
      buildBars(components, days, {
        toDisplay: energyScale,
        formatY: (value) => (showCost ? formatMoney(value, "€") : formatWh(value)),
      }, locale),
    [components, days, showCost, eurPerKwh, formatNumber, locale],
  );
  const readPower = (x: number, y: number): ChartTip | null => {
    if (chart.empty || samples.length < 2) return null;
    const plotRight = chart.width - chart.right;
    const plotBottom = chart.height - chart.bottom;
    if (x < chart.left || x > plotRight || y < chart.top || y > plotBottom) return null;
    const span = Math.max(1, chart.t1 - chart.t0);
    const time = chart.t0 + ((x - chart.left) / (plotRight - chart.left)) * span;
    const times = samples.map((sample) => sample.t);
    const rows = graphOrder(components).map((component) => {
      const watts = interpolateSeries(
        times,
        samples.map((sample) => sample.watts[component.id]),
        time,
      );
      const colorIndex = components.findIndex((item) => item.id === component.id);
      return {
        color: COLORS[(colorIndex >= 0 ? colorIndex : 0) % COLORS.length],
        label: displayLabel(component.label),
        value: watts == null ? "—" : showCost && eurPerKwh != null ? formatMoney(eurosPerDay(watts, eurPerKwh), t("compute.eurosPerDay")) : `${formatNumber(watts)} W`,
        watts,
      };
    });
    const known = rows.filter((row) => row.watts != null);
    const total = known.reduce((sum, row) => sum + (row.watts ?? 0), 0);
    const totalText =
      known.length === 0 ? "—" : showCost && eurPerKwh != null ? formatMoney(eurosPerDay(total, eurPerKwh), t("compute.eurosPerDay")) : `${formatNumber(total)} W`;
    const cpu = interpolateSeries(
      times,
      samples.map((sample) => sample.cpuPercent),
      time,
    );
    return {
      title: formatClock(time),
      rows: [
        ...rows.map(({ color, label, value }) => ({ color, label, value })),
        { label: t("compute.total"), value: totalText },
        { color: CPU_COLOR, label: t("compute.processorUse"), value: formatPercent(cpu) },
      ],
      guideX: x,
      guideTop: chart.top,
      guideBottom: plotBottom,
    };
  };
  const readDaily = (x: number, y: number): ChartTip | null => {
    if (bars.empty || days.length === 0 || !(bars.slot > 0)) return null;
    const plotRight = bars.width - bars.right;
    const plotBottom = bars.top + bars.plotH;
    if (x < bars.left || x > plotRight || y < bars.top || y > plotBottom) return null;
    const index = Math.min(days.length - 1, Math.max(0, Math.floor((x - bars.left) / bars.slot)));
    const day = days[index];
    const series = componentSeries(components, days);
    const rows = series.map((item) => ({
      color: item.color,
      label: displayLabel(item.label),
      value: formatEnergy(day.components[item.id]?.wh ?? 0, showCost, eurPerKwh),
      wh: day.components[item.id]?.wh ?? 0,
    }));
    const total = rows.reduce((sum, row) => sum + row.wh, 0);
    return {
      title: formatDay(day.date, locale),
      rows: [...rows.map(({ color, label, value }) => ({ color, label, value })), { label: t("compute.total"), value: formatEnergy(total, showCost, eurPerKwh) }],
      guideX: x,
      guideTop: bars.top,
      guideBottom: plotBottom,
    };
  };

  const costBlocked = unitMode === "cost" && !showCost;
  const todayTotal = bars.totals.reduce((sum, item) => sum + item.wh, 0);
  const processors = snapshot?.processors ?? [];
  const memory = snapshot?.memory ?? null;

  return (
    <div>
      <div className="d-flex flex-wrap gap-2 mb-3">
        {processors.map((processor) => (
          <div key={processor.id} className="border rounded px-3 py-2 bg-white">
            <div className="small text-secondary">{processor.label}</div>
            <div className="fs-5 fw-semibold">{formatPercent(processor.percent)}</div>
          </div>
        ))}
        <div className="border rounded px-3 py-2 bg-white">
          <div className="small text-secondary">{t("compute.memory")}</div>
          <div className="fs-5 fw-semibold">{memory ? formatPercent(memory.percent) : "—"}</div>
          {memory && (
            <div className="small text-secondary">
              {formatGigabytes(memory.usedBytes)} / {formatGigabytes(memory.totalBytes)}
            </div>
          )}
        </div>
      </div>
      <div className="d-flex flex-wrap align-items-end justify-content-between gap-3 mb-3">
        <Form.Group controlId="electricity-price" className="mb-0">
          <Form.Label className="small text-secondary mb-1">{t("compute.price")}</Form.Label>
          <div className="d-flex align-items-center gap-2">
            <Form.Control
              size="sm"
              type="number"
              min={0}
              step={0.01}
              inputMode="decimal"
              value={priceText}
              placeholder="0.00"
              aria-label={t("compute.priceLabel")}
              style={{ width: "7.5rem" }}
              onChange={(event) => {
                const next = event.target.value;
                if (next !== "" && !/^\d*\.?\d*$/.test(next)) return;
                setPriceText(next);
                rememberPrice(next);
              }}
            />
            <span className="small text-secondary">€/kWh</span>
          </div>
        </Form.Group>
        <div className="btn-group btn-group-sm" role="group" aria-label={t("compute.chartUnits")}>
          <button
            type="button"
            className={`btn ${unitMode === "power" ? "btn-primary" : "btn-outline-primary"}`}
            onClick={() => setUnitMode("power")}
          >
            {t("compute.powerUnits")}
          </button>
          <button
            type="button"
            className={`btn ${unitMode === "cost" ? "btn-primary" : "btn-outline-primary"}`}
            onClick={() => setUnitMode("cost")}
          >
            {t("compute.priceUnits")}
          </button>
        </div>
      </div>
      <div className="d-flex flex-wrap align-items-end justify-content-between gap-2 mb-3">
        <div>
          <h2 className="h5 mb-1">{t("compute.power")}</h2>
          <p className="small text-secondary mb-0">
            {t("compute.powerDescription")}
          </p>
        </div>
        <div className="d-flex flex-wrap align-items-center gap-3">
          <span className="small text-secondary d-flex align-items-center gap-2">
            <svg width="22" height="10" aria-hidden="true">
              <line x1="1" y1="5" x2="21" y2="5" stroke={CPU_COLOR} strokeWidth="2" />
            </svg>
            {t("compute.processorUse")}
          </span>
          <div className="btn-group btn-group-sm" role="group" aria-label={t("compute.chartWindow")}>
          {WINDOWS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`btn ${windowId === item.id ? "btn-primary" : "btn-outline-primary"}`}
              onClick={() => setWindowId(item.id)}
            >
              {item.label}
            </button>
          ))}
          </div>
        </div>
      </div>
      {error && <p className="small text-danger">{error}</p>}
      <div className="d-flex flex-wrap gap-2 mb-3">
        {components.map((component, index) => (
          <div key={component.id} className="border rounded px-3 py-2 bg-white">
            <div className="small text-secondary d-flex align-items-center gap-2">
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2,
                  background: COLORS[index % COLORS.length],
                  display: "inline-block",
                }}
              />
              {displayLabel(component.label)}
            </div>
            <div className="fs-5 fw-semibold">
              {costBlocked
                ? "—"
                : showCost && eurPerKwh != null && component.watts != null
                  ? formatMoney(eurosPerDay(component.watts, eurPerKwh), t("compute.eurosPerDay"))
                  : formatWatts(component.watts)}
            </div>
            {component.detail && <div className="small text-secondary">{component.detail}</div>}
          </div>
        ))}
      </div>
      <div className="border rounded bg-white p-2">
        {costBlocked ? (
          <p className="small text-secondary mb-0 p-3">{t("compute.enterPrice")}</p>
        ) : chart.empty ? (
          <p className="small text-secondary mb-0 p-3">{t("compute.collecting")}</p>
        ) : (
          <ChartHover viewBox={`0 0 ${chart.width} ${chart.height}`} ariaLabel={t("compute.powerChart")} read={readPower}>
            {chart.grid.map((y) => (
              <g key={y}>
                <line x1={chart.left} x2={chart.width - chart.right} y1={y} y2={y} stroke="#e7e5e4" />
              </g>
            ))}
            {chart.yLabels.map((label) => (
              <text key={label.y} x={chart.left - 8} y={label.y + 4} textAnchor="end" fontSize="12" fill="#78716c">
                {label.text}
              </text>
            ))}
            {chart.rightLabels.map((label) => (
              <text key={`cpu-${label.y}`} x={chart.width - chart.right + 8} y={label.y + 4} textAnchor="start" fontSize="12" fill={CPU_COLOR}>
                {label.text}
              </text>
            ))}
            {chart.xLabels.map((label) => (
              <text key={label.x} x={label.x} y={chart.height - 8} textAnchor={label.anchor} fontSize="12" fill="#78716c">
                {label.text}
              </text>
            ))}
            {chart.areas.map((area) => (
              <path key={area.id} d={area.d} fill={area.color} />
            ))}
            {chart.cpu && (
              <>
                <path d={chart.cpu} fill="none" stroke="#ffffff" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round" />
                <path d={chart.cpu} fill="none" stroke={CPU_COLOR} strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" />
              </>
            )}
          </ChartHover>
        )}
      </div>
      <div className="mt-4">
        <h2 className="h5 mb-1">{t("compute.dailyEnergy")}</h2>
        <p className="small text-secondary">
          {t("compute.dailyDescription", { measure: showCost ? t("compute.dailyCost") : t("compute.dailyConsumption") })}
        </p>
        <div className="border rounded bg-white p-2">
          {costBlocked ? (
            <p className="small text-secondary mb-0 p-3">{t("compute.enterPrice")}</p>
          ) : bars.empty ? (
            <p className="small text-secondary mb-0 p-3">{t("compute.waitingForEnergy")}</p>
          ) : (
            <ChartHover viewBox={`0 0 ${bars.width} ${bars.height}`} ariaLabel={t("compute.dailyChart")} read={readDaily}>
              {bars.grid.map((y) => (
                <line key={y} x1={bars.left} x2={bars.width - bars.right} y1={y} y2={y} stroke="#e7e5e4" />
              ))}
              {bars.yLabels.map((label) => (
                <text key={`${label.y}-${label.text}`} x={bars.left - 8} y={label.y + 4} textAnchor="end" fontSize="12" fill="#78716c">
                  {label.text}
                </text>
              ))}
              {bars.rects.map((rect) => (
                <rect key={rect.key} x={rect.x} y={rect.y} width={rect.w} height={rect.h} fill={rect.color} />
              ))}
              {bars.xLabels.map((label) => (
                <text key={label.x} x={label.x} y={bars.height - 8} textAnchor="middle" fontSize="12" fill="#78716c">
                  {label.text}
                </text>
              ))}
            </ChartHover>
          )}
        </div>
        {bars.totals.length > 0 && (
          <p className="small text-secondary mt-2 mb-0">
            {t("compute.today", {
              total: formatEnergy(todayTotal, showCost, eurPerKwh),
              components: bars.totals.map((item) => `${displayLabel(item.label)} ${formatEnergy(item.wh, showCost, eurPerKwh)}`).join(", "),
            })}
          </p>
        )}
      </div>
    </div>
  );
};

type ChartModel = {
  empty: boolean;
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  grid: number[];
  yLabels: Array<{ y: number; text: string }>;
  rightLabels: Array<{ y: number; text: string }>;
  xLabels: Array<{ x: number; text: string; anchor: "start" | "middle" | "end" }>;
  areas: Array<{ id: string; d: string; color: string }>;
  cpu: string;
  t0: number;
  t1: number;
  yMax: number;
};

function buildChart(
  components: PowerComponent[],
  samples: PowerSample[],
  scale: {
    toDisplay: (watts: number) => number;
    formatY: (value: number) => string;
    formatPercent: (value: number) => string;
    left: number;
  },
): ChartModel {
  const width = 860;
  const height = 320;
  const left = scale.left;
  const right = 64;
  const top = 16;
  const bottom = 32;
  const empty: ChartModel = {
    empty: true,
    width,
    height,
    left,
    right,
    top,
    bottom,
    grid: [],
    yLabels: [],
    rightLabels: [],
    xLabels: [],
    areas: [],
    cpu: "",
    t0: 0,
    t1: 1,
    yMax: 1,
  };
  if (samples.length < 2) return empty;
  const ordered = graphOrder(components);
  const ids = ordered.map((component) => component.id);
  let peak = 0;
  for (const sample of samples) {
    let sum = 0;
    for (const id of ids) sum += reading(sample.watts[id]);
    sum = scale.toDisplay(sum);
    if (sum > peak) peak = sum;
  }
  if (peak <= 0) return empty;
  const yMax = niceMax(peak * 1.1);
  const t0 = samples[0].t;
  const t1 = samples[samples.length - 1].t;
  const span = Math.max(1, t1 - t0);
  const xOf = (t: number) => left + ((t - t0) / span) * (width - left - right);
  const yOf = (watts: number) => top + (1 - watts / yMax) * (height - top - bottom);
  const yOfPercent = (percent: number) => top + (1 - percent / 100) * (height - top - bottom);
  const ticks = 4;
  const grid: number[] = [];
  const yLabels: Array<{ y: number; text: string }> = [];
  for (let i = 0; i <= ticks; i += 1) {
    const watts = (yMax * i) / ticks;
    const y = yOf(watts);
    grid.push(y);
    yLabels.push({ y, text: scale.formatY(watts) });
  }
  const rightLabels = [0, 25, 50, 75, 100].map((percent) => ({
    y: yOfPercent(percent),
    text: scale.formatPercent(percent),
  }));
  const xLabels = [
    { x: xOf(t0), text: formatClock(t0), anchor: "start" as const },
    { x: xOf(t0 + span / 2), text: formatClock(t0 + span / 2), anchor: "middle" as const },
    { x: xOf(t1), text: formatClock(t1), anchor: "end" as const },
  ];
  const areas = ordered.map((component, index) => {
    const colorIndex = components.findIndex((item) => item.id === component.id);
    return {
      id: component.id,
      d: stackedBand(samples, ids, index, xOf, yOf, scale.toDisplay),
      color: COLORS[(colorIndex >= 0 ? colorIndex : index) % COLORS.length],
    };
  });
  return {
    empty: false,
    width,
    height,
    left,
    right,
    top,
    bottom,
    grid,
    yLabels,
    rightLabels,
    xLabels,
    areas,
    cpu: cpuLine(samples, xOf, yOfPercent),
    t0,
    t1,
    yMax,
  };
}

function cpuLine(
  samples: PowerSample[],
  xOf: (t: number) => number,
  yOfPercent: (percent: number) => number,
): string {
  let d = "";
  let open = false;
  for (const sample of samples) {
    const value = sample.cpuPercent;
    if (value == null || !Number.isFinite(value)) {
      open = false;
      continue;
    }
    const command = open ? "L" : "M";
    d += `${command}${xOf(sample.t).toFixed(1)},${yOfPercent(Math.min(100, Math.max(0, value))).toFixed(1)}`;
    open = true;
  }
  return d;
}

function reading(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

function stackedBand(
  samples: PowerSample[],
  ids: string[],
  index: number,
  xOf: (t: number) => number,
  yOf: (value: number) => number,
  toDisplay: (watts: number) => number,
): string {
  const segments: string[] = [];
  let top: Array<{ x: number; y: number }> = [];
  let bottom: Array<{ x: number; y: number }> = [];
  const flush = () => {
    if (top.length < 2) {
      top = [];
      bottom = [];
      return;
    }
    let d = `M${top[0].x.toFixed(1)},${top[0].y.toFixed(1)}`;
    for (let i = 1; i < top.length; i += 1) d += ` L${top[i].x.toFixed(1)},${top[i].y.toFixed(1)}`;
    for (let i = bottom.length - 1; i >= 0; i -= 1) d += ` L${bottom[i].x.toFixed(1)},${bottom[i].y.toFixed(1)}`;
    segments.push(`${d} Z`);
    top = [];
    bottom = [];
  };
  for (const sample of samples) {
    const values = ids.map((id) => reading(sample.watts[id]));
    if (values.every((value) => value === 0)) {
      flush();
      continue;
    }
    const below = values.slice(0, index).reduce((sum, value) => sum + value, 0);
    const x = xOf(sample.t);
    bottom.push({ x, y: yOf(toDisplay(below)) });
    top.push({ x, y: yOf(toDisplay(below + values[index])) });
  }
  flush();
  return segments.join(" ");
}

type BarModel = {
  empty: boolean;
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  grid: number[];
  yLabels: Array<{ y: number; text: string }>;
  xLabels: Array<{ x: number; text: string }>;
  rects: Array<{ key: string; x: number; y: number; w: number; h: number; color: string }>;
  totals: Array<{ label: string; wh: number }>;
  slot: number;
  plotH: number;
  yMax: number;
};

function buildBars(
  components: PowerComponent[],
  days: DailyRecord[],
  scale: { toDisplay: (wh: number) => number; formatY: (value: number) => string },
  locale: string,
): BarModel {
  const width = 860;
  const height = 280;
  const left = 88;
  const right = 16;
  const top = 16;
  const bottom = 36;
  const empty: BarModel = {
    empty: true,
    width,
    height,
    left,
    right,
    top,
    grid: [],
    yLabels: [],
    xLabels: [],
    rects: [],
    totals: [],
    slot: 0,
    plotH: 0,
    yMax: 1,
  };
  const series = componentSeries(components, days);
  let peak = 0;
  for (const day of days) {
    let sum = 0;
    for (const item of series) sum += day.components[item.id]?.wh ?? 0;
    sum = scale.toDisplay(sum);
    if (sum > peak) peak = sum;
  }
  if (days.length === 0 || peak <= 0) return empty;
  const yMax = niceMax(peak * 1.15);
  const plotH = height - top - bottom;
  const plotW = width - left - right;
  const slot = plotW / days.length;
  const barW = Math.min(56, Math.max(10, slot * 0.56));
  const yOf = (valueKwh: number) => top + (1 - valueKwh / yMax) * plotH;
  const ticks = 4;
  const grid: number[] = [];
  const yLabels: Array<{ y: number; text: string }> = [];
  for (let i = 0; i <= ticks; i += 1) {
    const value = (yMax * i) / ticks;
    const y = yOf(value);
    grid.push(y);
    yLabels.push({ y, text: scale.formatY(value) });
  }
  const rects: BarModel["rects"] = [];
  const xLabels: Array<{ x: number; text: string }> = [];
  const labelEvery = days.length > 16 ? Math.ceil(days.length / 12) : 1;
  days.forEach((day, dayIndex) => {
    const slotX = left + dayIndex * slot;
    const x = slotX + (slot - barW) / 2;
    if (dayIndex % labelEvery === 0 || dayIndex === days.length - 1) {
      xLabels.push({ x: slotX + slot / 2, text: formatDay(day.date, locale) });
    }
    let baseline = 0;
    for (const item of series) {
      const value = scale.toDisplay(day.components[item.id]?.wh ?? 0);
      if (value <= 0) continue;
      const y = yOf(baseline + value);
      const barH = Math.max(1, yOf(baseline) - y);
      rects.push({
        key: `${day.date}-${item.id}`,
        x,
        y,
        w: barW,
        h: barH,
        color: item.color,
      });
      baseline += value;
    }
  });
  const today = days[days.length - 1];
  const totals = series
    .map((item) => ({ label: item.label, wh: today.components[item.id]?.wh ?? 0 }))
    .filter((item) => item.wh > 0);
  return { empty: false, width, height, left, right, top, grid, yLabels, xLabels, rects, totals, slot, plotH, yMax };
}

function componentSeries(components: PowerComponent[], days: DailyRecord[]): Array<{ id: string; label: string; color: string }> {
  const ids = components.map((component) => component.id);
  for (const day of days) {
    for (const id of Object.keys(day.components)) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  const series = ids.map((id, index) => {
    const live = components.find((component) => component.id === id);
    let label = live?.label ?? id;
    for (let i = days.length - 1; i >= 0; i -= 1) {
      const stored = days[i].components[id]?.label;
      if (stored) {
        label = live?.label ?? stored;
        break;
      }
    }
    return { id, label, color: COLORS[index % COLORS.length] };
  });
  return graphOrder(series);
}

export default ComputeTab;
