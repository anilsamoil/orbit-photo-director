#!/usr/bin/env python3
"""One-shot profile bootstrap uploader.

For the opt-in guarded machine route use --preview or --apply as documented in
scripts/w21/BOOTSTRAP.md. The following unguarded usage is for pre-cutover only.

Reads `data/profiles/<name>/bootstrap.json` and PUTs the target list to
the live Worker API at `/api/profiles/<name>/targets`. The `_v2_*` fields
in the bootstrap file are STRIPPED before upload (the API doesn't accept
them in v1) but stay in the on-disk file for v2 rating migration.

Usage:
    OPD_CALIB_TOKEN=<your-token> python scripts/bootstrap_profile.py jack

    # Dry-run (validate JSON, show what would be sent, no network):
    python scripts/bootstrap_profile.py jack --dry-run

    # Override API base (default https://map.astroanil.dev):
    python scripts/bootstrap_profile.py jack --base https://staging.example.com

Designed for one-shot data imports — not the long-term CSV import (slot 9
will ship that as a UI feature). Use this when:
- A new astronaut joins and Anil has their spreadsheet
- Migration after a schema change
- Recovery after a profile wipe
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import requests

if __package__:
    from .w21 import bootstrap
else:
    from w21 import bootstrap

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BASE = "https://map.astroanil.dev"


def main() -> int:
    p = bootstrap.ReceiptParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    p.add_argument("profile", help="Profile name (matches data/profiles/<name>/bootstrap.json)")
    p.add_argument("--base", help=f"API base URL (legacy default: {DEFAULT_BASE})")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Validate legacy input locally")
    mode.add_argument("--preview", metavar="APPROVAL", help="Review an inventoried edit")
    mode.add_argument("--apply", metavar="APPROVAL", help="Apply the reviewed edit once")
    p.add_argument("--reviewed", metavar="SHA256", help="Fingerprint from --preview")
    args = p.parse_args()
    if args.preview is not None or args.apply is not None or args.reviewed is not None:
        return bootstrap.guarded(args, REPO_ROOT)
    if args.base is None:
        args.base = DEFAULT_BASE

    boot_path = REPO_ROOT / "data" / "profiles" / args.profile / "bootstrap.json"
    if not boot_path.exists():
        print(f"ERROR: {boot_path} not found", file=sys.stderr)
        return 1

    data = json.loads(boot_path.read_text())
    if data.get("profile") != args.profile:
        print(
            f"ERROR: bootstrap file declares profile={data.get('profile')!r} "
            f"but argv says {args.profile!r}",
            file=sys.stderr,
        )
        return 1

    raw_targets = data.get("targets", [])
    payload_targets = bootstrap.filtered(raw_targets)
    payload = {"targets": payload_targets}

    print(f"Profile: {args.profile}")
    print(f"Source:  {boot_path}")
    stripped = sum(map(len, raw_targets)) - sum(map(len, payload_targets))
    print(f"Targets: {len(payload_targets)} (stripped {stripped} v2-only fields)")
    skipped = data.get("skipped", [])
    if skipped:
        print(f"Skipped: {len(skipped)} entries — see bootstrap.json")

    if args.dry_run:
        print("\n--dry-run: NOT uploading. First 3 entries:")
        print(json.dumps(payload_targets[:3], indent=2))
        return 0

    token = os.environ.get("OPD_CALIB_TOKEN")
    if not token:
        print("ERROR: set OPD_CALIB_TOKEN env var with the wrangler CALIB_TOKEN secret", file=sys.stderr)
        return 1

    url = f"{args.base}/api/profiles/{args.profile}/targets"
    print(f"\nPUT {url}")
    r = requests.put(
        url,
        json=payload,
        headers={"x-calib-token": token, "content-type": "application/json"},
        timeout=30,
    )
    print(f"  HTTP {r.status_code}")
    try:
        print(f"  body: {json.dumps(r.json(), indent=2)}")
    except ValueError:
        print(f"  body (raw): {r.text[:500]}")
    if not r.ok:
        return 1
    print(f"\nDone. Open https://map.astroanil.dev/?u={args.profile} to see {args.profile}'s queue.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
