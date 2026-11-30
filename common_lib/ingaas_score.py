"""Raise an InGaAs dose when some weight-window mesh cells scored nothing.

The tally sums tracks over the whole sheet and divides by the full volume.
A mesh cell with no window contributes no tracks and still sits in that
volume, so the average is low by about the missed share. Multiplying by
voxels / reached lets the scored cells stand in for the whole sheet.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class IngaasScoreCorrection:
    """``factor`` is 1 unless ``status`` is ``applied``."""

    factor: float
    reached: int | None
    voxels: int | None
    status: str

    @property
    def applied(self) -> bool:
        return self.status == "applied"


UNKNOWN = IngaasScoreCorrection(1.0, None, None, "unknown")


def _finite(value) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def correction_from_counts(reached: int, voxels: int) -> IngaasScoreCorrection:
    """Scale from the mesh-cell counts stored on a weight-window pass."""
    if voxels <= 0:
        return UNKNOWN
    if reached <= 0:
        return IngaasScoreCorrection(1.0, 0, voxels, "empty")
    if reached >= voxels:
        return IngaasScoreCorrection(1.0, reached, voxels, "complete")
    return IngaasScoreCorrection(voxels / reached, reached, voxels, "applied")


def correction_from_meta(meta: dict | None) -> IngaasScoreCorrection:
    """Read ``ingaas_reached`` / ``ingaas_voxels``, or the reach fraction."""
    if not isinstance(meta, dict):
        return UNKNOWN
    reached = _finite(meta.get("ingaas_reached"))
    voxels = _finite(meta.get("ingaas_voxels"))
    if reached is not None and voxels is not None:
        return correction_from_counts(int(reached), int(voxels))
    fraction = _finite(meta.get("ingaas_reach_fraction"))
    if fraction is None:
        return UNKNOWN
    if fraction >= 1.0:
        return IngaasScoreCorrection(1.0, None, None, "complete")
    if fraction <= 0.0:
        return IngaasScoreCorrection(1.0, None, None, "empty")
    return IngaasScoreCorrection(1.0 / fraction, None, None, "applied")


def format_score_scale_line(correction: IngaasScoreCorrection) -> str | None:
    """One log line. The queue parser reads this back onto the result."""
    if not correction.applied:
        return None
    if correction.reached is None or correction.voxels is None:
        return f"InGaAs score scale: {correction.factor:.6g}"
    return (
        f"InGaAs score scale: {correction.factor:.6g} "
        f"({correction.reached}/{correction.voxels} mesh cells)"
    )
