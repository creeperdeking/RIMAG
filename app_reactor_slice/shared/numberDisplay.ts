type DisplayOptions = {
  /** Override only when a readout needs more resolution than the general rule. */
  fractionDigits?: number;
  group?: boolean;
};

const plain = [0, 1, 2].map((digits) => new Intl.NumberFormat("en-US", {
  minimumFractionDigits: digits,
  maximumFractionDigits: digits,
  useGrouping: false,
}));

/** Format a readout without changing the underlying numeric value. */
export function formatNumber(value: number | null | undefined, options: DisplayOptions = {}): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  const digits = options.fractionDigits ?? (magnitude > 100 ? 0 : magnitude < 1 ? 2 : 1);
  const rounded = options.group
    ? value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : plain[digits]?.format(value) ?? value.toFixed(digits);
  return /^-0(?:[.,]0+)?$/.test(rounded) ? rounded.slice(1) : rounded;
}
