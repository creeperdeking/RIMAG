export type DisplayOptions = {
  /** Override only when a readout needs more resolution than the general rule. */
  fractionDigits?: number;
  group?: boolean;
  locale?: string;
};

const formatters = new Map<string, Intl.NumberFormat>();

function formatter(locale: string | undefined, digits: number, group: boolean): Intl.NumberFormat {
  const key = `${locale ?? ""}:${digits}:${group}`;
  let numberFormat = formatters.get(key);
  if (!numberFormat) {
    numberFormat = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: group,
    });
    formatters.set(key, numberFormat);
  }
  return numberFormat;
}

/** Format a readout without changing the underlying numeric value. */
export function formatNumber(value: number | null | undefined, options: DisplayOptions = {}): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  const digits = options.fractionDigits ?? (magnitude > 100 ? 0 : magnitude < 1 ? 2 : 1);
  const group = options.group ?? false;
  const locale = options.locale ?? (group ? undefined : "en-US");
  const rounded = formatter(locale, digits, group).format(value);
  return /^-0(?:[.,]0+)?$/.test(rounded) ? rounded.slice(1) : rounded;
}
