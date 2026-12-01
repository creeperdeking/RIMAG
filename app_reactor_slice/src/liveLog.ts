/** How many lines the live console keeps. Older lines stay in the run log file. */
export const MAX_LIVE_LOG_LINES = 500;

export type LiveLogBuffer = {
  lines: string[];
  dropped: number;
};

export function createLiveLogBuffer(): LiveLogBuffer {
  return { lines: [], dropped: 0 };
}

/**
 * Append lines and keep only the tail.
 * Mutates `buffer` so a flood of autorefine output does not copy the tail each time.
 */
export function appendLiveLog(
  buffer: LiveLogBuffer,
  incoming: readonly string[],
  max = MAX_LIVE_LOG_LINES,
): void {
  if (incoming.length === 0 || max <= 0) return;
  const lines = buffer.lines;
  for (let i = 0; i < incoming.length; i++) lines.push(incoming[i]);
  if (lines.length > max) {
    const extra = lines.length - max;
    lines.splice(0, extra);
    buffer.dropped += extra;
  }
}
