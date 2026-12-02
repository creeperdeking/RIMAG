/** Fission command falls to zero across this many seconds of model time. */
export const SCRAM_MODEL_S = 3;

/** Commanded fission power while a scram is in progress. `elapsedS` is model time. */
export function scramCommandW(startW: number, elapsedS: number, durationS = SCRAM_MODEL_S): number {
  if (!(startW > 0) || !(durationS > 0) || elapsedS >= durationS) return 0;
  return startW * (1 - Math.max(0, elapsedS) / durationS);
}
