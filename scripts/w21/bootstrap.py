"""Conditional target-only import from a controlled source-store export."""

import hashlib
import json
import math
import os
import re
import sys
from datetime import datetime
from pathlib import Path

import requests

from .preflight import ReceiptParser as ReceiptParser
from .preflight import fields, require, unique

TARGET_FIELDS = {"id", "name", "lat", "lon", "priority", "createdAt"}
SCOPE = ("profile", "profileGeneration", "dataRevision")
APPROVAL = r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"
INVALID = (ValueError, TypeError, RecursionError, OverflowError, OSError)


def filtered(rows):
    """Preserve the existing v1 projection and keep v2-only fields local."""
    return [{key: value for key, value in row.items() if key in TARGET_FIELDS} for row in rows]


def encode(data):
    return json.dumps(
        data, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def parse(data):
    obj = json.loads(data.decode(), object_pairs_hook=unique)
    require(isinstance(obj, dict), "object expected")
    return obj


def utc(value):
    require(
        re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z", value),
        "invalid date",
    )
    datetime.fromisoformat(value)


def index(rows, profile):
    require(isinstance(rows, list) and len(rows) <= 500, "bad target list")
    result = {}
    for row in rows:
        require(isinstance(row, dict) and row.keys() == TARGET_FIELDS, "bad target shape")
        key = row["id"]
        require(
            re.fullmatch(rf"personal:{profile}:[A-Za-z0-9_-]{{1,128}}", key) and key not in result,
            "bad target id",
        )
        name = row["name"]
        require(
            isinstance(name, str) and name.strip() and len(name.encode("utf-16-le")) <= 400,
            "bad name",
        )
        for field, limit in (("lat", 90), ("lon", 180)):
            val = row[field]
            require(
                type(val) in (float, int) and math.isfinite(val) and abs(val) <= limit,
                "bad coordinate",
            )
        require(type(row["priority"]) is int and 1 <= row["priority"] <= 10, "bad priority")
        utc(row["createdAt"])
        result[key] = row
    return result


def packet(args, repo):
    ref = args.preview if args.preview is not None else args.apply
    require(re.fullmatch(APPROVAL, ref), "invalid reference")
    require(re.fullmatch("[a-z0-9][a-z0-9-]{0,31}", args.profile), "invalid profile")
    require(
        args.base
        and args.base == os.getenv("OPD_BOOTSTRAP_ORIGIN")
        and re.fullmatch(r"https://[a-z0-9-]+(?:\.[a-z0-9-]+)+", args.base),
        "origin mismatch",
    )
    store = Path(os.getenv("OPD_BOOTSTRAP_STORE", ""))
    require(store.is_absolute() and not store.is_relative_to(repo), "invalid store")
    folder = store / ref

    def read(name):
        path = folder / name
        require(path.is_file() and path.resolve(strict=True) == path, "invalid source path")
        return path.read_bytes()

    receipt = parse(read("approval.json"))
    fields(
        receipt,
        "profile origin revision profileGeneration dataRevision sourceApproval "
        "sourceSHA256 payloadSHA256 removedSHA256",
    )
    require(
        receipt["origin"] == args.base
        and receipt["profile"] == args.profile
        and receipt["sourceApproval"] == ref,
        "wrong scope",
    )
    for key in SCOPE:
        require(isinstance(receipt[key], str) and receipt[key].strip(), "empty scope")
    rev = receipt["revision"]
    require(type(rev) is int and 1 <= rev < 2**53 - 1, "invalid revision")
    require(re.fullmatch("[a-f0-9]{64}", receipt["removedSHA256"]), "invalid hide digest")
    source = read("source.json")
    require(digest(source) == receipt["sourceSHA256"], "changed source")
    data = parse(source)
    require(
        data.get("profile") == args.profile and isinstance(data.get("targets"), list),
        "wrong source",
    )
    require(all(isinstance(t, dict) for t in data["targets"]), "bad source row")
    rows = filtered(data["targets"])
    proposed = index(rows, args.profile)
    payload = {
        k: receipt[k]
        for k in ("sourceApproval", "sourceSHA256", "profileGeneration", "dataRevision")
    }
    # The legacy handler must see neither top-level targets nor removedCuratedIds.
    body = encode({**payload, "replacement": {"targets": rows}})
    require(digest(body) == receipt["payloadSHA256"], "changed replacement")
    return receipt, proposed, body


def pair(response, receipt, revision):
    require(
        response.status_code == 200 and response.headers.get("ETag") == f'"{revision}"', "bad read"
    )
    data = parse(response.content)
    fields(
        data,
        "profile profileGeneration dataRevision revision targets "
        "removedCuratedIds removedCuratedUpdatedAt",
    )
    require(all(data[k] == receipt[k] for k in SCOPE), "wrong destination")
    require(type(data["revision"]) is int and data["revision"] == revision, "wrong revision")
    hidden = {k: data[k] for k in ("removedCuratedIds", "removedCuratedUpdatedAt")}
    utc(hidden["removedCuratedUpdatedAt"])
    ids = hidden["removedCuratedIds"]
    require(
        isinstance(ids, list)
        and len(set(ids)) == len(ids) <= 200
        and all(re.fullmatch("[a-z0-9][a-z0-9-]{0,63}", key) for key in ids),
        "bad hides",
    )
    require(digest(encode(hidden)) == receipt["removedSHA256"], "changed hides")
    return index(data["targets"], data["profile"])


def apply_once(request, receipt, proposed, body):
    rev = receipt["revision"]
    confirmed = False
    try:
        response = request(
            "PUT", data=body, headers={"If-Match": f'"{rev}"', "Content-Type": "application/json"}
        )
        if response.status_code == 412:
            print("HTTP 412. Obtain a fresh approval and review again.", file=sys.stderr)
            return 1
        if 300 <= response.status_code < 500:
            # Admission can close after the commit. Stop without a further read.
            print("Outcome unverified. Confirm the transaction before any retry.", file=sys.stderr)
            return 1
        confirmed = list(pair(response, receipt, rev + 1).items()) == list(proposed.items())
    except INVALID:
        pass
    try:
        matches = list(pair(request("GET"), receipt, rev + 1).items()) == list(proposed.items())
    except INVALID:
        matches = False
    if confirmed and matches:
        print("Replacement and preserved hide list verified.")
        return 0
    result = "Matching state found" if matches else "State unverified"
    print(f"{result}. Confirm the transaction before any retry.", file=sys.stderr)
    return 1


def guarded(args, repo):
    try:
        receipt, new, body = packet(args, repo)
        review = digest(encode(receipt))
        url = f"{args.base}/api/profiles/{args.profile}/targets"
        auth = os.getenv("OPD_CALIB_TOKEN")
        require(auth, "missing machine access")

        def request(method, *, headers=None, data=None):
            return requests.request(
                method,
                url,
                data=data,
                timeout=30,
                allow_redirects=False,
                headers={"x-calib-token": auth, "Cache-Control": "no-store", **(headers or {})},
            )

        if args.apply is not None:
            require(args.reviewed == review, "missing review")
            return apply_once(request, receipt, new, body)
        require(args.reviewed is None, "unexpected review")
        old = pair(request("GET"), receipt, receipt["revision"])
        changed = sum(old[k] != new[k] for k in old.keys() & new.keys())
        print(
            f"Targets added {len(new.keys() - old.keys())}, changed {changed}, "
            f"removed {len(old.keys() - new.keys())}."
        )
        if [key for key in old if key in new] != [key for key in new if key in old]:
            print("Order changed among retained targets.")
        print(f"After reviewing the source use --reviewed {review}")
        return 0
    except INVALID:
        print("Guarded bootstrap stopped. Check source, scope and review.", file=sys.stderr)
        return 1
