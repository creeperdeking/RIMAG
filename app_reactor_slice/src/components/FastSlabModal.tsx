import { useTranslation } from "../i18n/LanguageProvider";
import type { Translation } from "../i18n/LanguageProvider";
import type { MessageKey } from "../i18n/catalog";
import { materialLabel } from "../i18n/materialLabels";
import React, { useEffect, useState } from "react";
import { Alert, Button, Form, Modal } from "react-bootstrap";
import ChartHover, { type ChartTip } from "./ChartHover";
import type { Setup, SimulationParams } from "../configurations";
import { slabLayersFromSetup, type SlabLayerSpec, type SlabRole } from "../slabShield";

type Props = {
  show: boolean;
  setup: Setup;
  params: SimulationParams;
  saving: boolean;
  error: string | null;
  onHide: () => void;
  onAppend: (simulation: SimulationParams) => void;
};

const COLORS: Record<SlabRole, string> = {
  reflector: "#0f766e",
  moderator: "#64748b",
  absorber: "#334155",
  detector: "#dbeafe",
};

const ROLE_LABEL: Record<SlabRole, MessageKey> = {
  reflector: "slab.reflector",
  moderator: "slab.moderator",
  absorber: "slab.absorber",
  detector: "slab.score",
};

function formatLength(cm: number, formatNumber: Translation["formatNumber"]): string {
  if (cm >= 100) {
    const metres = cm / 100;
    return `${formatNumber(metres)} m`;
  }
  return `${formatNumber(cm)} cm`;
}

function clampInt(value: number, low: number, high: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(high, Math.max(low, Math.round(value)));
}

/** Rightmost `windowCm` of the stack, splitting the layer that the window cuts. */
function tailLayers(layers: SlabLayerSpec[], windowCm: number): SlabLayerSpec[] {
  const total = layers.reduce((sum, layer) => sum + layer.cm, 0);
  let skip = Math.max(0, total - windowCm);
  const shown: SlabLayerSpec[] = [];
  for (const layer of layers) {
    if (skip >= layer.cm - 1e-9) {
      skip -= layer.cm;
      continue;
    }
    shown.push({ ...layer, cm: layer.cm - skip });
    skip = 0;
  }
  return shown;
}

function slabTip(layers: SlabLayerSpec[], barY: number, x: number, y: number, originCm: number, { t, formatNumber }: Translation): ChartTip | null {
  if (y < barY || y > barY + 56 || x < 8 || x > 672) return null;
  const total = layers.reduce((sum, layer) => sum + layer.cm, 0);
  const width = 664;
  let cursor = 8;
  let traveled = originCm;
  for (const layer of layers) {
    const span = total > 0 ? (layer.cm / total) * width : 0;
    if (x >= cursor && x <= cursor + span) {
      const into = span > 0 ? ((x - cursor) / span) * layer.cm : 0;
      return {
        title: materialLabel(layer.name, t),
        rows: [
          { color: COLORS[layer.role], label: t(ROLE_LABEL[layer.role]), value: formatLength(layer.cm, formatNumber) },
          { label: t("slab.fromFuel"), value: formatLength(traveled + into, formatNumber) },
        ],
      };
    }
    cursor += span;
    traveled += layer.cm;
  }
  return null;
}

function SlabBar({
  layers,
  y,
  label,
}: {
  layers: SlabLayerSpec[];
  y: number;
  label: string;
}) {
  const { t, formatNumber } = useTranslation();
  const total = layers.reduce((sum, layer) => sum + layer.cm, 0);
  const x0 = 8;
  const width = 664;
  const height = 56;
  let cursor = x0;
  return (
    <g>
      <text x={x0} y={y - 8} fill="#475569" fontSize="12">
        {label}
      </text>
      {layers.map((layer, index) => {
        const span = total > 0 ? (layer.cm / total) * width : 0;
        const x = cursor;
        cursor += span;
        const ink = layer.role === "detector" ? "#0f172a" : "#f8fafc";
        const showText = span >= 56;
        return (
          <g key={`${layer.role}-${index}`}>
            <rect
              x={x}
              y={y}
              width={Math.max(span, 0.5)}
              height={height}
              fill={COLORS[layer.role]}
              stroke="#0f172a"
              strokeWidth={layer.role === "detector" ? 1 : 0.4}
            />
            {showText && (
              <text x={x + span / 2} y={y + 24} textAnchor="middle" fill={ink} fontSize="12">
                {layer.role === "detector" ? t("slab.score") : materialLabel(layer.name, t)}
              </text>
            )}
            {showText && (
              <text x={x + span / 2} y={y + 42} textAnchor="middle" fill={ink} fontSize="11">
                {formatLength(layer.cm, formatNumber)}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

const FastSlabModal: React.FC<Props> = ({ show, setup, params, saving, error, onHide, onAppend }) => {
  const translation = useTranslation();
  const { t, formatNumber } = translation;
  const [particles, setParticles] = useState(8000);
  const [batches, setBatches] = useState(8);
  const [threads, setThreads] = useState(8);
  const layers = slabLayersFromSetup({ ...setup, simulation: params });
  const solids = layers.filter((layer) => layer.role !== "detector");
  const totalCm = layers.reduce((sum, layer) => sum + layer.cm, 0);
  const enlarged = totalCm > 40 ? tailLayers(layers, 40) : null;

  useEffect(() => {
    if (!show) return;
    setParticles(8000);
    setBatches(8);
    setThreads(8);
  }, [show]);

  const append = () => {
    onAppend({
      ...params,
      run_mode: "slab",
      n_batches: clampInt(batches, 1, 500, 8),
      n_threads: clampInt(threads, 1, 256, 8),
      weight_windows: "no",
      slab_particles: clampInt(particles, 100, 1_000_000, 8000),
      slab_layers: layers,
    });
  };

  return (
    <Modal show={show} onHide={() => { if (!saving) onHide(); }} size="lg" centered scrollable backdrop={saving ? "static" : true}>
      <Modal.Header closeButton={!saving} closeLabel={t("common.close")}>
        <Modal.Title className="h5 mb-0">{t("slab.title")}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="small text-secondary mb-2">
          {t("slab.description")}
        </p>
        <ChartHover
          id="fast-slab-preview"
          viewBox={enlarged ? "0 0 680 230" : "0 0 680 130"}
          ariaLabel={layers.map((layer) => `${formatLength(layer.cm, formatNumber)} ${materialLabel(layer.name, t)}`).join(", ")}
          read={(x, y) => slabTip(layers, 28, x, y, 0, translation) ?? (enlarged ? slabTip(enlarged, 128, x, y, Math.max(0, totalCm - 40), translation) : null)}
        >
          <text x="8" y="16" fill="#0f172a" fontSize="13">
            {t("slab.fuelSide")}
          </text>
          <text x="672" y="16" fill="#0f172a" fontSize="13" textAnchor="end">
            {t("slab.ingaasSide")}
          </text>
          <SlabBar layers={layers} y={28} label={t("slab.fullChord", { length: formatLength(totalCm, formatNumber) })} />
          {enlarged && (
            <SlabBar layers={enlarged} y={128} label={t("slab.inset")} />
          )}
        </ChartHover>
        <div className="d-flex flex-wrap gap-3 small mt-2 mb-3">
          {layers.map((layer) => (
            <span key={`${layer.role}-${layer.name}`} className="d-inline-flex align-items-center gap-1">
              <span
                style={{
                  width: 12,
                  height: 12,
                  background: COLORS[layer.role],
                  border: "1px solid #0f172a",
                  display: "inline-block",
                }}
              />
              {t(ROLE_LABEL[layer.role])} · {materialLabel(layer.name, t)} · {formatLength(layer.cm, formatNumber)}
            </span>
          ))}
        </div>
        <p className="small text-secondary mb-3">
          {t("slab.resultExplanation", { durationNote: totalCm > 150
            ? t("slab.durationNote")
            : "" })}
        </p>
        {error && <Alert variant="danger">{error}</Alert>}
        <div className="d-flex flex-wrap gap-3">
          <Form.Group>
            <Form.Label className="small mb-1">{t("slab.particlesPerBatch")}</Form.Label>
            <Form.Control
              type="number"
              min={100}
              max={1000000}
              value={particles}
              disabled={saving}
              onChange={(event) => setParticles(Number(event.target.value))}
            />
          </Form.Group>
          <Form.Group>
            <Form.Label className="small mb-1">{t("simulation.batches")}</Form.Label>
            <Form.Control
              type="number"
              min={1}
              max={500}
              value={batches}
              disabled={saving}
              onChange={(event) => setBatches(Number(event.target.value))}
            />
          </Form.Group>
          <Form.Group>
            <Form.Label className="small mb-1">{t("simulation.threads")}</Form.Label>
            <Form.Control
              type="number"
              min={1}
              max={256}
              value={threads}
              disabled={saving}
              onChange={(event) => setThreads(Number(event.target.value))}
            />
          </Form.Group>
        </div>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" size="sm" onClick={onHide} disabled={saving}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" size="sm" onClick={append} disabled={saving || solids.length === 0}>
          {t(saving ? "slab.appending" : "simulation.append")}
        </Button>
      </Modal.Footer>
    </Modal>
  );
};

export default FastSlabModal;
