import type { PlantKey, Setup } from "./configurations";
import { INGAAS_CELL_TEMP_MAX_C, INGAAS_CELL_TEMP_MIN_C, ingaasEfficiencyAtCellTemp } from "./data/tpvEmpiricalLimits";
import { calculateTpvResistance } from "./tpvColdPlate";

export const INVERTER_STATION = {
  model: "Sungrow SG4950HV-MV",
  mpptRangeV: [800, 1300],
  maxDcVoltageV: 1500,
  inverterOutputV: 550,
  inverterPeakEfficiency: 0.99,
  ratedKva: 4950,
  ratedAmbientC: 50,
  containerLengthFt: 40,
  datasheetUrl: "https://info-support.sungrowpower.com/datasheet-materials/739cc15c-29f9-4bb4-9c7e-1913c12ce889.pdf#page=2",
} as const;
/** Selected medium-voltage output of the container's transformer. */
export const COLLECTOR_VOLTAGE_KV = 33;
export const GRID_VOLTAGE_KV = 150;
/** Assumed efficiencies for the integrated MV transformer and grid transformer. */
export const MV_TRANSFORMER_EFFICIENCY = 0.992;
export const HV_TRANSFORMER_EFFICIENCY = 0.996;
/** Fixed electrical draw for plant systems other than the listed fans and pumps. */
export const OTHER_PLANT_LOAD_KW = 1000;
/** Assumed combined efficiency of the pump, drive, and motor. */
export const PUMP_WIRE_TO_WATER_EFFICIENCY = 0.75;
/**
 * Induced-draft fan power per unit of heat rejected.
 * About 10–15 kW per MW for a counterflow mechanical-draft tower at a 4 °C
 * approach and a 5 K range; 12 kW/MW is the middle of that range.
 */
export const FAN_KW_PER_WASTE_KW = 0.012;
/** Heat lost between the fuel and the cells, as a share of the heat that enters. */
const THERMAL_LOSS = 0.015;

type PowerplantInputs = {
  /** Stack thermal power in kW with cell coverage already applied. */
  thermalKw: number | null;
  /** Total TPV surface in m² across both faces of all slices and columns. */
  tpvAreaM2: number | null;
  cellCoverage: number;
  /** Air-bridge efficiency at the model cell temperature, in percent. */
  cellEfficiencyPct: number;
  cellIndex: number;
  plantSettings: Pick<Setup, PlantKey>;
};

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
export const HX_RISE_K = 5;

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
 * The upstream power calculation already limits heat throughput to the active area.
 */
function solveCooling(
  { thermalKw, tpvAreaM2, cellCoverage, cellEfficiencyPct: modelEfficiencyPct }: PowerplantInputs,
  inputs: CoolingInputs,
): CoolingResult {
  const towerOutC = inputs.wetBulbC + inputs.towerApproachC;
  const supplyC = towerOutC + inputs.hxApproachC;
  const activeCellAreaM2 = tpvAreaM2 == null ? null : tpvAreaM2 * cellCoverage;
  const heatToCellsKw = (thermalKw ?? 0) * (1 - THERMAL_LOSS);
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
    wasteKw = heatToCellsKw * (1 - efficiencyPct / 100);
    flowLps = wasteKw > 0 ? wasteKw / (WATER_KJ_PER_KG_K * HX_RISE_K) : 0;
    returnC = supplyC + (wasteKw > 0 ? HX_RISE_K : 0);
    waterAvgC = supplyC + (wasteKw > 0 ? HX_RISE_K / 2 : 0);
    if (activeCellAreaM2 == null || activeCellAreaM2 <= 0) break;
    // Convert kW/m² to W/cm² before applying the area-specific resistance.
    cellHeatFluxWPerCm2 = wasteKw / (10 * activeCellAreaM2);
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

export function calculatePowerplant(plant: PowerplantInputs) {
  const { thermalKw, plantSettings } = plant;
  const {
    cooling_wet_bulb_c: wetBulbC,
    cooling_tower_approach_c: towerApproachC,
    cooling_exchanger_approach_c: hxApproachC,
    cooling_primary_pump_kpa: primaryPumpKpa,
    cooling_secondary_pump_kpa: secondaryPumpKpa,
    disk_helium_pump_kw: heliumPumpKw,
  } = plantSettings;
  const cellResistance = calculateTpvResistance(plant.cellIndex);
  const cooling = solveCooling(plant, {
    wetBulbC,
    towerApproachC,
    hxApproachC,
    cellResistanceKCm2PerW: cellResistance.totalKCm2PerW,
  });

  const heat = conversion(1, 1 - THERMAL_LOSS);
  const cells = conversion(heat.output, cooling.efficiencyPct / 100);
  const inverter = conversion(cells.output, INVERTER_STATION.inverterPeakEfficiency);
  const mediumVoltage = conversion(inverter.output, MV_TRANSFORMER_EFFICIENCY);
  // At unity power factor, the station's rated kVA equals its rated kW at the MV output.
  const containerCount = thermalKw == null
    ? null
    : Math.ceil(thermalKw * mediumVoltage.output / INVERTER_STATION.ratedKva);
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

  return {
    ...plant,
    cellResistance,
    cooling,
    heat,
    cells,
    inverter,
    mediumVoltage,
    containerCount,
    highVoltage,
    fuelShare,
    primaryPumpKw,
    secondaryPumpKw,
    totalLoadKw,
    grossGridKw,
    gridBalanceKw,
    exportKw,
    importKw,
    afterFansAndPumpsShare,
  };
}
