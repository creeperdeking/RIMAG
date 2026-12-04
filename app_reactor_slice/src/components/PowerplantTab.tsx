import { useTranslation } from "../i18n/LanguageProvider";
import React, { useState } from "react";
import { Form } from "react-bootstrap";
import "./PowerplantTab.css";
import { TpvColdPlateModal } from "./TpvColdPlateModal";

import { PLANT_FIELDS, type PlantKey, type PowerKind } from "../configurations";
import {
  AIRBRIDGE_CELL_TEMPERATURE_C,
  INGAAS_CELL_TEMP_MAX_C,
  INGAAS_CELL_TEMP_MIN_C,
} from "../data/tpvEmpiricalLimits";
import {
  INVERTER_STATION,
  COLLECTOR_VOLTAGE_KV,
  GRID_VOLTAGE_KV,
  MV_TRANSFORMER_EFFICIENCY,
  HV_TRANSFORMER_EFFICIENCY,
  OTHER_PLANT_LOAD_KW,
  PUMP_WIRE_TO_WATER_EFFICIENCY,
  FAN_KW_PER_WASTE_KW,
  HX_RISE_K,
  type calculatePowerplant,
} from "../powerplant";

type Plant = ReturnType<typeof calculatePowerplant>;

type Props = {
  plant: Plant;
  onPlantChange: (key: PlantKey, value: number) => void;
};

const Knob: React.FC<{
  id: string;
  field: PlantKey;
  label: string;
  value: number;
  unit: string;
  onChange: Props["onPlantChange"];
}> = ({ id, field, label, value, unit, onChange }) => {
  const { formatNumber } = useTranslation();
  const [min, max, step] = PLANT_FIELDS[field];
  return (
    <div className="powerplant-knob">
      <div className="d-flex justify-content-between gap-2">
        <label className="mb-0" htmlFor={id}>{label}</label>
        <span className="fw-semibold">{formatNumber(value)} {unit}</span>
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
  onOpen,
}: {
  symbol: EquipmentName;
  name: string;
  children: React.ReactNode;
  next?: boolean;
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section className={`plant-water-node plant-water-node--${symbol}`}>
      {onOpen ? (
        <button type="button" className="plant-node-trigger" aria-haspopup="dialog"
          aria-label={t("coldPlate.openCrossSection", { name: name })} onClick={onOpen}>
          <span className="plant-machine"><Equipment name={symbol} /></span>
          <span className="plant-node-title">{name} <span aria-hidden="true">↗</span></span>
        </button>
      ) : (
        <>
          <div className="plant-machine"><Equipment name={symbol} /></div>
          <h3>{name}</h3>
        </>
      )}
      {next && (
        <span className="plant-water-pipes" aria-hidden="true">
          <span className="plant-wire plant-wire--return" />
          <span className="plant-wire plant-wire--supply" />
        </span>
      )}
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

export const PowerplantTab: React.FC<Props> = ({ plant, onPlantChange }) => {
  const { rich, t, formatNumber, formatPower, language } = useTranslation();
  const percent = (fraction: number) => `${formatNumber(fraction * 100)}${language === "fr" ? " %" : "%"}`;
  const degrees = (value: number) => `${formatNumber(value)} °C`;
  const [coldPlateOpen, setColdPlateOpen] = useState(false);
  const {
    thermalKw, cellEfficiencyPct, plantSettings, cooling, heat, cells, inverter,
    mediumVoltage, containerCount, highVoltage, fuelShare, primaryPumpKw, secondaryPumpKw,
    totalLoadKw, grossGridKw, exportKw, importKw, afterFansAndPumpsShare, cellResistance,
  } = plant;
  const {
    cooling_wet_bulb_c: wetBulbC,
    cooling_tower_approach_c: towerApproachC,
    cooling_exchanger_approach_c: hxApproachC,
    cooling_primary_pump_kpa: primaryPumpKpa,
    cooling_secondary_pump_kpa: secondaryPumpKpa,
    disk_helium_pump_kw: heliumPumpKw,
  } = plantSettings;
  const formatRating = (value: number) => formatNumber(value, { fractionDigits: 0, group: true });
  const [mpptMinV, mpptMaxV] = INVERTER_STATION.mpptRangeV;
  const inverterVoltage = `${formatRating(INVERTER_STATION.inverterOutputV)} V`;
  const collectorVoltage = `${formatRating(COLLECTOR_VOLTAGE_KV)} kV`;
  const gridVoltage = `${formatRating(GRID_VOLTAGE_KV)} kV`;
  const containerRating = `${formatRating(INVERTER_STATION.ratedKva)} kVA`;
  const power = (fraction: number, kind: PowerKind) =>
    formatPower(thermalKw === null ? null : thermalKw * fraction, kind);
  const heatRejected = formatPower(thermalKw === null ? null : cooling.wasteKw, "thermal");
  const gridExport = formatPower(exportKw, "electric");
  const cellTemp = cooling.cellTempC == null ? "—" : degrees(cooling.cellTempC);
  const cellArea = cooling.activeCellAreaM2 == null
    ? "—"
    : `${formatNumber(cooling.activeCellAreaM2, { group: true })} m²`;
  const cellHeatFlux = cooling.cellHeatFluxWPerCm2 == null
    ? "—"
    : `${formatNumber(cooling.cellHeatFluxWPerCm2)} W/cm²`;
  const modelTempC = formatNumber(AIRBRIDGE_CELL_TEMPERATURE_C);
  const lossPercent = (loss: number, input: number) =>
    thermalKw != null && thermalKw > 0 && input > 0 ? percent(loss / input) : "—";
  const lossReading = (loss: number, input: number, kind: PowerKind) =>
    `${lossPercent(loss, input)} · ${power(loss, kind)}`;
  const conversionDetail = (
    stage: Plant["inverter"],
    efficiency: number,
    label: "plant.conversionEfficiency" | "plant.peakConversionEfficiency" = "plant.conversionEfficiency",
  ) => (
    <>{rich(label, {
      efficiency: percent(efficiency),
      loss: <span className="plant-loss">{t("plant.loss", { value: lossReading(stage.loss, stage.input, "electric") })}</span>,
    })}</>
  );

  return (
    <div className="powerplant">
      <section className="plant-board" aria-label={t("plant.schematic")}>
        <dl className="plant-totals">
          <div className="plant-total--thermal">
            <dt>{t("plant.reactorThermalPower")}</dt>
            <dd>{power(1, "thermal")}</dd>
          </div>
          <div className="plant-total--cooling">
            <dt>{t("plant.heatToTower")}</dt>
            <dd>{heatRejected}</dd>
          </div>
          <div className="plant-total--electric">
            <dt>{t("plant.netExport")}</dt>
            <dd>
              {gridExport}
              {thermalKw != null && thermalKw > 0 && <small>{t("plant.fuelHeatShare", { share: percent(fuelShare(exportKw ?? 0)) })}</small>}
            </dd>
          </div>
        </dl>
        <p className="plant-scroll-hint">{t("plant.scrollHint")}</p>
        <div className="plant-scroll" tabIndex={0} role="region" aria-label={t("plant.flowDiagram")}>
          <div className="plant-layout">
            <ol className="plant-process" aria-label={t("plant.fuelToGrid", { voltage: gridVoltage })} role="list">
              <PlantStage
                symbol="reactor"
                name={t("plant.reactor")}
                voltage={t("plant.heatDelivered")}
                power={power(heat.output, "thermal")}
                detail={<>{rich("plant.thermalLoss", { loss: <span className="plant-loss">{lossReading(heat.loss, heat.input, "thermal")}</span> })}</>}
                link="thermal"
              />
              <PlantStage
                symbol="cells"
                name={t("plant.cells")}
                voltage={t("plant.mpptVoltage", { min: formatRating(mpptMinV), max: formatRating(mpptMaxV) })}
                power={power(cells.output, "electric")}
                detail={
                  <>
                    {cooling.cellTempC == null ? t("plant.noCellTemp") : (
                      <>
                        {rich("plant.cellEfficiency", {
                          efficiency: percent(cooling.efficiencyPct / 100),
                          temperature: <span className="plant-loss">{t("plant.cellsAt", { temperature: cellTemp })}</span>,
                        })}
                      </>
                    )}
                    <span className="plant-loss">{t("plant.toCooling", { loss: lossReading(cells.loss, cells.input, "thermal") })}</span>
                  </>
                }
                link="electric"
              />
              <li className="plant-container">
                <ol className="plant-container-stages" aria-labelledby="plant-container-model" role="list">
                  <PlantStage
                    symbol="inverter"
                    name={t("plant.inverter")}
                    voltage={t("plant.acVoltage", { voltage: inverterVoltage })}
                    power={power(inverter.output, "electric")}
                    detail={conversionDetail(inverter, INVERTER_STATION.inverterPeakEfficiency, "plant.peakConversionEfficiency")}
                    link="electric"
                  />
                  <PlantStage
                    symbol="transformer"
                    name={t("plant.mvTransformer")}
                    voltage={t("plant.voltageStepUp", { input: inverterVoltage, output: collectorVoltage })}
                    power={power(mediumVoltage.output, "electric")}
                    detail={conversionDetail(mediumVoltage, MV_TRANSFORMER_EFFICIENCY)}
                    link="electric"
                  />
                </ol>
                <p className="plant-container-summary">
                  <strong id="plant-container-model">{INVERTER_STATION.model}</strong>
                  <span>{t("plant.containerRating", { rating: containerRating })}</span>
                  {containerCount != null && <span>{t("plant.containerCount", { count: formatRating(containerCount) })}</span>}
                </p>
              </li>
              <PlantStage
                symbol="transformer"
                name={t("plant.hvTransformer")}
                voltage={t("plant.voltageStepUp", { input: collectorVoltage, output: gridVoltage })}
                power={power(highVoltage.output, "electric")}
                detail={conversionDetail(highVoltage, HV_TRANSFORMER_EFFICIENCY)}
                link="electric"
                stationTap
              />
              <PlantStage
                symbol="grid"
                name={t("plant.grid")}
                voltage={t("plant.acVoltage", { voltage: gridVoltage })}
                power={gridExport}
                detail={t("plant.netAfterLoads")}
              />
            </ol>
            <div className="plant-utilities">
              <div className="plant-cooling-label">
                <h3>{t("plant.coolingCircuit")}</h3>
                <strong className="plant-reading">
                  {thermalKw == null ? "—" : `${formatNumber((cooling.flowLps / 1000))} m³/s`}
                </strong>
                <span>{t("plant.loopDesignRise", { rise: HX_RISE_K })}</span>
              </div>
              <WaterNode symbol="coldPlate" name={t("plant.coldPlate")} next onOpen={() => setColdPlateOpen(true)}>
                <Reading label={t("plant.supplyIn")} value={degrees(cooling.supplyC)} />
                <Reading label={t("plant.returnOut")} value={degrees(cooling.returnC)} />
                <Reading label={t("plant.meanWater")} value={degrees(cooling.waterAvgC)} />
                <Reading label={t("plant.activeCellArea")} value={cellArea} />
                <Reading label={t("plant.wasteHeatFlux")} value={cellHeatFlux} />
              </WaterNode>
              <WaterNode symbol="exchanger" name={t("plant.exchanger")} next>
                <Reading label={t("plant.approach")} value={degrees(hxApproachC)} />
                <Reading label={t("plant.heatTransferred")} value={heatRejected} />
              </WaterNode>
              <WaterNode symbol="tower" name={t("plant.tower")}>
                <Reading label={t("plant.supplyOut")} value={degrees(cooling.towerOutC)} />
                <Reading label={t("plant.returnIn")} value={degrees(cooling.towerReturnC)} />
                <Reading label={t("plant.wetBulb")} value={degrees(wetBulbC)} />
              </WaterNode>
              <section className="plant-station">
                <h3>{t("plant.electricalLoads")}</h3>
                <dl>
                  <Reading label={t("plant.towerFans")} value={lossReading(fuelShare(cooling.fanKw), highVoltage.output, "electric")} />
                  <Reading label={t("plant.primaryPump")} value={lossReading(fuelShare(primaryPumpKw), highVoltage.output, "electric")} />
                  <Reading label={t("plant.secondaryPump")} value={lossReading(fuelShare(secondaryPumpKw), highVoltage.output, "electric")} />
                  <Reading label={t("plant.diskPump")} value={`${lossPercent(fuelShare(heliumPumpKw), highVoltage.output)} · ${formatPower(heliumPumpKw, "electric")}`} />
                  <Reading label={t("plant.otherLoads")} value={`${lossPercent(fuelShare(OTHER_PLANT_LOAD_KW), afterFansAndPumpsShare)} · ${formatPower(OTHER_PLANT_LOAD_KW, "electric")}`} />
                  {importKw > 0 && <Reading label={t("plant.gridImport")} value={formatPower(importKw, "electric")} />}
                  <Reading label={t("plant.totalDraw")} value={grossGridKw == null
                    ? "—"
                    : `${lossPercent(fuelShare(totalLoadKw), highVoltage.output)} · ${formatPower(totalLoadKw, "electric")}`} />
                </dl>
              </section>
            </div>
          </div>
        </div>
      </section>

      <section className="plant-controls" aria-labelledby="plant-controls-title">
        <h2 id="plant-controls-title">{t("plant.settings")}</h2>
        <div className="plant-controls-grid">
          <Knob id="powerplant-wet-bulb" field="cooling_wet_bulb_c" label={t("plant.ambientWetBulb")}
            value={wetBulbC} unit="°C" onChange={onPlantChange} />
          <Knob id="powerplant-tower-approach" field="cooling_tower_approach_c" label={t("plant.towerApproach")}
            value={towerApproachC} unit="°C" onChange={onPlantChange} />
          <Knob id="powerplant-hx-approach" field="cooling_exchanger_approach_c" label={t("plant.exchangerApproach")}
            value={hxApproachC} unit="°C" onChange={onPlantChange} />
          <Knob id="powerplant-primary-pump" field="cooling_primary_pump_kpa" label={t("plant.primaryPressure")}
            value={primaryPumpKpa} unit="kPa" onChange={onPlantChange} />
          <Knob id="powerplant-secondary-pump" field="cooling_secondary_pump_kpa" label={t("plant.secondaryPressure")}
            value={secondaryPumpKpa} unit="kPa" onChange={onPlantChange} />
          <Knob id="powerplant-helium-pump" field="disk_helium_pump_kw" label={t("plant.heliumPumpDraw")}
            value={heliumPumpKw} unit="kWe" onChange={onPlantChange} />
        </div>
        {cooling.tpvRiseC != null && (
          <div className="plant-cell-note">
            {t("plant.resistanceSummary", {
              resistance: formatNumber(cellResistance.totalKCm2PerW),
              rise: formatNumber(cooling.tpvRiseC),
              fitNote: cooling.efficiencyTempC != null && cooling.efficiencyTempC !== cooling.cellTempC &&
              t("plant.fitLimit", { temperature: degrees(cooling.efficiencyTempC) }),
            })}
          </div>
        )}
        <details className="plant-assumptions">
          <summary>{t("plant.assumptions")}</summary>
          <p>
            {t("plant.containerAssumptions", {
              length: formatRating(INVERTER_STATION.containerLengthFt),
              dcLimit: t("plant.dcVoltage", { voltage: formatRating(INVERTER_STATION.maxDcVoltageV) }),
              collectorVoltage,
              rating: containerRating,
              temperature: `${formatRating(INVERTER_STATION.ratedAmbientC)} °C`,
            })}{" "}
            <a href={INVERTER_STATION.datasheetUrl} target="_blank" rel="noreferrer">
              {t("plant.inverterDatasheet", { model: INVERTER_STATION.model })}
            </a>
          </p>
          <p>
            {t("plant.inverterAssumption", {
              inverterEfficiency: percent(INVERTER_STATION.inverterPeakEfficiency),
              transformerEfficiency: percent(MV_TRANSFORMER_EFFICIENCY),
              containerEfficiency: percent(INVERTER_STATION.inverterPeakEfficiency * MV_TRANSFORMER_EFFICIENCY),
              gridEfficiency: percent(HV_TRANSFORMER_EFFICIENCY),
            })}
          </p>
          <p>
            {t("plant.coverageAssumption")}
          </p>
          <p>
            {t("plant.coolingAssumptions", {
              rise: HX_RISE_K,
              fanPower: FAN_KW_PER_WASTE_KW * 1000,
              otherPower: formatPower(OTHER_PLANT_LOAD_KW, "electric"),
            })}
          </p>
          <p>
            {t("plant.pumpAssumption", { efficiency: percent(PUMP_WIRE_TO_WATER_EFFICIENCY) })}
          </p>
          <p>
            {t("plant.heliumAssumption")}
          </p>
          <p>
            {t("plant.cellAssumption", {
              efficiency: percent(cellEfficiencyPct / 100),
              referenceTemp: modelTempC,
              minTemp: INGAAS_CELL_TEMP_MIN_C,
              maxTemp: INGAAS_CELL_TEMP_MAX_C,
            })}
          </p>
        </details>
      </section>
      <TpvColdPlateModal
        show={coldPlateOpen}
        onHide={() => setColdPlateOpen(false)}
        resistance={cellResistance}
        cellTemp={cellTemp}
        waterTemp={degrees(cooling.waterAvgC)}
        heatFlux={cellHeatFlux}
      />
    </div>
  );
};
