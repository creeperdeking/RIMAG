"""Material-z coordinate of the conical layer stack.

Layer surfaces are one-sided cones about the column axis. A lab point
(x, y, z) sits on the cone of material coordinate s when

    z = s / cos(pitch) - rho * tan(pitch)

for the unshifted shell, with rho the distance to the nearest column axis.
Solving for s and folding by the material pitch (the shells repeat every
pitch) gives a coordinate that is constant on each sheet. Pitch 0 is flat,
so s is lab z.

The fold uses half-away-from-zero rounding, matching C++ std::round in the
OpenMC mesh lookup.
"""

from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class MaterialFrame:
    """What the weight-window mesh needs in order to index layers."""

    pitch_deg: float
    pitch_cm: float
    axes: tuple[tuple[float, float], ...]
    edges_cm: tuple[float, ...]
    ingaas_cm: tuple[tuple[float, float], ...]


def round_half_away(value: float) -> float:
    """std::round: halves go away from zero. Python round goes to even."""
    if value >= 0.0:
        return float(math.floor(value + 0.5))
    return float(math.ceil(value - 0.5))


def fold_period(value: float, period: float) -> float:
    if period <= 0.0:
        return value
    return value - period * round_half_away(value / period)


def nearest_axis(
    x: float, y: float, axes: tuple[tuple[float, float], ...]
) -> tuple[float, float]:
    best = axes[0]
    best_d = float("inf")
    for ax, ay in axes:
        d = (x - ax) ** 2 + (y - ay) ** 2
        if d < best_d:
            best_d = d
            best = (ax, ay)
    return best


def material_z(
    x: float,
    y: float,
    z: float,
    pitch_deg: float,
    pitch_cm: float,
    axes: tuple[tuple[float, float], ...],
) -> float:
    """Layer coordinate in [-pitch/2, pitch/2]. Pitch 0 returns lab z."""
    if abs(pitch_deg) < 1e-12 or pitch_cm <= 0.0 or not axes:
        return z
    ax, ay = nearest_axis(x, y, axes)
    rho = math.hypot(x - ax, y - ay)
    rad = math.radians(pitch_deg)
    s = z * math.cos(rad) + rho * math.sin(rad)
    return fold_period(s, pitch_cm)


def lab_z_on_center_shell(
    x: float,
    y: float,
    s: float,
    pitch_deg: float,
    axes: tuple[tuple[float, float], ...],
) -> float:
    """Lab z of material coordinate s on the unshifted shell."""
    if abs(pitch_deg) < 1e-12 or not axes:
        return s
    ax, ay = nearest_axis(x, y, axes)
    rho = math.hypot(x - ax, y - ay)
    rad = math.radians(pitch_deg)
    return s / math.cos(rad) - rho * math.tan(rad)


def lab_z_in_period(
    x: float,
    y: float,
    s: float,
    pitch_deg: float,
    pitch_cm: float,
    axes: tuple[tuple[float, float], ...],
) -> float:
    """Lab z of material coordinate s inside one transport period."""
    if abs(pitch_deg) < 1e-12 or pitch_cm <= 0.0 or not axes:
        return s
    z0 = lab_z_on_center_shell(x, y, s, pitch_deg, axes)
    period = pitch_cm / math.cos(math.radians(pitch_deg))
    return fold_period(z0, period)


def material_layer_edges(
    stacks_cm: list[list[float]], pitch_cm: float
) -> list[float]:
    """Union of every zone's layer boundaries across one material pitch.

    The first and last edges are exactly ±pitch/2. Edges closer than 1e-8 cm
    are the same plane.
    """
    z0 = -0.5 * float(pitch_cm)
    raw = [z0, z0 + float(pitch_cm)]
    for stack in stacks_cm:
        z = z0
        for thickness in stack:
            if thickness <= 0.0:
                continue
            z += float(thickness)
            raw.append(z)
    ordered = sorted(raw)
    merged = [ordered[0]]
    for z in ordered[1:]:
        if z - merged[-1] > 1e-8:
            merged.append(z)
    merged[0] = z0
    merged[-1] = z0 + float(pitch_cm)
    return merged


def ingaas_intervals(
    stacks: list[list[tuple[str, float]]], pitch_cm: float
) -> list[tuple[float, float]]:
    """Material-z spans of layers named InGaAs. Duplicate spans are dropped."""
    z0 = -0.5 * float(pitch_cm)
    found: list[tuple[float, float]] = []
    for stack in stacks:
        z = z0
        for name, thickness in stack:
            if thickness <= 0.0:
                continue
            z1 = z + float(thickness)
            if name == "InGaAs":
                if not any(
                    abs(z - a) <= 1e-8 and abs(z1 - b) <= 1e-8 for a, b in found
                ):
                    found.append((z, z1))
            z = z1
    return found


def grids_match(
    saved: list[float] | tuple[float, ...],
    fresh: list[float] | tuple[float, ...],
    atol: float = 1e-4,
) -> bool:
    if len(saved) != len(fresh):
        return False
    return all(abs(float(a) - float(b)) <= atol for a, b in zip(saved, fresh))
