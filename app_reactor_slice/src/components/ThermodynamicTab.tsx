import { formatNumber } from "../../shared/numberDisplay";
import React, { useEffect, useMemo, useState } from "react";
import { Alert, Button, Col, Form, Row, Tab, Tabs } from "react-bootstrap";
import ChartHover, { interpolateSeries, type ChartTip } from "./ChartHover";
import LiveReactorPanel from "./LiveReactorPanel";
import { InfoTip } from "./SimulationFieldLabel";
import type { NumericKey, Setup } from "../configurations";
import {
  GRAPHITE_CP_J_KG_K,
  GRAPHITE_DENSITY_KG_M3,
  GRAPHITE_K_W_M_K,
  RIMAEL_N_SECTIONS,
  TPV_CELL_TEMP_K,
  diskCircuitArcsFromAngles,
  diskRotationalKineticEnergy,
  diskSectionThermal,
  graphiteLumpedThermal,
  shieldGraphiteThermal,
} from "../../shared/diskThermal";
import {
  AIRBRIDGE_CELLS,
  airbridgeCurves,
  cellCoverageFraction,
  interpolateTpvValue,
  type AirbridgeOperatingPoint,
  type TpvPoint,
} from "../data/tpvEmpiricalLimits";
import { MAX_DISK_RPS, buildRimael, resolveStopSeconds, simulateRimaelTrace } from "../../shared/rimaelParams";

/** Disk speed the live slider can set, in revolutions per second. */
function clampDiskRps(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(MAX_DISK_RPS, value);
}

type FuelTrace = {
  timeS: number[];
  fuelTempK: number[];
  fuelTempC: number[];
  diskTempC?: number[];
  shellTempC?: number[];
  section0TempC?: number[];
  /** Section temperatures. Index 0 is the window that starts at 0°. */
  sectionTempsC?: number[][];
  stopTimeS: number;
  fuelTempStartC: number;
  fuelArcFrac?: number;
  tpvArcFrac?: number;
  fuelHeatingPowerW?: number;
  reusedBinary: boolean;
  message: string;
};

type Props = {
  setup: Setup;
  /** Solid Disk layer thickness from Layer designer (cm, excludes Void). */
  diskThicknessCm: number;
  /** Helium gap on the fuel side of the disk (leading Void sheets, cm). */
  fuelGapCm: number;
  /** Helium gap between the disk and the vacuum shell (trailing Void sheets, cm). */
  tpvGapCm: number;
  /** One-disk annulus face area from Geometry (m²). */
  diskAreaM2: number;
  /** Annulus radii of that disk (m). */
  diskInnerRadiusM: number;
  diskOuterRadiusM: number;
  /** Solid fuel-stack thickness from Layer designer (cm, excludes Void). */
  fuelThicknessCm: number;
  /** Fuel-sector face area from Geometry (m²). */
  fuelAreaM2: number;
  /** Fuel / TPV zone angles from Geometry (rad). */
  fuelAngleRad: number;
  tpvAngleRad: number;
  /** TPV (opposite) face area of one disk from Geometry (m²). */
  tpvAreaM2: number;
  /** Disk-facing reflector ring, both sectors, one face (m²). */
  reflectorAreaM2: number;
  /** Disk-facing shield-moderator ring, both sectors, one face (m²). */
  moderatorAreaM2: number;
  /** Disk-facing shield-absorber ring, both sectors, one face (m²). */
  absorberAreaM2: number;
  /** Layer-designer thickness of each shield group (cm). */
  reflectorThicknessCm: number;
  moderatorThicknessCm: number;
  absorberThicknessCm: number;
  /** Shell temperature, power, efficiency, and reflectance at the fixed fuel temperature. */
  operatingPoint: AirbridgeOperatingPoint;
  /** Whole-reactor thermal power from the geometry results [kW]. Null when layers do not match. */
  reactorPowerKw: number | null;
  /** Whole-reactor electricity from the geometry results [kW]. Null when layers do not match. */
  reactorElectricKw: number | null;
  /** Disks in the reactor: columns × slices. */
  reactorDisks: number;
  renderSlider: (key: NumericKey, label: string, format: (value: number) => string) => React.ReactNode;
  /** Apply a numeric setup field (the air-bridge cell choice). */
  onNumericChange?: (key: NumericKey, value: number) => void;
};

function polylinePath(points: TpvPoint[], xOf: (t: number) => number, yOf: (v: number) => number): string {
  return points.map((p, i) => `${i === 0 ? "M" : "L"} ${xOf(p.tempC).toFixed(1)} ${yOf(p.value).toFixed(1)}`).join(" ");
}

function TpvModelChart({
  title,
  yLabel,
  points,
  color,
  emitterTempC,
  yMin,
  yMax,
  logY,
  valueFormat,
}: {
  title: string;
  yLabel: string;
  points: TpvPoint[];
  color: string;
  /** Vacuum-shell temperature the cells see (°C). */
  emitterTempC: number;
  yMin: number;
  yMax: number;
  logY?: boolean;
  valueFormat: (v: number) => string;
}) {
  const width = 520;
  const height = 240;
  const pad = { left: 52, right: 16, top: 28, bottom: 36 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const tMin = 600;
  const tMax = 1600;
  const xOf = (t: number) => pad.left + ((t - tMin) / (tMax - tMin)) * plotW;
  const yOf = (v: number) => {
    if (logY) {
      const lo = Math.log10(yMin);
      const hi = Math.log10(yMax);
      const clamped = Math.max(yMin, Math.min(yMax, v));
      return pad.top + (1 - (Math.log10(clamped) - lo) / (hi - lo)) * plotH;
    }
    return pad.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  };

  const modelAtEmitter = interpolateTpvValue(points, emitterTempC);
  const opInRange = emitterTempC >= tMin && emitterTempC <= tMax;
  const yTicks = logY
    ? [0.001, 0.01, 0.1, 1, 10].filter((v) => v >= yMin && v <= yMax)
    : Array.from({ length: 6 }, (_, i) => yMin + (i / 5) * (yMax - yMin));
  const read = (x: number, y: number): ChartTip | null => {
    if (x < pad.left || x > pad.left + plotW || y < pad.top || y > pad.top + plotH) return null;
    const temp = tMin + ((x - pad.left) / plotW) * (tMax - tMin);
    const value = interpolateTpvValue(points, temp);
    return {
      title: `${formatNumber(temp)} °C`,
      rows: [{ color, label: yLabel, value: value == null ? "—" : logY ? value.toPrecision(4) : value.toFixed(2) }],
      guideX: x,
      guideTop: pad.top,
      guideBottom: pad.top + plotH,
    };
  };

  return (
    <ChartHover viewBox={`0 0 ${width} ${height}`} className="tpv-eff-chart" ariaLabel={title} read={read}>
      <text x={pad.left} y={16} className="rimael-chart-axis">
        {title}
      </text>
      <rect x={pad.left} y={pad.top} width={plotW} height={plotH} fill="#fff" stroke="#dee2e6" />
      {yTicks.map((v) => {
        const y = yOf(v);
        return (
          <g key={`y-${v}`}>
            <line x1={pad.left} x2={pad.left + plotW} y1={y} y2={y} stroke="#e9ecef" />
            <text x={pad.left - 8} y={y + 4} textAnchor="end" className="rimael-chart-label">
              {logY ? String(v) : valueFormat(v)}
            </text>
          </g>
        );
      })}
      {[600, 800, 1000, 1200, 1400, 1600].map((t) => {
        const x = xOf(t);
        return (
          <g key={`t-${t}`}>
            <line x1={x} x2={x} y1={pad.top} y2={pad.top + plotH} stroke="#e9ecef" />
            <text x={x} y={height - 10} textAnchor="middle" className="rimael-chart-label">
              {t}
            </text>
          </g>
        );
      })}
      <path
        d={polylinePath(points, xOf, yOf)}
        fill="none"
        stroke={color}
        strokeWidth={2.25}
      />
      {opInRange && (
        <g>
          <line
            x1={xOf(emitterTempC)}
            x2={xOf(emitterTempC)}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="#64748b"
            strokeDasharray="3 3"
          />
          {modelAtEmitter != null && (
            <circle
              cx={xOf(emitterTempC)}
              cy={yOf(Math.max(yMin, Math.min(yMax, modelAtEmitter)))}
              r={5}
              fill={color}
              stroke="#fff"
              strokeWidth={1.5}
            />
          )}
        </g>
      )}
      <text
        x={14}
        y={height / 2}
        textAnchor="middle"
        className="rimael-chart-axis"
        transform={`rotate(-90 14 ${height / 2})`}
      >
        {yLabel}
      </text>
    </ChartHover>
  );
}

const fixed =
  (_digits: number, suffix = "") =>
  (value: number): string =>
    `${formatNumber(value)}${suffix}`;

function seriesPath(
  xs: number[],
  ys: number[],
  xMax: number,
  yMin: number,
  yMax: number,
  plotW: number,
  plotH: number,
  originX: number,
  originY: number,
): string {
  const points = xs.map((t, i) => {
    const yValue = ys[i];
    if (!Number.isFinite(yValue)) return null;
    const x = originX + (t / xMax) * plotW;
    const y = originY + (1 - (yValue - yMin) / (yMax - yMin)) * plotH;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const drawn = points.filter((point): point is string => point != null);
  return drawn.length ? `M ${drawn.join(" L ")}` : "";
}

function formatKineticEnergy(joules: number): string {
  if (!(joules >= 0) || !Number.isFinite(joules)) return "—";
  if (joules >= 1e6) return `${(joules / 1e6).toFixed(2)} MJ`;
  if (joules >= 1000) return `${(joules / 1000).toFixed(2)} kJ`;
  return `${formatNumber(joules)} J`;
}

function sectionSeries(trace: FuelTrace, sectionIndex: number): number[] {
  const fromAll = trace.sectionTempsC?.[sectionIndex];
  if (fromAll && fromAll.length > 0) return fromAll;
  if (sectionIndex === 0) return trace.section0TempC ?? [];
  return [];
}

/** Mean of the section temperatures. The model records this as disk.T_mean. */
function diskAverageSeries(trace: FuelTrace): number[] {
  if (trace.diskTempC && trace.diskTempC.length === trace.timeS.length) return trace.diskTempC;
  const sections = trace.sectionTempsC;
  if (!sections?.length) return [];
  const averages: number[] = [];
  for (let i = 0; i < trace.timeS.length; i += 1) {
    let sum = 0;
    let count = 0;
    for (const series of sections) {
      const value = series[i];
      if (Number.isFinite(value)) {
        sum += value;
        count += 1;
      }
    }
    if (count === 0) return [];
    averages.push(sum / count);
  }
  return averages;
}

function FuelTempChart({ trace, sectionIndex }: { trace: FuelTrace; sectionIndex: number }) {
  const width = 640;
  const height = 300;
  const pad = { left: 52, right: 16, top: 28, bottom: 36 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const { paths, yMin, yMax, xMax } = useMemo(() => {
    const series = [
      { name: "Fuel", color: "#c2410c", values: trace.fuelTempC },
      { name: "Disk", color: "#0f766e", values: diskAverageSeries(trace) },
      { name: `Section ${sectionIndex}`, color: "#7c3aed", values: sectionSeries(trace, sectionIndex) },
      { name: "Shell", color: "#1d4ed8", values: trace.shellTempC ?? [] },
    ].filter((item) => item.values.length === trace.timeS.length && item.values.length > 0);
    const xs = trace.timeS;
    const ys = series.flatMap((item) => item.values);
    const xMaxLocal = Math.max(...xs, 1);
    let yMinLocal = Math.min(...ys);
    let yMaxLocal = Math.max(...ys);
    if (!(yMaxLocal > yMinLocal)) {
      yMinLocal -= 1;
      yMaxLocal += 1;
    }
    const padY = 0.05 * (yMaxLocal - yMinLocal);
    yMinLocal -= padY;
    yMaxLocal += padY;
    return {
      series,
      paths: series.map((item) => ({
        ...item,
        path: seriesPath(xs, item.values, xMaxLocal, yMinLocal, yMaxLocal, plotW, plotH, pad.left, pad.top),
      })),
      yMin: yMinLocal,
      yMax: yMaxLocal,
      xMax: xMaxLocal,
    };
  }, [trace, sectionIndex, plotW, plotH, pad.left, pad.top]);

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => yMin + f * (yMax - yMin));
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * xMax);
  const axisInSeconds = xMax < 4 * 60;
  const read = (x: number, y: number): ChartTip | null => {
    if (x < pad.left || x > pad.left + plotW || y < pad.top || y > pad.top + plotH) return null;
    const time = ((x - pad.left) / plotW) * xMax;
    return {
      title: axisInSeconds ? `${formatNumber(time)} s` : `${formatNumber(time / 60)} min`,
      rows: paths.map((item) => {
        const value = interpolateSeries(trace.timeS, item.values, time);
        return { color: item.color, label: item.name, value: value == null ? "—" : `${formatNumber(value)} °C` };
      }),
      guideX: x,
      guideTop: pad.top,
      guideBottom: pad.top + plotH,
    };
  };

  return (
    <ChartHover viewBox={`0 0 ${width} ${height}`} className="rimael-fuel-chart" ariaLabel="Fuel, average disk, selected section, and shell temperature vs time" read={read}>
      <rect x={pad.left} y={pad.top} width={plotW} height={plotH} fill="#fafbfc" stroke="#dee2e6" />
      {paths.map((item, index) => (
        <g key={item.name}>
          <line
            x1={pad.left + index * 120}
            x2={pad.left + index * 120 + 16}
            y1={14}
            y2={14}
            stroke={item.color}
            strokeWidth={2}
          />
          <text x={pad.left + index * 120 + 20} y={18} className="rimael-chart-label">
            {item.name}
          </text>
        </g>
      ))}
      {yTicks.map((value) => {
        const y = pad.top + (1 - (value - yMin) / (yMax - yMin)) * plotH;
        return (
          <g key={`y-${value}`}>
            <line x1={pad.left} x2={pad.left + plotW} y1={y} y2={y} stroke="#e9ecef" />
            <text x={pad.left - 8} y={y + 4} textAnchor="end" className="rimael-chart-label">
              {formatNumber(value)}
            </text>
          </g>
        );
      })}
      {xTicks.map((value) => {
        const x = pad.left + (value / xMax) * plotW;
        return (
          <g key={`x-${value}`}>
            <line x1={x} x2={x} y1={pad.top} y2={pad.top + plotH} stroke="#e9ecef" />
            <text x={x} y={height - 12} textAnchor="middle" className="rimael-chart-label">
              {axisInSeconds ? formatNumber(value) : formatNumber(value / 60)}
            </text>
          </g>
        );
      })}
      {paths.map((item) => (
        <path key={item.name} d={item.path} fill="none" stroke={item.color} strokeWidth={2} />
      ))}
      <text x={width / 2} y={height - 2} textAnchor="middle" className="rimael-chart-axis">
        {axisInSeconds ? "time (s)" : "time (min)"}
      </text>
      <text
        x={14}
        y={height / 2}
        textAnchor="middle"
        className="rimael-chart-axis"
        transform={`rotate(-90 14 ${height / 2})`}
      >
        temperature (°C)
      </text>
    </ChartHover>
  );
}

const ThermodynamicTab: React.FC<Props> = ({
  setup,
  diskThicknessCm,
  fuelGapCm,
  tpvGapCm,
  diskAreaM2,
  diskInnerRadiusM,
  diskOuterRadiusM,
  fuelThicknessCm,
  fuelAreaM2,
  fuelAngleRad,
  tpvAngleRad,
  tpvAreaM2,
  reflectorAreaM2,
  moderatorAreaM2,
  absorberAreaM2,
  reflectorThicknessCm,
  moderatorThicknessCm,
  absorberThicknessCm,
  operatingPoint,
  reactorPowerKw,
  reactorElectricKw,
  reactorDisks,
  onNumericChange,
}) => {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trace, setTrace] = useState<FuelTrace | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [runTimeMin, setRunTimeMin] = useState(() =>
    String(Number.isFinite(setup.rimael_run_min) ? setup.rimael_run_min : 11.67),
  );
  const [diskRps, setDiskRps] = useState(() =>
    clampDiskRps(Number.isFinite(setup.rimael_disk_rps) ? setup.rimael_disk_rps : 0.2).toFixed(2),
  );
  const sectionIndex = Math.round(Number.isFinite(setup.rimael_section) ? setup.rimael_section : 0);
  const diskSpin = useMemo(() => {
    const revPerS = Number(diskRps);
    if (!Number.isFinite(revPerS) || revPerS < 0) return null;
    return diskRotationalKineticEnergy({
      innerRadiusM: diskInnerRadiusM,
      outerRadiusM: diskOuterRadiusM,
      thicknessCm: diskThicknessCm,
      revPerS,
    });
  }, [diskRps, diskInnerRadiusM, diskOuterRadiusM, diskThicknessCm]);
  useEffect(() => {
    if (!Number.isFinite(setup.rimael_run_min)) return;
    setRunTimeMin((prev) => (Number(prev) === setup.rimael_run_min ? prev : String(setup.rimael_run_min)));
  }, [setup.rimael_run_min]);
  useEffect(() => {
    if (!Number.isFinite(setup.rimael_disk_rps)) return;
    const clamped = clampDiskRps(setup.rimael_disk_rps);
    setDiskRps((prev) => (Number(prev) === clamped ? prev : clamped.toFixed(2)));
  }, [setup.rimael_disk_rps]);
  const cellIndex = setup.tpv_airbridge_cell;
  const fuelHeatingPowerW = operatingPoint.heatW;

  const diskThermal = useMemo(
    () => diskSectionThermal(diskAreaM2, diskThicknessCm, RIMAEL_N_SECTIONS),
    [diskAreaM2, diskThicknessCm],
  );
  const fuelThermal = useMemo(
    () => graphiteLumpedThermal(fuelAreaM2, fuelThicknessCm),
    [fuelAreaM2, fuelThicknessCm],
  );
  const shieldThermal = useMemo(
    () =>
      shieldGraphiteThermal([
        { areaM2: reflectorAreaM2, thicknessCm: reflectorThicknessCm },
        { areaM2: moderatorAreaM2, thicknessCm: moderatorThicknessCm },
        { areaM2: absorberAreaM2, thicknessCm: absorberThicknessCm },
      ]),
    [
      reflectorAreaM2,
      moderatorAreaM2,
      absorberAreaM2,
      reflectorThicknessCm,
      moderatorThicknessCm,
      absorberThicknessCm,
    ],
  );
  const circuitArcs = useMemo(
    () => diskCircuitArcsFromAngles(fuelAngleRad, tpvAngleRad),
    [fuelAngleRad, tpvAngleRad],
  );
  const onRunRim = async () => {
    setRunning(true);
    setError(null);
    try {
      if (!(fuelHeatingPowerW > 0)) {
        setError("TPV area is zero — cannot set the fuel heating power.");
        return;
      }
      const runMinutes = Number(runTimeMin);
      const rps = clampDiskRps(Number(diskRps));
      if (!(runMinutes > 0)) {
        setError("Run time must be a positive number of minutes.");
        return;
      }
      const stopS = resolveStopSeconds(runMinutes);
      const built = buildRimael(
        {
          fuel_temp_c: setup.fuel_temp_c,
          fuel_emissivity: setup.fuel_emissivity,
          disk_emissivity: setup.disk_emissivity,
          disk_thickness_cm: diskThicknessCm,
          disk_area_m2: diskAreaM2,
          fuel_thickness_cm: fuelThicknessCm,
          fuel_area_m2: fuelAreaM2,
          fuel_arc_frac: circuitArcs.fuelArcFrac,
          tpv_arc_frac: circuitArcs.tpvArcFrac,
          shield1_arc_frac: circuitArcs.shield1ArcFrac,
          shield2_arc_frac: circuitArcs.shield2ArcFrac,
          shell_emissivity: setup.shell_emissivity,
          fuel_gap_cm: fuelGapCm,
          tpv_gap_cm: tpvGapCm,
          tpv_area_m2: tpvAreaM2,
          tpv_cell_index: cellIndex,
          reflector_area_m2: reflectorAreaM2,
          moderator_area_m2: moderatorAreaM2,
          absorber_area_m2: absorberAreaM2,
          reflector_thickness_cm: reflectorThicknessCm,
          moderator_thickness_cm: moderatorThicknessCm,
          absorber_thickness_cm: absorberThicknessCm,
          disk_rps: rps,
        },
        rps,
      );
      setProgress(0);
      const data = await simulateRimaelTrace(built, stopS, setProgress);
      setTrace(data);
      setProgress(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  const diskSpeedFields = (id: string) => (
    <>
      <Form.Group controlId={id} className="flex-grow-1" style={{ minWidth: "12rem", maxWidth: "22rem" }}>
        <Form.Label className="small mb-1">Disk speed {clampDiskRps(Number(diskRps)).toFixed(2)} rev/s</Form.Label>
        <Form.Range
          min={0}
          max={MAX_DISK_RPS}
          step={0.01}
          value={clampDiskRps(Number(diskRps))}
          onChange={(event) => {
            const rps = clampDiskRps(Number(event.target.value));
            setDiskRps(rps.toFixed(2));
            onNumericChange?.("rimael_disk_rps", rps);
          }}
        />
      </Form.Group>
      <div className="small text-secondary pb-1">
        One disk, <strong>{diskSpin ? formatNumber(diskSpin.massKg) : "—"} kg</strong>
        {" · kinetic energy "}
        <strong>{diskSpin ? formatKineticEnergy(diskSpin.energyJ) : "—"}</strong>
      </div>
    </>
  );

  return (
    <Row className="g-4">
      <Col>
        <div className="border rounded p-3 bg-white h-100">
          <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2 position-relative">
            <h2 className="h6 mb-0 d-inline-flex align-items-center gap-2">
              Disk thermal circuit
              <InfoTip
                panel
                label="Disk thermal circuit"
                text={
                  <>
                    <div>
                      Fuel temperature is the OpenMC fuel temperature and the initial <code>FuelPlate.T</code> of Run
                      Sim ({Math.round(setup.fuel_temp_c + 273.15)} K). Each of the {RIMAEL_N_SECTIONS} disk sections meets the
                      fuel, the shield, and the shell only while its window overlaps that arc. Across the helium gap,{" "}
                      <code>Q = σ Gr (T_hot⁴ − T_cold⁴) + k_He A ΔT / d</code>. From the shell to the cells the gap is
                      vacuum, so that step is radiation only, and the absorbed fraction of the blackbody is{" "}
                      <code>A ε / (ε + A (1 − ε))</code>.
                    </div>
                    <div className="mt-2">
                      Graphite ρ={(GRAPHITE_DENSITY_KG_M3 / 1000).toFixed(2)} g/cm³, cₚ={GRAPHITE_CP_J_KG_K} J/(kg·K),
                      k={GRAPHITE_K_W_M_K} W/(m·K). Void gaps excluded from thicknesses.
                      <br />
                      Fuel plate: area <strong>{formatNumber(fuelAreaM2)} m²</strong>, stack{" "}
                      <strong>{formatNumber(fuelThicknessCm)} cm</strong> →{" "}
                      <code>FuelPlate.C = ρ·A·t·cₚ = {formatNumber(fuelThermal.heatCapacity)} J/K</code> (m=
                      {formatNumber(fuelThermal.massKg)} kg).
                      <br />
                      Disk: area <strong>{formatNumber(diskAreaM2)} m²</strong>, solid{" "}
                      <strong>{formatNumber(diskThicknessCm)} cm</strong>, {RIMAEL_N_SECTIONS} sectors →{" "}
                      <code>
                        C_sec = ρ·A·t·cₚ / {RIMAEL_N_SECTIONS} = {formatNumber(diskThermal.heatCapacitySection)} J/K
                      </code>
                      {" · "}
                      <code>G = {formatNumber(diskThermal.throughThicknessG)} W/K</code>.
                      <br />
                      Shield: disk-facing reflector <strong>{formatNumber(reflectorAreaM2)} m²</strong> ×{" "}
                      <strong>{formatNumber(reflectorThicknessCm)} cm</strong>, moderator{" "}
                      <strong>{formatNumber(moderatorAreaM2)} m²</strong> ×{" "}
                      <strong>{formatNumber(moderatorThicknessCm)} cm</strong>, absorber{" "}
                      <strong>{formatNumber(absorberAreaM2)} m²</strong> ×{" "}
                      <strong>{formatNumber(absorberThicknessCm)} cm</strong>, all at graphite ρ·cₚ →{" "}
                      <code>Shield.C = ρ·Σ(A·t)·cₚ = {formatNumber(shieldThermal.heatCapacity)} J/K</code> (m=
                      {formatNumber(shieldThermal.massKg)} kg). The disk radiates to that area with the disk emissivity,
                      and conducts across the same helium gaps as the fuel and the shell. Exchange is on only while
                      a whole section lies on a shield arc, in both directions, and the flux is raised during that
                      full view so a revolution moves the same heat as partial overlap would have.
                      <br />
                      Circuit arcs from Geometry: fuel{" "}
                      <strong>{(100 * circuitArcs.fuelArcFrac).toFixed(1)}%</strong>, TPV{" "}
                      <strong>{(100 * circuitArcs.tpvArcFrac).toFixed(1)}%</strong>, each shield{" "}
                      <strong>{(100 * circuitArcs.shield1ArcFrac).toFixed(1)}%</strong> → Modelica{" "}
                      <code>fuel_arc_frac</code> / <code>tpv_arc_frac</code> / <code>shield*_arc_frac</code>.
                      <br />
                      Fuel heating (one disk × one slice):{" "}
                      <code>
                        P0 = 2·ρ·10·A_tpv / η = {(fuelHeatingPowerW / 1000).toFixed(1)} kWth
                      </code>{" "}
                      (A_tpv={formatNumber(tpvAreaM2)} m²).
                    </div>
                  </>
                }
              />
            </h2>
          </div>
          <Tabs
            defaultActiveKey="live"
            className="thermo-subtabs mb-3"
            mountOnEnter
            unmountOnExit={false}
          >
            <Tab eventKey="live" title="Live reactor">
              <LiveReactorPanel
            speedControl={diskSpeedFields("live-disk-rps")}
            geometryBody={{
              fuel_temp_c: setup.fuel_temp_c,
              fuel_emissivity: setup.fuel_emissivity,
              disk_emissivity: setup.disk_emissivity,
              disk_thickness_cm: diskThicknessCm,
              disk_area_m2: diskAreaM2,
              fuel_thickness_cm: fuelThicknessCm,
              fuel_area_m2: fuelAreaM2,
              fuel_arc_frac: circuitArcs.fuelArcFrac,
              tpv_arc_frac: circuitArcs.tpvArcFrac,
              shield1_arc_frac: circuitArcs.shield1ArcFrac,
              shield2_arc_frac: circuitArcs.shield2ArcFrac,
              fuel_heating_power_w: fuelHeatingPowerW,
              shell_emissivity: setup.shell_emissivity,
              fuel_gap_cm: fuelGapCm,
              tpv_gap_cm: tpvGapCm,
              tpv_area_m2: tpvAreaM2,
              tpv_cell_index: cellIndex,
              tpv_cell_coverage: cellCoverageFraction(setup.tpv_cell_coverage_pct),
              reflector_area_m2: reflectorAreaM2,
              moderator_area_m2: moderatorAreaM2,
              absorber_area_m2: absorberAreaM2,
              reflector_thickness_cm: reflectorThicknessCm,
              moderator_thickness_cm: moderatorThicknessCm,
              absorber_thickness_cm: absorberThicknessCm,
            }}
            nominalPowerW={fuelHeatingPowerW}
            reactorPowerKw={reactorPowerKw}
            reactorElectricKw={reactorElectricKw}
            reactorDisks={reactorDisks}
            diskRps={diskRps}
            onDiskRps={(rps) => {
              const clamped = clampDiskRps(rps);
              setDiskRps(clamped.toFixed(2));
              onNumericChange?.("rimael_disk_rps", clamped);
            }}
            innerRadiusM={diskInnerRadiusM}
            outerRadiusM={diskOuterRadiusM}
            fuelArcFrac={circuitArcs.fuelArcFrac}
            shield1ArcFrac={circuitArcs.shield1ArcFrac}
            tpvArcFrac={circuitArcs.tpvArcFrac}
            shield2ArcFrac={circuitArcs.shield2ArcFrac}
            batchRunning={running}
              />
            </Tab>
            <Tab eventKey="static" title="Static sim">
              <div className="d-flex flex-wrap justify-content-between align-items-end gap-3 mb-2 position-relative">
                <div className="d-flex flex-wrap align-items-end gap-3">
                  <Form.Group controlId="run-time-min">
                    <Form.Label className="small mb-1">Run time (min)</Form.Label>
                    <Form.Control
                      size="sm"
                      type="number"
                      min={0.1}
                      max={180}
                      step={0.5}
                      value={runTimeMin}
                      onChange={(event) => {
                        const text = event.target.value;
                        setRunTimeMin(text);
                        const minutes = Number(text);
                        if (Number.isFinite(minutes)) onNumericChange?.("rimael_run_min", minutes);
                      }}
                      style={{ width: "6.5rem" }}
                    />
                  </Form.Group>
                  {diskSpeedFields("static-disk-rps")}
                </div>
                <div className="d-flex align-items-center gap-2">
                  <Form.Label htmlFor="disk-section-select" className="small mb-0 text-nowrap">
                    Disk section
                  </Form.Label>
                  <Form.Select
                    id="disk-section-select"
                    size="sm"
                    aria-label="Disk section to display"
                    style={{ width: "11rem" }}
                    value={sectionIndex}
                    onChange={(event) => onNumericChange?.("rimael_section", Number(event.target.value))}
                  >
                    {Array.from({ length: RIMAEL_N_SECTIONS }, (_, index) => (
                      <option key={index} value={index}>
                        Section {index} · {index * (360 / RIMAEL_N_SECTIONS)}°
                      </option>
                    ))}
                  </Form.Select>
                  <InfoTip
                    panel
                    label="Static sim"
                    text={
                      <>
                        Runs <code>RIMAEL.Reactor</code> from this operating point. Helium conduction stays on,
                        including on the shield arcs. Each shield arc has its own share of the graphite mass and starts at the disk
                        temperature. The vacuum shell is its own node, and the cells at{" "}
                        {(TPV_CELL_TEMP_K - 273.15).toFixed(0)} °C take the air-bridge absorption. The disk turns at
                        the speed above for the whole run. The menu picks which of the {RIMAEL_N_SECTIONS} sections is drawn.
                        Section 0 is the window that starts at 0°, on the fuel. While the disk turns, every section
                        spends the same share of the turn on each arc, so it stays near the disk mean. The integration
                        runs in this browser.
                      </>
                    }
                  />
                  <Button size="sm" variant="primary" disabled={running} onClick={() => void onRunRim()}>
                    {running ? "Running…" : "Run Sim"}
                  </Button>
                </div>
              </div>
              {error && (
                <Alert variant="danger" className="py-2 px-3 small">
                  {error}
                </Alert>
              )}
              {trace && (
                <>
                  <div className="small text-secondary mb-2">
                    {trace.message}
                    {" · "}
                    {trace.timeS.length} samples · final{" "}
                    {formatNumber(trace.fuelTempC[trace.fuelTempC.length - 1])} °C at {formatNumber(trace.stopTimeS)} s
                  </div>
                  <FuelTempChart trace={trace} sectionIndex={sectionIndex} />
                  {sectionSeries(trace, sectionIndex).length === 0 && (
                    <div className="small text-secondary mt-2">
                      This run did not record section {sectionIndex}. Run Sim again to load all {RIMAEL_N_SECTIONS}.
                    </div>
                  )}
                </>
              )}
              {!trace && !running && !error && (
                <div className="small text-secondary">Click Run Sim to simulate and plot fuel temperature.</div>
              )}
              {running && (
                <div className="small text-secondary">
                  Integrating… {progress == null ? "" : `${Math.round(progress * 100)}%`}
                </div>
              )}
            </Tab>
          </Tabs>
        </div>
      </Col>
    </Row>
  );
};

export const ThermophotovoltaicsTab: React.FC<Props> = ({
  setup,
  fuelGapCm,
  tpvGapCm,
  operatingPoint,
  renderSlider,
  onNumericChange,
}) => {
  const cellIndex = setup.tpv_airbridge_cell;
  const coverage = cellCoverageFraction(setup.tpv_cell_coverage_pct);
  const curves = useMemo(
    () => airbridgeCurves(cellIndex, setup.shell_emissivity),
    [cellIndex, setup.shell_emissivity],
  );
  const coveredPower = useMemo(
    () => curves.power.map((point) => ({ ...point, value: point.value * coverage })),
    [curves.power, coverage],
  );
  const emitterTempC = operatingPoint.shellTempC;
  const powerDensity = operatingPoint.powerWPerCm2 * coverage;

  return (
    <Row className="g-4">
      <Col lg={5}>
        <div className="border rounded p-3 bg-white h-100">
          <h2 className="h6 mb-3">TPV and fuel temperature</h2>
          <p className="small text-secondary mb-3">
            Fuel temperature is fixed. Cell coverage scales the absorbed heat and electrical power density
            averaged over the TPV area. Efficiency is the fraction of absorbed cell heat converted to electricity.
          </p>
          {renderSlider("fuel_temp_c", "Fuel temperature (°C)", fixed(0))}
          {renderSlider("fuel_emissivity", "Fuel emissivity", fixed(2))}
          {renderSlider("disk_emissivity", "Disk emissivity", fixed(2))}
          {renderSlider("shell_emissivity", "Vacuum shell emissivity", fixed(2))}
          {renderSlider("tpv_cell_coverage_pct", "Cell coverage of TPV area", fixed(0, "%"))}
          <div className="small mb-2">
            Power density <strong>{formatNumber(powerDensity)} W/cm²</strong>
            <span className="text-secondary"> · efficiency </span>
            <strong>{formatNumber(operatingPoint.efficiencyPct)}%</strong>
            <span className="text-secondary"> · conduction </span>
            <strong
              title="Share of the fuel-to-cell path carried by helium conduction. The same heat crosses the fuel gap, the disk gap, and the vacuum gap, and the vacuum gap adds none."
            >
              {((100 * (operatingPoint.conductionShareFuel + operatingPoint.conductionShareDisk)) / 3).toFixed(1)}%
            </strong>
          </div>

          <div className="mt-3 pt-3 border-top">
            <h3 className="h6 mb-2">Air-bridge TPV cells (Roy-Layinde et al.)</h3>
            <div className="btn-group btn-group-sm mb-3" role="group" aria-label="Air-bridge band gap">
              {AIRBRIDGE_CELLS.map((cell) => (
                <Button
                  key={cell.id}
                  size="sm"
                  variant={cellIndex === cell.index ? "primary" : "outline-primary"}
                  onClick={() => onNumericChange?.("tpv_airbridge_cell", cell.index)}
                >
                  {cell.label}
                </Button>
              ))}
            </div>
            <p className="small text-secondary mb-2">
              Reflected light returns to the shell, so the shell emissivity and the measured absorptance set the
              intensity in the gap. The gap is closed, so the view factor is 1. The 0.90 and 1.10 files integrate at
              0.88 and 1.08 eV. The mark is the vacuum-shell temperature the cells see.
            </p>
            <div className="small mb-2">
              Fuel <strong>{formatNumber(setup.fuel_temp_c)} °C</strong>
              <span className="text-secondary">
                {" "}
                supplies {formatNumber(operatingPoint.heatW * coverage / 1000)} kWth at this cell coverage. The same heat crosses the disk and is what the
                cell absorbs.
              </span>
            </div>
            <div className="small mb-2">
              Disk <strong>{formatNumber(operatingPoint.diskTempC)} °C</strong>
              <span className="text-secondary">
                {" "}
                ({(operatingPoint.diskTempC - emitterTempC).toFixed(0)} °C above the shell,{" "}
                {Math.round(100 * operatingPoint.conductionShareDisk)}% of the heat by conduction across{" "}
                {formatNumber(tpvGapCm)} cm of helium).
              </span>
            </div>
            <div className="small mb-0">
              Shell <strong>{formatNumber(emitterTempC)} °C</strong>
              <span className="text-secondary">
                {" "}
                radiates in vacuum onto the cells at {(TPV_CELL_TEMP_K - 273.15).toFixed(0)} °C. Across the{" "}
                {formatNumber(fuelGapCm)} cm fuel gap, conduction carries{" "}
                {Math.round(100 * operatingPoint.conductionShareFuel)}% of the heat.
              </span>
            </div>
          </div>
        </div>
      </Col>
      <Col lg={7}>
        <div className="border rounded p-3 bg-white h-100">
          <TpvModelChart
            title={`Efficiency — ${curves.label} · ε ${formatNumber(setup.shell_emissivity)}`}
            yLabel="η (%)"
            points={curves.efficiency}
            color={curves.color}
            emitterTempC={emitterTempC}
            yMin={0}
            yMax={50}
            valueFormat={(v) => formatNumber(v)}
          />
          <TpvModelChart
            title={`Power density — ${curves.label} · ε ${formatNumber(setup.shell_emissivity)}`}
            yLabel="P (W/cm²)"
            points={coveredPower}
            color={curves.color}
            emitterTempC={emitterTempC}
            yMin={0.001}
            yMax={10}
            logY
            valueFormat={(v) => formatNumber(v)}
          />
        </div>
      </Col>
    </Row>
  );
};

export default ThermodynamicTab;
