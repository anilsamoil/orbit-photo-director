"""The legacy PUT preflight runs on fixed synthetic receipts, without credentials."""

import copy
import json
from pathlib import Path

import pytest

from scripts.w21 import preflight as pf

EXAMPLES = Path(pf.__file__).parent / "examples"
OMIT = object()


def paths(method):
    return [EXAMPLES / f"{name}.json" for name in ("scope", method, f"{method}-closed")]


def receipts(method):
    return [json.loads(path.read_text(encoding="utf-8")) for path in paths(method)]


@pytest.fixture(params=["inventory", "support"])
def case(request):
    return receipts(request.param)


def at(hhmm):
    return f"2020-01-03T{hhmm}:00Z"


def check(rows):
    if len(rows) == 2:
        pf.readiness(*rows)
    else:
        pf.settlement(*rows)


def reject(rows, path, value, reason):
    changed = copy.deepcopy(rows)
    item = changed
    for key in path[:-1]:
        item = item[key]
    if value is OMIT:
        del item[path[-1]]
    else:
        item[path[-1]] = value
    with pytest.raises(pf.BlockedError, match=reason):
        check(changed)


def positions(item):
    if isinstance(item, (list, dict)):
        for key, value in enumerate(item) if isinstance(item, list) else item.items():
            yield (key,)
            for tail in positions(value):
                yield (key, *tail)


@pytest.mark.parametrize("length", [2, 3], ids=["before", "after"])
def test_every_receipt_field_and_list_entry_is_required(case, length):
    rows = case[:length]
    check(rows)
    for path in positions(rows):
        if len(path) == 1:
            continue
        for change in (None, OMIT):
            reject(rows, path, change, ".+")


def test_scope_is_independent_and_exact(case):
    for key, value in (
        ("prefixes", ["profiles/"]),
        ("prefixes", ["log/", "log/"]),
        ("sources", ["log", "target-1", "target-2"]),
        ("bucket_ref", None),
    ):
        reject(case[:2], (0, key), value, "coverage|reference")
    for cutoff in ("2020-01-03", "2020-01-03T12:00:00+01:00", "2020-02-30T05:01:00Z", 0, None):
        reject(case[:2], (0, "cutoff"), cutoff, "UTC|date")
    for key, value in (
        ("bucket_ref", "ref-deadbeef"),
        ("prefixes", ["log/"]),
        ("sources", ["log", "target-1"]),
        ("cutoff", at("12:01")),
    ):
        reject(case[:2], (1, "scope", key), value, "coverage")
        reject(case, (2, "scope", key), value, "unmatched")


@pytest.mark.parametrize(
    ("key", "value"),
    [("prefixes", ["log/"]), ("sources", ["log", "target-1", "target-2"])],
)
def test_matching_incomplete_scopes_are_still_insufficient(case, key, value):
    scope, plan, close = case
    for receipt in (scope, plan["scope"], close["scope"]):
        receipt[key] = value
    with pytest.raises(pf.BlockedError, match="incomplete .* coverage"):
        pf.readiness(scope, plan)
    with pytest.raises(pf.BlockedError, match="incomplete .* coverage"):
        pf.settlement(scope, plan, close)


def test_closure_belongs_to_the_original_plan(case):
    reject(case, (2, "evidence_ref"), "ref-000000aa", "unmatched")
    reject(case, (2, "confirmation_ref"), case[1]["evidence_ref"], "ambiguous")
    reject(case, (2, "closure_ref"), case[2]["confirmation_ref"], "ambiguous")
    other = "inventory" if case[1]["method"] == "support" else "support"
    reject(case, (2, "evidence"), receipts(other)[2]["evidence"], "fields")
    for invalid in ([], {}, 0, False, None):
        reject(case, (2, "evidence"), invalid, "fields")


def test_all_writers_close_after_readiness_and_before_cutoff(case):
    reject(case[:2], (1, "recorded_at"), at("12:00"), "too late")
    for key in ("all_ingress_paused", "direct_writers_disabled"):
        for wrong in (False, 1, "true"):
            reject(case, (2, key), wrong, "open")
    for when in ("08:59", "09:00", "11:06"):
        reject(case, (2, "pause_started"), at(when), "readiness")
    reject(case, (2, "closed_at"), at("12:00"), "late")
    for when in ("11:06", "12:00", "12:01"):
        reject(case, (2, "last_possible_dispatch"), at(when), "late")
    for when in ("11:05", "10:50"):
        reject(case, (2, "confirmed_at"), at(when), "follow")
    case[2]["confirmed_at"] = "2020-01-04T01:00:00Z"
    check(case)


def test_support_requires_written_coverage_of_untracked_requests():
    rows = receipts("support")
    for key in ("production_support_eligible", "written_cloudflare_agreement", "covers_untracked"):
        for invalid in (False, None, 1, "true"):
            reject(rows[:2], (1, "evidence", key), invalid, "eligibility|agreement")
    reject(rows[:2], (1, "evidence"), {"case_ref": "ref-000000ab"}, "fields")
    reject(rows[:2], (1, "method"), "ticket", "unknown method")
    for key in rows[2]["evidence"]:
        for bad in (False, 0, 1, "true", None):
            reject(rows, (2, "evidence", key), bad, "confirmation")


def test_continuous_inventory_from_the_first_snapshot():
    rows = receipts("inventory")
    reject(rows[:2], (1, "evidence", "complete"), False, "incomplete")
    for key in ("continuous_capture_ref", "terminal_method_ref"):
        reject(rows[:2], (1, "evidence", key), "", "reference")
    reject(rows, (2, "evidence", "complete_through_closure"), False, "gap")
    reject(rows, (1, "evidence", "requests", 1, "dispatched_at"), at("09:01"), "window")
    for when in ("08:30", "09:00"):
        reject(rows, (2, "evidence", "requests", 2, "dispatched_at"), at(when), "omitted")
    for when in ("11:05", "12:00", "12:01"):
        reject(rows, (2, "evidence", "requests", 3, "dispatched_at"), at(when), "window")
    rows[2]["evidence"]["requests"][2]["dispatched_at"] = at("09:01")
    check(rows)


def test_missing_initial_dispatch_cannot_be_reintroduced_later():
    rows = receipts("inventory")
    data = rows[1]["evidence"]
    data["requests"].pop()
    with pytest.raises(pf.BlockedError, match="totals"):
        check(rows[:2])
    data["source_counts"]["target-1"] = 0
    check(rows[:2])
    with pytest.raises(pf.BlockedError, match="omitted"):
        check(rows)


def test_source_totals_at_both_snapshots():
    rows = receipts("inventory")
    reject(rows, (1, "evidence", "requests"), [], "omitted")
    for index in (1, 2):
        for wrong in (0, 2, True, 1.0):
            reject(rows, (index, "evidence", "source_counts", "log"), wrong, "totals")
    for wrong in (0, 2, True, 1.0):
        reject(rows, (2, "evidence", "source_counts", "direct"), wrong, "totals")
    data = rows[2]["evidence"]
    data["requests"].pop()
    data["results"].pop()
    with pytest.raises(pf.BlockedError, match="totals"):
        check(rows)
    data["source_counts"]["direct"] = 0
    check(rows)


def test_an_empty_initial_inventory_still_requires_terminal_results():
    rows = receipts("inventory")
    data = rows[1]["evidence"]
    data["requests"].clear()
    data["source_counts"].update({"log": 0, "target-1": 0})
    for request in rows[2]["evidence"]["requests"]:
        request["dispatched_at"] = at("10:00")
    check(rows)
    reject(rows, (2, "evidence", "results"), [], "outstanding")


def test_one_terminal_result_per_unchanged_request():
    rows = receipts("inventory")
    final = rows[2]["evidence"]
    for group in ("requests", "results"):
        reject(rows, (2, "evidence", group), final[group][1:], "lost|outstanding")
        reject(rows, (2, "evidence", group), final[group] + [final[group][0]], "duplicate")
    reject(rows, (2, "evidence", "requests", 0, "source"), "target-2", "changed")
    reject(rows, (2, "evidence", "requests", 0, "dispatched_at"), at("08:01"), "changed")
    reject(rows, (2, "evidence", "requests", 1, "source"), "other", "unknown")
    reject(rows, (2, "evidence", "results", 0, "request"), "ref-000000f0", "unknown")
    for when in ("07:55", "13:01"):
        reject(rows, (2, "evidence", "results", 0, "settled_at"), at(when), "lifetime")
    for value in (
        "pending",
        "timeout",
        "restarted",
        "absent",
        "previous_version",
        "revoked",
        "rejected",
        None,
    ):
        reject(rows, (2, "evidence", "results", 0, "outcome"), value, "terminal")


@pytest.mark.parametrize("extra", [0, 1, 19])
def test_unordered_inventory_and_late_results(extra):
    scope, plan, close = receipts("inventory")
    proof = close["evidence"]
    for i in range(extra):
        key = f"ref-{512 + i:08x}"
        proof["requests"].append(
            {"source": "log", "request": key, "dispatched_at": "2020-01-03T11:03:59Z"}
        )
        proof["results"].append(
            {
                "request": key,
                "result_ref": f"ref-{1024 + i:08x}",
                "settled_at": at("12:03"),
                "outcome": "permanently_rejected",
            }
        )
        proof["source_counts"]["log"] += 1
    assert all(x["settled_at"] >= scope["cutoff"] for x in proof["results"])
    assert {x["outcome"] for x in proof["results"]} == {"committed", "permanently_rejected"}
    proof["results"].reverse()
    pf.settlement(scope, plan, close)
    proof["requests"].reverse()
    proof["results"].reverse()
    pf.settlement(scope, plan, close)
    proof["requests"].pop(0)
    proof["results"].pop()
    with pytest.raises(pf.BlockedError, match="totals"):
        pf.settlement(scope, plan, close)


@pytest.mark.parametrize("method", ["inventory", "support"])
def test_cli_phase_inputs(method, capsys):
    trio = list(map(str, paths(method)))
    pair = trio[:2]
    for phase, valid, invalid in (("before", pair, trio), ("after", trio, pair)):
        assert pf.main([phase, *valid]) == 0
        output = capsys.readouterr()
        assert "evidence structure only" in output.out
        assert output.err == ""
        assert pf.main([phase, *invalid]) == 1
        assert "wrong phase inputs" in capsys.readouterr().err


def test_cli_never_echoes_malformed_receipts_or_paths(tmp_path, capsys):
    trial = tmp_path / "private-example.json"
    scope = str(paths("support")[0])
    for raw in (
        None,
        b"[]",
        b"{",
        b"null",
        b'{"x":1,"x":2}',
        b"\xff",
        b'{"private-example":1}',
        b'{"a":{"private-example":1,"private-example":2}}',
    ):
        if raw is not None:
            trial.write_bytes(raw)
        assert pf.main(["before", scope, str(trial)]) == 1
        output = capsys.readouterr()
        assert output.err.startswith("BLOCKED ")
        assert output.out == ""
        assert "private-example" not in output.err
        if raw and raw.count(b":") > 1:
            assert "duplicate JSON" in output.err
    with pytest.raises(SystemExit) as exc:
        pf.main(["private-example"])
    assert exc.value.code == 2
    assert "private-example" not in capsys.readouterr().err
