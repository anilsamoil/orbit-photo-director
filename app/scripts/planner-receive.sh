#!/bin/bash
set -euo pipefail
case "${1:-}" in
  restore|verify) ;;
  *) exit 1 ;;
esac

test "$SNAP_PRODUCT" = offline_planner
test "$GITHUB_REF" = refs/heads/main
test "$REVIEWED_MAIN" = "$GITHUB_SHA"
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$GITHUB_SHA"

payload="$RUNNER_TEMP/snap-planner"
manifest=$(<"$RUNNER_TEMP/snap-planner.sha256")
generated=$(jq -er '.generated_at' "$payload/planner-manifest.json")
python3 -IBS app/scripts/planner_payload.py "$1" --artifact "$payload" \
  --source "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID" --attempt "$GITHUB_RUN_ATTEMPT" \
  --generated-at "$generated" --elements-sha256 "$ELEMENTS_SHA256" \
  --manifest-sha256 "$manifest" > /dev/null
