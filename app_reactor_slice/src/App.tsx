import { useTranslation } from "./i18n/LanguageProvider";
import type { MessageKey, Translate } from "./i18n/catalog";
import { layerLabel, materialLabel } from "./i18n/materialLabels";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Col, Form, Row, Tab, Tabs } from "react-bootstrap";
import { Navigate, Route, Routes, useSearchParams } from "react-router-dom";
import AccountMenu from "./components/AccountMenu";
import CompactSection from "./components/CompactSection";
import ComputeTab from "./components/ComputeTab";
import ConfigSavesMenu from "./components/ConfigSavesMenu";
import LoginScreen from "./components/LoginScreen";
import LayerChart from "./components/LayerChart";
import LayerEditor from "./components/LayerEditor";
import SimulationTab from "./components/SimulationTab";
import { PowerplantTab } from "./components/PowerplantTab";
import { calculatePowerplant } from "./powerplant";
import ThermodynamicTab, { ThermophotovoltaicsTab } from "./components/ThermodynamicTab";
import VisualisationTab from "./components/VisualisationTab";
import ZoneChart, { columnPoses } from "./components/ZoneChart";
import { LAYER_GROUPS, TAB_KEYS, type LayerGroupId, type TabKey } from "./constants";
import {
  PLANT_FIELDS,
  LAYER_TITLES,
  NUMERIC_FIELDS,
  RELOAD_FRACTIONS,
  coreEnrichmentPct,
  normalizeSetup,
  reloadShare,
  snap,
  simulationColumns,
  type PlantKey,
  type NumericKey,
  type ReloadFraction,
  type Setup,
  type SimulationParams,
} from "./configurations";
import { burnupDays, computeLayoutForRatio, formatBurnupTime, uraniumInventoryKg, type LayerRow } from "./geometry";
import {
  applyTrisoFuel,
  groupThicknesses,
  setupFromState,
  sharedGraphiteChord,
  sharedThickness,
  diskHeliumGapsCm,
  solidDiskThicknessCm,
  solidFuelThicknessCm,
  solidLayerThicknessCm,
  thicknessWarning,
  type Groups,
} from "./layers";
import { isGraphiteLike, materialLibrary, materialLines } from "./materials";
import { airbridgeOperatingPoint, cellCoverageFraction } from "./data/tpvEmpiricalLimits";
import { chooseSetupToOpen, readStoredSetup, usesSavedFile, writeStoredSetup } from "./openSetup";
import { downloadBlend } from "./blenderPaste";

const TAB_STORAGE_KEY = "reactor-slice-active-tab";
const SETUPS_URL = "/api/setups";

const TAB_LABELS: Record<TabKey, MessageKey> = {
  overview: "tabs.overview",
  fuel: "tabs.fuel",
  designer: "tabs.designer",
  thermophotovoltaics: "tabs.thermophotovoltaics",
  thermodynamic: "tabs.thermodynamic",
  powerplant: "tabs.powerplant",
  simulation: "tabs.simulation",
  visualisation: "tabs.visualisation",
  compute: "tabs.compute",
};

/** Stable reference so LayerChart's memo does not recompute on every render. */
const FUEL_ONLY: string[] = ["fuel"];

const NUMERIC_KEYS = Object.keys(NUMERIC_FIELDS) as NumericKey[];

type Notice = { kind: "success" | "danger"; text: string };

class SignedOutError extends Error {
  constructor() {
    super("signed-out");
  }
}

function rejectIfSignedOut(response: Response): void {
  if (response.status === 401) throw new SignedOutError();
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isTabKey(value: string | null): value is TabKey {
  return value !== null && (TAB_KEYS as readonly string[]).includes(value);
}

function readStoredTab(): TabKey | null {
  try {
    const stored = window.localStorage.getItem(TAB_STORAGE_KEY);
    return isTabKey(stored) ? stored : null;
  } catch {
    return null;
  }
}

function isPlaceholderStack(rows: LayerRow[], id: LayerGroupId): boolean {
  return rows.length === 1 && Math.abs(rows[0].cm - 1) < 1e-6 && rows[0].name === titleOf(id);
}

function titleOf(id: LayerGroupId): string {
  return LAYER_TITLES[id] ?? id;
}

/** Replace stacks that are still the titled 1 cm placeholder with the saved ones. */
function hydratePlaceholders(layers: Groups, from: Setup): Groups {
  const next = { ...layers };
  let changed = false;
  for (const id of Object.keys(layers) as LayerGroupId[]) {
    const saved = from.layers[id];
    if (isPlaceholderStack(layers[id], id) && saved && saved.length) {
      next[id] = saved.map((row) => ({ ...row }));
      changed = true;
    }
  }
  return changed ? next : layers;
}

function urlHasState(params: URLSearchParams): boolean {
  return params.has("layers") || params.has("simulation") || NUMERIC_KEYS.some((key) => params.has(key));
}

/** Restore numeric fields, dims, reload fraction, layers, and run params from the page address. */
function parseUrlSetup(params: URLSearchParams): Setup {
  const raw: Record<string, unknown> = {};
  for (const key of NUMERIC_KEYS) {
    const text = params.get(key);
    if (text !== null && text.trim() !== "") raw[key] = Number(text);
  }
  const reload = params.get("reload_fraction");
  if (reload) raw.reload_fraction = reload;
  const dims = params.get("dims");
  if (dims !== null) raw.dims = dims;
  const layers = params.get("layers");
  if (layers) {
    try {
      raw.layers = JSON.parse(layers) as unknown;
    } catch {
      // Ignore a damaged address and keep the default stacks.
    }
  }
  const simulation = params.get("simulation");
  if (simulation) {
    try {
      raw.simulation = JSON.parse(simulation) as unknown;
    } catch {
      // Ignore a damaged simulation blob.
    }
  }
  return normalizeSetup(raw);
}

function normalizeAll(data: unknown): Record<string, Setup> {
  const result: Record<string, Setup> = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return result;
  for (const [name, value] of Object.entries(data as Record<string, unknown>)) {
    try {
      result[name] = normalizeSetup(value);
    } catch {
      // Skip entries that are not configurations.
    }
  }
  return result;
}

async function fetchSetups(t: Translate): Promise<Record<string, Setup>> {
  const response = await fetch(SETUPS_URL);
  rejectIfSignedOut(response);
  if (!response.ok) throw new Error(t("config.readError", { status: response.status }));
  return normalizeAll((await response.json()) as unknown);
}

async function putSetups(all: Record<string, Setup>, t: Translate): Promise<Record<string, Setup>> {
  const response = await fetch(SETUPS_URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(all),
  });
  rejectIfSignedOut(response);
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || t("config.saveError", { status: response.status }));
  }
  return normalizeAll((await response.json()) as unknown);
}

// ---------------------------------------------------------------------------
// Presentational components
// ---------------------------------------------------------------------------

type SliderProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
};

/** Compact slider: label left, value right (double-click the value to type one). */
const Slider: React.FC<SliderProps> = ({ label, value, min, max, step, format, onChange }) => {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  const startEdit = () => {
    setDraft(String(value));
    setEditing(true);
  };

  const commit = () => {
    const parsed = Number(draft.replace(",", "."));
    if (draft.trim() !== "" && Number.isFinite(parsed)) onChange(snap(parsed, min, max, step));
    setEditing(false);
  };

  return (
    <Form.Group className="control-slider">
      <Form.Label className="d-flex justify-content-between align-items-baseline w-100">
        <span>{label}</span>
        <span className="slider-value-wrap">
          {editing ? (
            <Form.Control
              autoFocus
              size="sm"
              className="slider-value-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={commit}
              onKeyDown={(event) => {
                if (event.key === "Enter") commit();
                if (event.key === "Escape") setEditing(false);
              }}
            />
          ) : (
            <span
              className="slider-value fw-semibold"
              title={t("common.editSlider")}
              onDoubleClick={startEdit}
            >
              {format(value)}
            </span>
          )}
        </span>
      </Form.Label>
      <Form.Range
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(snap(Number(event.target.value), min, max, step))}
      />
    </Form.Group>
  );
};

const Metric: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="border rounded p-3 bg-white">
    <div className="small text-secondary">{label}</div>
    <div className="fs-5 fw-semibold">{value}</div>
  </div>
);

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

type ExplorerProps = {
  username: string;
  onLogout: () => void;
};

const Explorer: React.FC<ExplorerProps> = ({ username, onLogout }) => {
  const translation = useTranslation();
  const { t, formatNumber, formatPower, language, locale, setLanguage } = translation;
  const displayValue = (suffix = "") => (value: number): string =>
    `${formatNumber(value)}${language === "fr" && suffix === "%" ? " %" : suffix}`;
  const [searchParams, setSearchParams] = useSearchParams();
  // Some router versions change setSearchParams whenever the address changes;
  // keep it in a ref so writing the address never retriggers the sync effect.
  const writeParams = useRef(setSearchParams);
  writeParams.current = setSearchParams;

  // Read the address once, on first render.
  const [boot] = useState(() => ({
    setup: parseUrlSetup(searchParams),
    cfg: searchParams.get("cfg"),
    hasUrlState: urlHasState(searchParams),
    tab: isTabKey(searchParams.get("tab")) ? (searchParams.get("tab") as TabKey) : readStoredTab() ?? "overview",
  }));

  const [setup, setSetup] = useState<Setup>(boot.setup);
  const [tab, setTab] = useState<TabKey>(boot.tab);
  const [saved, setSaved] = useState<Record<string, Setup>>({});
  const [loadedCfg, setLoadedCfg] = useState<string | null>(boot.cfg);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [copying, setCopying] = useState(false);
  const [copyNote, setCopyNote] = useState<Notice | null>(null);

  const savedNames = useMemo(() => Object.keys(saved).sort((a, b) => a.localeCompare(b)), [saved]);

  // -- Saved setups: load once on mount ------------------------------------
  useEffect(() => {
    let cancelled = false;
    fetchSetups(t)
      .then((all) => {
        if (cancelled) return;
        setSaved(all);
        const names = Object.keys(all);
        const remembered = readStoredSetup(username);
        const name = chooseSetupToOpen(names, boot.cfg, remembered);
        if (name && all[name]) {
          const target = all[name];
          const openedFromMemory = !boot.cfg && name === remembered;
          if (usesSavedFile(boot.hasUrlState, openedFromMemory)) {
            setSetup(target);
          } else {
            setSetup((prev) => ({ ...prev, layers: hydratePlaceholders(prev.layers, target) }));
          }
          setLoadedCfg(name);
          writeStoredSetup(username, name);
        } else if (boot.cfg) {
          setLoadedCfg(null);
          if (readStoredSetup(username) === boot.cfg) writeStoredSetup(username, null);
        }
      })
      .catch((error: unknown) => {
        if (cancelled || error instanceof SignedOutError) {
          if (error instanceof SignedOutError) onLogout();
          return;
        }
        setNotice({ kind: "danger", text: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [boot]);

  // -- Fuel layers follow the TRISO parameters ------------------------------
  const triso = useMemo(
    () =>
      applyTrisoFuel(
        setup.layers,
        setup.cylinder_diameter_mm,
        setup.wall_margin_mm,
        setup.compact_spacing_mm,
        setup.packing_pct,
        setup.hm_particle_pct,
      ),
    [
      setup.layers,
      setup.cylinder_diameter_mm,
      setup.wall_margin_mm,
      setup.compact_spacing_mm,
      setup.packing_pct,
      setup.hm_particle_pct,
    ],
  );
  const groups: Groups = triso.groups;

  useEffect(() => {
    if (triso.groups === setup.layers) return;
    setSetup((prev) => {
      const next = applyTrisoFuel(
        prev.layers,
        prev.cylinder_diameter_mm,
        prev.wall_margin_mm,
        prev.compact_spacing_mm,
        prev.packing_pct,
        prev.hm_particle_pct,
      ).groups;
      return next === prev.layers ? prev : { ...prev, layers: next };
    });
  }, [triso, setup.layers]);

  // -- Layer thickness ------------------------------------------------------
  const layerTotals = useMemo(() => groupThicknesses(groups), [groups]);
  const layerCm = useMemo(() => sharedThickness(layerTotals), [layerTotals]);

  // -- Geometry -------------------------------------------------------------
  const sharedChord = sharedGraphiteChord(groups.reflector, groups.shield_moderator, isGraphiteLike);
  const layout = useMemo(
    () =>
      computeLayoutForRatio(
        setup.a,
        (setup.a * setup.b_pct) / 100,
        setup.w,
        setup.ratio_pct / 100,
        setup.refl,
        setup.abs,
      ),
    [setup.a, setup.b_pct, setup.w, setup.ratio_pct, setup.refl, setup.abs],
  );

  // -- Power ----------------------------------------------------------------
  const columns = simulationColumns(setup.columns);
  const oppositeArea = layout.oppositeArea <= 1e-6 * layout.totalArea ? 0 : layout.oppositeArea;
  const operatingPoint = useMemo(() => {
    const gaps = diskHeliumGapsCm(groups.disk);
    return airbridgeOperatingPoint({
      fuelTempC: setup.fuel_temp_c,
      fuelEmissivity: setup.fuel_emissivity,
      diskEmissivity: setup.disk_emissivity,
      shellEmissivity: setup.shell_emissivity,
      fuelAreaM2: layout.fuelArea,
      tpvAreaM2: oppositeArea,
      fuelGapCm: gaps.fuelGapCm,
      tpvGapCm: gaps.tpvGapCm,
      cellIndex: setup.tpv_airbridge_cell,
    });
  }, [
    groups.disk,
    setup.fuel_temp_c,
    setup.fuel_emissivity,
    setup.disk_emissivity,
    setup.shell_emissivity,
    setup.tpv_airbridge_cell,
    layout.fuelArea,
    oppositeArea,
  ]);
  // Both TPV faces count. 1 W/cm² over 1 m² is 10 kW.
  const cellCoverage = cellCoverageFraction(setup.tpv_cell_coverage_pct);
  const sliceTpvAreaM2 = 2 * oppositeArea * columns;
  const activeSliceTpvAreaM2 = sliceTpvAreaM2 * cellCoverage;
  const slicePower = operatingPoint.powerWPerCm2 * 10 * activeSliceTpvAreaM2;
  const nSlices = layerCm === null ? null : setup.stack_m / (layerCm / 100);
  const stackPower = nSlices === null ? null : slicePower * nSlices;
  const stackTpvAreaM2 = nSlices === null ? null : sliceTpvAreaM2 * nSlices;
  // Both absorbed heat and electrical output use the same active footprint.
  const sliceThermalKw = operatingPoint.absorbedWPerCm2 * 10 * activeSliceTpvAreaM2;
  const thermalPower = nSlices === null ? null : sliceThermalKw * nSlices;
  const powerplant = calculatePowerplant({
    thermalKw: thermalPower,
    tpvAreaM2: stackTpvAreaM2,
    cellCoverage,
    cellEfficiencyPct: operatingPoint.efficiencyPct,
    cellIndex: setup.tpv_airbridge_cell,
    plantSettings: setup,
  });

  // -- Fuel / materials -----------------------------------------------------
  const [enrichmentAfterReload, enrichmentBeforeReload] = coreEnrichmentPct(
    setup.enrichment_pct,
    setup.reload_fraction,
  );
  const { specs, mixed } = useMemo(
    () => materialLibrary(enrichmentAfterReload),
    [enrichmentAfterReload],
  );
  const burnup = (setup.enrichment_pct / 100) * 1200;

  const burnupSummary = useMemo((): { residence: string; cycle: string; note: string | null } => {
    const blank = (note: string): { residence: string; cycle: string; note: string } => ({
      residence: "—",
      cycle: "—",
      note,
    });
    if (thermalPower === null || layerCm === null) {
      return blank(t("fuel.needsThermalPower"));
    }
    const { massKg, skipped } = uraniumInventoryKg(
      groups.fuel,
      layout.fuelArea,
      columns,
      setup.stack_m,
      layerCm,
      specs,
      mixed,
    );
    const extra = skipped.length
      ? " " + t("fuel.massExcluded", {
          materials: new Intl.ListFormat(locale).format(skipped.map((name) => materialLabel(name, t))),
        })
      : "";
    if (massKg <= 0) return blank(t("fuel.noUranium", { note: extra }));
    if (thermalPower <= 0) return blank(t("fuel.zeroThermalPower", { note: extra }));
    const residenceDays = burnupDays(massKg, Math.round(burnup), thermalPower);
    const cycleDays = residenceDays * reloadShare(setup.reload_fraction);
    return {
      residence: formatBurnupTime(residenceDays, locale) ?? t("fuel.lessThanMonth"),
      cycle: formatBurnupTime(cycleDays, locale) ?? t("fuel.lessThanMonth"),
      note: extra.trim() || null,
    };
  }, [thermalPower, layerCm, groups.fuel, layout.fuelArea, columns, setup.stack_m, specs, mixed, burnup, setup.reload_fraction, locale, t]);

  // -- Page address and tab persistence -------------------------------------
  useEffect(() => {
    const params = new URLSearchParams();
    params.set("a", setup.a.toFixed(2));
    params.set("abs", setup.abs.toFixed(2));
    params.set("refl", setup.refl.toFixed(2));
    params.set("b_pct", setup.b_pct.toFixed(0));
    params.set("w", setup.w.toFixed(2));
    params.set("ratio_pct", setup.ratio_pct.toFixed(0));
    params.set("fuel_temp_c", setup.fuel_temp_c.toFixed(0));
    params.set("fuel_emissivity", setup.fuel_emissivity.toFixed(2));
    params.set("disk_emissivity", setup.disk_emissivity.toFixed(2));
    params.set("shell_emissivity", setup.shell_emissivity.toFixed(2));
    params.set("tpv_airbridge_cell", String(setup.tpv_airbridge_cell));
    params.set("tpv_cell_coverage_pct", String(Math.round(setup.tpv_cell_coverage_pct)));
    for (const key of Object.keys(PLANT_FIELDS) as PlantKey[]) {
      params.set(key, setup[key].toFixed(1));
    }
    params.set("rimael_run_min", (Number.isFinite(setup.rimael_run_min) ? setup.rimael_run_min : 11.67).toFixed(2));
    params.set("rimael_disk_rps", (Number.isFinite(setup.rimael_disk_rps) ? setup.rimael_disk_rps : 0.2).toFixed(2));
    params.set("rimael_section", String(Math.round(Number.isFinite(setup.rimael_section) ? setup.rimael_section : 0)));
    params.set("enrichment_pct", setup.enrichment_pct.toFixed(1));
    params.set("packing_pct", setup.packing_pct.toFixed(0));
    params.set("hm_particle_pct", setup.hm_particle_pct.toFixed(0));
    params.set("cylinder_diameter_mm", setup.cylinder_diameter_mm.toFixed(1));
    params.set("wall_margin_mm", setup.wall_margin_mm.toFixed(1));
    params.set("compact_spacing_mm", setup.compact_spacing_mm.toFixed(1));
    params.set("reload_fraction", setup.reload_fraction);
    params.set("layer_cm", layerCm === null ? "" : layerCm.toFixed(2));
    const compact: Record<string, Array<{ n: string; cm: number }>> = {};
    for (const [id, rows] of Object.entries(groups)) {
      compact[id] = rows.map((row) => ({ n: row.name, cm: Math.round(row.cm * 10000) / 10000 }));
    }
    params.set("layers", JSON.stringify(compact));
    params.set("stack_m", setup.stack_m.toFixed(1));
    params.set("columns", String(columns));
    params.set("dims", setup.dims ? "1" : "0");
    params.set("simulation", JSON.stringify(setup.simulation));
    if (loadedCfg) params.set("cfg", loadedCfg);
    params.set("tab", tab);
    writeParams.current(params, { replace: true });
  }, [setup, groups, layerCm, columns, loadedCfg, tab]);

  useEffect(() => {
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, tab);
    } catch {
      // Storage may be unavailable; the address still keeps the tab.
    }
  }, [tab]);

  // -- Handlers -------------------------------------------------------------
  const setNumber = (key: NumericKey, value: number) => {
    setSetup((prev) => ({ ...prev, [key]: value }) as Setup);
  };

  const setGroupRows = (id: LayerGroupId, rows: LayerRow[]) => {
    const next =
      id === "inner_shield_moderator"
        ? [{ name: (rows[0]?.name ?? "").trim() || "Graphite", cm: 1 }]
        : rows;
    setSetup((prev) => ({ ...prev, layers: { ...prev.layers, [id]: next } }));
  };

  const withOperatingPoint = (base: Setup): Setup => ({
    ...base,
    tpv_density: operatingPoint.powerWPerCm2 * cellCoverageFraction(base.tpv_cell_coverage_pct),
    tpv_eff_pct: operatingPoint.efficiencyPct,
    tpv_absorbed_w_per_cm2: operatingPoint.absorbedWPerCm2 * cellCoverageFraction(base.tpv_cell_coverage_pct),
    shell_temp_c: operatingPoint.shellTempC,
    period_thermal_w: sliceThermalKw * 1000,
    period_electric_w: slicePower * 1000,
  });

  const currentSetup = (): Setup =>
    withOperatingPoint(normalizeSetup(setupFromState(setup, groups)));

  const persistNamed = async (name: string, message?: string) => {
    const trimmed = name.trim();
    if (!trimmed) {
      setNotice({ kind: "danger", text: t("config.enterName") });
      return;
    }
    try {
      const persisted = await putSetups({ ...saved, [trimmed]: currentSetup() }, t);
      setSaved(persisted);
      setLoadedCfg(trimmed);
      writeStoredSetup(username, trimmed);
      setNotice({ kind: "success", text: message ?? t("config.saved", { name: trimmed }) });
    } catch (error) {
      if (error instanceof SignedOutError) {
        onLogout();
        return;
      }
      setNotice({ kind: "danger", text: error instanceof Error ? error.message : String(error) });
    }
  };

  const onSave = async () => {
    if (loadedCfg) {
      await persistNamed(loadedCfg, t("config.updated", { name: loadedCfg }));
      return;
    }
    const typed = window.prompt(t("config.name"));
    if (typed == null) return;
    await persistNamed(typed);
  };

  const onCreate = async () => {
    const typed = window.prompt(t("config.newName"), loadedCfg ? t("config.copyName", { name: loadedCfg }) : "");
    if (typed == null) return;
    await persistNamed(typed, t("config.created", { name: typed.trim() }));
  };

  const onSelectConfig = (name: string) => {
    const target = saved[name];
    if (!target) return;
    setSetup(target);
    setLoadedCfg(name);
    writeStoredSetup(username, name);
    setNotice({ kind: "success", text: t("config.loaded", { name: name }) });
  };

  const onCopyBlender = async () => {
    setCopying(true);
    setCopyNote(null);
    try {
      const centers = columnPoses(columns, layout.rOuter).map(([x, y]) => [x, y]);
      const response = await fetch("/api/blender-clipboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ radius: layout.rOuter, height: setup.stack_m, centers }),
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (response.status === 401) throw new SignedOutError();
      if (!response.ok) throw new Error(payload.error || t("config.copyFailed"));
      const file = await fetch(`/copybuffer.blend?t=${Date.now()}`, { cache: "no-store" });
      if (!file.ok) throw new Error(t("config.modelNotPublished"));
      const bytes = await file.arrayBuffer();
      const header = new TextDecoder().decode(bytes.slice(0, 7));
      if (header !== "BLENDER") throw new Error(t("config.noBlenderFile"));
      downloadBlend(bytes);
      const noun = columns === 1 ? t("geometry.cylinder") : t("geometry.cylinders");
      setCopyNote({
        kind: "success",
        text: t("config.downloaded", { count: columns, object: noun }),
      });
    } catch (error) {
      if (error instanceof SignedOutError) {
        onLogout();
        return;
      }
      setCopyNote({ kind: "danger", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setCopying(false);
    }
  };

  const onRename = async (from: string, to: string): Promise<string | null> => {
    const trimmed = to.trim();
    if (!trimmed) return t("config.enterName");
    if (trimmed === from) return null;
    if (!saved[from]) return null;
    if (saved[trimmed]) return t("config.nameTaken", { name: trimmed });
    const next: Record<string, Setup> = {};
    for (const [key, value] of Object.entries(saved)) {
      next[key === from ? trimmed : key] = value;
    }
    try {
      const persisted = await putSetups(next, t);
      setSaved(persisted);
      if (loadedCfg === from) setLoadedCfg(trimmed);
      if (loadedCfg === from || readStoredSetup(username) === from) writeStoredSetup(username, trimmed);
      setNotice({ kind: "success", text: t("config.renamed", { from, name: trimmed }) });
      return null;
    } catch (error) {
      if (error instanceof SignedOutError) {
        onLogout();
        return null;
      }
      const text = error instanceof Error ? error.message : String(error);
      setNotice({ kind: "danger", text });
      return text;
    }
  };

  const onDelete = async (name: string): Promise<string | null> => {
    if (!name || !saved[name]) return null;
    const next = { ...saved };
    delete next[name];
    try {
      const persisted = await putSetups(next, t);
      setSaved(persisted);
      if (loadedCfg === name) setLoadedCfg(null);
      if (readStoredSetup(username) === name) writeStoredSetup(username, null);
      setNotice({ kind: "success", text: t("config.deleted", { name }) });
      return null;
    } catch (error) {
      if (error instanceof SignedOutError) {
        onLogout();
        return null;
      }
      const text = error instanceof Error ? error.message : String(error);
      setNotice({ kind: "danger", text });
      return text;
    }
  };

  // -- Render helpers -------------------------------------------------------
  const renderSlider = (key: NumericKey, label: string, format: (value: number) => string) => {
    const [min, max, step] = NUMERIC_FIELDS[key];
    return (
      <Slider
        key={key}
        label={label}
        value={key === "columns" ? simulationColumns(setup[key]) : setup[key]}
        min={min}
        max={max}
        step={step}
        format={format}
        onChange={(value) => setNumber(key, value)}
      />
    );
  };

  const resultRows: Array<[string, string]> = [
    [t("geometry.thermal"), formatPower(thermalPower, "thermal")],
    [t("geometry.perLayer"), formatPower(layerCm === null ? null : sliceThermalKw, "thermal")],
    [t("plant.netExport"), formatPower(powerplant.exportKw, "electric")],
    [t("geometry.fuel"), `${formatNumber(layout.fuelArea * columns)} m²`],
    [t("geometry.reflector"), `${formatNumber(layout.reflectorArea * columns)} m²`],
  ];
  resultRows.push(
    ["TPV", `${formatNumber(oppositeArea * columns)} m²`],
    [t("geometry.moderator"), `${formatNumber(layout.gapArea * columns)} m²`],
    [t("geometry.absorber"), `${formatNumber(layout.absorberArea * columns)} m²`],
    [t("geometry.disk"), `${formatNumber(layout.totalArea * columns)} m²`],
    [t("geometry.diameter"), `${formatNumber(2 * layout.rOuter)} m`],
  );
  const resultNote =
    nSlices === null || layerCm === null
      ? t("layers.sharedThickness")
      : t("geometry.stackDetails", {
          columns: t(columns === 1 ? "geometry.singleColumn" : "geometry.multipleColumns", { count: columns }),
          count: formatNumber(nSlices),
          thickness: formatNumber(layerCm),
          height: formatNumber(setup.stack_m),
        });

  const graphiteFraction = 1 - triso.hmFraction;
  const uo2ToGraphite = graphiteFraction > 0 ? triso.hmFraction / graphiteFraction : Infinity;

  // -- Tabs -----------------------------------------------------------------
  const geometryControls = (
    <div className="controls geometry-controls border rounded p-3 h-100">
      {renderSlider("a", t("geometry.moderatorThickness"), displayValue())}
      {renderSlider("abs", t("geometry.absorberThickness"), displayValue())}
      {renderSlider("refl", t("geometry.reflectorThickness"), displayValue())}
      {renderSlider("b_pct", "b (%)", displayValue("%"))}
      {renderSlider("w", t("geometry.rimWidth"), displayValue())}
      {renderSlider("ratio_pct", t("geometry.fuelRatio"), displayValue("%"))}
      {layerCm === null && (
        <Alert variant="warning" className="py-2 px-3 small my-2">
          <div className="fw-semibold">{t("layers.matchTitle")}</div>
          {thicknessWarning(layerTotals, translation)}
        </Alert>
      )}
      {renderSlider("stack_m", t("geometry.stackHeight"), displayValue())}
      {renderSlider("columns", t("geometry.columnsLower"), String)}
      <Form.Check
        type="checkbox"
        id="show-dims"
        className="small mt-1"
        label={t("geometry.showDimensions")}
        checked={setup.dims}
        onChange={(event) => setSetup((prev) => ({ ...prev, dims: event.target.checked }))}
      />
    </div>
  );

  const overviewTab = (
    <Row className="g-3">
      <Col lg={3}>{geometryControls}</Col>
      <Col lg={6}>
        <ZoneChart
          layout={layout}
          showDims={setup.dims}
          columns={columns}
          outerReflector={columns === 1 ? setup.refl : 0}
          sharedChord={sharedChord}
        />
        {sharedChord && (
          <div className="small text-secondary mt-2">
            {t("geometry.graphiteChord", {
              total: formatNumber((setup.a + setup.refl)),
              reflector: formatNumber(setup.refl),
              moderator: formatNumber(setup.a),
            })}
          </div>
        )}
      </Col>
      <Col lg={3}>
        <div className="border rounded p-3 bg-white">
          <h2 className="h6 mb-2">{t("common.results")}</h2>
          <div className="results-compact">
            {resultRows.map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <b>{value}</b>
              </div>
            ))}
            <p>{resultNote}</p>
          </div>
        </div>
        <div className="mt-3">
          <Button variant="outline-secondary" disabled={copying} onClick={() => void onCopyBlender()}>
            {copying ? t("config.copying") : t("config.copyModel")}
          </Button>
          <div className="small text-secondary mt-2">
            {t("geometry.blenderHelp")}
          </div>
          {copyNote && (
            <Alert
              variant={copyNote.kind}
              dismissible
            closeLabel={t("common.close")}
              className="py-2 px-3 small mt-2 mb-0"
              onClose={() => setCopyNote(null)}
            >
              {copyNote.text}
            </Alert>
          )}
        </div>
      </Col>
    </Row>
  );

  const fuelTab = (
    <Row className="g-4">
      <Col lg={7}>
        <div>
          {renderSlider("enrichment_pct", t("fuel.freshEnrichment"), displayValue("%"))}
          <div className="my-2">
            <Row className="g-2">
              <Col md={4}>
                <Metric label={t("fuel.burnup")} value={`${formatNumber(burnup, { group: true })} MWd/kgHM`} />
              </Col>
              <Col xs={6} md={4}>
                <Metric label={t("fuel.totalBurnTime")} value={burnupSummary.residence} />
              </Col>
              <Col xs={6} md={4}>
                <Metric label={t("fuel.reloadInterval")} value={burnupSummary.cycle} />
              </Col>
              <Col xs={6} md={6}>
                <Metric
                  label={t("fuel.enrichmentAfterReload")}
                  value={displayValue("%")(enrichmentAfterReload)}
                />
              </Col>
              <Col xs={6} md={6}>
                <Metric
                  label={t("fuel.enrichmentBeforeReload")}
                  value={displayValue("%")(enrichmentBeforeReload)}
                />
              </Col>
            </Row>
            <div className="small text-secondary mt-1">
              {burnupSummary.note ??
                t("fuel.burnupExplanation")}
            </div>
          </div>
          {renderSlider("packing_pct", t("fuel.packingFraction"), displayValue("%"))}
          {renderSlider("hm_particle_pct", t("fuel.hmFraction"), displayValue("%"))}
          {renderSlider("cylinder_diameter_mm", t("fuel.cylinderDiameter"), displayValue(" mm"))}
          {renderSlider("wall_margin_mm", t("fuel.wallMargin"), displayValue(" mm"))}
          {renderSlider("compact_spacing_mm", t("fuel.compactSpacing"), displayValue(" mm"))}
          <div className="control-heading fw-semibold">{t("fuel.reloadFraction")}</div>
          <div className="btn-group btn-group-sm" role="group" aria-label={t("fuel.reloadFraction")}>
            {RELOAD_FRACTIONS.map((fraction: ReloadFraction) => (
              <Button
                key={fraction}
                size="sm"
                variant={setup.reload_fraction === fraction ? "primary" : "outline-primary"}
                onClick={() => setSetup((prev) => ({ ...prev, reload_fraction: fraction }))}
              >
                {fraction}
              </Button>
            ))}
          </div>
        </div>
      </Col>
      <Col lg={5}>
        <CompactSection
          diameterMm={setup.cylinder_diameter_mm}
          wallMarginMm={setup.wall_margin_mm}
          spacingMm={setup.compact_spacing_mm}
          packingPct={setup.packing_pct}
          hmParticlePct={setup.hm_particle_pct}
          specs={specs}
          mixed={mixed}
        />
        <div className="small text-secondary mt-1 mb-3">
          {t("fuel.compactDescription")}
        </div>
        <LayerChart
          groups={groups}
          layerCm={layerCm}
          specs={specs}
          mixed={mixed}
          only={FUEL_ONLY}
          includeDisk={false}
          title={t("layers.fuel")}
          shieldModerator={setup.simulation.nsm_material}
        />
        <div className="small text-secondary mt-1">
          {t("fuel.trisoSummary", {
            particlePercent: formatNumber((triso.particleInCylinder * 100)),
            heavyMetalPercent: formatNumber((triso.hmFraction * 100)),
            thickness: formatNumber((setup.cylinder_diameter_mm / 10)),
            ratio: Number.isFinite(uo2ToGraphite) ? formatNumber(uo2ToGraphite) : "∞",
          })}
        </div>
      </Col>
    </Row>
  );

  const editorGroups: Array<[LayerGroupId, string]> = [
    ["disk", "Disk layer"],
    ...LAYER_GROUPS.filter(([id]) => id !== "fuel").flatMap(([id, title]): Array<[LayerGroupId, string]> =>
      id === "shield_moderator"
        ? [
            [id, title],
            ["inner_shield_moderator", "Inner neutron shield moderator"],
          ]
        : [[id, title]],
    ),
  ];

  const renderEditor = (id: LayerGroupId, title: string) => (
    <LayerEditor
      key={id}
      title={layerLabel(id, t)}
      fallback={id === "inner_shield_moderator" ? setup.simulation.nsm_material || "Graphite" : title}
      rows={groups[id]}
      lines={materialLines(groups[id], specs, mixed, setup.simulation.nsm_material, translation)}
      onChange={(rows) => setGroupRows(id, rows)}
      single={id === "inner_shield_moderator"}
      note={
        id === "inner_shield_moderator"
          ? t("layers.innerShieldHelp")
          : undefined
      }
    />
  );

  const designerTab = (
    <div className="designer-layout">
      <div>
        <div className="small text-secondary mb-2">
          {t("layers.designHelp", { sharedThickness: t("layers.sharedThickness") })}
        </div>
        {renderEditor(editorGroups[0][0], editorGroups[0][1])}
        {layerCm === null && (
          <Alert variant="warning">
            <Alert.Heading className="h6">{t("layers.matchTitle")}</Alert.Heading>
            {thicknessWarning(layerTotals, translation)}
          </Alert>
        )}
        {editorGroups.slice(1).map(([id, title]) => renderEditor(id, title))}
      </div>
      <LayerChart
        groups={groups}
        layerCm={layerCm}
        specs={specs}
        mixed={mixed}
        shieldModerator={setup.simulation.nsm_material}
      />
    </div>
  );

  const diskThicknessCm = useMemo(() => solidDiskThicknessCm(groups.disk), [groups.disk]);
  const fuelThicknessCm = useMemo(() => solidFuelThicknessCm(groups.fuel), [groups.fuel]);
  const shieldZones = useMemo(
    () =>
      computeLayoutForRatio(
        setup.a,
        (setup.a * setup.b_pct) / 100,
        setup.w,
        setup.ratio_pct / 100,
        setup.refl,
        setup.abs,
      ),
    [setup.a, setup.b_pct, setup.w, setup.ratio_pct, setup.refl, setup.abs],
  );
  const reflectorThicknessCm = useMemo(() => solidLayerThicknessCm(groups.reflector, 1), [groups.reflector]);
  const moderatorThicknessCm = useMemo(
    () => solidLayerThicknessCm(groups.shield_moderator, 1),
    [groups.shield_moderator],
  );
  const absorberThicknessCm = useMemo(
    () => solidLayerThicknessCm(groups.shield_absorber, 1),
    [groups.shield_absorber],
  );
  const heliumGaps = useMemo(() => diskHeliumGapsCm(groups.disk), [groups.disk]);
  const thermophotovoltaicsTab = (
    <ThermophotovoltaicsTab
      setup={setup}
      diskThicknessCm={diskThicknessCm}
      fuelGapCm={heliumGaps.fuelGapCm}
      tpvGapCm={heliumGaps.tpvGapCm}
      diskAreaM2={layout.totalArea}
      diskInnerRadiusM={layout.rInner}
      diskOuterRadiusM={layout.rOuter}
      fuelThicknessCm={fuelThicknessCm}
      fuelAreaM2={layout.fuelArea}
      fuelAngleRad={layout.fuelAngle}
      tpvAngleRad={layout.oppositeAngle}
      tpvAreaM2={oppositeArea}
      reflectorAreaM2={shieldZones.reflectorArea}
      moderatorAreaM2={shieldZones.gapArea}
      absorberAreaM2={shieldZones.absorberArea}
      reflectorThicknessCm={reflectorThicknessCm}
      moderatorThicknessCm={moderatorThicknessCm}
      absorberThicknessCm={absorberThicknessCm}
      operatingPoint={operatingPoint}
      renderSlider={renderSlider}
      onNumericChange={setNumber}
    />
  );

  const thermodynamicTab = (
    <ThermodynamicTab
      setup={setup}
      diskThicknessCm={diskThicknessCm}
      fuelGapCm={heliumGaps.fuelGapCm}
      tpvGapCm={heliumGaps.tpvGapCm}
      diskAreaM2={layout.totalArea}
      diskInnerRadiusM={layout.rInner}
      diskOuterRadiusM={layout.rOuter}
      fuelThicknessCm={fuelThicknessCm}
      fuelAreaM2={layout.fuelArea}
      fuelAngleRad={layout.fuelAngle}
      tpvAngleRad={layout.oppositeAngle}
      tpvAreaM2={oppositeArea}
      reflectorAreaM2={shieldZones.reflectorArea}
      moderatorAreaM2={shieldZones.gapArea}
      absorberAreaM2={shieldZones.absorberArea}
      reflectorThicknessCm={reflectorThicknessCm}
      moderatorThicknessCm={moderatorThicknessCm}
      absorberThicknessCm={absorberThicknessCm}
      operatingPoint={operatingPoint}
      reactorPowerKw={thermalPower}
      reactorElectricKw={stackPower}
      reactorDisks={(nSlices ?? 1) * columns}
      renderSlider={renderSlider}
      onNumericChange={setNumber}
    />
  );

  const onSimulationChange = (simulation: SimulationParams) => {
    setSetup((prev) => ({ ...prev, simulation }));
  };

  const simulationTab = (
    <SimulationTab
      params={setup.simulation}
      onChange={onSimulationChange}
      setup={withOperatingPoint(setup)}
      defaultThermalPowerMw={thermalPower == null ? null : thermalPower / 1000}
    />
  );

  const tabContent: Record<TabKey, React.ReactNode> = {
    overview: overviewTab,
    fuel: fuelTab,
    designer: designerTab,
    thermophotovoltaics: thermophotovoltaicsTab,
    thermodynamic: thermodynamicTab,
    powerplant: <PowerplantTab plant={powerplant} onPlantChange={setNumber} />,
    simulation: simulationTab,
    visualisation: <VisualisationTab />,
    compute: <ComputeTab />,
  };

  return (
    <div className="app-shell">
      <main className="app-main">
        <div className="app-main-header">
          <h1 className="h5 mb-0">{t("common.siteTitle")}</h1>
          <div className="config-toolbar">
            <ConfigSavesMenu
              names={savedNames}
              current={loadedCfg}
              onSelect={onSelectConfig}
              onRename={onRename}
              onDelete={onDelete}
              onCreate={() => void onCreate()}
            />
            <Button
              size="sm"
              variant="primary"
              title={loadedCfg ? t("config.saveNamed", { name: loadedCfg }) : t("config.saveConfiguration")}
              onClick={() => void onSave()}
            >
              {t("common.save")}
            </Button>
            <Button
              size="sm"
              variant="outline-secondary"
              className="language-switch"
              aria-label={t(language === "en" ? "common.switchFrench" : "common.switchEnglish")}
              onClick={() => setLanguage(language === "en" ? "fr" : "en")}
            >
              <span lang={language === "en" ? "fr" : "en"}>{language === "en" ? "Français" : "English"}</span>
            </Button>
            <AccountMenu username={username} onLogout={onLogout} />
          </div>
        </div>
        {notice && (
          <Alert
            variant={notice.kind}
            dismissible
            closeLabel={t("common.close")}
            className="py-2 px-3 small config-toolbar-notice"
            onClose={() => setNotice(null)}
          >
            {notice.text}
          </Alert>
        )}
        <Tabs
          activeKey={tab}
          onSelect={(key) => {
            if (isTabKey(key)) setTab(key);
          }}
          mountOnEnter
          // Keep mounted tabs alive so Simulation can keep streaming output.
          unmountOnExit={false}
          className="mb-0 app-main-tabs"
        >
          {TAB_KEYS.map((key) => (
            <Tab key={key} eventKey={key} title={t(TAB_LABELS[key])} className="pt-3">
              {tabContent[key]}
            </Tab>
          ))}
        </Tabs>
      </main>
    </div>
  );
};

const App: React.FC = () => {
  const [username, setUsername] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/session")
      .then(async (response) => {
        if (!response.ok) return null;
        const body = (await response.json()) as { username?: unknown };
        return typeof body.username === "string" ? body.username : null;
      })
      .catch(() => null)
      .then((name) => {
        if (!cancelled) setUsername(name);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (username === undefined) return <div className="login-screen" />;
  if (!username) return <LoginScreen onLoggedIn={setUsername} />;
  return (
    <Routes>
      <Route path="/" element={<Explorer username={username} onLogout={() => setUsername(null)} />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
};

export default App;
