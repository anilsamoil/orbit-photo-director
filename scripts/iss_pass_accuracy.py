"""Compare offline ISS pass predictions with archived closest approaches for W-12."""

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import datetime, timedelta

BANDS = (12, 24, 48, 72, 120, 168)
MARGIN = timedelta(minutes=5)
LIMIT = 60
Pair = tuple[datetime, datetime]


@dataclass(frozen=True, order=True)
class Pass:
    target: str
    closest: datetime


@dataclass(frozen=True)
class Forecast:
    epoch: datetime
    passes: tuple[Pass, ...]


@dataclass(frozen=True)
class Window:
    start: datetime
    end: datetime
    references: tuple[Pass, ...]
    forecasts: tuple[Forecast, ...]


@dataclass
class Cell:
    errors_seconds: list[float] = field(default_factory=list)
    misses: list[Pass] = field(default_factory=list)
    extras: list[Pass] = field(default_factory=list)

    def passes(self) -> bool:
        return (
            bool(self.errors_seconds)
            and not self.misses
            and not self.extras
            and all(abs(error) <= LIMIT for error in self.errors_seconds)
        )


@dataclass(frozen=True)
class Accuracy:
    bands: dict[int, dict[str, Cell]]
    crossing_forecasts: int
    threshold_hours: int | None


def match_times(
    reference: tuple[datetime, ...], predicted: tuple[datetime, ...]
) -> tuple[Pair, ...]:
    """Align one target's sorted passes. Prefer more pairs, then less error, then earlier times."""
    empty: tuple[int, timedelta, tuple[Pair, ...]] = (0, timedelta(), ())
    previous = [empty] * (len(predicted) + 1)
    for actual in reference:
        current = [empty]
        for j, estimate in enumerate(predicted):
            best = min(previous[j + 1], current[-1])
            error = abs(estimate - actual)
            if error <= MARGIN:
                rank, total, pairs = previous[j]
                best = min(best, (rank - 1, total + error, (*pairs, (actual, estimate))))
            current.append(best)
        previous = current
    return previous[-1][2]


def _check_utc(when: datetime) -> None:
    if when.utcoffset() != timedelta():
        raise ValueError("closest approaches, windows and epochs must use UTC")


def _group(window: Window, rows: tuple[Pass, ...]) -> dict[str, list[datetime]]:
    by_target: dict[str, list[datetime]] = defaultdict(list)
    for row in rows:
        _check_utc(row.closest)
        if not row.target or row.target.strip() != row.target:
            raise ValueError("missing or ambiguous target identifier")
        if window.start - MARGIN <= row.closest <= window.end + MARGIN:
            by_target[row.target].append(row.closest)
    for times in by_target.values():
        if len(set(times)) != len(times):
            raise ValueError("duplicate closest approach")
        times.sort()
    return by_target


def _score(
    window: Window, refs: dict[str, list[datetime]], forecast: Forecast, cells: dict[int, Cell]
) -> None:
    def cell(when: datetime) -> Cell:
        age = when - forecast.epoch
        for upper in BANDS:
            if age <= timedelta(hours=upper):
                return cells[upper]
        raise ValueError("observation falls outside the seven-day prediction horizon")

    guesses = _group(window, forecast.passes)
    for target in sorted(refs.keys() | guesses.keys()):
        actual = tuple(refs.get(target, ()))
        predicted = tuple(guesses.get(target, ()))
        matched = dict(match_times(actual, predicted))
        used = set(matched.values())
        for when in actual:
            if window.start <= when < window.end:
                if when in matched:
                    cell(when).errors_seconds.append((matched[when] - when).total_seconds())
                else:
                    cell(when).misses.append(Pass(target, when))
        for when in predicted:
            if window.start <= when < window.end and when not in used:
                cell(when).extras.append(Pass(target, when))


def report(burn: datetime, windows: Iterable[Window]) -> Accuracy:
    """Score half-open windows after matching with both margins. None means all approximate."""
    _check_utc(burn)
    bands = {n: {"before": Cell(), "after": Cell()} for n in BANDS}
    intervals: dict[datetime, list[tuple[datetime, datetime]]] = defaultdict(list)
    crossings = 0
    for window in windows:
        _check_utc(window.start)
        _check_utc(window.end)
        if window.end <= window.start or window.start < burn < window.end:
            raise ValueError("each nonempty window must be on one side of the burn")
        side = "before" if window.end <= burn else "after"
        cells = {upper: row[side] for upper, row in bands.items()}
        refs = _group(window, window.references)
        observed = any(window.start <= p.closest < window.end for p in window.references)
        for forecast in window.forecasts:
            _check_utc(forecast.epoch)
            if forecast.epoch > window.start:
                raise ValueError("prediction epoch must be at or before start")
            spans = intervals[forecast.epoch]
            if any(start < window.end and window.start < end for start, end in spans):
                raise ValueError("overlapping windows for the same prediction epoch")
            spans.append((window.start, window.end))
            if observed and forecast.epoch < burn <= window.start:
                crossings += 1
            _score(window, refs, forecast, cells)
    threshold = None
    for upper in BANDS:
        if not all(c.passes() for c in bands[upper].values()):
            break
        threshold = upper
    return Accuracy(bands, crossings, threshold if crossings else None)
