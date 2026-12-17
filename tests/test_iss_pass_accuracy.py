from datetime import UTC, datetime, timedelta
from itertools import combinations, product

import pytest

from scripts.iss_pass_accuracy import Forecast, Pass, Window, match_times, report

BURN = datetime(2026, 1, 10, tzinfo=UTC)
HOUR = timedelta(hours=1)
PRE = BURN - HOUR
POST = BURN + HOUR


def tick(seconds):
    return BURN + timedelta(seconds=seconds)


def window(at, age_hours, offsets=(0,)):
    p = Pass("a", at)
    rows = tuple(Pass("a", at + timedelta(seconds=s)) for s in offsets)
    return Window(at, at + HOUR, (p,), (Forecast(at - age_hours * HOUR, rows),))


def test_maximize_the_number_of_matches_before_minimizing_total_error():
    r = tuple(map(tick, (0, 290)))
    p = tuple(map(tick, (-300, 1)))
    assert match_times(r, p) == ((r[0], p[0]), (r[1], p[1]))


def test_minimize_total_error_and_never_reuse_a_pass():
    r = tuple(map(tick, (0, 240, 330)))
    p = tuple(map(tick, (225, 331)))
    assert match_times(r, p) == ((r[1], p[0]), (r[2], p[1]))
    assert not match_times((tick(0),), (tick(300.000001),))


def test_matches_have_the_exhaustive_optimum():
    grid = list(map(tick, (0, 10, 299, 300, 310, 601)))
    schedules = [s for n in range(4) for s in combinations(grid, n)]
    for r, p in product(schedules, repeat=2):
        feasible = []
        for size in range(min(len(r), len(p)) + 1):
            for left, right in product(combinations(r, size), combinations(p, size)):
                errors = [abs((x - y).total_seconds()) for x, y in zip(left, right, strict=True)]
                if all(e <= 300 for e in errors):
                    feasible.append((-size, sum(errors)))
        pairs = match_times(r, p)
        assert tuple(sorted(set(x for x, _ in pairs))) == tuple(x for x, _ in pairs)
        assert tuple(sorted(set(y for _, y in pairs))) == tuple(y for _, y in pairs)
        cost = sum(abs((x - y).total_seconds()) for x, y in pairs)
        assert (-len(pairs), cost) == min(feasible)


def test_group_by_target_use_reference_age_for_matches_and_misses_and_prediction_age_for_extras():
    end = POST + HOUR
    refs = (Pass("a", POST), Pass("b", POST))
    rows = (Pass("c", POST + timedelta(seconds=10)), Pass("a", POST + timedelta(seconds=60)))
    w = Window(POST, end, refs, (Forecast(POST - 12 * HOUR, rows),))
    result = report(BURN, (w,))
    assert result.bands[12]["after"].errors_seconds == [60.0]
    assert result.bands[12]["after"].misses == [refs[1]]
    assert result.bands[24]["after"].extras == [rows[0]]
    assert not result.bands[12]["before"].errors_seconds


def test_use_both_margins_but_only_score_the_half_open_window():
    start = POST
    end = POST + HOUR
    delta = timedelta(minutes=5)
    refs = (Pass("a", start), Pass("b", end), Pass("c", end))
    rows = (Pass("a", start - delta), Pass("b", end - delta), Pass("d", end))
    w = Window(start, end, refs, (Forecast(start - HOUR, rows),))
    cell = report(BURN, (w,)).bands[12]["after"]
    assert cell.errors_seconds == [-300.0]
    assert not cell.extras
    assert not cell.misses


def test_only_contiguous_passing_bands_set_the_cutoff():
    before = window(PRE, 12, (-60,))
    after = window(POST, 12, (60,))
    gap = window(POST, 24)
    later = (window(PRE, 48), window(POST, 48))
    assert report(BURN, (before, after, gap, *later)).threshold_hours == 12
    assert report(BURN, (before,)).threshold_hours is None
    assert report(BURN, (before, window(POST, 12, (-60.000001,)))).threshold_hours is None


def test_misses_and_extras_invalidate_otherwise_good_matches():
    before = window(PRE, 12)
    after = window(POST, 12)
    assert report(BURN, (before, after, window(POST, 1, ()))).threshold_hours is None
    assert report(BURN, (before, after, window(PRE, 1, (0, 330)))).threshold_hours is None


def test_multiple_epochs_use_the_same_references_and_cross_the_burn():
    def series(at):
        row = Pass("a", at)
        forecasts = tuple(Forecast(at - n * HOUR, (row,)) for n in (12, 24, 48, 72, 120, 168))
        return Window(at - HOUR / 2, at + HOUR / 2, (row,), forecasts)

    result = report(BURN, (series(PRE), series(POST)))
    assert result.threshold_hours == 168
    assert result.crossing_forecasts == 6
    assert result.bands[168]["after"].errors_seconds == [0.0]


def test_disallow_windows_across_the_burn_and_epochs_after_start():
    with pytest.raises(ValueError):
        report(BURN, (Window(PRE, POST, (), ()),))
    with pytest.raises(ValueError):
        report(BURN, (Window(POST, POST + HOUR, (), (Forecast(POST + HOUR, ()),)),))
    with pytest.raises(ValueError):
        report(BURN.replace(tzinfo=None), (window(PRE, 1),))
    with pytest.raises(ValueError):
        report(BURN, (window(PRE, 169),))


def test_duplicate_input_cannot_inflate_evidence():
    reference = Pass("a", PRE)
    f = Forecast(PRE - HOUR, (reference,))
    with pytest.raises(ValueError):
        report(BURN, (Window(PRE, BURN, (reference, reference), (f,)),))
    with pytest.raises(ValueError):
        report(BURN, (Window(PRE, BURN, (reference,), (f, f)),))


def test_point_outside_the_matching_margin_does_not_steal_evidence():
    start = POST
    end = start + HOUR
    early = Pass("a", start - timedelta(seconds=301))
    late = Pass("b", end + timedelta(seconds=301))
    inside = Pass("b", end - timedelta(microseconds=1))
    current = Pass("a", start)
    w = Window(start, end, (current, late), (Forecast(start - HOUR, (early, inside)),))
    cell = report(BURN, (w,)).bands[12]["after"]
    assert cell.misses == [current]
    assert cell.extras == [inside]
    assert not cell.errors_seconds


def test_empty_cell_or_missing_side_never_certifies_an_age():
    assert report(BURN, ()).threshold_hours is None
    assert report(BURN, (window(POST, 12),)).threshold_hours is None
    assert report(BURN, (window(PRE, 12), window(POST, 12, (61,)))).threshold_hours is None


def test_closest_approaches_sorted_even_if_source_order_is_reversed():
    rows = (Pass("a", tick(-3500)), Pass("a", tick(-3000)))
    guesses = (Pass("a", tick(-3490)), Pass("a", tick(-3020)))
    w = Window(PRE, BURN, rows[::-1], (Forecast(PRE, guesses[::-1]),))
    assert report(BURN, (w,)).bands[12]["before"].errors_seconds == [10, -20]


def test_no_cutoff_from_gaps_or_late_extra_even_on_long_horizon():
    windows = tuple(
        window(at, age, (0, 301) if at == POST and age == 72 else (0,))
        for age in (12, 24, 48, 72, 120, 168)
        for at in (PRE, POST)
    )
    result = report(BURN, windows)
    assert result.threshold_hours == 72
    assert result.bands[120]["after"].extras == [Pass("a", POST + timedelta(seconds=301))]


def test_only_scored_observations_across_the_burn_can_calibrate():
    pre = window(PRE, 12)
    later = window(BURN + 14 * HOUR, 12)
    unobserved = Window(BURN, POST, (), (Forecast(PRE, ()),))
    result = report(BURN, (pre, unobserved, later))
    assert result.threshold_hours is None
    assert result.crossing_forecasts == 0
    assert report(BURN, (pre, window(BURN + 12 * HOUR, 12))).threshold_hours is None
    assert report(BURN, (pre, window(POST, 12))).threshold_hours == 12


def test_duplicate_window_cannot_be_counted_as_another_prediction():
    pre = window(PRE, 12)
    rejected = False
    try:
        report(BURN, (pre, pre))
    except ValueError as exc:
        rejected = "overlapping" in str(exc)
    assert rejected
