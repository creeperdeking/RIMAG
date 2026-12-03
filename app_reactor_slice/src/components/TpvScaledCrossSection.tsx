import { useId, useState } from "react";
import {
  CONTACT_PITCH_UM,
  CONTACT_WIDTH_UM,
  INP_SUPPORT_UM,
  REAR_INP_WINDOW_UM,
  STEEL_PLATE_MM,
  VACUUM_GAP_NM,
  type calculateTpvResistance,
} from "../tpvColdPlate";

// Coupon and front stack dimensions from Roy-Layinde et al., Experimental Procedures.
const CELL_WIDTH_UM = 2000;
const FRONT_INP_UM = 0.3;
const FRONT_CONTACT_CAP_UM = 0.1;
const FRONT_METAL_UM = 5.035;
const STEEL_UM = STEEL_PLATE_MM * 1000;
const ASSEMBLY_STEEL_DRAWN_UM = 16;
const GAP_UM = VACUUM_GAP_NM / 1000;
const MID_CONTACT_UM = CELL_WIDTH_UM / 2;
const REAR_CONTACT_EDGE_UM = MID_CONTACT_UM + CONTACT_WIDTH_UM / 2;

const VIEWS = {
  assembly: {
    label: "Assembly", left: MID_CONTACT_UM - CONTACT_PITCH_UM / 2, width: 2 * CONTACT_PITCH_UM,
    top: -16, bottom: ASSEMBLY_STEEL_DRAWN_UM + 13, bar: CONTACT_WIDTH_UM,
    description: "Two contact pitches of the cell above the 0.2 mm plate. A break shortens the steel in this view.",
  },
  pitch: {
    label: "One contact pitch", left: MID_CONTACT_UM - CONTACT_PITCH_UM / 2, width: CONTACT_PITCH_UM,
    top: -14, bottom: 11, bar: CONTACT_WIDTH_UM,
    description: "One 80 µm repeat, with a 20 µm contact strip. The steel continues below the view.",
  },
  edge: {
    label: "Layer detail", left: REAR_CONTACT_EDGE_UM - 7, width: 14,
    top: -4.5, bottom: 1.4, bar: 2,
    description: "Crop at a rear contact edge, showing the semiconductor layers and the 570 nm vacuum gap.",
  },
} as const;

type View = keyof typeof VIEWS;
type Resistance = ReturnType<typeof calculateTpvResistance>;

const COLORS = {
  vacuum: "#eee9f5",
  gold: "#d8a53b",
  contactCap: "#84adc8",
  window: "#8bbecb",
  absorber: "#4a9bac",
  support: "#7793a9",
  steel: "#b9c9d4",
  water: "#d6eafb",
};

const STRIP_CENTERS = Array.from(
  { length: CELL_WIDTH_UM / CONTACT_PITCH_UM },
  (_, index) => (index + 0.5) * CONTACT_PITCH_UM,
);

function CrossSectionDrawing({ view, absorberThicknessUm }: { view: View; absorberThicknessUm: number }) {
  const id = useId();
  const { left, width, top, bottom, bar, label, description } = VIEWS[view];
  const plotX = 28;
  const plotY = 16;
  const plotWidth = 624;
  // Both axes use this single factor. The assembly omits part of the steel.
  const scale = plotWidth / width;
  const plotHeight = (bottom - top) * scale;
  const cutSteel = view === "assembly";
  const drawnSteelUm = cutSteel ? ASSEMBLY_STEEL_DRAWN_UM : STEEL_UM;
  const steelBreakY = plotY + (drawnSteelUm / 2 - top) * scale;
  const steelBreak = Array.from({ length: 17 }, (_, index) =>
    `${plotX + plotWidth * index / 16},${steelBreakY + (index % 2 ? 3 : -3)}`,
  ).join(" ");
  const barY = plotY + plotHeight + 20;
  const barEnd = plotX + bar * scale;
  const rearWindowTop = -GAP_UM - INP_SUPPORT_UM - REAR_INP_WINDOW_UM;
  const absorberTop = rearWindowTop - absorberThicknessUm;
  const frontWindowTop = absorberTop - FRONT_INP_UM;
  const frontMetalTop = frontWindowTop - FRONT_CONTACT_CAP_UM - FRONT_METAL_UM;
  const contacts = STRIP_CENTERS.filter((x) =>
    x + CONTACT_WIDTH_UM / 2 > left && x - CONTACT_WIDTH_UM / 2 < left + width,
  );

  return (
    <svg
      className="tpv-section-drawing"
      viewBox={`0 0 680 ${barY + 28}`}
      role="img"
      aria-labelledby={`${id}-title ${id}-description`}
    >
      <title id={`${id}-title`}>{label}{cutSteel ? ", with a break in the steel plate" : ", to scale"}</title>
      <desc id={`${id}-description`}>{description}</desc>
      <svg
        x={plotX} y={plotY} width={plotWidth} height={plotHeight}
        viewBox={`${left} ${top} ${width} ${bottom - top}`} overflow="hidden"
      >
        <rect x={0} y={top} width={CELL_WIDTH_UM} height={-top} fill={COLORS.vacuum} />
        <rect x={0} y={-GAP_UM - INP_SUPPORT_UM} width={CELL_WIDTH_UM} height={INP_SUPPORT_UM} fill={COLORS.support} />
        <rect x={0} y={rearWindowTop} width={CELL_WIDTH_UM} height={REAR_INP_WINDOW_UM} fill={COLORS.window} />
        <rect x={0} y={absorberTop} width={CELL_WIDTH_UM} height={absorberThicknessUm} fill={COLORS.absorber} />
        <rect x={0} y={frontWindowTop} width={CELL_WIDTH_UM} height={FRONT_INP_UM} fill={COLORS.window} />
        {contacts.map(x => (
          <g key={x}>
            <rect x={x - CONTACT_WIDTH_UM / 2} y={frontMetalTop} width={CONTACT_WIDTH_UM} height={FRONT_METAL_UM} fill={COLORS.gold} />
            <rect x={x - CONTACT_WIDTH_UM / 2} y={frontWindowTop - FRONT_CONTACT_CAP_UM} width={CONTACT_WIDTH_UM} height={FRONT_CONTACT_CAP_UM} fill={COLORS.contactCap} />
            <rect x={x - CONTACT_WIDTH_UM / 2} y={-GAP_UM} width={CONTACT_WIDTH_UM} height={GAP_UM} fill={COLORS.gold} />
          </g>
        ))}
        <rect x={0} y={0} width={CELL_WIDTH_UM} height={drawnSteelUm} fill={COLORS.steel} />
        {bottom > drawnSteelUm && <rect x={0} y={drawnSteelUm} width={CELL_WIDTH_UM} height={bottom - drawnSteelUm} fill={COLORS.water} />}
        {/* The mirror marks a boundary only: its finished thickness on the steel is unknown. */}
        <path d={`M0 0H${CELL_WIDTH_UM}`} fill="none" stroke="#996823" vectorEffect="non-scaling-stroke" />
      </svg>
      {cutSteel && <polyline points={steelBreak} fill="none" stroke="#f7fafc" strokeWidth="4" />}
      <rect x={plotX} y={plotY} width={plotWidth} height={plotHeight} fill="none" stroke="#98abb9" />
      <path d={`M${plotX} ${barY - 5}v10m0-5H${barEnd}m0-5v10`} stroke="#203849" fill="none" />
      <text x={(plotX + barEnd) / 2} y={barY + 20} textAnchor="middle" fill="#203849" fontSize="16">{bar} µm</text>
    </svg>
  );
}

export function TpvScaledCrossSection({ resistance }: { resistance: Resistance }) {
  const [view, setView] = useState<View>("assembly");
  const { cell, absorber, absorberThicknessUm } = resistance;
  const legend = [
    { fill: COLORS.vacuum, label: "Vacuum" },
    { fill: COLORS.gold, label: "Metal contacts" },
    { fill: COLORS.window, label: "InP windows" },
    { fill: COLORS.absorber, label: `${absorber} · ${cell.label} · ${absorberThicknessUm} µm` },
    { fill: COLORS.support, label: `InP support · ${INP_SUPPORT_UM} µm` },
    { fill: COLORS.steel, label: `316L steel · ${STEEL_PLATE_MM} mm` },
    { fill: COLORS.water, label: "Cooling water" },
  ];

  return (
    <figure className="tpv-section mb-3">
      <div className="px-3 pt-3">
        <div className="btn-group btn-group-sm flex-wrap" role="group" aria-label="Cross section magnification">
          {(Object.keys(VIEWS) as View[]).map((key) => (
            <button key={key} type="button" className={`btn btn-outline-primary${key === view ? " active" : ""}`}
              aria-pressed={key === view} onClick={() => setView(key)}>
              {VIEWS[key].label}
            </button>
          ))}
        </div>
        <p className="small text-secondary mt-2 mb-0">{VIEWS[view].description}</p>
      </div>
      <div className="tpv-section-viewport" tabIndex={0} role="region" aria-label="Cell cross section drawing">
        <CrossSectionDrawing view={view} absorberThicknessUm={absorberThicknessUm} />
      </div>
      <ul className="tpv-section-key small px-3 mb-2" aria-label="Layer colors">
        {legend.map(({ fill, label }) => (
          <li key={label}><i style={{ backgroundColor: fill }} aria-hidden="true" />{label}</li>
        ))}
      </ul>
      <figcaption className="small text-secondary px-3 pb-3">
        The cell uses the same horizontal and vertical scale in each view. Front and rear strips are drawn aligned
        with the same width, as in the illustration of <a href="https://doi.org/10.1016/j.joule.2024.05.002"
          target="_blank" rel="noreferrer">Roy-Layinde et al.</a>
        {" "}The gold mirror is marked as a line because its thickness on the steel is unspecified.
        The emitter distance and coolant depth are cropped.
        Waste heat crosses the rear vacuum gap through the contacts, then passes through the steel to the water.
      </figcaption>
    </figure>
  );
}
