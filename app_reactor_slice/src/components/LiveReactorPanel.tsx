import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Form } from "react-bootstrap";
import { blackbodyCss } from "../blackbody";
import { formatPower } from "../configurations";
import { equilibriumDecayFraction, equilibriumDecayW } from "../../shared/decayHeat";
import { RIMAEL_SECTIONS, RimaelLive, SECTION_DEG, liveStepSeconds, type LiveStartClock, type RimaelPoint } from "../../shared/rimaelModel";
import { MAX_DISK_RPS, buildRimael, type RimaelGeometry } from "../../shared/rimaelParams";
import { SCRAM_MODEL_S, scramCommandW } from "../../server/scramCommand";
import { diskElectricKw } from "../data/tpvEmpiricalLimits";
import ChartHover, { interpolateSeries, type ChartTip } from "./ChartHover";
import { InfoTip } from "./SimulationFieldLabel";

const POWER_KEY = "rimael-live-power-kw";
const SCALE_KEY = "rimael-live-scale";
const START_KEY = "rimael-live-start";
const SCALES = [1, 10, 60] as const;
/** Cold metal, the same temperature as the TPV cell. */
const AMBIENT_K = 298.15;
type StartCondition = "cold" | "nominal" | "hot-scram" | "hot-scram-stopped";

function isStartCondition(value: string): value is StartCondition {
  return value === "cold" || value === "nominal" || value === "hot-scram" || value === "hot-scram-stopped";
}

function storedStart(): StartCondition {
  try {
    const value = window.localStorage.getItem(START_KEY);
    if (value != null && isStartCondition(value)) return value;
  } catch {
    /* storage may be unavailable */
  }
  return "nominal";
}

function formatCommandKw(kw: number): string {
  return kw >= 1000 ? String(Number(kw.toPrecision(8))) : kw.toFixed(1);
}

/** Slider stops: off, then the quarter, half, three-quarter, and geometry lines. */
const POWER_LINE_FRACTIONS = [0, 0.25, 0.5, 0.75, 1];

function snapToPowerLine(valueKw: number, fissionSetKw: number): number {
  if (!(fissionSetKw > 0) || !Number.isFinite(valueKw)) return Math.max(0, valueKw);
  let best = 0;
  let bestDist = Infinity;
  for (const fraction of POWER_LINE_FRACTIONS) {
    const stop = fraction * fissionSetKw;
    const dist = Math.abs(valueKw - stop);
    if (dist <= bestDist) {
      best = stop;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Move the fission command toward the target.
 * The rate is 5% of the geometry command per minute of model time, so a change
 * of half the geometry power takes ten minutes at 1×.
 */
function rampCommandKw(appliedKw: number, targetKw: number, ratedKw: number, modelDtS: number): number {
  const basis = ratedKw > 0 ? ratedKw : Math.max(appliedKw, targetKw, 1);
  const step = 0.05 * basis * (Math.max(0, modelDtS) / 60);
  if (appliedKw < targetKw) return Math.min(targetKw, appliedKw + step);
  if (appliedKw > targetKw) return Math.max(targetKw, appliedKw - step);
  return targetKw;
}

/** Whole-reactor electricity, always in megawatts. Above 10 MW the decimal is rounded away. */
function formatElectricMw(kw: number): string {
  if (!Number.isFinite(kw)) return "—";
  const mw = kw / 1000;
  if (mw > 10) return `${Math.round(mw)} MW`;
  return `${Number(mw.toPrecision(4))} MW`;
}

export type LiveSample = {
  timeS: number;
  powerW: number;
  rps: number;
  fuelC: number;
  shellC: number;
  shieldC: number;
  shield1C: number;
  shield2C: number;
  /** Temperature of the section whose window starts at 0° [°C]. */
  section0C: number;
  /** Section temperatures [°C]. Index 0 starts at 0°. Null if that sample did not record it. */
  sectionTempsC?: (number | null)[];
};

const N_SECTIONS = RIMAEL_SECTIONS;
const UNKNOWN_SECTION = "#292524";

function emptySections(): (number | null)[] {
  return Array.from({ length: N_SECTIONS }, () => null);
}

function diskAverageC(sample: LiveSample): number | null {
  const known = sectionsOf(sample).filter((value): value is number => value != null && Number.isFinite(value));
  if (known.length === 0) return null;
  return known.reduce((sum, value) => sum + value, 0) / known.length;
}

function sectionsOf(sample: LiveSample): (number | null)[] {
  const recorded = sample.sectionTempsC;
  if (!recorded || recorded.length < N_SECTIONS) {
    const only = emptySections();
    only[0] = Number.isFinite(sample.section0C) ? sample.section0C : null;
    return only;
  }
  return recorded.slice(0, N_SECTIONS);
}

function mod360(deg: number): number {
  const wrapped = deg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** Unwrapped angle, degrees, from the recorded speed. A step backwards starts over. */
function sampleFromPoint(point: RimaelPoint): LiveSample {
  const celsius = (kelvin: number) => kelvin - 273.15;
  const sectionTempsC = point.sectionK.map(celsius);
  return {
    timeS: point.timeS,
    powerW: point.powerW,
    rps: point.rps,
    fuelC: celsius(point.fuelK),
    shellC: celsius(point.shellK),
    shieldC: celsius(point.shieldK),
    shield1C: celsius(point.shield1K),
    shield2C: celsius(point.shield2K),
    section0C: sectionTempsC[0],
    sectionTempsC,
  };
}

function polar(radius: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [radius * Math.cos(rad), -radius * Math.sin(rad)];
}

function diskTempText(tempC: number | null | undefined): string {
  if (tempC == null || !Number.isFinite(tempC)) return "";
  return `${Math.round(tempC)}°`;
}

function sectionsAverageC(sections: (number | null)[]): number | null {
  const known = sections.filter((value): value is number => value != null && Number.isFinite(value));
  if (known.length === 0) return null;
  return known.reduce((sum, value) => sum + value, 0) / known.length;
}

/** Spin the sectors and paint each with the blackbody color of its temperature. */
function applyDiskPaint(
  svg: SVGSVGElement | null,
  angleDeg: number,
  sections: (number | null)[],
  moving: boolean,
): void {
  if (!svg) return;
  const transform = `rotate(${(-angleDeg).toFixed(2)})`;
  svg.querySelectorAll("[data-rotor]").forEach((node) => {
    node.setAttribute("transform", transform);
  });
  svg.querySelectorAll("[data-section]").forEach((node) => {
    const index = Number(node.getAttribute("data-section"));
    const tempC = sections[index];
    const fill = tempC == null || !Number.isFinite(tempC) ? UNKNOWN_SECTION : blackbodyCss(tempC + 273.15);
    if (node.getAttribute("fill") !== fill) node.setAttribute("fill", fill);
  });
  const fuelOnTop = Number(svg.dataset.fuelOnTop);
  const inner = Number(svg.dataset.innerFrac);
  if (!Number.isFinite(fuelOnTop) || !Number.isFinite(inner)) return;
  const radius = (inner + 1) / 2;
  svg.querySelectorAll<SVGTextElement>("[data-section-label]").forEach((node) => {
    const index = Number(node.getAttribute("data-section-label"));
    const mid = fuelOnTop + (index + 0.5) * SECTION_DEG + angleDeg;
    const [x, y] = polar(radius, mid);
    node.setAttribute("x", x.toFixed(3));
    node.setAttribute("y", y.toFixed(3));
    const text = moving ? "" : diskTempText(sections[index]);
    if (node.textContent !== text) node.textContent = text;
  });
  const average = svg.querySelector<SVGTextElement>("[data-disk-average]");
  if (average) {
    const text = moving || SECTION_DEG < 20 ? diskTempText(sectionsAverageC(sections)) : "";
    if (average.textContent !== text) average.textContent = text;
  }
  placeSectionTip(svg, sections);
}

/** The disk keeps turning under a still pointer, so the tip is placed from the last cursor point. */
function placeSectionTip(svg: SVGSVGElement, sections: (number | null)[]): void {
  const tip = svg.parentElement?.querySelector<HTMLElement>(".rimael-disk-tip");
  if (!tip) return;
  const x = Number(svg.dataset.pointerX);
  const y = Number(svg.dataset.pointerY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    tip.hidden = true;
    return;
  }
  const hit = document.elementFromPoint(x, y);
  const section = hit?.closest("[data-section]");
  if (!section || !svg.contains(section)) {
    tip.hidden = true;
    return;
  }
  const index = Number(section.getAttribute("data-section"));
  const tempC = sections[index];
  const temp = tempC == null || !Number.isFinite(tempC) ? "—" : `${tempC.toFixed(1)} °C`;
  tip.textContent = `Section ${index} · ${temp}`;
  tip.hidden = false;
  const pad = 14;
  tip.style.left = `${x + pad}px`;
  tip.style.top = `${y + pad}px`;
  const rect = tip.getBoundingClientRect();
  let left = x + pad;
  let top = y + pad;
  if (left + rect.width > window.innerWidth - 8) left = Math.max(8, x - rect.width - 8);
  if (top + rect.height > window.innerHeight - 8) top = Math.max(8, y - rect.height - 8);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

type Props = {
  geometryBody: Record<string, number>;
  /** One disk at the geometry operating point [W]. This is what the live model receives at full reactor power. */
  nominalPowerW: number;
  /** Whole-reactor thermal power from the geometry results [kW]. Null when the stack has no matched layers. */
  reactorPowerKw: number | null;
  /** Disks in the reactor: columns × slices. Electricity is scaled from the simulated disk to all of them. */
  reactorDisks: number;
  /** Whole-reactor electricity from the geometry results [kW]. Null when the stack has no matched layers. */
  reactorElectricKw: number | null;
  diskRps: string;
  innerRadiusM: number;
  outerRadiusM: number;
  fuelArcFrac: number;
  shield1ArcFrac: number;
  tpvArcFrac: number;
  shield2ArcFrac: number;
  batchRunning: boolean;
  /** Disk-speed control, placed with the other controls on the left. */
  speedControl?: React.ReactNode;
  /** Sets the disk speed slider, in revolutions per second. */
  onDiskRps?: (rps: number) => void;
};

function storedNumber(key: string): number | null {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function remember(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage may be unavailable */
  }
}

function DiskTempLabel({
  x,
  y,
  children,
  section,
  size,
}: {
  x: number;
  y: number;
  children?: string;
  section?: number;
  size: number;
}) {
  return (
    <text
      className="rimael-disk-label"
      data-section-label={section}
      x={x}
      y={y}
      textAnchor="middle"
      dominantBaseline="central"
      fontSize={size}
      fontWeight={700}
      fontFamily="ui-sans-serif, system-ui, sans-serif"
      fill="#1c1917"
      stroke="#ffffff"
      strokeWidth={0.018}
      strokeLinejoin="round"
      paintOrder="stroke"
    >
      {children ?? ""}
    </text>
  );
}

/** Annular sector. The two radii are straight; the rims are circular arcs. */
function arcPath(a0: number, a1: number, r0: number, r1: number): string {
  const point = (radius: number, deg: number) => {
    const rad = (deg * Math.PI) / 180;
    return [radius * Math.cos(rad), -radius * Math.sin(rad)] as const;
  };
  const fmt = (x: number, y: number) => `${x.toFixed(4)} ${y.toFixed(4)}`;
  const span = ((a1 - a0) % 360 + 360) % 360;
  const large = span > 180 ? 1 : 0;
  const [x1, y1] = point(r1, a0);
  const [x2, y2] = point(r1, a1);
  const [x3, y3] = point(r0, a1);
  const [x4, y4] = point(r0, a0);
  // Increasing angle runs counterclockwise on screen, which is SVG sweep 0.
  return `M ${fmt(x1, y1)} A ${r1.toFixed(4)} ${r1.toFixed(4)} 0 ${large} 0 ${fmt(x2, y2)} L ${fmt(x3, y3)} A ${r0.toFixed(4)} ${r0.toFixed(4)} 0 ${large} 1 ${fmt(x4, y4)} Z`;
}

const DiskView = React.memo(function DiskView({
  innerFrac,
  angleRef,
  svgRef,
  sectionsRef,
  fuelArcFrac,
  shield1ArcFrac,
  tpvArcFrac,
  shield2ArcFrac,
  fuelC,
  shield1C,
  shield2C,
  shellC,
  movingRef,
}: {
  innerFrac: number;
  /** Live rotation, degrees. The animation writes this; render must not snap it back to 0. */
  angleRef: React.MutableRefObject<number>;
  svgRef: React.MutableRefObject<SVGSVGElement | null>;
  /** Temperature of each disk section, °C. The animation paints the sectors from this. */
  sectionsRef: React.MutableRefObject<(number | null)[]>;
  fuelArcFrac: number;
  shield1ArcFrac: number;
  tpvArcFrac: number;
  shield2ArcFrac: number;
  fuelC: number | null;
  shield1C: number | null;
  shield2C: number | null;
  shellC: number | null;
  /** True while the drawn disk is turning. Section numbers are hidden and the center shows the average. */
  movingRef: React.MutableRefObject<boolean>;
}) {
  const width = 3.1;
  const fuelEnd = fuelArcFrac * 360;
  const shield1End = fuelEnd + shield1ArcFrac * 360;
  const tpvEnd = shield1End + tpvArcFrac * 360;
  const shield2End = tpvEnd + shield2ArcFrac * 360;
  // Model 0° is the start of the fuel arc, drawn to the right. Shift so that arc is centered at the top.
  const fuelOnTop = 90 - fuelEnd / 2;
  const stator = [
    { a0: fuelOnTop, a1: fuelOnTop + fuelEnd, fill: "rgba(217, 119, 6, 0.55)", name: "Fuel", tempC: fuelC },
    { a0: fuelOnTop + fuelEnd, a1: fuelOnTop + shield1End, fill: "rgba(100, 116, 139, 0.45)", name: "Shield 1", tempC: shield1C },
    { a0: fuelOnTop + shield1End, a1: fuelOnTop + tpvEnd, fill: "rgba(37, 99, 235, 0.4)", name: "TPV", tempC: shellC },
    { a0: fuelOnTop + tpvEnd, a1: fuelOnTop + shield2End, fill: "rgba(71, 85, 105, 0.4)", name: "Shield 2", tempC: shield2C },
  ];
  const sectionLabelR = (innerFrac + 1) / 2;
  useLayoutEffect(() => {
    applyDiskPaint(svgRef.current, angleRef.current, sectionsRef.current, movingRef.current);
  });

  const trackPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    event.currentTarget.dataset.pointerX = String(event.clientX);
    event.currentTarget.dataset.pointerY = String(event.clientY);
    placeSectionTip(event.currentTarget, sectionsRef.current);
  };
  const clearPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    delete event.currentTarget.dataset.pointerX;
    delete event.currentTarget.dataset.pointerY;
    const tip = event.currentTarget.parentElement?.querySelector<HTMLElement>(".rimael-disk-tip");
    if (tip) tip.hidden = true;
  };
  return (
    <div className="rimael-disk-frame">
    <svg
      ref={svgRef}
      className="rimael-live-disk"
      viewBox={`${-width / 2} -1.55 ${width} 3.15`}
      role="img"
      aria-label="Turning disk sectors, each the blackbody color of its temperature. Hover a sector for its temperature."
      data-fuel-on-top={fuelOnTop}
      data-inner-frac={innerFrac}
      onPointerMove={trackPointer}
      onPointerLeave={clearPointer}
    >
      {stator.map((arc) =>
        arc.a1 - arc.a0 > 0.5 ? (
          <path key={arc.name + arc.a0} d={arcPath(arc.a0, arc.a1, 1.08, 1.34)} fill={arc.fill} />
        ) : null,
      )}
      <g data-rotor="">
        {Array.from({ length: N_SECTIONS }, (_, index) => {
          const gap = Math.min(0.6, SECTION_DEG * 0.02);
          const a0 = fuelOnTop + index * SECTION_DEG + gap;
          const a1 = fuelOnTop + (index + 1) * SECTION_DEG - gap;
          return (
            <path
              key={index}
              data-section={index}
              d={arcPath(a0, a1, innerFrac, 1)}
              fill={UNKNOWN_SECTION}
            />
          );
        })}
      </g>
      <circle r={innerFrac * 0.72} fill="#f8fafc" stroke="#94a3b8" strokeWidth={0.02} />
      {stator.map((arc) => {
        const span = ((arc.a1 - arc.a0) % 360 + 360) % 360;
        if (span < 12) return null;
        const [x, y] = polar((1.08 + 1.34) / 2, arc.a0 + span / 2);
        return (
          <DiskTempLabel key={`label-${arc.name}-${arc.a0}`} x={x} y={y} size={0.1}>
            {diskTempText(arc.tempC)}
          </DiskTempLabel>
        );
      })}
      {SECTION_DEG >= 20 &&
        Array.from({ length: N_SECTIONS }, (_, index) => {
          const [x, y] = polar(sectionLabelR, fuelOnTop + (index + 0.5) * SECTION_DEG);
          return <DiskTempLabel key={`section-label-${index}`} x={x} y={y} section={index} size={0.078} />;
        })}
      <text
        className="rimael-disk-label"
        data-disk-average=""
        x={0}
        y={0}
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={Math.min(0.16, innerFrac * 0.34)}
        fontWeight={700}
        fontFamily="ui-sans-serif, system-ui, sans-serif"
        fill="#1c1917"
        stroke="#ffffff"
        strokeWidth={0.02}
        strokeLinejoin="round"
        paintOrder="stroke"
      />
    </svg>
    <div className="rimael-disk-tip" role="tooltip" hidden />
    </div>
  );
});

/** Tick text that stays unique when the span is only a few degrees or seconds. */
function formatAxisTicks(values: number[], maxDigits = 2): string[] {
  for (let digits = 0; digits <= maxDigits; digits += 1) {
    const labels = values.map((value) => value.toFixed(digits));
    if (new Set(labels).size === labels.length) return labels;
  }
  return values.map((value) => value.toFixed(maxDigits));
}

const CHART_POINTS = 240;
/** Points drawn when the axis stays at zero. The stored history can be longer. */
const ABSOLUTE_POINTS = 600;

function decimateSamples(samples: LiveSample[], maxPoints: number): LiveSample[] {
  if (samples.length <= maxPoints) return samples;
  const last = samples.length - 1;
  const out: LiveSample[] = [];
  const step = last / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i += 1) out.push(samples[Math.round(i * step)]);
  out.push(samples[last]);
  return out;
}
/** Axis stays in seconds until the viewed time reaches this. */
const AXIS_MINUTES_FROM_S = 4 * 60;

const ELECTRIC_COLOR = "#a16207";
/** Electric axis tick, in kW. 50 MW. */
const ELECTRIC_STEP_KW = 50_000;

/** Top of the electric axis: the next 50 MW step above the geometry electric power. */
function electricAxisTopKw(geometryElectricKw: number): number {
  const power = Number.isFinite(geometryElectricKw) && geometryElectricKw > 0 ? geometryElectricKw : 0;
  return (Math.floor(power / ELECTRIC_STEP_KW) + 1) * ELECTRIC_STEP_KW;
}

function LiveChart({
  samples,
  electricKw,
  geometryElectricKw,
  absolute,
}: {
  samples: LiveSample[];
  /** Whole-reactor electricity at a shell temperature [kW]. */
  electricKw: (shellC: number) => number;
  /** Whole-reactor electricity from the geometry results [kW]. */
  geometryElectricKw: number;
  /** The time axis stays at zero and the whole run is drawn. */
  absolute: boolean;
}) {
  const width = 640;
  const height = 308;
  const pad = { left: 72, right: 68, top: 32, bottom: 64 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const clipId = useId().replace(/:/g, "");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Right edge of the window, in model seconds. Null keeps the window on the latest sample. */
  const [endTime, setEndTime] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const drag = useRef<{ x: number; y: number; end: number; span: number; panning: boolean } | null>(null);
  const latest = samples.length ? samples[samples.length - 1].timeS : 0;
  const origin = samples.length ? samples[0].timeS : 0;
  const count = Math.min(CHART_POINTS, samples.length);
  const windowSpan = samples.length >= 2 ? Math.max(1e-6, latest - samples[samples.length - count].timeS) : 0;
  const span = absolute && samples.length >= 2 ? Math.max(1e-6, latest - origin) : windowSpan;
  const canScroll = !absolute && span > 0 && latest - origin > span + 1e-3;
  const following = endTime == null || !canScroll || endTime >= latest - span * 0.02;
  const viewEnd = absolute || following ? latest : Math.max(origin + span, Math.min(latest, endTime));
  const viewStart = absolute ? origin : samples.length >= 2 ? Math.max(origin, viewEnd - span) : origin;
  const viewRef = useRef({ end: viewEnd, span, latest, origin, canScroll });
  viewRef.current = { end: viewEnd, span, latest, origin, canScroll };
  const windowed = useMemo(() => {
    if (absolute) return decimateSamples(samples, ABSOLUTE_POINTS);
    if (samples.length < 2) return samples;
    let first = 0;
    while (first < samples.length - 1 && samples[first + 1].timeS < viewStart) first += 1;
    let last = first;
    while (last < samples.length && samples[last].timeS <= viewEnd) last += 1;
    return samples.slice(first, Math.min(samples.length, last + 1));
  }, [absolute, samples, viewStart, viewEnd]);
  const shiftWindow = (nextEnd: number) => {
    const view = viewRef.current;
    if (!view.canScroll) return;
    if (nextEnd >= view.latest - view.span * 0.02) {
      setEndTime(null);
      return;
    }
    setEndTime(Math.max(view.origin + view.span, Math.min(view.latest, nextEnd)));
  };
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      const view = viewRef.current;
      if (!view.canScroll) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      event.preventDefault();
      const plotPx = Math.max(1, node.getBoundingClientRect().width * (plotW / width));
      shiftWindow(view.end - (delta / plotPx) * view.span);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [plotW, samples.length]);
  useEffect(() => {
    if (endTime != null && latest + span < endTime) setEndTime(null);
  }, [endTime, latest, span]);
  const model = useMemo(() => {
    if (windowed.length < 2) return null;
    const t0 = viewStart;
    const t1 = viewEnd;
    const diskC = windowed.map((sample) => diskAverageC(sample));
    const temps = windowed.flatMap((sample, index) => {
      const values = [sample.fuelC, sample.shellC, sample.shield1C ?? sample.shieldC, sample.shield2C ?? sample.shieldC];
      const disk = diskC[index];
      if (disk != null) values.push(disk);
      return values;
    });
    let lo = Math.min(...temps);
    let hi = Math.max(...temps);
    if (hi - lo < 5) {
      lo -= 2.5;
      hi += 2.5;
    }
    const span = hi - lo;
    lo -= span * 0.06;
    hi += span * 0.06;
    const xOf = (time: number) => pad.left + ((time - t0) / Math.max(1e-6, t1 - t0)) * plotW;
    const yOf = (temp: number) => pad.top + ((hi - temp) / (hi - lo)) * plotH;
    const line = (y: (value: number) => number, pick: (sample: LiveSample, index: number) => number | null) => {
      let path = "";
      let started = false;
      windowed.forEach((sample, index) => {
        const value = pick(sample, index);
        if (value == null || !Number.isFinite(value)) {
          started = false;
          return;
        }
        path += `${path ? " " : ""}${started ? "L" : "M"} ${xOf(sample.timeS).toFixed(1)} ${y(value).toFixed(1)}`;
        started = true;
      });
      return path;
    };
    const electric = windowed.map((sample) => electricKw(sample.shellC));
    const electricHi = electricAxisTopKw(geometryElectricKw);
    const yElectric = (kw: number) => pad.top + ((electricHi - kw) / electricHi) * plotH;
    const series = [
      { name: "Fuel", color: "#c2410c", unit: "°C", values: windowed.map((sample) => sample.fuelC), path: line(yOf, (sample) => sample.fuelC) },
      { name: "Disk", color: "#0f766e", unit: "°C", values: diskC.map((value) => value ?? Number.NaN), path: line(yOf, (_sample, index) => diskC[index]) },
      { name: "Shield 1", color: "#64748b", unit: "°C", values: windowed.map((sample) => sample.shield1C ?? sample.shieldC), path: line(yOf, (sample) => sample.shield1C ?? sample.shieldC) },
      { name: "Shield 2", color: "#334155", unit: "°C", values: windowed.map((sample) => sample.shield2C ?? sample.shieldC), path: line(yOf, (sample) => sample.shield2C ?? sample.shieldC) },
      { name: "Shell", color: "#2563eb", unit: "°C", values: windowed.map((sample) => sample.shellC), path: line(yOf, (sample) => sample.shellC) },
      { name: "Electric", color: ELECTRIC_COLOR, unit: "kW", values: electric, path: line(yElectric, (_sample, index) => electric[index]) },
    ];
    return { t0, t1, lo, hi, electricHi, series, times: windowed.map((sample) => sample.timeS) };
  }, [windowed, viewStart, viewEnd, plotW, plotH, electricKw, geometryElectricKw]);
  if (!model) return null;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => model.lo + fraction * (model.hi - model.lo));
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => model.t0 + fraction * (model.t1 - model.t0));
  const electricTicks = Array.from(
    { length: Math.round(model.electricHi / ELECTRIC_STEP_KW) + 1 },
    (_, index) => index * ELECTRIC_STEP_KW,
  );
  const yLabels = formatAxisTicks(yTicks);
  const electricLabels = electricTicks.map((kw) => String(kw / 1000));
  const axisInSeconds = model.t1 < AXIS_MINUTES_FROM_S;
  const xLabels = formatAxisTicks(axisInSeconds ? xTicks : xTicks.map((seconds) => seconds / 60));
  const read = (x: number, y: number): ChartTip | null => {
    if (x < pad.left || x > pad.left + plotW || y < pad.top || y > pad.top + plotH) return null;
    const time = model.t0 + ((x - pad.left) / plotW) * Math.max(1e-6, model.t1 - model.t0);
    return {
      title: axisInSeconds ? `${time.toFixed(time < 10 ? 1 : 0)} s` : `${(time / 60).toFixed(2)} min`,
      rows: model.series.map((item) => {
        const value = interpolateSeries(model.times, item.values, time);
        const text = value == null ? "—" : item.name === "Electric" ? formatElectricMw(value) : `${value.toFixed(2)} °C`;
        return { color: item.color, label: item.name, value: text };
      }),
      guideX: x,
      guideTop: pad.top,
      guideBottom: pad.top + plotH,
    };
  };
  return (
    <div
      ref={scrollRef}
      className="rimael-chart-scroll"
      onPointerDown={(event) => {
        if (!canScroll || event.button !== 0) return;
        drag.current = { x: event.clientX, y: event.clientY, end: viewEnd, span, panning: false };
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current) return;
        const dx = event.clientX - current.x;
        const dy = event.clientY - current.y;
        if (!current.panning) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (Math.abs(dy) > Math.abs(dx)) {
            drag.current = null;
            return;
          }
          current.panning = true;
          setPanning(true);
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        const plotPx = Math.max(1, event.currentTarget.getBoundingClientRect().width * (plotW / width));
        shiftWindow(current.end - (dx / plotPx) * current.span);
      }}
      onPointerUp={() => {
        drag.current = null;
        setPanning(false);
      }}
      onPointerCancel={() => {
        drag.current = null;
        setPanning(false);
      }}
    >
    <ChartHover
      viewBox={`0 0 ${width} ${height}`}
      className={`rimael-fuel-chart${canScroll ? " is-pannable" : ""}${panning ? " is-panning" : ""}`}
      ariaLabel={
        absolute
          ? "Live fuel, average disk, both shield arcs, and shell temperature, and electricity from the shell temperature, from time zero."
          : "Live fuel, average disk, both shield arcs, and shell temperature, and electricity from the shell temperature, versus model time. Drag sideways to scroll back to the start."
      }
      read={read}
    >
      <defs>
        <clipPath id={clipId}>
          <rect x={pad.left} y={pad.top} width={plotW} height={plotH} />
        </clipPath>
      </defs>
      <rect x={pad.left} y={pad.top} width={plotW} height={plotH} fill="#fafbfc" stroke="#dee2e6" />
      {model.series.filter((item) => item.unit === "°C").map((item, index) => (
        <text key={item.name} x={pad.left + index * 78} y={18} fill={item.color} fontSize={13}>
          {item.name}
        </text>
      ))}
      <text x={pad.left + plotW} y={18} textAnchor="end" fill={ELECTRIC_COLOR} fontSize={14}>
        Electric
      </text>
      {yTicks.map((value, index) => {
        const y = pad.top + (1 - (value - model.lo) / (model.hi - model.lo)) * plotH;
        return (
          <g key={`y-${value}`}>
            <line x1={pad.left} x2={pad.left + plotW} y1={y} y2={y} stroke="#e9ecef" />
            <text x={pad.left - 8} y={y} textAnchor="end" dominantBaseline="central" fill="#6c757d" fontSize={14}>
              {yLabels[index]}
            </text>
          </g>
        );
      })}
      {electricTicks.map((value, index) => {
        const y = pad.top + (1 - value / model.electricHi) * plotH;
        return (
          <text key={`e-${value}`} x={pad.left + plotW + 8} y={y} textAnchor="start" dominantBaseline="central" fill={ELECTRIC_COLOR} fontSize={14}>
            {electricLabels[index]}
          </text>
        );
      })}
      {xTicks.map((value, index) => {
        const x = pad.left + ((value - model.t0) / Math.max(1e-6, model.t1 - model.t0)) * plotW;
        return (
          <g key={`x-${value}`}>
            <line x1={x} x2={x} y1={pad.top} y2={pad.top + plotH} stroke="#e9ecef" />
            <text
              x={x}
              y={pad.top + plotH + 32}
              textAnchor={index === 0 ? "start" : index === xTicks.length - 1 ? "end" : "middle"}
              fill="#6c757d"
              fontSize={14}
            >
              {xLabels[index]}
            </text>
          </g>
        );
      })}
      <g clipPath={`url(#${clipId})`}>
        {model.series.map((item) =>
          item.path ? (
            <path
              key={item.name}
              d={item.path}
              fill="none"
              stroke={item.color}
              strokeWidth={2}
              strokeDasharray={item.name === "Electric" ? "6 3" : undefined}
            />
          ) : null,
        )}
      </g>
      <text x={width / 2} y={height - 8} textAnchor="middle" fill="#495057" fontSize={13}>
        {axisInSeconds ? "model time (s)" : "model time (min)"}
      </text>
      <text x={width - 14} y={pad.top + plotH / 2} textAnchor="middle" fill={ELECTRIC_COLOR} fontSize={13} transform={`rotate(90 ${width - 14} ${pad.top + plotH / 2})`}>
        electric (MW)
      </text>
      <text x={14} y={pad.top + plotH / 2} textAnchor="middle" fill="#495057" fontSize={13} transform={`rotate(-90 14 ${pad.top + plotH / 2})`}>
        temperature (°C)
      </text>
    </ChartHover>
    </div>
  );
}

const LiveReactorPanel: React.FC<Props> = ({
  geometryBody,
  nominalPowerW,
  reactorPowerKw,
  reactorDisks,
  reactorElectricKw,
  diskRps,
  innerRadiusM,
  outerRadiusM,
  fuelArcFrac,
  shield1ArcFrac,
  tpvArcFrac,
  shield2ArcFrac,
  batchRunning,
  speedControl,
  onDiskRps,
}) => {
  const diskPowerW = nominalPowerW > 0 ? nominalPowerW : 0;
  const geometryKw = reactorPowerKw != null && reactorPowerKw > 0 ? reactorPowerKw : diskPowerW / 1000;
  const geometryKwRef = useRef(geometryKw);
  geometryKwRef.current = geometryKw;
  const diskPowerWRef = useRef(diskPowerW);
  diskPowerWRef.current = diskPowerW;
  const modelPowerW = (reactorKw: number) => {
    if (!(geometryKw > 0) || !(diskPowerW > 0)) return Math.max(0, reactorKw) * 1000;
    return Math.max(0, reactorKw) * (diskPowerW / geometryKw);
  };
  const reactorKwFromModel = (modelW: number) => {
    const geo = geometryKwRef.current;
    const diskW = diskPowerWRef.current;
    if (!(geo > 0) || !(diskW > 0)) return modelW / 1000;
    return (modelW / diskW) * geo;
  };
  const [powerText, setPowerText] = useState(() => {
    const stored = storedNumber(POWER_KEY);
    const initial = stored != null && stored >= 0 ? stored : geometryKw;
    return initial >= 1000 ? String(Number(initial.toPrecision(8))) : initial.toFixed(1);
  });
  const [appliedKw, setAppliedKw] = useState(() => {
    const stored = storedNumber(POWER_KEY);
    const initial = stored != null && stored >= 0 ? stored : geometryKw;
    return Number.isFinite(initial) ? initial : 0;
  });
  /** Fission command the reactor is actually using, in the same units as the slider. */
  const appliedKwRef = useRef(appliedKw);
  const appliedUiAtRef = useRef(0);
  const [scale, setScale] = useState(() => {
    const stored = storedNumber(SCALE_KEY);
    return stored === 10 || stored === 60 ? stored : 1;
  });
  const [live, setLive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sample, setSample] = useState<LiveSample | null>(null);
  const [samples, setSamples] = useState<LiveSample[]>([]);
  const bodyRef = useRef(geometryBody);
  bodyRef.current = geometryBody;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const angleRef = useRef(0);
  /** Disk speed is above zero, so section numbers give way to the center average. */
  const movingRef = useRef(false);
  /** Unwrapped disk angle, degrees from the start of the run. */
  const travelRef = useRef(0);
  const sectionsRef = useRef<(number | null)[]>(emptySections());
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const liveRef = useRef(live);
  liveRef.current = live;
  const [startCondition, setStartCondition] = useState<StartCondition>(storedStart);
  const onDiskRpsRef = useRef(onDiskRps);
  onDiskRpsRef.current = onDiskRps;
  /** Disk speed to put back when leaving the stopped-disk scenario. */
  const diskSpeedBeforeStopRef = useRef<number | null>(null);
  const parkedDiskRef = useRef(false);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  pausedRef.current = paused;
  const rpsNow = Math.min(MAX_DISK_RPS, Math.max(0, Number(diskRps)));
  const rpsRef = useRef(0);
  rpsRef.current = Number.isFinite(rpsNow) ? rpsNow : 0;
  const [scramming, setScramming] = useState(false);
  const scramRef = useRef(false);
  scramRef.current = scramming;
  const simRef = useRef<RimaelLive | null>(null);
  /** Model time that the chart calls zero. Later samples are stored relative to it. */
  const chartOriginRef = useRef(0);
  /** Bumps when the chart history is discarded, so a frame already in flight cannot write it back. */
  const chartGenerationRef = useRef(0);
  const [chartGeneration, setChartGeneration] = useState(0);
  const [absoluteChart, setAbsoluteChart] = useState(false);
  const commandWRef = useRef(0);
  const targetKwRef = useRef(0);
  /** Geometry fission command. The 5% ramp is this much per minute. */
  const ratedKwRef = useRef(0);
  const scramClockRef = useRef<{ startW: number; elapsedS: number } | null>(null);
  const kwFromModelRef = useRef(reactorKwFromModel);
  kwFromModelRef.current = reactorKwFromModel;
  const modelPowerRef = useRef(modelPowerW);
  modelPowerRef.current = modelPowerW;

  const resetDisk = () => {
    angleRef.current = 0;
    travelRef.current = 0;
    sectionsRef.current = emptySections();
    applyDiskPaint(svgRef.current, 0, sectionsRef.current, false);
  };

  useEffect(() => {
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const wall = Math.max(0, (now - last) / 1000);
      last = now;
      const stepWall = Math.min(0.25, wall);
      const sim = simRef.current;
      if (liveRef.current && sim && !pausedRef.current) {
        const modelDt = stepWall * scaleRef.current;
        const publishApplied = (value: number) => {
          const previous = appliedKwRef.current;
          appliedKwRef.current = value;
          const arrived = Math.abs(value - targetKwRef.current) <= 1e-4 && Math.abs(previous - targetKwRef.current) > 1e-4;
          if (!arrived && now - appliedUiAtRef.current < 100) return;
          appliedUiAtRef.current = now;
          setAppliedKw(value);
        };
        if (scramRef.current && scramClockRef.current) {
          const clock = scramClockRef.current;
          clock.elapsedS += modelDt;
          const cmd = scramCommandW(clock.startW, clock.elapsedS);
          commandWRef.current = cmd;
          publishApplied(Math.max(0, kwFromModelRef.current(cmd)));
          if (clock.elapsedS >= SCRAM_MODEL_S) {
            scramRef.current = false;
            scramClockRef.current = null;
            setScramming(false);
          }
        } else {
          const next = rampCommandKw(appliedKwRef.current, targetKwRef.current, ratedKwRef.current, modelDt);
          commandWRef.current = modelPowerRef.current(next);
          publishApplied(next);
        }
        const taken = sim.advance(stepWall * scaleRef.current, () => commandWRef.current, () => rpsRef.current);
        if (taken.length) {
          const generation = chartGenerationRef.current;
          const origin = chartOriginRef.current;
          const converted = taken.map((point) => {
            const item = sampleFromPoint(point);
            return { ...item, timeS: point.timeS - origin };
          });
          const latest = converted[converted.length - 1];
          sectionsRef.current = sectionsOf(latest);
          setSample(latest);
          setSamples((prev) => {
            if (generation !== chartGenerationRef.current) return prev;
            const next = prev.slice();
            for (const item of converted) {
              const lastSample = next[next.length - 1];
              if (lastSample && item.timeS <= lastSample.timeS + 1e-9) next[next.length - 1] = item;
              else next.push(item);
            }
            if (next.length <= 24000) return next;
            const recent = next.slice(-6000);
            const older = next.slice(0, next.length - 6000).filter((_, index) => index % 2 === 0);
            return [...older, ...recent];
          });
        }
      }
      const turning = liveRef.current && !pausedRef.current && rpsRef.current > 0;
      movingRef.current = turning;
      // The model angle keeps turning from wherever the disk already is, so a
      // speed change does not rewind it. While the disk is paused, stopped, or
      // turning at 1×, draw that angle. A faster time scale holds the picture
      // still until one of those happens.
      if (sim && (pausedRef.current || !(rpsRef.current > 0) || scaleRef.current === 1)) {
        const spun = sim.sim.thetaDeg();
        travelRef.current = spun;
        angleRef.current = mod360(spun);
      }
      applyDiskPaint(svgRef.current, angleRef.current, sectionsRef.current, turning);
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (live) return;
    const target = Number(powerText);
    if (!Number.isFinite(target) || target < 0) return;
    appliedKwRef.current = target;
    setAppliedKw(target);
  }, [live, powerText]);

  const electricKw = (shellC: number) =>
    diskElectricKw(shellC, geometryBody.tpv_area_m2, geometryBody.tpv_cell_index, geometryBody.shell_emissivity) *
    (reactorDisks > 0 ? reactorDisks : 1);
  const powerKw = Number(powerText);
  targetKwRef.current = Number.isFinite(powerKw) ? Math.max(0, powerKw) : 0;
  const decayFraction = equilibriumDecayFraction();
  /** Fission command at which the reactor thermal power equals the geometry result. */
  const fissionSetKw = geometryKw > 0 ? geometryKw / (1 + decayFraction) : 0;
  ratedKwRef.current = fissionSetKw;
  const sliderMax = fissionSetKw > 0 ? fissionSetKw * 2 : Math.max(10, Number.isFinite(powerKw) ? powerKw : 10);
  const geometryMark = fissionSetKw > 0 ? fissionSetKw / sliderMax : null;

  useEffect(() => {
    if (!(fissionSetKw > 0)) return;
    const power = Number(powerText);
    if (!Number.isFinite(power) || power < 0) return;
    const snapped = snapToPowerLine(power, fissionSetKw);
    if (Math.abs(snapped - power) <= Math.max(0.05, fissionSetKw * 1e-6)) return;
    const text = formatCommandKw(snapped);
    setPowerText(text);
    remember(POWER_KEY, text);
  }, [fissionSetKw, powerText]);

  const innerFrac =
    outerRadiusM > 0 ? Math.min(0.85, Math.max(0.12, innerRadiusM / outerRadiusM)) : 0.25;

  const chooseStart = (value: StartCondition) => {
    if (value === "hot-scram-stopped") {
      const current = Number(diskRps);
      if (current > 0) diskSpeedBeforeStopRef.current = current;
      onDiskRpsRef.current?.(0);
    } else if (startCondition === "hot-scram-stopped") {
      const saved = diskSpeedBeforeStopRef.current;
      diskSpeedBeforeStopRef.current = null;
      if (saved != null && saved > 0 && !(Number(diskRps) > 0)) onDiskRpsRef.current?.(saved);
    }
    setStartCondition(value);
    remember(START_KEY, value);
  };

  useEffect(() => {
    if (startCondition !== "hot-scram-stopped" || parkedDiskRef.current) return;
    parkedDiskRef.current = true;
    const current = Number(diskRps);
    if (current > 0) diskSpeedBeforeStopRef.current = current;
    onDiskRpsRef.current?.(0);
  }, [startCondition, diskRps]);

  const onStart = async () => {
    const stoppedDisk = startCondition === "hot-scram-stopped";
    const rps = stoppedDisk ? 0 : Math.min(MAX_DISK_RPS, Math.max(0, Number(diskRps)));
    if (stoppedDisk) onDiskRpsRef.current?.(0);
    if (!Number.isFinite(powerKw) || powerKw < 0) {
      setError("Reactor power must be zero or positive.");
      return;
    }
    if (!Number.isFinite(rps)) {
      setError("Disk speed must be between 0 and 0.25 revolutions per second.");
      return;
    }
    setStarting(true);
    setPaused(false);
    setError(null);
    chartOriginRef.current = 0;
    chartGenerationRef.current += 1;
    setChartGeneration(chartGenerationRef.current);
    setSamples([]);
    setSample(null);
    resetDisk();
    try {
      let commandKw = Math.max(0, powerKw);
      if (startCondition === "cold" || startCondition === "hot-scram" || stoppedDisk) commandKw = 0;
      else if (startCondition === "nominal" && fissionSetKw > 0) commandKw = fissionSetKw;
      const commandText = formatCommandKw(commandKw);
      setPowerText(commandText);
      remember(POWER_KEY, commandText);
      appliedKwRef.current = commandKw;
      setAppliedKw(commandKw);
      const commandW = modelPowerW(commandKw);
      const built = buildRimael(bodyRef.current as RimaelGeometry, rps);
      let params = built.params;
      let startClock: LiveStartClock | undefined;
      if (startCondition === "cold") {
        params = { ...params, fuelK: AMBIENT_K, shieldK: AMBIENT_K, shellK: AMBIENT_K, diskK: AMBIENT_K };
        startClock = { useP0Fallback: false };
      } else if ((startCondition === "hot-scram" || stoppedDisk) && fissionSetKw > 0) {
        startClock = { pRef: modelPowerW(fissionSetKw), tOff: 0 };
      }
      const session = new RimaelLive(params, commandW, rps, liveStepSeconds(scaleRef.current), startClock);
      simRef.current = session;
      commandWRef.current = commandW;
      scramClockRef.current = null;
      const first = sampleFromPoint(session.point());
      sectionsRef.current = sectionsOf(first);
      setSample(first);
      setSamples([first]);
      setLive(true);
    } catch (err: unknown) {
      simRef.current = null;
      setError(err instanceof Error ? err.message : String(err));
      setLive(false);
    } finally {
      setStarting(false);
    }
  };

  const resetPowerToGeometry = () => {
    if (!(geometryKw > 0)) return;
    const text = fissionSetKw >= 1000 ? String(Number(fissionSetKw.toPrecision(8))) : fissionSetKw.toFixed(1);
    if (scramRef.current) {
      scramRef.current = false;
      scramClockRef.current = null;
      setScramming(false);
    }
    setPowerText(text);
    remember(POWER_KEY, text);
  };
  const fissionW = modelPowerW(Number.isFinite(powerKw) ? Math.max(0, powerKw) : 0);
  const designFissionW = diskPowerW / (1 + decayFraction);
  const estimatedW = fissionW + (fissionW > 0 ? equilibriumDecayW(fissionW) : equilibriumDecayW(designFissionW));
  const realKw = reactorKwFromModel(live && sample ? sample.powerW : estimatedW);

  const onStop = () => {
    liveRef.current = false;
    scramRef.current = false;
    scramClockRef.current = null;
    simRef.current = null;
    setScramming(false);
    setPaused(false);
    setLive(false);
  };

  const onScram = () => {
    const startW = commandWRef.current;
    if (!liveRef.current || !(startW > 0) || scramRef.current) return;
    setPowerText("0");
    remember(POWER_KEY, "0");
    targetKwRef.current = 0;
    scramClockRef.current = { startW, elapsedS: 0 };
    scramRef.current = true;
    setScramming(true);
  };

  const rpsBeforeRef = useRef(rpsNow);
  useEffect(() => {
    const previous = rpsBeforeRef.current;
    rpsBeforeRef.current = rpsNow;
    if (!(previous > 0) || rpsNow > 0) return;
    if (!liveRef.current || scramRef.current) return;
    const startW = commandWRef.current;
    if (!(startW > 0)) return;
    setPowerText("0");
    remember(POWER_KEY, "0");
    targetKwRef.current = 0;
    scramClockRef.current = { startW, elapsedS: 0 };
    scramRef.current = true;
    setScramming(true);
  }, [rpsNow]);

  const onReset = () => {
    liveRef.current = false;
    scramRef.current = false;
    scramClockRef.current = null;
    simRef.current = null;
    setScramming(false);
    setPaused(false);
    setStarting(false);
    setLive(false);
    setSample(null);
    chartOriginRef.current = 0;
    chartGenerationRef.current += 1;
    setChartGeneration(chartGenerationRef.current);
    setSamples([]);
    setError(null);
    resetDisk();
  };

  const onTogglePause = () => {
    if (!liveRef.current) return;
    setPaused((value) => !value);
  };

  const onResetChart = () => {
    const sim = simRef.current;
    const now = sim ? sim.point().timeS : 0;
    chartOriginRef.current = now;
    chartGenerationRef.current += 1;
    setChartGeneration(chartGenerationRef.current);
    if (!sim) {
      setSamples([]);
      return;
    }
    const present = sampleFromPoint(sim.point());
    present.timeS = 0;
    setSamples([present]);
  };

  return (
    <div>
      <div className="live-reactor-split">
        <div className="live-reactor-controls">
      <div className="d-flex flex-wrap align-items-center gap-2 mb-2 position-relative">
          <Form.Select
            size="sm"
            aria-label="Starting condition"
            value={startCondition}
            disabled={live || starting}
            style={{ width: "18.5rem", flex: "0 0 auto" }}
            onChange={(event) => {
              const value = event.target.value;
              if (!isStartCondition(value)) return;
              chooseStart(value);
            }}
          >
            <option value="nominal">Nominal power</option>
            <option value="cold">Cold start</option>
            <option value="hot-scram">Hot scram</option>
            <option value="hot-scram-stopped">Hot scram with stopped disk</option>
          </Form.Select>
          <Button size="sm" variant="primary" disabled={starting || batchRunning || live} onClick={() => void onStart()}>
            {starting ? "Starting…" : "Start live"}
          </Button>
          <Button size="sm" variant="outline-secondary" disabled={!live && !starting} onClick={() => void onStop()}>
            Stop
          </Button>
          <Button
            size="sm"
            variant="outline-secondary"
            disabled={!live && !starting && sample == null}
            onClick={() => void onReset()}
          >
            Reset
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={!live || scramming || !(appliedKw > 0)}
            onClick={onScram}
          >
            Scram
          </Button>
          <InfoTip
            panel
            align="end"
            label="How the live reactor works"
            text={
              <>
                The reactor integrates in this browser. The starting condition is applied when you press Start.
                Cold start is 25°C with no fission and no decay heat. Nominal power is the hot geometry state at
                the geometry power. Hot scram is that hot state with fission already at zero and decay heat from
                the nominal power. Hot scram with stopped disk is that same state with the disk speed at zero.
                Several times a second it reads the fission power and disk
                speed you set here and updates the fuel, both shield arcs, the shell, and {N_SECTIONS} section temperatures. The sectors turn at the disk speed while the time scale is 1×, and hold still
                when time is sped up. Each sector is the blackbody color of its own temperature. The ring outside
                the disk is the fixed fuel, shield, and TPV arcs. The slider sets the fission target, and the
                target stops only at zero or on a quarter, half, three-quarter, or full geometry mark. The command
                follows it at 5% of the geometry power per minute of model time, so half the geometry power takes ten
                minutes at 1×. Marks show one quarter,
                half (orange), three quarters, and the full geometry power in red. The track runs to twice that. Decay heat is always
                added, so the power shown is the real thermal power and it remains when the slider is at zero. Scram
                still lowers the fission command to zero over the next 3 seconds of model time, so a faster time scale
                finishes the scram sooner. Setting the disk speed to zero scrams the reactor. Pause freezes model time
                and the disk, and Resume continues from that moment. The amber curve is the electricity the whole reactor produces from the
                shell temperature, both faces of every disk. Window follows the latest samples. From zero keeps the
                time axis at zero and draws the whole run. Reset chart drops the plot and starts its time axis
                from the current moment. The reactor keeps running.
              </>
            }
          />
          <div className="d-flex align-items-center gap-2 ms-auto">
          <Button
            size="sm"
            variant={paused ? "primary" : "outline-secondary"}
            disabled={!live}
            onClick={onTogglePause}
          >
            {paused ? "Resume" : "Pause"}
          </Button>
          <div className="btn-group btn-group-sm" role="group" aria-label="Time scale">
            {SCALES.map((value) => (
              <Button
                key={value}
                size="sm"
                variant={scale === value ? "primary" : "outline-primary"}
                onClick={() => {
                  setScale(value);
                  remember(SCALE_KEY, String(value));
                }}
              >
                {value}×
              </Button>
            ))}
          </div>
          </div>
      </div>
      {speedControl}
      <div className="d-flex flex-wrap align-items-end gap-3 mb-2">
        <Form.Group controlId="live-power-range" className="flex-grow-1 mb-0" style={{ minWidth: "10rem" }}>
          <div className="d-flex align-items-center gap-2 mb-1">
            <Form.Label className="small mb-0">
              Reactor power {Number.isFinite(realKw) ? formatPower(realKw) : "—"}
            </Form.Label>
            <Button
              size="sm"
              variant="outline-secondary"
              className="py-0 px-2"
              disabled={
                !(geometryKw > 0) ||
                (Number.isFinite(powerKw) && Math.abs(powerKw - fissionSetKw) <= Math.max(0.05, geometryKw * 1e-4))
              }
              title={
                geometryKw > 0
                  ? `Set fission so the reactor thermal power is ${formatPower(geometryKw)}, from the geometry results`
                  : undefined
              }
              onClick={resetPowerToGeometry}
            >
              Geometry
            </Button>
          </div>
          <div className="live-power-slider">
            <Form.Range
              min={0}
              max={sliderMax}
              step={geometryKw >= 1000 ? "any" : geometryKw > 50 ? 1 : 0.1}
              value={Number.isFinite(powerKw) ? Math.min(sliderMax, Math.max(0, powerKw)) : 0}
              aria-label="Fission power"
              title={
                geometryKw > 0
                  ? `Target. It stops on the marks: off, quarter, half, three quarters, or ${formatPower(geometryKw)}. The command follows at 5% of that per minute.`
                  : "Target. The command follows at 5% per minute."
              }
              onChange={(event) => {
                if (scramRef.current) {
                  scramRef.current = false;
                  scramClockRef.current = null;
                  setScramming(false);
                }
                const snapped = snapToPowerLine(Number(event.target.value), fissionSetKw);
                const text = formatCommandKw(snapped);
                setPowerText(text);
                remember(POWER_KEY, text);
              }}
            />
            {live && sliderMax > 0 && Math.abs(appliedKw - (Number.isFinite(powerKw) ? powerKw : 0)) > Math.max(0.05, sliderMax * 0.001) && (
              <span
                className="live-power-cursor"
                style={{ left: `calc(${Math.min(1, Math.max(0, appliedKw / sliderMax))} * (100% - 12px) + 6px)` }}
                title={`Command ${formatPower(appliedKw)}, moving toward the target at 5% of geometry power per minute`}
              />
            )}
            {geometryMark != null &&
              [
                { fraction: 1 / 4, color: "#eab308", name: "One quarter of the geometry power" },
                { fraction: 1 / 2, color: "#fd7e14", name: "Half the geometry power" },
                { fraction: 3 / 4, color: "#c2410c", name: "Three quarters of the geometry power" },
                { fraction: 1, color: "#dc3545", name: "Geometry power" },
              ].map((mark) => (
                <span
                  key={mark.fraction}
                  className="live-power-mark"
                  style={{
                    left: `calc(${mark.fraction * geometryMark} * (100% - 12px) + 6px)`,
                    background: mark.color,
                  }}
                  title={`${mark.name}, ${formatPower(geometryKw * mark.fraction)}`}
                />
              ))}
          </div>
        </Form.Group>
      </div>
      {error && (
        <Alert variant="danger" className="py-2 px-3 small">
          {error}
        </Alert>
      )}
      <LiveChart
        key={chartGeneration}
        samples={samples}
        electricKw={electricKw}
        geometryElectricKw={reactorElectricKw != null && reactorElectricKw > 0 ? reactorElectricKw : 0}
        absolute={absoluteChart}
      />
      <div className="mt-2 d-flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={absoluteChart ? "primary" : "outline-secondary"}
          title={
            absoluteChart
              ? "The time axis stays at zero and the whole run is shown. Click for the recent window."
              : "The recent window follows the latest samples. Click to keep the time axis starting at zero."
          }
          onClick={() => setAbsoluteChart((value) => !value)}
        >
          {absoluteChart ? "From zero" : "Window"}
        </Button>
        <Button
          size="sm"
          variant="outline-secondary"
          disabled={samples.length === 0}
          title="Clear the plot and start its time axis from now. The reactor keeps running."
          onClick={onResetChart}
        >
          Reset chart
        </Button>
      </div>
        </div>
        <div className="live-reactor-visual">
      <div
        className="live-electric-readout"
        aria-live="polite"
        title="Whole-reactor electricity from the shell temperature"
      >
        {sample ? formatElectricMw(electricKw(sample.shellC)) : "— MW"}
      </div>
      <DiskView
        innerFrac={innerFrac}
        angleRef={angleRef}
        svgRef={svgRef}
        sectionsRef={sectionsRef}
        fuelArcFrac={fuelArcFrac}
        shield1ArcFrac={shield1ArcFrac}
        tpvArcFrac={tpvArcFrac}
        shield2ArcFrac={shield2ArcFrac}
        fuelC={sample?.fuelC ?? null}
        shield1C={sample?.shield1C ?? null}
        shield2C={sample?.shield2C ?? null}
        shellC={sample?.shellC ?? null}
        movingRef={movingRef}
      />
        </div>
      </div>
    </div>
  );
};

export default LiveReactorPanel;
