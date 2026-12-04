import { AIRBRIDGE_CELLS } from "./data/tpvEmpiricalLimits";

// Roy-Layinde et al., Fig. 1 and Experimental Procedures.
// https://doi.org/10.1016/j.joule.2024.05.002
export const VACUUM_GAP_NM = 570;
export const CONTACT_WIDTH_UM = 20;
export const CONTACT_PITCH_UM = 80;
export const STEEL_PLATE_MM = 0.2;
export const REAR_INP_WINDOW_UM = 0.05;
export const INP_SUPPORT_UM = 1;

/** Assumed film coefficient at the steel wall facing the well mixed water. */
export const WATER_FILM_W_M2_K = 5000;

// Room-temperature bulk conductivities. Au and Ti: AIST Thermophysical
// Properties Database. InP and InGaAs(P): Ioffe NSM material tables.
// Steel is modeled as 316L (Outokumpu Supra datasheet, table 7).
const GOLD_W_M_K = 318;
const TITANIUM_W_M_K = 21.9;
const INP_W_M_K = 68;
const INGAAS_W_M_K = 5;
const STEEL_W_M_K = 15;

export function calculateTpvResistance(cellIndex: number) {
  const cell = AIRBRIDGE_CELLS[cellIndex] ?? AIRBRIDGE_CELLS[0];
  const absorber = cell.id === "0.74" ? "InGaAs" : "InGaAsP";
  const absorberThicknessUm = cell.id === "1.10" ? 1.5 : 2;
  const arsenicFraction = cell.id === "1.10" ? 0.37 : cell.id === "0.90" ? 0.67 : 1;
  // Room-temperature estimate for InGaAsP lattice matched to InP.
  const absorberConductivity = absorber === "InGaAs"
    ? INGAAS_W_M_K
    : 68 - 177 * arsenicFraction + 125 * arsenicFraction ** 2;
  const absorberThicknessM = absorberThicknessUm * 1e-6;
  const rearInPThicknessM = (REAR_INP_WINDOW_UM + INP_SUPPORT_UM) * 1e-6;
  const contactCoverage = CONTACT_WIDTH_UM / CONTACT_PITCH_UM;
  const gapWidthM = (CONTACT_PITCH_UM - CONTACT_WIDTH_UM) * 1e-6;
  const sheetConductance = absorberConductivity * absorberThicknessM + INP_W_M_K * rearInPThicknessM;

  // Uniform heating between isothermal strips gives an average lateral rise
  // of q'' g²/(12 k t) over the gap. Weight by its share of the footprint.
  const lateralM2KPerW = (1 - contactCoverage) * gapWidthM ** 2 / (12 * sheetConductance);
  const semiconductorM2KPerW = lateralM2KPerW + (
    absorberThicknessM / (2 * absorberConductivity) +
    rearInPThicknessM / INP_W_M_K +
    100e-9 / INGAAS_W_M_K
  ) / contactCoverage;

  // The vacuum between stripes carries no heat in this conduction model.
  const contactM2KPerW = (550e-9 / GOLD_W_M_K + 10e-9 / TITANIUM_W_M_K) / contactCoverage;
  // Thin mirror and perfectly bonded interfaces. Steel and water use the
  // full cell footprint after heat spreads beyond the contact grid.
  const steelM2KPerW = STEEL_PLATE_MM * 1e-3 / STEEL_W_M_K;
  const waterM2KPerW = 1 / WATER_FILM_W_M2_K;
  const contributions = [
    { layer: "coldPlate.semiconductorResistance" as const, resistance: semiconductorM2KPerW * 1e4 },
    { layer: "coldPlate.contactsResistance" as const, resistance: contactM2KPerW * 1e4 },
    { layer: "coldPlate.steelResistance" as const, resistance: steelM2KPerW * 1e4 },
    { layer: "coldPlate.waterResistance" as const, resistance: waterM2KPerW * 1e4 },
  ];

  return {
    cell,
    absorber,
    absorberThicknessUm,
    contributions,
    totalKCm2PerW: contributions.reduce((sum, { resistance }) => sum + resistance, 0),
  };
}
