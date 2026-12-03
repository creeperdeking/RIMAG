/**
 * ANS-like decay heat, the same expression as `RIMAEL.decayPower`.
 * `tau` is hours since shutdown. `epsH` keeps the power law finite at shutdown.
 */
export function decayHeatW(priorW: number, tOffS: number, tS: number, epsH = 1e-6): number {
  if (!(priorW > 0)) return 0;
  const tau = Math.max((tS - tOffS) / 3600, epsH);
  return 0.0128 * priorW * (tau ** -0.2 - (7200 + tau) ** -0.2);
}

/** Seconds after a change at which the decay curve is the steady "little bit". */
export const DECAY_EQUILIBRIUM_S = 1;

/** Decay heat while fission has been steady at `fissionW` [W]. */
export function equilibriumDecayW(fissionW: number): number {
  if (!(fissionW > 0)) return 0;
  return decayHeatW(fissionW, -DECAY_EQUILIBRIUM_S, 0);
}

/** Decay heat divided by the steady fission power that produces it. */
export function equilibriumDecayFraction(): number {
  return equilibriumDecayW(1);
}
