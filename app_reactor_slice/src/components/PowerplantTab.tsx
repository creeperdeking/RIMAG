import React, { useState } from "react";
import { Form } from "react-bootstrap";

import { formatPower } from "../configurations";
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
/** Heat lost between the fuel and the cells, as a share of the heat that enters. */
const THERMAL_LOSS = 0.015;

type Stage = {
  title: string;
  /** Energy leaving this stage divided by the energy entering it. */
  efficiency: number;
  /** What the energy leaving this stage is. */
  carries: "heat" | "electricity";
};

type Step = Stage & {
  /** Share of the original fuel heat still carried after this stage. */
  remaining: number;
  /** Share of the original fuel heat lost inside this stage. */
  loss: number;
  /** Share of the original fuel heat that is electricity after this stage. */
  electricity: number;
};

type Props = {
  /** Stack heat absorbed by the cells, in kW. Null when the layer pitch is undefined. */
  thermalKw: number | null;
  /** Air-bridge efficiency at the model cell temperature, in percent. */
  cellEfficiencyPct: number;
};

const percent = (fraction: number): string => {
  if (fraction === 0) return "0%";
  const value = fraction * 100;
  const digits = value >= 10 ? 1 : value >= 1 ? 2 : 3;
  return `${value.toFixed(digits)}%`;
};

const powerOf = (thermalKw: number | null, fraction: number): string =>
  thermalKw === null ? "—" : formatPower(thermalKw * fraction);

const stepsFrom = (cellEfficiencyPct: number): Step[] => {
  const stages: Stage[] = [
    { title: "Thermal loss", efficiency: 1 - THERMAL_LOSS, carries: "heat" },
    { title: "TPV cells · 25 °C · 1500 V", efficiency: cellEfficiencyPct / 100, carries: "electricity" },
    { title: "DC to AC · 1500 V", efficiency: INVERTER_EFFICIENCY, carries: "electricity" },
    { title: "Transformer · 1500 V to 32 kV", efficiency: MV_TRANSFORMER_EFFICIENCY, carries: "electricity" },
    { title: "Transformer · 32 kV to 150 kV", efficiency: HV_TRANSFORMER_EFFICIENCY, carries: "electricity" },
  ];
  let entered = 1;
  let electricity = 0;
  return stages.map((stage) => {
    const remaining = entered * stage.efficiency;
    const loss = entered - remaining;
    entered = remaining;
    electricity = stage.carries === "electricity" ? remaining : 0;
    return { ...stage, remaining, loss, electricity };
  });
};

const Bar: React.FC<{ remaining: number; loss: number; carries: Stage["carries"] }> = ({
  remaining,
  loss,
  carries,
}) => (
  <div className="powerplant-bar" aria-hidden="true">
    <span
      className={carries === "heat" ? "powerplant-bar-heat" : "powerplant-bar-kept"}
      style={{ width: `${remaining * 100}%` }}
    />
    <span className="powerplant-bar-loss" style={{ width: `${loss * 100}%` }} />
  </div>
);

/** Specific heat of liquid water [kJ/kg·K]. One litre per second is one kilogram per second. */
const WATER_KJ_PER_KG_K = 4.186;

type CoolingInputs = {
  wetBulbC: number;
  towerApproachC: number;
  hxApproachC: number;
  flowLps: number;
  insulationCPerMw: number;
};

type CoolingResult = {
  towerOutC: number;
  supplyC: number;
  returnC: number;
  waterAvgC: number;
  insulationRiseC: number;
  cellTempC: number;
  /** Cell temperature passed to the measured efficiency coefficient, limited to 20–75 °C. */
  efficiencyTempC: number;
  wasteKw: number;
  efficiencyPct: number;
};

/**
 * Tower water leaves at wet bulb plus the tower approach. The plate exchanger
 * delivers cell-loop water warmer than that by its own approach. The cell-loop
 * flow turns the waste heat into a rise, and the average of supply and return
 * is the water in front of the cell. Insulation adds Q times its rise per MW.
 * Waste heat depends on cell efficiency, so the two are solved together.
 */
function solveCooling(
  thermalKw: number | null,
  modelEfficiencyPct: number,
  inputs: CoolingInputs,
): CoolingResult {
  const towerOutC = inputs.wetBulbC + inputs.towerApproachC;
  const supplyC = towerOutC + inputs.hxApproachC;
  let efficiencyPct = modelEfficiencyPct;
  let wasteKw = 0;
  let returnC = supplyC;
  let waterAvgC = supplyC;
  let insulationRiseC = 0;
  let cellTempC = supplyC;
  let efficiencyTempC = supplyC;
  for (let pass = 0; pass < 16; pass += 1) {
    const heatToCellsKw = thermalKw == null ? 0 : thermalKw * (1 - THERMAL_LOSS);
    wasteKw = heatToCellsKw * (1 - efficiencyPct / 100);
    const riseC = inputs.flowLps > 0 ? wasteKw / (inputs.flowLps * WATER_KJ_PER_KG_K) : 0;
    returnC = supplyC + riseC;
    waterAvgC = supplyC + riseC / 2;
    insulationRiseC = (wasteKw / 1000) * inputs.insulationCPerMw;
    cellTempC = waterAvgC + insulationRiseC;
    efficiencyTempC = Math.min(INGAAS_CELL_TEMP_MAX_C, Math.max(INGAAS_CELL_TEMP_MIN_C, cellTempC));
    efficiencyPct = ingaasEfficiencyAtCellTemp(modelEfficiencyPct, efficiencyTempC);
  }
  return {
    towerOutC,
    supplyC,
    returnC,
    waterAvgC,
    insulationRiseC,
    cellTempC,
    efficiencyTempC,
    wasteKw,
    efficiencyPct,
  };
}

const degrees = (value: number): string => `${value.toFixed(1)} °C`;

const Knob: React.FC<{
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  unit: string;
  digits?: number;
  onChange: (value: number) => void;
}> = ({ id, label, min, max, step, value, unit, digits = 1, onChange }) => (
  <div className="powerplant-knob">
    <div className="d-flex justify-content-between gap-2">
      <label className="mb-0" htmlFor={id}>{label}</label>
      <span className="fw-semibold">{value.toFixed(digits)} {unit}</span>
    </div>
    <Form.Range
      id={id}
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
    />
  </div>
);

export const PowerplantTab: React.FC<Props> = ({ thermalKw, cellEfficiencyPct }) => {
  const [wetBulbC, setWetBulbC] = useState(12);
  const [towerApproachC, setTowerApproachC] = useState(4);
  const [hxApproachC, setHxApproachC] = useState(2);
  const [flowLps, setFlowLps] = useState(110);
  const [insulationCPerMw, setInsulationCPerMw] = useState(0.5);
  const cooling = solveCooling(thermalKw, cellEfficiencyPct, {
    wetBulbC,
    towerApproachC,
    hxApproachC,
    flowLps,
    insulationCPerMw,
  });
  const cellTempC = cooling.cellTempC;
  const efficiencyPct = cooling.efficiencyPct;
  const steps = stepsFrom(efficiencyPct).map((step) =>
    step.title.startsWith("TPV cells")
      ? { ...step, title: `TPV cells · ${cellTempC.toFixed(1)} °C · 1500 V` }
      : step,
  );
  const grid = steps[steps.length - 1];
  const modelTempC = Number(AIRBRIDGE_CELL_TEMPERATURE_C.toFixed(2));

  return (
    <div className="powerplant">
      <div className="border rounded p-3 bg-white mb-3">
        <h2 className="h6 mb-1">Cell cooling</h2>
        <p className="small text-secondary mb-3">
          The cooling tower sets the cold water. The plate exchanger lifts the cell-loop supply above
          that water, and the cell-loop flow spreads the waste heat between supply and return. Their
          average is the water in front of the cell. The insulation then adds its own rise, and that is
          the cell temperature. The waste heat is the heat that reaches the cells and is not converted
          to electricity, so it is solved together with the cell efficiency.
        </p>
        <ol className="powerplant-chain">
          <li className="powerplant-step">
            <div className="powerplant-step-head">
              <strong>Cooling tower</strong>
              <span className="ms-auto">Cold water <strong>{degrees(cooling.towerOutC)}</strong></span>
            </div>
            <Knob
              id="powerplant-wet-bulb"
              label="Wet bulb"
              min={0}
              max={35}
              step={0.5}
              value={wetBulbC}
              unit="°C"
              onChange={setWetBulbC}
            />
            <Knob
              id="powerplant-tower-approach"
              label="Approach above the wet bulb"
              min={1}
              max={12}
              step={0.5}
              value={towerApproachC}
              unit="°C"
              onChange={setTowerApproachC}
            />
          </li>
          <li className="powerplant-step">
            <div className="powerplant-step-head">
              <strong>Water–water plate heat exchanger</strong>
              <span className="ms-auto">Supply <strong>{degrees(cooling.supplyC)}</strong></span>
            </div>
            <Knob
              id="powerplant-hx-approach"
              label="Approach above the tower water"
              min={0.5}
              max={10}
              step={0.5}
              value={hxApproachC}
              unit="°C"
              onChange={setHxApproachC}
            />
            <Knob
              id="powerplant-cell-flow"
              label="Cell-loop flow"
              min={20}
              max={800}
              step={10}
              value={flowLps}
              unit="L/s"
              digits={0}
              onChange={setFlowLps}
            />
            <div className="powerplant-figures">
              <span>Return <strong>{degrees(cooling.returnC)}</strong></span>
              <span className="text-secondary">Waste heat {powerOf(cooling.wasteKw, 1)}</span>
            </div>
          </li>
          <li className="powerplant-step">
            <div className="powerplant-step-head">
              <strong>Water in front of the cell</strong>
              <span className="ms-auto">Average <strong>{degrees(cooling.waterAvgC)}</strong></span>
            </div>
            <div className="small text-secondary mb-0">
              Average of the supply, {degrees(cooling.supplyC)}, and the return, {degrees(cooling.returnC)}.
            </div>
          </li>
          <li className="powerplant-step">
            <div className="powerplant-step-head">
              <strong>Cell insulation</strong>
              <span className="ms-auto">Cell <strong>{degrees(cellTempC)}</strong></span>
            </div>
            <Knob
              id="powerplant-insulation"
              label="Rise per MW of waste heat"
              min={0}
              max={15}
              step={0.1}
              value={insulationCPerMw}
              unit="°C/MW"
              onChange={setInsulationCPerMw}
            />
            <div className="small text-secondary">
              Rise across the insulation <strong>{degrees(cooling.insulationRiseC)}</strong>
              <span> above the water average.</span>
            </div>
          </li>
        </ol>
        <div className="small mt-3 mb-2">
          Cell efficiency <strong>{percent(efficiencyPct / 100)}</strong>
          <span className="text-secondary">
            {" "}
            at {degrees(cellTempC)}
            {cooling.efficiencyTempC !== cellTempC
              ? `, with the coefficient applied at ${degrees(cooling.efficiencyTempC)}`
              : ""}
            {" "}
            · the air-bridge model gives {percent(cellEfficiencyPct / 100)} at {modelTempC} °C
          </span>
        </div>
        <p className="small text-secondary mb-0">
          The model is Roy-Layinde et al., Joule 8, 2135 (2024), solved at {modelTempC} °C. The cell
          temperature uses their measured relative efficiency coefficient of −0.462 %/K, normalized to
          20 °C (Solar Energy Materials and Solar Cells 236, 111523, 2022, Table 1). That fit covers
          20 °C to 75 °C with the emitter at 1160 °C.
        </p>
      </div>
      <div className="border rounded p-3 bg-white mb-3">
        <div className="d-flex flex-wrap justify-content-between gap-3">
          <div>
            <h2 className="h6 mb-1">Fuel to the 150 kV grid</h2>
            <p className="small text-secondary mb-0">
              The original energy is the fuel heat. A thermal loss of 1.5% leaves before the cells, and the
              cell step converts the heat that remains at the efficiency for the cell temperature from the cooling chain.
              The inverter and both transformers use typical rated efficiencies for a 1500 V plant: 98.8%,
              99.2%, and 99.6%.
            </p>
          </div>
          <div className="powerplant-grid">
            <div className="small text-secondary">Electricity at 150 kV</div>
            <div className="fs-4 fw-semibold">{percent(grid.remaining)}</div>
            <div className="small">of the fuel heat · {powerOf(thermalKw, grid.remaining)}</div>
          </div>
        </div>
        <div className="powerplant-legend small text-secondary mt-3">
          <span><i className="powerplant-swatch powerplant-swatch-heat" /> heat remaining</span>
          <span><i className="powerplant-swatch powerplant-swatch-kept" /> electricity remaining</span>
          <span><i className="powerplant-swatch powerplant-swatch-loss" /> lost at this step</span>
          <span><i className="powerplant-swatch powerplant-swatch-gone" /> already lost</span>
        </div>
      </div>

      <ol className="powerplant-chain">
        <li className="powerplant-step">
          <div className="powerplant-step-head">
            <span className="powerplant-index">Fuel</span>
            <strong>Fuel heat</strong>
          </div>
          <div className="powerplant-bar" aria-hidden="true">
            <span className="powerplant-bar-heat" style={{ width: "100%" }} />
          </div>
          <div className="powerplant-figures">
            <span>Original energy</span>
            <strong>100%</strong>
            <span>{powerOf(thermalKw, 1)}</span>
          </div>
        </li>
        {steps.map((step) => (
          <li key={step.title} className="powerplant-step">
            <div className="powerplant-step-head">
              <span className="powerplant-index">keeps {percent(step.efficiency)}</span>
              <strong>{step.title}</strong>
            </div>
            <Bar remaining={step.remaining} loss={step.loss} carries={step.carries} />
            <div className="powerplant-figures">
              <span>
                Lost here <strong>{percent(step.loss)}</strong>
                <span className="text-secondary"> · {powerOf(thermalKw, step.loss)}</span>
              </span>
              {step.carries === "heat" && (
                <span>
                  Heat remaining <strong>{percent(step.remaining)}</strong>
                  <span className="text-secondary"> · {powerOf(thermalKw, step.remaining)}</span>
                </span>
              )}
              <span>
                Still electricity <strong>{percent(step.electricity)}</strong>
                <span className="text-secondary"> · {powerOf(thermalKw, step.electricity)}</span>
              </span>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
};
