import { useTranslation } from "../i18n/LanguageProvider";
import { layerLabel, materialLabel } from "../i18n/materialLabels";
import React, { useMemo } from "react";
import ChartHover, { type ChartTip } from "./ChartHover";
import { LAYER_GROUPS } from "../constants";
import type { LayerRow, MaterialSpec, MixedSpec } from "../geometry";
import type { Groups } from "../layers";
import { materialFact } from "../materials";

type Props = {
  groups: Groups;
  layerCm: number | null;
  specs: Record<string, MaterialSpec>;
  mixed: Record<string, MixedSpec>;
  /** When set, only draw these group ids. */
  only?: string[];
  /** The designer stacks the shared disk on every bar. The fuel preview does not. */
  includeDisk?: boolean;
  title?: string;
  /** Neutron-shield material. The "Shield moderator" title uses this catalog color. */
  shieldModerator?: string;
};

type Segment = { name: string; cm: number; color: string; detail: string };

const LayerChart: React.FC<Props> = ({
  groups,
  layerCm,
  specs,
  mixed,
  only,
  includeDisk = true,
  title,
  shieldModerator = "Graphite",
}) => {
  const translation = useTranslation();
  const { t, formatNumber } = translation;
  const { columns, maxCm, legend } = useMemo(() => {
    const cols: Array<{ title: string; segments: Segment[] }> = [];
    const seen = new Map<string, string>();
    let tallest = 0;
    for (const [groupId] of LAYER_GROUPS) {
      if (only && !only.includes(groupId)) continue;
      const stacked = [
        ...(groups[groupId] ?? []),
        ...(includeDisk ? (groups.disk ?? []) : []),
      ] as LayerRow[];
      const segments: Segment[] = stacked.map((layer) => {
        const fact = materialFact(layer.name, specs, mixed, shieldModerator, translation);
        // One catalog color per material, from materials.py. The same disk is the same color on every bar.
        const color = fact?.color || "orange";
        let detail = "";
        if (fact?.composition) {
          detail = fact.composition;
          if (fact.density != null) detail += ` · ${formatNumber(fact.density)} g/cm³`;
        }
        if (!seen.has(layer.name)) seen.set(layer.name, color);
        return { name: materialLabel(layer.name, t), cm: layer.cm, color, detail };
      });
      const total = segments.reduce((sum, seg) => sum + seg.cm, 0);
      tallest = Math.max(tallest, total);
      cols.push({ title: layerLabel(groupId, t), segments });
    }
    return {
      columns: cols,
      maxCm: Math.max(tallest, 0.1),
      legend: [...seen.entries()].map(([name, color]) => ({ name: materialLabel(name, t), color })),
    };
  }, [groups, specs, mixed, only, includeDisk, shieldModerator, t, formatNumber, translation]);

  const preview = !includeDisk && columns.length === 1;
  const height = includeDisk ? 420 : 220;
  const barWidth = preview ? 168 : columns.length === 1 ? 160 : 56;
  const gap = 28;
  const left = 56;
  const bottom = preview ? 28 : 48;
  const top = 8;
  const plotH = height - top - bottom;
  const width = preview ? 520 : left + Math.max(columns.length, 1) * (barWidth + gap) + 24;
  const heading =
    title ?? (layerCm != null ? t("layers.thickness", { thickness: formatNumber(layerCm) }) : t("layers.mismatch"));
  const tickCount = 5;
  const read = (x: number, y: number): ChartTip | null => {
    if (x < left || y < top || y > top + plotH) return null;
    const cm = ((top + plotH - y) / plotH) * maxCm;
    const origin = left + 24;
    const colIndex = Math.floor((x - origin) / (barWidth + gap));
    const within = x - origin - colIndex * (barWidth + gap);
    const column = columns[colIndex];
    const heightRow = { label: t("layers.height"), value: `${formatNumber(cm)} cm` };
    if (!column || within < 0 || within > barWidth) {
      return { title: `${formatNumber(cm)} cm`, rows: [], guideX: x, guideTop: top, guideBottom: top + plotH };
    }
    let covered = 0;
    for (const segment of column.segments) {
      const next = covered + segment.cm;
      if (cm >= covered && cm <= next) {
        return {
          title: column.title,
          rows: [
            { color: segment.color, label: segment.name, value: `${formatNumber(segment.cm)} cm` },
            heightRow,
            ...(segment.detail ? [{ label: t("layers.material"), value: segment.detail }] : []),
          ],
          guideX: x,
          guideTop: top,
          guideBottom: top + plotH,
        };
      }
      covered = next;
    }
    return { title: column.title, rows: [heightRow], guideX: x, guideTop: top, guideBottom: top + plotH };
  };

  return (
    <div className="border rounded p-2 bg-white">
      <div className="fw-semibold mb-1">{heading}</div>
      <ChartHover viewBox={`0 0 ${width} ${height}`} className="layer-chart-svg" ariaLabel={heading} read={read}>
        {Array.from({ length: tickCount + 1 }, (_, i) => {
          const value = (maxCm * i) / tickCount;
          const y = top + plotH - (i / tickCount) * plotH;
          return (
            <g key={value}>
              <line x1={left - 6} y1={y} x2={left} y2={y} stroke="#94a3b8" />
              <text x={left - 10} y={y} textAnchor="end" dominantBaseline="middle" fontSize={11} fill="#4d615b">
                {formatNumber(value)}
              </text>
            </g>
          );
        })}
        <line x1={left} y1={top} x2={left} y2={top + plotH} stroke="#94a3b8" />
        <text
          x={16}
          y={top + plotH / 2}
          transform={`rotate(-90 16 ${top + plotH / 2})`}
          textAnchor="middle"
          fontSize={11}
          fill="#4d615b"
        >
          cm
        </text>
        {columns.map((col, colIndex) => {
          const x = left + 24 + colIndex * (barWidth + gap);
          let y = top + plotH;
          return (
            <g key={col.title}>
              {col.segments.map((seg, segIndex) => {
                const h = (seg.cm / maxCm) * plotH;
                y -= h;
                return <rect key={`${col.title}-${segIndex}`} x={x} y={y} width={barWidth} height={Math.max(h, 0)} fill={seg.color} />;
              })}
              <text x={x + barWidth / 2} y={height - 16} textAnchor="middle" fontSize={12} fill="#4d615b">
                {col.title}
              </text>
            </g>
          );
        })}
      </ChartHover>
      {includeDisk ? null : (
        <div className="d-flex flex-wrap gap-3 small text-secondary mt-1">
          {legend.map((item) => (
            <span key={item.name} className="line-chart-key">
              <i style={{ background: item.color }} />
              {item.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

export default LayerChart;
