export function positiveRunNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

type NumberedRun = {
  id: string;
  createdAt?: string;
  number?: number;
};

/**
 * Fill in missing run numbers in creation order, and keep `nextNumber` past
 * every number already stored. Existing numbers are left as they are.
 */
export function assignRunNumbers<T extends NumberedRun>(
  items: T[],
  nextNumber: number,
): { nextNumber: number; changed: boolean } {
  let changed = false;
  let next = nextNumber;
  let highest = 0;
  for (const item of items) {
    const number = positiveRunNumber(item.number);
    if (number != null && number > highest) highest = number;
  }
  if (highest + 1 > next) {
    next = highest + 1;
    changed = true;
  }
  const missing = items.filter((item) => positiveRunNumber(item.number) == null);
  missing.sort((a, b) => {
    const byTime = (a.createdAt || "").localeCompare(b.createdAt || "");
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
  for (const item of missing) {
    item.number = next;
    next += 1;
    changed = true;
  }
  return { nextNumber: next, changed };
}
