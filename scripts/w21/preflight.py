"""Check the structure of redacted W-21 legacy PUT evidence offline."""

import argparse
import json
import re
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path

SOURCES = ["log", "target-1", "target-2", "direct"]


class BlockedError(ValueError):
    """Only report fixed reasons, never receipt values or file paths."""


def require(condition, reason: str) -> None:
    if not condition:
        raise BlockedError(reason)


def fields(row, names: str) -> None:
    require(
        isinstance(row, dict) and row.keys() == set(names.split()), "unexpected or missing fields"
    )


def reference(value) -> str:
    require(
        isinstance(value, str) and re.fullmatch(r"ref-[0-9a-f]{8}", value),
        "bad redacted reference",
    )
    return value


def instant(value) -> datetime:
    require(
        isinstance(value, str)
        and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", value),
        "expected whole UTC seconds",
    )
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        raise BlockedError("invalid date") from None


def dispatches(proof: dict, latest: datetime) -> dict:
    rows = proof["requests"]
    require(isinstance(rows, list), "missing request list")
    requests = {}
    for row in rows:
        fields(row, "request source dispatched_at")
        key = reference(row["request"])
        require(key not in requests, "duplicate request")
        require(row["source"] in SOURCES, "unknown source")
        require(instant(row["dispatched_at"]) <= latest, "dispatch outside recorded window")
        requests[key] = row
    return requests


def check_counts(proof: dict) -> None:
    totals = proof["source_counts"]
    fields(totals, " ".join(SOURCES))
    observed = Counter(row["source"] for row in proof["requests"])
    require(
        all(type(n) is int and n == observed[src] for src, n in totals.items()),
        "dispatch totals disagree with inventory, omitted or extra entries",
    )


def readiness(scope: dict, plan: dict) -> dict | None:
    """Return the checked initial inventory, or None for a written agreement."""
    fields(scope, "bucket_ref prefixes sources cutoff")
    reference(scope["bucket_ref"])
    require(scope["prefixes"] == ["log/", "profiles/"], "incomplete prefix coverage")
    require(scope["sources"] == SOURCES, "incomplete source coverage")
    cutoff = instant(scope["cutoff"])
    fields(plan, "method scope recorded_at evidence_ref evidence")
    require(plan["scope"] == scope, "plan coverage differs from expected scope")
    reference(plan["evidence_ref"])
    recorded = instant(plan["recorded_at"])
    require(recorded < cutoff, "plan too late")
    proof = plan["evidence"]
    if plan["method"] == "inventory":
        fields(proof, "complete continuous_capture_ref terminal_method_ref source_counts requests")
        require(proof["complete"] is True, "inventory incomplete")
        reference(proof["continuous_capture_ref"])
        reference(proof["terminal_method_ref"])
        initial = dispatches(proof, recorded)
        check_counts(proof)
        return initial

    require(plan["method"] == "support", "unknown method")
    fields(
        proof,
        "production_support_eligible eligibility_ref written_cloudflare_agreement "
        "covers_untracked terminal_method_ref",
    )
    require(proof["production_support_eligible"] is True, "unverified eligibility")
    require(
        proof["written_cloudflare_agreement"] is True and proof["covers_untracked"] is True,
        "incomplete support agreement",
    )
    reference(proof["eligibility_ref"])
    reference(proof["terminal_method_ref"])
    return None


def inventory_results(
    before: dict, proof: dict, recorded: datetime, latest: datetime, confirmed: datetime
) -> None:
    fields(proof, "complete_through_closure source_counts requests results")
    require(proof["complete_through_closure"] is True, "coverage gap at closure")
    final = dispatches(proof, latest)
    require(all(final.get(k) == row for k, row in before.items()), "known dispatch changed or lost")
    require(
        all(instant(final[k]["dispatched_at"]) > recorded for k in final.keys() - before.keys()),
        "pre-pause inventory omitted a known dispatch",
    )
    check_counts(proof)
    require(isinstance(proof["results"], list), "missing results")
    for result in proof["results"]:
        fields(result, "request outcome result_ref settled_at")
        key = reference(result["request"])
        reference(result["result_ref"])
        require(key in final, "duplicate or unknown result")
        request = final.pop(key)
        require(result["outcome"] in ("committed", "permanently_rejected"), "outcome not terminal")
        require(
            instant(request["dispatched_at"]) <= instant(result["settled_at"]) <= confirmed,
            "result outside request lifetime",
        )
    require(not final, "outstanding requests")


def settlement(scope: dict, plan: dict, close: dict) -> None:
    before = readiness(scope, plan)
    fields(
        close,
        "scope evidence_ref pause_started closed_at last_possible_dispatch "
        "all_ingress_paused direct_writers_disabled closure_ref confirmation_ref "
        "confirmed_at evidence",
    )
    require(
        close["scope"] == scope and close["evidence_ref"] == plan["evidence_ref"], "unmatched plan"
    )
    require(
        close["all_ingress_paused"] is True and close["direct_writers_disabled"] is True,
        "writers still open",
    )
    refs = ("evidence_ref", "closure_ref", "confirmation_ref")
    require(len({reference(close[k]) for k in refs}) == len(refs), "ambiguous closure references")
    recorded = instant(plan["recorded_at"])
    closed = instant(close["closed_at"])
    confirmed = instant(close["confirmed_at"])
    latest = instant(close["last_possible_dispatch"])
    require(recorded < instant(close["pause_started"]) <= closed, "pause must follow readiness")
    require(
        latest <= closed < instant(scope["cutoff"]), "late dispatch or closure needs new coverage"
    )
    require(confirmed > closed, "terminal confirmation must follow closure")
    proof = close["evidence"]
    if before is not None:
        inventory_results(before, proof, recorded, latest, confirmed)
    else:
        fields(
            proof,
            "written_cloudflare_confirmation covers_untracked "
            "all_committed_or_permanently_rejected none_can_still_commit",
        )
        require(all(x is True for x in proof.values()), "incomplete terminal confirmation")


def unique(pairs: list) -> dict:
    obj = {}
    for key, value in pairs:
        require(key not in obj, "duplicate JSON field")
        obj[key] = value
    return obj


def read(path: Path) -> dict:
    require(path.is_file(), "expected local file")
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)


class ReceiptParser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid command. See --help.\n")


def main(argv: list[str] | None = None) -> int:
    cli = ReceiptParser(prog="preflight.py", description=__doc__)
    cli.add_argument("phase", choices=("before", "after"))
    cli.add_argument("scope", type=Path)
    cli.add_argument("plan", type=Path)
    cli.add_argument("closure", nargs="?", type=Path)
    args = cli.parse_args(argv)
    try:
        require((args.phase == "after") == (args.closure is not None), "wrong phase inputs")
        scope, plan = read(args.scope), read(args.plan)
        if args.phase == "before":
            readiness(scope, plan)
        else:
            settlement(scope, plan, read(args.closure))
    except BlockedError as error:
        print(f"BLOCKED {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, RecursionError):
        print("BLOCKED invalid JSON or unreadable receipt", file=sys.stderr)
        return 1
    print(f"PASS {args.phase} evidence structure only. No operations or approval.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
