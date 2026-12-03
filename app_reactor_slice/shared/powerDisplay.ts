export type PowerKind = "thermal" | "electric";

export function formatPowerMw(mw: number, kind: PowerKind): string {
  if (!Number.isFinite(mw)) return "—";
  const display = mw > 100 ? Math.round(mw) : Number(mw.toPrecision(4));
  return `${display} MW${kind === "thermal" ? "th" : "e"}`;
}

export function formatPower(kw: number | null, kind: PowerKind): string {
  if (kw === null) return "—";
  if (kw >= 1000) return formatPowerMw(kw / 1000, kind);
  return `${Number(kw.toPrecision(4))} kW${kind === "thermal" ? "th" : "e"}`;
}
