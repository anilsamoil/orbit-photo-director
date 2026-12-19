# Transfer the signed-out planner

Use two clean checkouts of the same reviewed commit. Keep the inputs, work directories and handoff outside the checkouts. The producer needs the regular [offline build tools](PACKAGING.md), frozen frontend dependencies and local verified data. The receiver uses Python 3.11 or later, the standard library and Git. Neither command signs or uploads an app.

## Prepare

Use a reviewed CelesTrak ISS pair and its independently verified SHA-256, plus the pinned baseline map ZIP. For a distribution build confirm the data rights for the intended audience first. Use the actual build time. The orbit must remain under 48 hours old at every check.

```bash
set -euo pipefail
(cd frontend && bun install --frozen-lockfile)
GENERATED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
identity=(--source "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID"
          --attempt "$GITHUB_RUN_ATTEMPT" --generated-at "$GENERATED_AT"
          --elements-sha256 "$REVIEWED_SHA256")
DIGEST=$(python3 -IB app/scripts/planner_payload.py package \
  --artifact "$NEW_DIRECTORY" "${identity[@]}" \
  --elements "$ELEMENTS" --map-archive "$MAP_ARCHIVE")
```

Transport the contents of the new directory as a single artifact. Keep the digest and generation time in separate trusted job outputs. A new attempt requires new preparation. The generated default web directory stays on the producer. Avoid publishing the payload or the input files as public build artifacts.

## Restore

Use the reviewed commit, current run and attempt, approved element digest, and the producer's generation time to reconstruct the same identity array in the receiver. Use the separately delivered digest. Run restore only once per fresh checkout.

```bash
identity=(--source "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID"
          --attempt "$GITHUB_RUN_ATTEMPT" --generated-at "$GENERATED_AT"
          --elements-sha256 "$REVIEWED_SHA256")
receipt=(--artifact "$RECEIVED_DIRECTORY" "${identity[@]}" --manifest-sha256 "$DIGEST")
python3 -IBS app/scripts/planner_payload.py restore "${receipt[@]}"
python3 -IBS app/scripts/planner_payload.py verify "${receipt[@]}"
```

Build scheme App in Release with `SNAP_OFFLINE=YES` and all build outputs outside the checkout. Repeat verify after archiving and immediately before any authorized distribution. Check actual product contents, version, internal-only export options, SDK and privacy evidence separately. A verified transfer alone establishes no signing or distribution status.
