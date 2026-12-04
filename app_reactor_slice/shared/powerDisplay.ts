import { formatNumber } from "./numberDisplay";
export type PowerKind = "thermal" | "electric";

export function formatPowerMw(mw: number, kind: PowerKind): string {
  if (!Number.isFinite(mw)) return "—";
  return `${formatNumber(mw)} MW${kind === "thermal" ? "th" : "e"}`;
}

export function formatPower(kw: number | null, kind: PowerKind): string {
  if (kw === null) return "—";
  if (kw >= 1000) return formatPowerMw(kw / 1000, kind);
  return `${formatNumber(kw)} kW${kind === "thermal" ? "th" : "e"}`;
}
