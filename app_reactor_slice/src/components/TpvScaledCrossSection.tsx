import { useTranslation } from "../i18n/LanguageProvider";
import type { Translate } from "../i18n/catalog";
import type { Translation } from "../i18n/LanguageProvider";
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
    label: "coldPlate.assembly", left: MID_CONTACT_UM - CONTACT_PITCH_UM / 2, width: 2 * CONTACT_PITCH_UM,
    top: -16, bottom: ASSEMBLY_STEEL_DRAWN_UM + 13, bar: CONTACT_WIDTH_UM,
    description: "coldPlate.assemblyDescription",
  },
  pitch: {
    label: "coldPlate.pitch", left: MID_CONTACT_UM - CONTACT_PITCH_UM / 2, width: CONTACT_PITCH_UM,
    top: -14, bottom: 11, bar: CONTACT_WIDTH_UM,
    description: "coldPlate.pitchDescription",
  },
  edge: {
    label: "coldPlate.layerDetail", left: REAR_CONTACT_EDGE_UM - 7, width: 14,
    top: -4.5, bottom: 1.4, bar: 2,
    description: "coldPlate.layerDescription",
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

function layerTips(t: Translate, formatNumber: Translation["formatNumber"]) {
  return {
    vacuum: {
      title: t("coldPlate.vacuum"),
      detail: t("coldPlate.vacuumDetail"),
    },
    emitterVacuum: { title: t("coldPlate.emitterGap"), detail: t("coldPlate.emitterGapDetail") },
    rearVacuum: {
      title: t("coldPlate.rearGap", { depth: VACUUM_GAP_NM }),
      detail: t("coldPlate.rearGapDetail"),
    },
    contacts: { title: t("coldPlate.metalContacts"), detail: t("coldPlate.metalContactsDetail") },
    frontContact: {
      title: t("coldPlate.frontGrid", { thickness: formatNumber(FRONT_METAL_UM, { fractionDigits: 3 }) }),
      detail: t("coldPlate.frontGridDetail"),
    },
    frontCap: { title: t("coldPlate.frontLayer"), detail: t("coldPlate.frontLayerDetail") },
    rearContact: {
      title: t("coldPlate.rearContact"),
      detail: t("coldPlate.rearContactsDetail", { width: CONTACT_WIDTH_UM, pitch: CONTACT_PITCH_UM }),
    },
    windows: { title: t("coldPlate.windows"), detail: t("coldPlate.windowsDetail") },
    frontWindow: { title: t("coldPlate.frontWindow", { thickness: formatNumber(FRONT_INP_UM, { fractionDigits: 1 }) }), detail: t("coldPlate.frontWindowDetail") },
    rearWindow: { title: t("coldPlate.rearWindow", { thickness: REAR_INP_WINDOW_UM * 1000 }), detail: t("coldPlate.rearWindowDetail") },
    support: { title: t("coldPlate.membraneSupport", { thickness: INP_SUPPORT_UM }), detail: t("coldPlate.supportDetail") },
    mirror: { title: t("coldPlate.mirror"), detail: t("coldPlate.mirrorDetail") },
    steel: { title: t("coldPlate.steelThickness", { thickness: formatNumber(STEEL_PLATE_MM, { fractionDigits: 1 }) }), detail: t("coldPlate.steelDetail") },
    water: { title: t("coldPlate.water"), detail: t("coldPlate.waterDetail") },
  } satisfies Record<string, LayerTip>;
}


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

function CrossSectionDrawing({ view, absorberThicknessUm, absorberTip, tips }: {
  view: View;
  absorberThicknessUm: number;
  absorberTip: LayerTip;
  tips: ReturnType<typeof layerTips>;
}) {
  const { t } = useTranslation();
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
      <title id={`${id}-title`}>{t(cutSteel ? "coldPlate.steelBreak" : "coldPlate.scaleToSize", { view: t(label) })}</title>
      <desc id={`${id}-description`}>{t(description)}</desc>
      <svg
        x={plotX} y={plotY} width={plotWidth} height={plotHeight}
        viewBox={`${left} ${top} ${width} ${bottom - top}`} overflow="hidden"
      >
        {/* Limit hit boxes to the crop so tooltips anchor to the visible material. */}
        <LayerRect tip={tips.emitterVacuum} x={left} y={top} width={width} height={frontWindowTop - top} fill={COLORS.vacuum} />
        <LayerRect tip={tips.rearVacuum} x={left} y={-GAP_UM} width={width} height={GAP_UM} fill={COLORS.vacuum} />
        <LayerRect tip={tips.support} x={left} y={-GAP_UM - INP_SUPPORT_UM} width={width} height={INP_SUPPORT_UM} fill={COLORS.support} />
        <LayerRect tip={tips.rearWindow} x={left} y={rearWindowTop} width={width} height={REAR_INP_WINDOW_UM} fill={COLORS.window} />
        <LayerRect tip={absorberTip} x={left} y={absorberTop} width={width} height={absorberThicknessUm} fill={COLORS.absorber} />
        <LayerRect tip={tips.frontWindow} x={left} y={frontWindowTop} width={width} height={FRONT_INP_UM} fill={COLORS.window} />
        {contacts.map(x => {
          const stripLeft = Math.max(left, x - CONTACT_WIDTH_UM / 2);
          const stripWidth = Math.min(left + width, x + CONTACT_WIDTH_UM / 2) - stripLeft;
          return (
            <g key={x}>
              <LayerRect tip={tips.frontContact} x={stripLeft} y={visibleFrontMetalTop} width={stripWidth} height={frontMetalTop + FRONT_METAL_UM - visibleFrontMetalTop} fill={COLORS.gold} />
              <LayerRect tip={tips.frontCap} x={stripLeft} y={frontWindowTop - FRONT_CONTACT_CAP_UM} width={stripWidth} height={FRONT_CONTACT_CAP_UM} fill={COLORS.contactCap} />
              <LayerRect tip={tips.rearContact} x={stripLeft} y={-GAP_UM} width={stripWidth} height={GAP_UM} fill={COLORS.gold} />
            </g>
          );
        })}
        <LayerRect tip={tips.steel} x={left} y={0} width={width} height={Math.min(drawnSteelUm, bottom)} fill={COLORS.steel} />
        {bottom > drawnSteelUm && <LayerRect tip={tips.water} x={left} y={drawnSteelUm} width={width} height={bottom - drawnSteelUm} fill={COLORS.water} />}
        {/* The mirror marks a boundary only: its finished thickness on the steel is unknown. */}
        <LayerTooltip tip={tips.mirror} hoverOnly>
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
  const { t, rich, formatNumber } = useTranslation();
  const tips = useMemo(() => layerTips(t, formatNumber), [t, formatNumber]);
  const [view, setView] = useState<View>("assembly");
  const { cell, absorber, absorberThicknessUm } = resistance;
  const absorberLabel = `${absorber} · ${cell.label} · ${formatNumber(absorberThicknessUm)} µm`;
  const absorberTip = {
    title: absorberLabel,
    detail: t("coldPlate.absorberDetail"),
  };
  const legend = [
    { fill: COLORS.vacuum, label: tips.vacuum.title, tip: tips.vacuum },
    { fill: COLORS.gold, label: tips.contacts.title, tip: tips.contacts },
    { fill: COLORS.window, label: tips.windows.title, tip: tips.windows },
    { fill: COLORS.absorber, label: absorberLabel, tip: absorberTip },
    { fill: COLORS.support, label: tips.support.title, tip: tips.support },
    { fill: COLORS.steel, label: tips.steel.title, tip: tips.steel },
    { fill: COLORS.water, label: tips.water.title, tip: tips.water },
  ];

  return (
    <figure className="tpv-section mb-3">
      <div className="px-3 pt-3">
        <div className="btn-group btn-group-sm flex-wrap" role="group" aria-label={t("coldPlate.magnification")}>
          {(Object.keys(VIEWS) as View[]).map((key) => (
            <button key={key} type="button" className={`btn btn-outline-primary${key === view ? " active" : ""}`}
              aria-pressed={key === view} onClick={() => setView(key)}>
              {t(VIEWS[key].label)}
            </button>
          ))}
        </div>
        <p className="small text-secondary mt-2 mb-0">{t(VIEWS[view].description)}</p>
      </div>
      <div className="tpv-section-viewport" tabIndex={0} role="region" aria-label={t("coldPlate.drawing")}>
        <CrossSectionDrawing view={view} absorberThicknessUm={absorberThicknessUm} absorberTip={absorberTip} tips={tips} />
      </div>
      <ul className="tpv-section-key small px-3 mb-2" aria-label={t("coldPlate.layerColors")}>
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
        {rich("coldPlate.drawingAssumptions", { citation: <a href="https://doi.org/10.1016/j.joule.2024.05.002"
          target="_blank" rel="noreferrer">Roy-Layinde et al.</a> })}
      </figcaption>
    </figure>
  );
}
