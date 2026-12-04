import { formatNumber } from "../../shared/numberDisplay";
import {
  cloneElement, useId, useMemo, useRef, useState,
  type FocusEventHandler, type PointerEvent, type PointerEventHandler, type ReactElement, type SVGProps,
} from "react";
import { Overlay, Tooltip, type OverlayProps } from "react-bootstrap";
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
type LayerTip = { title: string; detail: string };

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

const LAYER_TIPS = {
  vacuum: {
    title: "Vacuum",
    detail: "The front vacuum admits radiation from the emitter. The rear vacuum gap separates the cell from the mirror between the contacts.",
  },
  emitterVacuum: { title: "Emitter-side vacuum", detail: "Infrared radiation crosses this space to reach the illuminated face of the cell." },
  rearVacuum: {
    title: `Rear vacuum gap · ${VACUUM_GAP_NM} nm`,
    detail: "The gap sits between the membrane and the gold mirror. The thermal model conducts heat through the solid contacts across this gap.",
  },
  contacts: { title: "Metal contacts", detail: "Front strips collect current. The rear strips collect current and conduct waste heat toward the steel plate." },
  frontContact: {
    title: `Front contact grid · ${FRONT_METAL_UM} µm`,
    detail: "The gold-based grid collects current from the illuminated side of the cell.",
  },
  frontCap: { title: "Front contact layer · 0.1 µm", detail: "Doped InGaAs beneath the front metal strip provides an electrical contact to the cell." },
  rearContact: {
    title: "Gold and titanium rear contact",
    detail: `Each ${CONTACT_WIDTH_UM} µm strip bridges the vacuum gap and conducts waste heat to the backing. Strips repeat every ${CONTACT_PITCH_UM} µm.`,
  },
  windows: { title: "InP windows", detail: "Thin indium phosphide layers flank the absorbing semiconductor." },
  frontWindow: { title: `Front InP window · ${FRONT_INP_UM} µm`, detail: "Light from the emitter enters the absorber through this indium phosphide layer." },
  rearWindow: { title: `Rear InP window · ${REAR_INP_WINDOW_UM * 1000} nm`, detail: "This thin indium phosphide layer sits between the absorber and the membrane support." },
  support: { title: `InP membrane support · ${INP_SUPPORT_UM} µm`, detail: "The support stiffens the cell membrane where it spans the rear vacuum gap." },
  mirror: { title: "Gold rear mirror", detail: "The mirror reflects unused infrared light back toward the emitter. The line marks its position on the steel." },
  steel: { title: `316L steel plate · ${formatNumber(STEEL_PLATE_MM)} mm`, detail: "The plate conducts heat from the rear contacts to the cooling water. The assembly view uses a break to shorten its drawing." },
  water: { title: "Cooling water", detail: "Water removes heat from the steel. The thermal model represents it at the mean coolant temperature." },
} satisfies Record<string, LayerTip>;

type LayerTriggerProps = {
  onPointerEnter?: PointerEventHandler<Element>;
  onPointerMove?: PointerEventHandler<Element>;
  onPointerLeave?: PointerEventHandler<Element>;
  onPointerCancel?: PointerEventHandler<Element>;
  onFocus?: FocusEventHandler<HTMLElement>;
  onBlur?: FocusEventHandler<HTMLElement>;
};

function LayerTooltip({ tip, hoverOnly, children }: {
  tip: LayerTip;
  hoverOnly?: boolean;
  children: ReactElement<LayerTriggerProps>;
}) {
  const id = useId();
  const [hovering, setHovering] = useState(false);
  const [focusedElement, setFocusedElement] = useState<HTMLElement | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const updatePosition = useRef<(() => void) | null>(null);
  const pointerTarget = useMemo(() => ({
    getBoundingClientRect: () => new DOMRect(pointer.current.x, pointer.current.y, 0, 0),
  }), []);
  const popperConfig = useMemo<OverlayProps["popperConfig"]>(() => ({
    strategy: "fixed",
    modifiers: [{
      name: "followLayerPointer",
      enabled: true,
      phase: "write",
      fn: () => {},
      effect: ({ instance }) => {
        updatePosition.current = () => { void instance.update(); };
        return () => { updatePosition.current = null; };
      },
    }],
  }), []);

  const followPointer = (event: PointerEvent<Element>) => {
    if (event.pointerType === "touch") return;
    pointer.current = { x: event.clientX, y: event.clientY };
    if (!hovering) setHovering(true);
    updatePosition.current?.();
  };

  return (
    <>
      {cloneElement(children, {
        onPointerEnter: followPointer,
        onPointerMove: followPointer,
        onPointerLeave: () => setHovering(false),
        onPointerCancel: () => setHovering(false),
        onFocus: hoverOnly ? undefined : (event) => setFocusedElement(event.currentTarget),
        onBlur: hoverOnly ? undefined : () => setFocusedElement(null),
      })}
      <Overlay
        show={hovering || focusedElement !== null}
        target={hovering ? pointerTarget : focusedElement}
        placement={hovering ? "right-start" : "top"}
        offset={hovering ? [6, 12] : [0, 8]}
        popperConfig={popperConfig}
        containerPadding={8}
        flip
        transition={false}
      >
        <Tooltip id={id} className="tpv-layer-tooltip">
          <strong className="d-block">{tip.title}</strong>
          {tip.detail}
        </Tooltip>
      </Overlay>
    </>
  );
}

function LayerRect({ tip, ...attrs }: SVGProps<SVGRectElement> & { tip: LayerTip }) {
  return <LayerTooltip tip={tip} hoverOnly><rect {...attrs} /></LayerTooltip>;
}

const STRIP_CENTERS = Array.from(
  { length: CELL_WIDTH_UM / CONTACT_PITCH_UM },
  (_, index) => (index + 0.5) * CONTACT_PITCH_UM,
);

function CrossSectionDrawing({ view, absorberThicknessUm, absorberTip }: {
  view: View;
  absorberThicknessUm: number;
  absorberTip: LayerTip;
}) {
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
  const visibleFrontMetalTop = Math.max(top, frontMetalTop);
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
        {/* Limit hit boxes to the crop so tooltips anchor to the visible material. */}
        <LayerRect tip={LAYER_TIPS.emitterVacuum} x={left} y={top} width={width} height={frontWindowTop - top} fill={COLORS.vacuum} />
        <LayerRect tip={LAYER_TIPS.rearVacuum} x={left} y={-GAP_UM} width={width} height={GAP_UM} fill={COLORS.vacuum} />
        <LayerRect tip={LAYER_TIPS.support} x={left} y={-GAP_UM - INP_SUPPORT_UM} width={width} height={INP_SUPPORT_UM} fill={COLORS.support} />
        <LayerRect tip={LAYER_TIPS.rearWindow} x={left} y={rearWindowTop} width={width} height={REAR_INP_WINDOW_UM} fill={COLORS.window} />
        <LayerRect tip={absorberTip} x={left} y={absorberTop} width={width} height={absorberThicknessUm} fill={COLORS.absorber} />
        <LayerRect tip={LAYER_TIPS.frontWindow} x={left} y={frontWindowTop} width={width} height={FRONT_INP_UM} fill={COLORS.window} />
        {contacts.map(x => {
          const stripLeft = Math.max(left, x - CONTACT_WIDTH_UM / 2);
          const stripWidth = Math.min(left + width, x + CONTACT_WIDTH_UM / 2) - stripLeft;
          return (
            <g key={x}>
              <LayerRect tip={LAYER_TIPS.frontContact} x={stripLeft} y={visibleFrontMetalTop} width={stripWidth} height={frontMetalTop + FRONT_METAL_UM - visibleFrontMetalTop} fill={COLORS.gold} />
              <LayerRect tip={LAYER_TIPS.frontCap} x={stripLeft} y={frontWindowTop - FRONT_CONTACT_CAP_UM} width={stripWidth} height={FRONT_CONTACT_CAP_UM} fill={COLORS.contactCap} />
              <LayerRect tip={LAYER_TIPS.rearContact} x={stripLeft} y={-GAP_UM} width={stripWidth} height={GAP_UM} fill={COLORS.gold} />
            </g>
          );
        })}
        <LayerRect tip={LAYER_TIPS.steel} x={left} y={0} width={width} height={Math.min(drawnSteelUm, bottom)} fill={COLORS.steel} />
        {bottom > drawnSteelUm && <LayerRect tip={LAYER_TIPS.water} x={left} y={drawnSteelUm} width={width} height={bottom - drawnSteelUm} fill={COLORS.water} />}
        {/* The mirror marks a boundary only: its finished thickness on the steel is unknown. */}
        <LayerTooltip tip={LAYER_TIPS.mirror} hoverOnly>
          <path d={`M${left} 0h${width}`} fill="none" stroke="#996823" vectorEffect="non-scaling-stroke" />
        </LayerTooltip>
      </svg>
      {cutSteel && <polyline points={steelBreak} fill="none" stroke="#f7fafc" strokeWidth="4" pointerEvents="none" />}
      <rect x={plotX} y={plotY} width={plotWidth} height={plotHeight} fill="none" stroke="#98abb9" pointerEvents="none" />
      <path d={`M${plotX} ${barY - 5}v10m0-5H${barEnd}m0-5v10`} stroke="#203849" fill="none" />
      <text x={(plotX + barEnd) / 2} y={barY + 20} textAnchor="middle" fill="#203849" fontSize="16">{bar} µm</text>
    </svg>
  );
}

export function TpvScaledCrossSection({ resistance }: { resistance: Resistance }) {
  const [view, setView] = useState<View>("assembly");
  const { cell, absorber, absorberThicknessUm } = resistance;
  const absorberLabel = `${absorber} · ${cell.label} · ${formatNumber(absorberThicknessUm)} µm`;
  const absorberTip = {
    title: absorberLabel,
    detail: "This semiconductor absorbs light from the emitter. Part of that energy becomes electricity and the rest becomes waste heat.",
  };
  const legend = [
    { fill: COLORS.vacuum, label: "Vacuum", tip: LAYER_TIPS.vacuum },
    { fill: COLORS.gold, label: "Metal contacts", tip: LAYER_TIPS.contacts },
    { fill: COLORS.window, label: "InP windows", tip: LAYER_TIPS.windows },
    { fill: COLORS.absorber, label: absorberLabel, tip: absorberTip },
    { fill: COLORS.support, label: `InP support · ${INP_SUPPORT_UM} µm`, tip: LAYER_TIPS.support },
    { fill: COLORS.steel, label: `316L steel · ${formatNumber(STEEL_PLATE_MM)} mm`, tip: LAYER_TIPS.steel },
    { fill: COLORS.water, label: "Cooling water", tip: LAYER_TIPS.water },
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
        <CrossSectionDrawing view={view} absorberThicknessUm={absorberThicknessUm} absorberTip={absorberTip} />
      </div>
      <ul className="tpv-section-key small px-3 mb-2" aria-label="Layer colors">
        {legend.map(({ fill, label, tip }) => (
          <li key={label}>
            <LayerTooltip tip={tip}>
              <button type="button" className="tpv-section-key-label" aria-label={`${label}. ${tip.detail}`}>
                <i style={{ backgroundColor: fill }} aria-hidden="true" />{label}
              </button>
            </LayerTooltip>
          </li>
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
