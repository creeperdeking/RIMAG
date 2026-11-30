import React from "react";

import { formatPower } from "../configurations";

/**
 * Rated efficiencies of the electrical plant after the cells.
 * They are typical nameplate figures for this voltage class, not outputs of
 * the cell model: a 1500 V central inverter near 98.8%, a 1500 V to 32 kV
 * step-up transformer near 99.2%, and a 32 kV to 150 kV transformer near 99.6%.
 */
const INVERTER_EFFICIENCY = 0.988;
const MV_TRANSFORMER_EFFICIENCY = 0.992;
const HV_TRANSFORMER_EFFICIENCY = 0.996;

type Stage = {
  title: string;
  /** Electricity leaving this stage divided by the energy entering it. */
  efficiency: number;
};

type Step = Stage & {
  /** Share of the original fuel heat that is still electricity after this stage. */
  remaining: number;
  /** Share of the original fuel heat lost inside this stage. */
  loss: number;
};

type Props = {
  /** Stack heat absorbed by the cells, in kW. Null when the layer pitch is undefined. */
  thermalKw: number | null;
  /** Cell efficiency: electricity divided by heat absorbed by the cells, in percent. */
  cellEfficiencyPct: number;
};

const percent = (fraction: number): string => {
  const value = fraction * 100;
  const digits = value >= 10 ? 1 : value >= 1 ? 2 : 3;
  return `${value.toFixed(digits)}%`;
};

const powerOf = (thermalKw: number | null, fraction: number): string =>
  thermalKw === null ? "—" : formatPower(thermalKw * fraction);

const stepsFrom = (cellEfficiencyPct: number): Step[] => {
  const stages: Stage[] = [
    { title: "TPV cells · 25 °C · 1500 V", efficiency: cellEfficiencyPct / 100 },
    { title: "DC to AC · 1500 V", efficiency: INVERTER_EFFICIENCY },
    { title: "Transformer · 1500 V to 32 kV", efficiency: MV_TRANSFORMER_EFFICIENCY },
    { title: "Transformer · 32 kV to 150 kV", efficiency: HV_TRANSFORMER_EFFICIENCY },
  ];
  let entered = 1;
  return stages.map((stage) => {
    const remaining = entered * stage.efficiency;
    const loss = entered - remaining;
    entered = remaining;
    return { ...stage, remaining, loss };
  });
};

const Bar: React.FC<{ remaining: number; loss: number }> = ({ remaining, loss }) => (
  <div className="powerplant-bar" aria-hidden="true">
    <span className="powerplant-bar-kept" style={{ width: `${remaining * 100}%` }} />
    <span className="powerplant-bar-loss" style={{ width: `${loss * 100}%` }} />
  </div>
);

export const PowerplantTab: React.FC<Props> = ({ thermalKw, cellEfficiencyPct }) => {
  const steps = stepsFrom(cellEfficiencyPct);
  const grid = steps[steps.length - 1];

  return (
    <div className="powerplant">
      <div className="border rounded p-3 bg-white mb-3">
        <div className="d-flex flex-wrap justify-content-between gap-3">
          <div>
            <h2 className="h6 mb-1">Fuel to the 150 kV grid</h2>
            <p className="small text-secondary mb-0">
              The original energy is the heat the cells absorb from the fuel. Each step shows the heat lost
              there and the share of that original heat that is still electricity afterwards. The cell step uses
              the efficiency from the thermophotovoltaics tab. The inverter and both transformers use typical
              rated efficiencies for a 1500 V plant: 98.8%, 99.2%, and 99.6%.
            </p>
          </div>
          <div className="powerplant-grid">
            <div className="small text-secondary">Electricity at 150 kV</div>
            <div className="fs-4 fw-semibold">{percent(grid.remaining)}</div>
            <div className="small">of the fuel heat · {powerOf(thermalKw, grid.remaining)}</div>
          </div>
        </div>
        <div className="powerplant-legend small text-secondary mt-3">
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
            <span className="powerplant-bar-fuel" />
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
            <Bar remaining={step.remaining} loss={step.loss} />
            <div className="powerplant-figures">
              <span>
                Lost here <strong>{percent(step.loss)}</strong>
                <span className="text-secondary"> · {powerOf(thermalKw, step.loss)}</span>
              </span>
              <span>
                Still electricity <strong>{percent(step.remaining)}</strong>
                <span className="text-secondary"> · {powerOf(thermalKw, step.remaining)}</span>
              </span>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
};
