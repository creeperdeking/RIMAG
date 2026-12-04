"""Keep MAGIC weight windows inside what one history is allowed to split.

OpenMC adds the split factor (between 2 and max_split) to a counter on the
particle and refuses another split once that counter reaches
max_history_splits. Daughters inherit the counter, so the whole family shares
one budget. With max_split 10 and a cap of 250 that budget is 23
factor-of-ten splits, after holding two back for the lip.

max_lower_bound_ratio does not cap a single bin. The first window more than
that ratio below the particle sets one scale, and every later window is
multiplied by it, so the history stops splitting. Leave the ratio at 1.

Those decades are a ceiling, not a slope to paint across the core. The fuel
is a plateau: cells within one split of the peak stay there, so a neutron
born at weight 1 does not split just to reach its own window. A step steeper
than one split is raised until a single split enters the next cell. A flat
floor below that plateau is tilted by the minimum split so the history can
keep walking, and it stops at the decade ceiling. A map that already spends
the whole ceiling on a one-cell peak is put back on the plateau; that slope
is the split cascade that overflows the secondary bank.

A quiet energy group in a cell is raised to that cell's window. A scatter
would otherwise spend the budget inside one cell.

When the map is loaded for transport, give each empty face-neighbor of the
deep edge a window one split below that edge. The history then splits once
into that cell, MAGIC can score it, and the frontier moves one mesh cell.
Do not write that lip back to disk: the next spread would treat it as scored
and walk another cell without new tallies. Do not paste the previous pass's
bounds into empty bins either; those belong to a different flux map.

A refine pass keeps a newly visited bin only when it sits on that one-cell
lip. A visit farther out is dropped, so one streaming history cannot pull
the slope across the shield. A bin visited once has relative error 1, and
rounding can put it just over a threshold of 1; that bin still counts.
"""

from __future__ import annotations

import heapq
import math

import numpy as np

# Matches the cap written to settings.xml for seed, refine, and use.
# 250 // max_split 10, minus the two splits reserved for the lip, is 23 decades.
DEFAULT_HISTORY_SPLITS = 250
DEFAULT_MAX_SPLIT = 10
# Held back from the saved map so transport can still pay for the lip.
DEFAULT_RESERVE_SPLITS = 2


def followable_decades(
    history_splits: int = DEFAULT_HISTORY_SPLITS,
    max_split: int = DEFAULT_MAX_SPLIT,
    reserve: int = DEFAULT_RESERVE_SPLITS,
) -> int:
    """How many factor-of-max_split steps a history can follow in a saved map."""
    factor = max(2, int(max_split))
    events = int(history_splits) // factor - int(reserve)
    return max(1, events)


def _bounds(lower, upper) -> tuple[np.ndarray, np.ndarray]:
    lo = np.array(lower, dtype=float, copy=True)
    up = np.array(upper, dtype=float, copy=True)
    if lo.shape != up.shape or lo.ndim < 2:
        raise ValueError(
            "lower and upper weight-window bounds must share a shape (..., energy)"
        )
    return lo, up


def _valid_windows(lo: np.ndarray, up: np.ndarray) -> np.ndarray:
    """Bins MAGIC actually scored: a positive lower bound and an upper above it."""
    valid = np.isfinite(lo) & (lo > 0.0)
    broken = valid & ~(np.isfinite(up) & (up > lo))
    up[broken] = lo[broken] * 3.0
    return valid


def _split_cost(rho: float, factor: int) -> int:
    """Split-counter cost of falling by ``rho``, in events of at most ``factor``.

    One event divides the weight by ``n_split`` (at least 2, at most
    ``factor``) and adds ``n_split`` to the history counter. A step that does
    not get lighter costs nothing.
    """
    factor = max(2, int(factor))
    if not math.isfinite(rho) or rho <= 1.0 + 1e-9:
        return 0
    cost = 0
    remaining = float(rho)
    for _ in range(100000):
        if remaining <= 1.0 + 1e-6:
            break
        if remaining > factor:
            step = factor
        else:
            step = max(2, int(math.ceil(remaining - 1e-9)))
        cost += step
        remaining /= float(step)
        if cost > 10_000_000:
            break
    return cost


def _spatial_lower(lo: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Per-cell window from the easiest energy group, and which cells are scored."""
    positive = np.isfinite(lo) & (lo > 0.0)
    spatial = np.max(np.where(positive, lo, 0.0), axis=-1)
    scored = np.any(positive, axis=-1)
    return spatial, scored


def _neighbors(idx: tuple[int, ...], shape: tuple[int, ...]):
    for axis in range(len(idx)):
        for delta in (-1, 1):
            nxt = list(idx)
            nxt[axis] += delta
            if nxt[axis] < 0 or nxt[axis] >= shape[axis]:
                continue
            yield tuple(nxt)


def _peak_mask(spatial: np.ndarray, scored: np.ndarray) -> np.ndarray:
    peak = float(spatial[scored].max())
    return scored & np.isclose(spatial, peak, rtol=1e-7, atol=0.0)


def _hop_distances(scored: np.ndarray, sources: np.ndarray) -> np.ndarray:
    """Face-neighbor distance through scored cells. -1 if the peak cannot reach."""
    from collections import deque

    hops = np.full(scored.shape, -1, dtype=np.int32)
    queue: deque[tuple[int, ...]] = deque()
    for index in np.argwhere(sources):
        idx = tuple(int(v) for v in index)
        hops[idx] = 0
        queue.append(idx)
    while queue:
        idx = queue.popleft()
        for nidx in _neighbors(idx, scored.shape):
            if not scored[nidx] or hops[nidx] >= 0:
                continue
            hops[nidx] = hops[idx] + 1
            queue.append(nidx)
    return hops


def _plateau_level(spatial: np.ndarray, scored: np.ndarray, factor: int) -> float:
    """Lowest window that still belongs to the source plateau."""
    peak = float(spatial[scored].max())
    return peak / float(max(2, int(factor)))


def _descent_costs(
    spatial: np.ndarray,
    scored: np.ndarray,
    factor: int,
    available: int,
) -> np.ndarray:
    """Split counts to reach each cell.

    -1 means no such path fits in ``available``. The source plateau, every
    cell within one split of the peak, is free to cross: fission neutrons are
    born there and must not split just to stand on their window. A deeper
    step costs its splits, and a step steeper than one split is not a path.
    Equal windows below the plateau are not a step.
    """
    cost = np.full(scored.shape, -1, dtype=np.int32)
    if not np.any(scored):
        return cost
    plateau = _plateau_level(spatial, scored, factor)
    heap: list[tuple[int, tuple[int, ...]]] = []
    for index in np.argwhere(_peak_mask(spatial, scored)):
        idx = tuple(int(v) for v in index)
        cost[idx] = 0
        heapq.heappush(heap, (0, idx))
    while heap:
        spent, idx = heapq.heappop(heap)
        if spent != int(cost[idx]):
            continue
        src = float(spatial[idx])
        for nidx in _neighbors(idx, spatial.shape):
            if not scored[nidx]:
                continue
            dst = float(spatial[nidx])
            if dst <= 0.0:
                continue
            if dst >= plateau * (1.0 - 1e-9) and dst + 1e-30 >= src * (1.0 - 1e-9):
                nxt_cost = spent
            elif src <= dst * (1.0 + 1e-9):
                continue
            else:
                step = _split_cost(src / dst, factor)
                if step <= 0 or step > factor:
                    continue
                nxt_cost = spent + step
            if nxt_cost > available:
                continue
            if cost[nidx] >= 0 and nxt_cost >= int(cost[nidx]):
                continue
            cost[nidx] = nxt_cost
            heapq.heappush(heap, (nxt_cost, nidx))
    return cost


def _budget_counts(
    history_splits: int,
    factor: int,
    reserve: int,
) -> tuple[int, int]:
    decades = followable_decades(history_splits, factor, reserve)
    return decades, decades * factor


def _groups_fit(lo: np.ndarray, valid: np.ndarray, factor: int) -> bool:
    """True when every cell's energy groups sit within one split of each other."""
    if not np.any(valid):
        return True
    # Walk cells. A full python loop is fine: the mesh is a few hundred cells.
    for index in np.ndindex(lo.shape[:-1]):
        groups = lo[index][valid[index]]
        if groups.size <= 1:
            continue
        rho = float(groups.max() / groups.min())
        if _split_cost(rho, factor) > factor:
            return False
    return True


def _spatial_is_followable(
    spatial: np.ndarray,
    scored: np.ndarray,
    factor: int,
    available: int,
) -> bool:
    if not np.any(scored):
        return True
    cost = _descent_costs(spatial, scored, factor, available)
    return bool(np.all(cost[scored] >= 0))


def walkable_spatial_mask(
    lower,
    *,
    history_splits: int = DEFAULT_HISTORY_SPLITS,
    max_split: int = DEFAULT_MAX_SPLIT,
    reserve: int = DEFAULT_RESERVE_SPLITS,
) -> np.ndarray:
    """Cells a history can enter by splitting along a strictly falling slope.

    The last axis of ``lower`` is energy. A cell on a flat floor is left out,
    even when its lower bound is positive: the splits have already stopped.
    """
    lo = np.array(lower, dtype=float, copy=False)
    if lo.ndim < 2:
        raise ValueError("lower bounds must have a spatial axis and an energy axis")
    factor = max(2, int(max_split))
    _, available = _budget_counts(history_splits, factor, reserve)
    spatial, scored = _spatial_lower(lo)
    if not np.any(scored):
        return np.zeros(spatial.shape, dtype=bool)
    cost = _descent_costs(spatial, scored, factor, available)
    return cost >= 0


def _window_ratio(lo: np.ndarray, up: np.ndarray, valid: np.ndarray) -> float:
    ratios = up[valid] / lo[valid]
    ratios = ratios[np.isfinite(ratios) & (ratios > 1.0)]
    if ratios.size == 0:
        return 3.0
    return float(np.median(ratios))


def _unify_groups(lo: np.ndarray, up: np.ndarray, ratio: float) -> None:
    """Give every energy group in a scored cell that cell's easiest window."""
    spatial, scored = _spatial_lower(lo)
    for index in np.ndindex(scored.shape):
        if not scored[index]:
            continue
        value = float(spatial[index])
        lo[index] = value
        up[index] = value * ratio


def _full_budget_slope(
    spatial: np.ndarray,
    scored: np.ndarray,
    factor: int,
) -> bool:
    """True when one peak cell carries the whole decade ceiling across the mesh.

    That is the map written by spending every decade on the core. Hop 1 is
    still close to the peak, so a per-step check does not see it, but a
    neutron born a few cells away is already several splits below weight 1.
    """
    total = int(np.count_nonzero(scored))
    if total < 8:
        return False
    peak = float(spatial[scored].max())
    if peak <= 0.0:
        return False
    near_level = _plateau_level(spatial, scored, factor)
    near = int(np.count_nonzero(scored & (spatial >= near_level * (1.0 - 1e-9))))
    if near >= 8:
        return False
    # Three splits below the peak is already enough to fill the secondary bank
    # when the source plateau is only a cell or two.
    return float(spatial[scored].min()) < peak / float(factor) ** 3


def _reshape_spatial(
    spatial: np.ndarray,
    scored: np.ndarray,
    factor: int,
    decades: int,
) -> np.ndarray:
    """Keep the source plateau and make every deeper step one split.

    A full-budget slope is returned to the peak. Anywhere else, a cliff is
    raised to one split below its parent and a flat floor below the plateau
    is tilted by two so the walk continues. Nothing goes below the decade
    ceiling.
    """
    out = np.array(spatial, copy=True)
    if not np.any(scored):
        return out
    peak = float(spatial[scored].max())
    if _full_budget_slope(spatial, scored, factor):
        out[scored] = peak
        return out

    factor_f = float(max(2, int(factor)))
    floor = peak / factor_f ** int(decades)
    plateau = scored & (spatial >= peak / factor_f * (1.0 - 1e-9))
    assigned = np.array(plateau, copy=True)
    heap: list[tuple[float, tuple[int, ...]]] = []
    for index in np.argwhere(plateau):
        idx = tuple(int(v) for v in index)
        heapq.heappush(heap, (-float(out[idx]), idx))
    while heap:
        neg, idx = heapq.heappop(heap)
        parent = float(out[idx])
        if -neg < parent * (1.0 - 1e-9):
            continue
        for nidx in _neighbors(idx, spatial.shape):
            if not scored[nidx] or plateau[nidx]:
                continue
            current = float(spatial[nidx])
            lowest = max(parent / factor_f, floor)
            if lowest >= parent * (1.0 - 1e-12):
                proposed = parent
            elif current < parent and current >= lowest * (1.0 - 1e-9):
                proposed = current
            elif current >= parent:
                proposed = max(parent / 2.0, lowest)
                if proposed >= parent:
                    proposed = lowest
            else:
                proposed = lowest
            if assigned[nidx] and proposed <= float(out[nidx]) * (1.0 + 1e-9):
                continue
            out[nidx] = proposed
            assigned[nidx] = True
            heapq.heappush(heap, (-proposed, nidx))
    return out


def _write_spatial(
    lo: np.ndarray,
    up: np.ndarray,
    spatial: np.ndarray,
    scored: np.ndarray,
    ratio: float,
) -> None:
    for index in np.ndindex(scored.shape):
        if not scored[index]:
            continue
        value = float(spatial[index])
        lo[index] = value
        up[index] = value * ratio


def clamp_weight_window_span(
    lower,
    upper,
    *,
    history_splits: int = DEFAULT_HISTORY_SPLITS,
    max_split: int = DEFAULT_MAX_SPLIT,
    reserve: int = DEFAULT_RESERVE_SPLITS,
) -> tuple[np.ndarray, np.ndarray, int]:
    """Keep the source plateau and limit every deeper step to one split.

    A map a history can already walk is returned unchanged. A quiet energy
    group is lifted to its cell's window. A cliff is raised to one split
    below the cell it is entered from. A slope that spends the whole decade
    ceiling on a one-cell peak is put back on that peak. Empty cells stay
    empty. Upper bounds keep the map's window width. Applying this twice
    changes nothing. Returns the new arrays and how many lower bounds moved.
    """
    lo, up = _bounds(lower, upper)
    valid = _valid_windows(lo, up)
    if not np.any(valid):
        return lo, up, 0
    factor = max(2, int(max_split))
    decades, available = _budget_counts(history_splits, factor, reserve)
    ratio = _window_ratio(lo, up, valid)
    spatial, scored = _spatial_lower(lo)
    original = lo.copy()
    if _full_budget_slope(spatial, scored, factor):
        _write_spatial(lo, up, _reshape_spatial(spatial, scored, factor, decades), scored, ratio)
    else:
        spatial_ok = _spatial_is_followable(spatial, scored, factor, available)
        groups_ok = _groups_fit(lo, valid, factor)
        if spatial_ok and groups_ok:
            return lo, up, 0
        if spatial_ok:
            _unify_groups(lo, up, ratio)
        else:
            _write_spatial(
                lo,
                up,
                _reshape_spatial(spatial, scored, factor, decades),
                scored,
                ratio,
            )
    changed = int(np.count_nonzero(~np.isclose(lo, original, rtol=1e-8, atol=0.0)))
    return lo, up, changed


def _frontier_bins(lo_e: np.ndarray, scored: np.ndarray) -> np.ndarray:
    """Scored bins that have no strictly deeper scored face neighbor.

    The source region fails this test, so an empty cell beside the fuel does
    not grow a window. The deep edge passes it, including a flat plateau.
    """
    frontier = np.array(scored, copy=True)
    for axis in range(lo_e.ndim):
        for shift in (-1, 1):
            n_lo = np.roll(lo_e, shift, axis=axis)
            n_scored = np.roll(scored, shift, axis=axis)
            edge = [slice(None)] * lo_e.ndim
            edge[axis] = 0 if shift == 1 else -1
            n_scored[tuple(edge)] = False
            frontier &= ~(n_scored & (n_lo < lo_e))
    return frontier


def extend_weight_window_frontier(
    lower,
    upper,
    *,
    max_split: int = DEFAULT_MAX_SPLIT,
) -> tuple[np.ndarray, np.ndarray, int]:
    """Put a one-split window on empty face-neighbors of the deep edge.

    Only bins with no deeper scored neighbor seed the lip, so the halo grows
    past the frontier and not sideways out of the fuel. An empty cell that
    also touches a window more than one split higher is a hole back toward
    the source and stays empty: a lip there would consume the whole budget.
    Corners stay empty,
    and the mesh does not wrap, so one call advances the frontier by a single
    mesh step. The new window continues the deepest such neighbor and keeps
    that neighbor's upper/lower ratio.
    """
    lo, up = _bounds(lower, upper)
    factor = float(max(2, int(max_split)))
    added = 0
    for energy in range(lo.shape[-1]):
        lo_e = lo[..., energy]
        up_e = up[..., energy]
        scored = _valid_windows(lo_e, up_e)
        if not np.any(scored):
            continue
        frontier = _frontier_bins(lo_e, scored)
        best_lo = np.full(lo_e.shape, np.inf)
        best_ratio = np.ones(lo_e.shape, dtype=float)
        high_lo = np.zeros(lo_e.shape, dtype=float)
        for axis in range(lo_e.ndim):
            for shift in (-1, 1):
                n_lo = np.roll(lo_e, shift, axis=axis)
                n_up = np.roll(up_e, shift, axis=axis)
                n_scored = np.roll(scored, shift, axis=axis)
                n_frontier = np.roll(frontier, shift, axis=axis)
                edge = [slice(None)] * lo_e.ndim
                edge[axis] = 0 if shift == 1 else -1
                n_scored[tuple(edge)] = False
                n_frontier[tuple(edge)] = False
                high_lo = np.maximum(high_lo, np.where(n_scored, n_lo, 0.0))
                n_edge = np.where(n_frontier, n_lo, np.inf)
                deeper = n_edge < best_lo
                ratio = np.ones(lo_e.shape, dtype=float)
                np.divide(
                    n_up,
                    np.where(n_frontier, n_lo, 1.0),
                    out=ratio,
                    where=n_frontier & (n_lo > 0.0),
                )
                best_lo = np.where(deeper, n_edge, best_lo)
                best_ratio = np.where(deeper, ratio, best_ratio)
        # A hole between the deep edge and a much higher window would make a
        # heavy particle split until the budget ran out. Only cells whose
        # scored neighbors all sit within one split of the edge get a lip.
        extend = (
            (~scored)
            & np.isfinite(best_lo)
            & (best_lo > 0.0)
            & (high_lo <= best_lo * factor)
        )
        count = int(np.count_nonzero(extend))
        if count == 0:
            continue
        added += count
        new_lo = best_lo[extend] / factor
        new_up = new_lo * np.maximum(best_ratio[extend], 1.0 + 1e-6)
        lo_e[extend] = new_lo
        up_e[extend] = new_up
    return lo, up, added


def keep_scored_frontier(
    previous_lower,
    previous_upper,
    generated_lower,
    generated_upper,
) -> tuple[np.ndarray, np.ndarray, int, int]:
    """Keep flux on the saved map and on its one-cell lip.

    Bins the previous pass already scored stay. Bins MAGIC scored on the
    one-split lip stay too. Any other visit is cleared, so the slope cannot
    advance more than one mesh step on this pass. A cell the new tally missed
    is left empty; the old bounds are not copied back in. Returns the filtered
    bounds, how many kept bins are on the lip, and how many visits were dropped.
    """
    prev_lo, prev_up = _bounds(previous_lower, previous_upper)
    gen_lo, gen_up = _bounds(generated_lower, generated_upper)
    if prev_lo.shape != gen_lo.shape:
        raise ValueError("saved and generated weight-window bounds differ in shape")
    previous = _valid_windows(prev_lo, prev_up)
    lip_lo, lip_up, _added = extend_weight_window_frontier(prev_lo, prev_up)
    lip = _valid_windows(lip_lo, lip_up) & ~previous
    generated = _valid_windows(gen_lo, gen_up)
    keep = generated & (previous | lip)
    drop = generated & ~keep
    gen_lo[drop] = -1.0
    gen_up[drop] = -1.0
    return gen_lo, gen_up, int(np.count_nonzero(keep & lip)), int(np.count_nonzero(drop))
