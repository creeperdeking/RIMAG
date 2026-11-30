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

export const PowerplantTab: React.FC<Props> = ({ thermalKw, cellEfficiencyPct }) => {
  const [cellTempC, setCellTempC] = useState(25);
  const efficiencyPct = ingaasEfficiencyAtCellTemp(cellEfficiencyPct, cellTempC);
  const steps = stepsFrom(efficiencyPct).map((step) =>
    step.title.startsWith("TPV cells")
      ? { ...step, title: `TPV cells · ${cellTempC} °C · 1500 V` }
      : step,
  );
  const grid = steps[steps.length - 1];
  const modelTempC = Number(AIRBRIDGE_CELL_TEMPERATURE_C.toFixed(2));

  return (
    <div className="powerplant">
      <div className="border rounded p-3 bg-white mb-3">
        <div className="d-flex flex-wrap justify-content-between align-items-baseline gap-2">
          <label className="fw-semibold mb-0" htmlFor="powerplant-cell-temp">
            InGaAs cell temperature
          </label>
          <span className="fw-semibold">{cellTempC} °C</span>
        </div>
        <Form.Range
          id="powerplant-cell-temp"
          min={INGAAS_CELL_TEMP_MIN_C}
          max={INGAAS_CELL_TEMP_MAX_C}
          step={1}
          value={cellTempC}
          onChange={(event) => setCellTempC(Number(event.target.value))}
        />
        <div className="small mb-2">
          Cell efficiency <strong>{percent(efficiencyPct / 100)}</strong>
          <span className="text-secondary">
            {" "}
            · the air-bridge model gives {percent(cellEfficiencyPct / 100)} at {modelTempC} °C
          </span>
        </div>
        <p className="small text-secondary mb-0">
          The model is Roy-Layinde et al., Joule 8, 2135 (2024), solved at {modelTempC} °C. Moving the
          cell temperature uses their measured relative efficiency coefficient of −0.462 %/K, normalized
          to 20 °C (Solar Energy Materials and Solar Cells 236, 111523, 2022, Table 1). In that table
          −0.177 %/K is the fill factor, not the efficiency. The fit is for cells from 20 °C to 75 °C with
          the emitter at 1160 °C, and the coefficient depends on the emitter temperature. It matches the
          −0.467 %/K power coefficient of a 0.75 eV InGaAs cell under a 1500 K blackbody (Wilt et al.,
          AIP Conf. Proc. 321, 210, 1995).
        </p>
      </div>
      <div className="border rounded p-3 bg-white mb-3">
        <div className="d-flex flex-wrap justify-content-between gap-3">
          <div>
            <h2 className="h6 mb-1">Fuel to the 150 kV grid</h2>
            <p className="small text-secondary mb-0">
              The original energy is the fuel heat. A thermal loss of 1.5% leaves before the cells, and the
              cell step converts the heat that remains at the efficiency for the cell temperature set above.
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
