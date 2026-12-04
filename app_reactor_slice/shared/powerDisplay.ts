import { formatNumber } from "./numberDisplay";
export type PowerKind = "thermal" | "electric";

export function formatPowerMw(mw: number, kind: PowerKind, locale?: string): string {
  if (!Number.isFinite(mw)) return "—";
  return `${formatNumber(mw, { locale })} MW${kind === "thermal" ? "th" : "e"}`;
}

export function formatPower(kw: number | null, kind: PowerKind, locale?: string): string {
  if (kw === null) return "—";
  if (Math.abs(kw) >= 1000) return formatPowerMw(kw / 1000, kind, locale);
  return `${formatNumber(kw, { locale })} kW${kind === "thermal" ? "th" : "e"}`;
}
