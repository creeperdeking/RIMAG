import React from "react";
import { Form } from "react-bootstrap";
import "./PowerplantTab.css";

import { PLANT_FIELDS, formatPower, type PlantKey, type Setup } from "../configurations";
import {
  AIRBRIDGE_CELL_TEMPERATURE_C,
  INGAAS_CELL_TEMP_MAX_C,
  INGAAS_CELL_TEMP_MIN_C,
  ingaasEfficiencyAtCellTemp,
} from "../data/tpvEmpiricalLimits";

/**
 * Rated efficiencies of the electrical plant after the cells.
 * They are typical nameplate figures for this voltage class, not outputs of
 * the cell model: a 1500 V central inverter near 98.8%, a 1500 V to 32 kV
 * step-up transformer near 99.2%, and a 32 kV to 150 kV transformer near 99.6%.
 */
const INVERTER_EFFICIENCY = 0.988;
const MV_TRANSFORMER_EFFICIENCY = 0.992;
const HV_TRANSFORMER_EFFICIENCY = 0.996;
/** Fixed electrical draw for plant systems other than the listed fans and pumps. */
const OTHER_PLANT_LOAD_KW = 1000;
/** Assumed combined efficiency of the pump, drive, and motor. */
const PUMP_WIRE_TO_WATER_EFFICIENCY = 0.75;
/**
 * Induced-draft fan power per unit of heat rejected.
 * About 10–15 kW per MW for a counterflow mechanical-draft tower at a 4 °C
 * approach and a 5 K range; 12 kW/MW is the middle of that range.
 */
const FAN_KW_PER_WASTE_KW = 0.012;
/** Heat lost between the fuel and the cells, as a share of the heat that enters. */
const THERMAL_LOSS = 0.015;

type Props = {
  /** Stack thermal power in kW. Null when the layer pitch is undefined. */
  thermalKw: number | null;
  /** Total TPV surface in m² across both faces of all slices and columns. */
  tpvAreaM2: number | null;
  cellCoverage: number;
  /** Air-bridge efficiency at the model cell temperature, in percent. */
  cellEfficiencyPct: number;
  plantSettings: Pick<Setup, PlantKey>;
  onPlantChange: (key: PlantKey, value: number) => void;
};

const percent = (fraction: number): string => {
  if (fraction === 0) return "0%";
  const value = fraction * 100;
  const digits = value >= 10 ? 1 : value >= 1 ? 2 : 3;
  return `${value.toFixed(digits)}%`;
};

const powerOf = (thermalKw: number | null, fraction: number): string =>
  thermalKw === null ? "—" : formatPower(thermalKw * fraction);

/** Energy entering and leaving a stage, as shares of the original fuel heat. */
function conversion(input: number, efficiency: number) {
  const loss = input * (1 - efficiency);
  return { input, output: input - loss, loss };
}

function pumpPowerKw(flowLps: number, differentialKpa: number): number {
  // L/s × kPa gives watts of hydraulic power.
  return flowLps * differentialKpa / (1000 * PUMP_WIRE_TO_WATER_EFFICIENCY);
}

/** Specific heat of liquid water [kJ/kg·K]. One litre per second is one kilogram per second. */
const WATER_KJ_PER_KG_K = 4.186;
/** Both sides of the plate exchanger are sized for this water rise. */
const HX_RISE_K = 5;

type CoolingInputs = {
  wetBulbC: number;
  towerApproachC: number;
  hxApproachC: number;
  /** Area-specific resistance between the cell and cooling water [K·cm²/W]. */
  cellResistanceKCm2PerW: number;
};

type CoolingResult = {
  towerOutC: number;
  towerReturnC: number;
  supplyC: number;
  returnC: number;
  waterAvgC: number;
  flowLps: number;
  activeCellAreaM2: number | null;
  cellHeatFluxWPerCm2: number | null;
  tpvRiseC: number | null;
  cellTempC: number | null;
  /** Cell temperature passed to the measured efficiency coefficient, limited to 20–75 °C. */
  efficiencyTempC: number | null;
  wasteKw: number;
  fanKw: number;
  efficiencyPct: number;
};

/**
 * The plate exchanger is balanced: each side carries the same flow, sized so
 * the waste heat raises that water by 5 K. A mechanical-draft tower drives the
 * air with fans. Tower water leaves at the wet bulb plus the tower approach and
 * returns 5 K warmer. Cell-loop supply is
 * the tower water plus the exchanger approach, and the water in front of the
 * cell is the average of that supply and the 5 K warmer return. The rise
 * from water to cell depends on the heat flux through the active cell area.
 * Heat from uncovered surface goes straight to the cold plate water.
 */
function solveCooling(
  { thermalKw, tpvAreaM2, cellCoverage, cellEfficiencyPct: modelEfficiencyPct }: Props,
  inputs: CoolingInputs,
): CoolingResult {
  const towerOutC = inputs.wetBulbC + inputs.towerApproachC;
  const supplyC = towerOutC + inputs.hxApproachC;
  const activeCellAreaM2 = tpvAreaM2 == null ? null : tpvAreaM2 * cellCoverage;
  const heatToTpvKw = (thermalKw ?? 0) * (1 - THERMAL_LOSS);
  const heatToCellsKw = heatToTpvKw * cellCoverage;
  const heatToUncoveredKw = heatToTpvKw - heatToCellsKw;
  let efficiencyPct = modelEfficiencyPct;
  let wasteKw = 0;
  let flowLps = 0;
  let returnC = supplyC;
  let waterAvgC = supplyC;
  let cellHeatFluxWPerCm2: number | null = null;
  let tpvRiseC: number | null = null;
  let cellTempC: number | null = null;
  let efficiencyTempC: number | null = null;
  for (let pass = 0; pass < 16; pass += 1) {
    const cellWasteKw = heatToCellsKw * (1 - efficiencyPct / 100);
    wasteKw = cellWasteKw + heatToUncoveredKw;
    flowLps = wasteKw > 0 ? wasteKw / (WATER_KJ_PER_KG_K * HX_RISE_K) : 0;
    returnC = supplyC + (wasteKw > 0 ? HX_RISE_K : 0);
    waterAvgC = supplyC + (wasteKw > 0 ? HX_RISE_K / 2 : 0);
    if (activeCellAreaM2 == null || activeCellAreaM2 <= 0) break;
    // Convert kW/m² to W/cm² before applying the area-specific resistance.
    cellHeatFluxWPerCm2 = cellWasteKw / (10 * activeCellAreaM2);
    tpvRiseC = cellHeatFluxWPerCm2 * inputs.cellResistanceKCm2PerW;
    cellTempC = waterAvgC + tpvRiseC;
    efficiencyTempC = Math.min(INGAAS_CELL_TEMP_MAX_C, Math.max(INGAAS_CELL_TEMP_MIN_C, cellTempC));
    efficiencyPct = ingaasEfficiencyAtCellTemp(modelEfficiencyPct, efficiencyTempC);
  }
  return {
    towerOutC,
    towerReturnC: towerOutC + (wasteKw > 0 ? HX_RISE_K : 0),
    supplyC,
    returnC,
    waterAvgC,
    flowLps,
    activeCellAreaM2,
    cellHeatFluxWPerCm2,
    tpvRiseC,
    cellTempC,
    efficiencyTempC,
    wasteKw,
    fanKw: wasteKw * FAN_KW_PER_WASTE_KW,
    efficiencyPct,
  };
}

const degrees = (value: number): string => `${value.toFixed(1)} °C`;

const Knob: React.FC<{
  id: string;
  field: PlantKey;
  label: string;
  value: number;
  unit: string;
  onChange: Props["onPlantChange"];
}> = ({ id, field, label, value, unit, onChange }) => {
  const [min, max, step] = PLANT_FIELDS[field];
  return (
    <div className="powerplant-knob">
      <div className="d-flex justify-content-between gap-2">
        <label className="mb-0" htmlFor={id}>{label}</label>
        <span className="fw-semibold">{value.toFixed(1)} {unit}</span>
      </div>
      <Form.Range
        id={id}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(field, Number(event.target.value))}
      />
    </div>
  );
};

const equipment = {
  reactor: (
    <>
      <path className="plant-symbol-shell" d="M22 58V31a26 26 0 0 1 52 0v27zM74 39h13v19H74" />
      <path d="M22 31h52M22 51h52M29 36h5m29 0h5M78 45h5m-5 5h5" />
      <path className="plant-symbol-accent" d="M39 54V34h18v20z" />
      <path d="M45 37v13m6-13v13M16 58h76" />
    </>
  ),
  cells: (
    <>
      <path className="plant-symbol-shell" d="M19 48 28 16h52l-9 32zM19 48v5h52l9-32v-5M71 53l-10-5" />
      <path className="plant-symbol-accent" d="m25 43 6-22h43l-6 22z" />
      <path d="m40 21-6 22m17-22-6 22m17-22-6 22M28 32h43M32 53v5m28-5v5M27 58h39" />
    </>
  ),
  inverter: (
    <>
      <path className="plant-symbol-shell" d="M20 17h51l9 7v34H20zM71 17v41M20 51h51" />
      <rect className="plant-symbol-accent" x="27" y="24" width="36" height="20" rx="2" />
      <path d="M32 34h9m5 0c3-10 8 10 12 0M26 58v3m47-3v3M75 31h2m-2 5h2m-2 5h2" />
    </>
  ),
  transformer: (
    <>
      <path className="plant-symbol-shell" d="M22 29h55v26H22zM27 55v5m44-5v5M17 60h65M27 29V17h7v12m12 0V13h7v16m12 0V17h7v12" />
      <path className="plant-symbol-accent" d="M19 34h10v16H19zM70 34h10v16H70z" />
      <path d="M25 21h11m8-4h11m8 4h11M36 37v11m6-11v11m7-11v11m7-11v11m6-11v11" />
    </>
  ),
  grid: (
    <>
      <path className="plant-symbol-shell" d="m28 60 14-34V16l7-9 7 9v10l14 34M30 22l12-6h14l12 6zM25 34l14-6h20l14 6z" />
      <path d="m42 34 21 18H35l21-18M34 59l29-7M64 59l-29-7M30 22v5m38-5v5M25 34v5m48-5v5M23 60h52" />
    </>
  ),
  coldPlate: (
    <>
      <path className="plant-symbol-shell" d="m24 22 47 0 15 10v17l-15 7H24L12 46V30zM12 30l12 9h47l15-7M24 39v17m47-17v17" />
      <path className="plant-symbol-accent" d="M30 43h34v9H30z" />
      <path d="m22 30 55 0m-49 4h39M86 40h8m-8 9h8M32 47h28" />
    </>
  ),
  exchanger: (
    <>
      <path className="plant-symbol-shell" d="M25 16h45l10 7v29l-10 6H25zM70 16v42M19 25h6m-6 23h6m55-23h6m-6 23h6M30 58v4m34-4v4" />
      <rect className="plant-symbol-accent" x="32" y="23" width="31" height="28" rx="2" />
      <path d="m36 27 5 4-5 5 5 5-5 5m10-19 5 4-5 5 5 5-5 5m10-19 4 4-4 5 4 5-4 5" />
    </>
  ),
  tower: (
    <>
      <path className="plant-symbol-shell" d="M18 29h63v27H18zM18 29l11-7h42l10 7M34 22v-5h32v5M14 56h71v5H14z" />
      <path className="plant-symbol-accent" d="M24 35h51v15H24z" />
      <path d="M27 39h45m-45 4h45m-45 4h45M40 11c0-2 3-3 3-6m7 6c0-2 3-3 3-6m7 6c0-2 3-3 3-6" />
    </>
  ),
};

type EquipmentName = keyof typeof equipment;

function Equipment({ name }: { name: EquipmentName }) {
  return (
    <svg
      className="plant-symbol"
      viewBox="0 0 100 66"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {equipment[name]}
    </svg>
  );
}

function PlantStage({
  symbol,
  name,
  voltage,
  power,
  detail,
  link,
  stationTap = false,
}: {
  symbol: EquipmentName;
  name: string;
  voltage: string;
  power: string;
  detail: React.ReactNode;
  link?: "thermal" | "electric";
  stationTap?: boolean;
}) {
  return (
    <li className={`plant-stage plant-stage--${symbol}`}>
      <div className="plant-machine">
        <Equipment name={symbol} />
        {link && <span className={`plant-wire plant-wire--${link}`} aria-hidden="true" />}
      </div>
      {stationTap && <span className="plant-station-tap" aria-hidden="true" />}
      <h3>{name}</h3>
      <div className="plant-voltage">{voltage}</div>
      <strong className="plant-reading">{power}</strong>
      <div className="plant-detail">{detail}</div>
    </li>
  );
}

function WaterNode({
  symbol,
  name,
  children,
  next = false,
}: {
  symbol: EquipmentName;
  name: string;
  children: React.ReactNode;
  next?: boolean;
}) {
  return (
    <section className={`plant-water-node plant-water-node--${symbol}`}>
      <div className="plant-machine">
        <Equipment name={symbol} />
        {next && (
          <span className="plant-water-pipes" aria-hidden="true">
            <span className="plant-wire plant-wire--return" />
            <span className="plant-wire plant-wire--supply" />
          </span>
        )}
      </div>
      <h3>{name}</h3>
      <dl className="plant-water-readings">{children}</dl>
    </section>
  );
}

function Reading({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export const PowerplantTab: React.FC<Props> = (plant) => {
  const { thermalKw, cellEfficiencyPct, cellCoverage, plantSettings, onPlantChange } = plant;
  const {
    cooling_wet_bulb_c: wetBulbC,
    cooling_tower_approach_c: towerApproachC,
    cooling_exchanger_approach_c: hxApproachC,
    cooling_cell_resistance_k_cm2_per_w: cellResistanceKCm2PerW,
    cooling_primary_pump_kpa: primaryPumpKpa,
    cooling_secondary_pump_kpa: secondaryPumpKpa,
    disk_helium_pump_kw: heliumPumpKw,
  } = plantSettings;
  const cooling = solveCooling(plant, {
    wetBulbC,
    towerApproachC,
    hxApproachC,
    cellResistanceKCm2PerW,
  });

  const heat = conversion(1, 1 - THERMAL_LOSS);
  const cells = conversion(heat.output, cellCoverage * cooling.efficiencyPct / 100);
  const inverter = conversion(cells.output, INVERTER_EFFICIENCY);
  const mediumVoltage = conversion(inverter.output, MV_TRANSFORMER_EFFICIENCY);
  const highVoltage = conversion(mediumVoltage.output, HV_TRANSFORMER_EFFICIENCY);
  const fuelShare = (kw: number) => thermalKw != null && thermalKw > 0 ? kw / thermalKw : 0;
  const primaryPumpKw = pumpPowerKw(cooling.flowLps, primaryPumpKpa);
  const secondaryPumpKw = pumpPowerKw(cooling.flowLps, secondaryPumpKpa);
  const fanAndPumpLoadKw = cooling.fanKw + primaryPumpKw + secondaryPumpKw + heliumPumpKw;
  const totalLoadKw = fanAndPumpLoadKw + OTHER_PLANT_LOAD_KW;
  const grossGridKw = thermalKw == null ? null : thermalKw * highVoltage.output;
  const gridBalanceKw = grossGridKw == null ? null : grossGridKw - totalLoadKw;
  const exportKw = gridBalanceKw == null ? null : Math.max(0, gridBalanceKw);
  const importKw = gridBalanceKw == null ? 0 : Math.max(0, -gridBalanceKw);
  const afterFansAndPumpsShare = Math.max(0, highVoltage.output - fuelShare(fanAndPumpLoadKw));

  const power = (fraction: number) => powerOf(thermalKw, fraction);
  const heatRejected = thermalKw == null ? "—" : formatPower(cooling.wasteKw);
  const cellTemp = cooling.cellTempC == null ? "—" : degrees(cooling.cellTempC);
  const cellArea = cooling.activeCellAreaM2 == null
    ? "—"
    : `${cooling.activeCellAreaM2.toLocaleString(undefined, { maximumSignificantDigits: 4 })} m²`;
  const cellHeatFlux = cooling.cellHeatFluxWPerCm2 == null
    ? "—"
    : `${cooling.cellHeatFluxWPerCm2.toPrecision(3)} W/cm²`;
  const modelTempC = Number(AIRBRIDGE_CELL_TEMPERATURE_C.toFixed(2));
  const lossPercent = (loss: number, input: number) =>
    thermalKw != null && thermalKw > 0 && input > 0 ? percent(loss / input) : "—";
  const lossReading = (loss: number, input: number) => `${lossPercent(loss, input)} · ${power(loss)}`;
  const conversionDetail = (stage: ReturnType<typeof conversion>, efficiency: number) => (
    <>{percent(efficiency)} efficient <span className="plant-loss">Loss {lossReading(stage.loss, stage.input)}</span></>
  );

  return (
    <div className="powerplant">
      <section className="plant-board" aria-labelledby="plant-diagram-title">
        <header className="plant-board-header">
          <h2 id="plant-diagram-title">Plant schematic</h2>
          <div className="plant-legend" role="group" aria-label="Flow colors">
            <span><i className="plant-key--thermal" /> Heat</span>
            <span><i className="plant-key--electric" /> Electricity</span>
            <span><i className="plant-key--supply" /> Water supply</span>
            <span><i className="plant-key--return" /> Water return</span>
          </div>
        </header>
        <dl className="plant-totals">
          <div className="plant-total--thermal">
            <dt>Reactor thermal power</dt>
            <dd>{power(1)}</dd>
          </div>
          <div className="plant-total--cooling">
            <dt>Heat to cooling tower</dt>
            <dd>{heatRejected}</dd>
          </div>
          <div className="plant-total--electric">
            <dt>Net grid export</dt>
            <dd>
              {powerOf(exportKw, 1)}
              {thermalKw != null && thermalKw > 0 && <small>{percent(fuelShare(exportKw ?? 0))} of fuel heat</small>}
            </dd>
          </div>
        </dl>
        <p className="plant-scroll-hint">Scroll the diagram to follow the plant to the grid.</p>
        <div className="plant-scroll" tabIndex={0} role="region" aria-label="Plant flow diagram">
          <div className="plant-layout">
            <ol className="plant-process" aria-label="Fuel heat to the 150 kV grid" role="list">
              <PlantStage
                symbol="reactor"
                name="Reactor"
                voltage="Heat delivered to TPV"
                power={power(heat.output)}
                detail={<>Thermal loss <span className="plant-loss">{lossReading(heat.loss, heat.input)}</span></>}
                link="thermal"
              />
              <PlantStage
                symbol="cells"
                name="TPV cells"
                voltage="1,500 V DC"
                power={power(cells.output)}
                detail={
                  <>
                    {cooling.cellTempC == null ? "Cell temperature unavailable" : (
                      <>
                        {percent(cooling.efficiencyPct / 100)} cell efficiency
                        <span className="plant-loss">Cells at {cellTemp}</span>
                      </>
                    )}
                    <span className="plant-loss">To cooling {lossReading(cells.loss, cells.input)}</span>
                  </>
                }
                link="electric"
              />
              <PlantStage
                symbol="inverter"
                name="Inverter"
                voltage="1,500 V AC"
                power={power(inverter.output)}
                detail={conversionDetail(inverter, INVERTER_EFFICIENCY)}
                link="electric"
              />
              <PlantStage
                symbol="transformer"
                name="MV transformer"
                voltage="1,500 V → 32 kV"
                power={power(mediumVoltage.output)}
                detail={conversionDetail(mediumVoltage, MV_TRANSFORMER_EFFICIENCY)}
                link="electric"
              />
              <PlantStage
                symbol="transformer"
                name="HV transformer"
                voltage="32 kV → 150 kV"
                power={power(highVoltage.output)}
                detail={conversionDetail(highVoltage, HV_TRANSFORMER_EFFICIENCY)}
                link="electric"
                stationTap
              />
              <PlantStage
                symbol="grid"
                name="Grid"
                voltage="150 kV AC"
                power={powerOf(exportKw, 1)}
                detail="Net after plant loads"
              />
            </ol>
            <div className="plant-utilities">
              <div className="plant-cooling-label">
                <h3>Cooling circuit</h3>
                <strong className="plant-reading">{thermalKw == null ? "—" : `${cooling.flowLps.toFixed(0)} L/s`}</strong>
                <span>Per loop · {HX_RISE_K} K design rise</span>
              </div>
              <WaterNode symbol="coldPlate" name="TPV cold plate" next>
                <Reading label="Supply in" value={degrees(cooling.supplyC)} />
                <Reading label="Return out" value={degrees(cooling.returnC)} />
                <Reading label="Mean water" value={degrees(cooling.waterAvgC)} />
                <Reading label="Active cell area" value={cellArea} />
                <Reading label="Waste heat flux" value={cellHeatFlux} />
              </WaterNode>
              <WaterNode symbol="exchanger" name="Plate exchanger" next>
                <Reading label="Approach" value={degrees(hxApproachC)} />
                <Reading label="Heat transferred" value={heatRejected} />
              </WaterNode>
              <WaterNode symbol="tower" name="Cooling tower">
                <Reading label="Supply out" value={degrees(cooling.towerOutC)} />
                <Reading label="Return in" value={degrees(cooling.towerReturnC)} />
                <Reading label="Wet bulb" value={degrees(wetBulbC)} />
              </WaterNode>
              <section className="plant-station">
                <h3>Plant electrical loads</h3>
                <dl>
                  <Reading label="Cooling tower fans" value={lossReading(fuelShare(cooling.fanKw), highVoltage.output)} />
                  <Reading label="Primary pump (TPV)" value={lossReading(fuelShare(primaryPumpKw), highVoltage.output)} />
                  <Reading label="Secondary pump (tower)" value={lossReading(fuelShare(secondaryPumpKw), highVoltage.output)} />
                  <Reading label="Disk sustentation pump" value={`${lossPercent(fuelShare(heliumPumpKw), highVoltage.output)} · ${formatPower(heliumPumpKw)}`} />
                  <Reading label="Other plant loads" value={`${lossPercent(fuelShare(OTHER_PLANT_LOAD_KW), afterFansAndPumpsShare)} · ${formatPower(OTHER_PLANT_LOAD_KW)}`} />
                  {importKw > 0 && <Reading label="Grid import needed" value={formatPower(importKw)} />}
                  <Reading label="Total draw" value={grossGridKw == null
                    ? "—"
                    : `${lossPercent(fuelShare(totalLoadKw), highVoltage.output)} · ${formatPower(totalLoadKw)}`} />
                </dl>
              </section>
            </div>
          </div>
        </div>
        <p className="plant-loss-note">
          Loss percentages use the power entering each stage. The fixed plant draw is shown as a
          percentage of the power left after the fans and pumps.
        </p>
      </section>

      <section className="plant-controls" aria-labelledby="plant-controls-title">
        <h2 id="plant-controls-title">Plant settings</h2>
        <div className="plant-controls-grid">
          <Knob id="powerplant-wet-bulb" field="cooling_wet_bulb_c" label="Ambient wet bulb"
            value={wetBulbC} unit="°C" onChange={onPlantChange} />
          <Knob id="powerplant-tower-approach" field="cooling_tower_approach_c" label="Cooling tower approach"
            value={towerApproachC} unit="°C" onChange={onPlantChange} />
          <Knob id="powerplant-hx-approach" field="cooling_exchanger_approach_c" label="Plate exchanger approach"
            value={hxApproachC} unit="°C" onChange={onPlantChange} />
          <Knob id="powerplant-tpv-resistance" field="cooling_cell_resistance_k_cm2_per_w" label="Cell thermal resistance"
            value={cellResistanceKCm2PerW} unit="K·cm²/W" onChange={onPlantChange} />
          <Knob id="powerplant-primary-pump" field="cooling_primary_pump_kpa" label="TPV pump pressure rise"
            value={primaryPumpKpa} unit="kPa" onChange={onPlantChange} />
          <Knob id="powerplant-secondary-pump" field="cooling_secondary_pump_kpa" label="Tower pump pressure rise"
            value={secondaryPumpKpa} unit="kPa" onChange={onPlantChange} />
          <Knob id="powerplant-helium-pump" field="disk_helium_pump_kw" label="Helium pump electrical draw"
            value={heliumPumpKw} unit="kW" onChange={onPlantChange} />
        </div>
        {cooling.tpvRiseC != null && (
          <div className="plant-cell-note">
            Cell temperature rise above the mean water temperature is
            {" "}{Number(cooling.tpvRiseC.toPrecision(2))} K.
            {cooling.efficiencyTempC != null && cooling.efficiencyTempC !== cooling.cellTempC &&
              ` The efficiency calculation uses the fit limit of ${degrees(cooling.efficiencyTempC)}.`}
          </div>
        )}
        <details className="plant-assumptions">
          <summary>Model assumptions</summary>
          <p>
            The model spreads incoming heat uniformly over both TPV faces. Only the area covered by
            cells produces electricity. Heat from the uncovered area goes directly to the cold plate
            water. The cell temperature rise is the waste heat flux through the active cell area
            multiplied by the area-specific cell-to-water resistance.
          </p>
          <p>
            The water loops on both sides of the plate exchanger use the same flow, sized for a
            {" "}{HX_RISE_K} K rise at the current heat load. The mechanical draft tower uses
            {" "}{FAN_KW_PER_WASTE_KW * 1000} kW of fan power per MW of rejected heat. Other plant loads
            draw a fixed {formatPower(OTHER_PLANT_LOAD_KW)}. Inverter and
            transformer efficiencies are typical rated values.
          </p>
          <p>
            Water pump electricity is flow times pressure rise divided by
            {" "}{percent(PUMP_WIRE_TO_WATER_EFFICIENCY)} wire-to-water efficiency.
            Set each pump to the differential pressure it must overcome at the modeled flow,
            including any lift from the tower basin to the water distribution system.
          </p>
          <p>
            The Pneumatic Disk Sustentation Circuit supplies helium beneath the disks to support
            them and keep them rotating slowly. Its pump load is entered directly as electrical draw.
          </p>
          <p>
            The Roy-Layinde et al. air-bridge model (Joule 8, 2135, 2024) gives
            {" "}{percent(cellEfficiencyPct / 100)} cell efficiency at {modelTempC} °C.
            The relative temperature coefficient is −0.462 %/K, normalized to 20 °C
            (Solar Energy Materials and Solar Cells 236, 111523, 2022, Table 1). The fit
            covers {INGAAS_CELL_TEMP_MIN_C}–{INGAAS_CELL_TEMP_MAX_C} °C at an emitter
            temperature of 1160 °C.
          </p>
        </details>
      </section>
    </div>
  );
};
