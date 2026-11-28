import React, { useState } from "react";

export type ChartTip = {
  title: string;
  rows: Array<{ color?: string; label: string; value: string }>;
  guideX?: number;
  guideTop?: number;
  guideBottom?: number;
};

type Props = {
  viewBox: string;
  className?: string;
  ariaLabel: string;
  width?: string | number;
  read: (x: number, y: number) => ChartTip | null;
  children: React.ReactNode;
} & Omit<React.SVGProps<SVGSVGElement>, "viewBox" | "children" | "onPointerMove" | "onPointerLeave">;

/** Linear value of a sorted series at x. Nulls break the segment. */
export function interpolateSeries(xs: number[], ys: Array<number | null | undefined>, x: number): number | null {
  if (xs.length === 0 || x < xs[0] || x > xs[xs.length - 1]) return null;
  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const a = ys[lo];
  const b = ys[hi];
  const span = xs[hi] - xs[lo];
  if (a == null || !Number.isFinite(a)) return b != null && Number.isFinite(b) ? b : null;
  if (b == null || !Number.isFinite(b)) return a;
  if (!(span > 0)) return a;
  return a + ((x - xs[lo]) / span) * (b - a);
}

export function svgLocalPoint(svg: SVGSVGElement, clientX: number, clientY: number): { x: number; y: number } | null {
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const point = svg.createSVGPoint();
  point.x = clientX;
  point.y = clientY;
  const local = point.matrixTransform(ctm.inverse());
  return { x: local.x, y: local.y };
}

function placeTip(clientX: number, clientY: number): { left: number; top: number } {
  const width = 220;
  const height = 150;
  let left = clientX + 14;
  let top = clientY + 14;
  if (left + width > window.innerWidth) left = Math.max(8, clientX - width - 8);
  if (top + height > window.innerHeight) top = Math.max(8, clientY - height);
  return { left, top };
}

export function ChartTipCard({ tip, left, top }: { tip: ChartTip; left: number; top: number }) {
  return (
    <div className="chart-tip" style={{ left, top }} role="tooltip">
      <div className="chart-tip-title">{tip.title}</div>
      {tip.rows.map((row, index) => (
        <div key={`${row.label}-${index}`} className="chart-tip-row">
          {row.color ? <i style={{ background: row.color }} /> : <i className="chart-tip-spacer" />}
          <span>{row.label}</span>
          <strong>{row.value}</strong>
        </div>
      ))}
    </div>
  );
}

const ChartHover: React.FC<Props> = ({ viewBox, className, ariaLabel, width = "100%", read, children, ...svgProps }) => {
  const [hover, setHover] = useState<{ tip: ChartTip; left: number; top: number } | null>(null);

  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const local = svgLocalPoint(event.currentTarget, event.clientX, event.clientY);
    if (!local) return;
    const tip = read(local.x, local.y);
    if (!tip) {
      setHover(null);
      return;
    }
    const placed = placeTip(event.clientX, event.clientY);
    setHover({ tip, ...placed });
  };

  return (
    <div className="chart-hover">
      <svg
        {...svgProps}
        viewBox={viewBox}
        className={className ? `chart-hover-svg ${className}` : "chart-hover-svg"}
        role="img"
        aria-label={ariaLabel}
        width={width}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
      >
        {children}
        {hover?.tip.guideX != null && (
          <line
            x1={hover.tip.guideX}
            x2={hover.tip.guideX}
            y1={hover.tip.guideTop ?? 0}
            y2={hover.tip.guideBottom ?? 0}
            stroke="#0f172a"
            strokeDasharray="3 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
            pointerEvents="none"
          />
        )}
      </svg>
      {hover && <ChartTipCard tip={hover.tip} left={hover.left} top={hover.top} />}
    </div>
  );
};

export default ChartHover;
