#!/usr/bin/env bash
# scripts/deploy.sh — publish the latest generator output to Cloudflare R2.
#
# Order matters. NEVER `rclone sync` /v/ because sync deletes destination files
# missing locally — after cleanup_old_versions prunes a 60-min-old folder that
# the CURRENT manifest still points to, a sync would erase it from R2 first and
# break readers between that step and the manifest flip.
#
# Correct order:
#   1. `rclone copy` (additive) the new versioned artifacts to /v/.
#   2. Atomic `rclone copyto` of manifest.json (single-file flip).
#   3. Prune remote versions older than 2h (AFTER manifest flip — the 2h horizon
#      vs local 1h gives in-flight readers headroom against the prior version).
#
# Run from the repo root. Environment vars (with defaults):
#   OPD_OUT          path to out/ dir (default: out)
#   OPD_RCLONE_REMOTE  rclone remote target (default: r2:map-astroanil-dev)
#   OPD_VERBOSE      "1" to enable rclone --progress
#
# Exit codes: 0 = ok, non-zero = sync failed (see stderr).

set -euo pipefail

OUT_DIR="${OPD_OUT:-out}"
REMOTE="${OPD_RCLONE_REMOTE:-r2:map-astroanil-dev}"
VERBOSE_FLAG=""
[ "${OPD_VERBOSE:-0}" = "1" ] && VERBOSE_FLAG="--progress"

if ! command -v rclone >/dev/null 2>&1; then
  echo "ERROR: rclone not installed. Install via: brew install rclone" >&2
  exit 2
fi

if [ ! -f "$OUT_DIR/manifest.json" ]; then
  echo "ERROR: $OUT_DIR/manifest.json not found. Run 'make tick' first." >&2
  exit 3
fi

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
VERSION=$(python3 "$(dirname "$0")/stage_plan.py" "$OUT_DIR" "$STAGE" rclone)
# A failed listing must fail the publisher, including on a tick without profiles.
find "$STAGE/protected" -type f -path "$STAGE/protected/v/$VERSION/private/*" -print > "$STAGE/private.list"
echo "==> Uploading verified artifacts for $VERSION"
rclone copy "$STAGE/v/$VERSION/" "$REMOTE/v/$VERSION/" \
  --transfers 4 --checkers 8 \
  --header-upload "Cache-Control: public, max-age=3600, immutable" \
  $VERBOSE_FLAG

while IFS= read -r FILE; do
  REL_PATH="${FILE#$STAGE/}"
  rclone copyto "$FILE" "$REMOTE/$REL_PATH" \
    --header-upload "Cache-Control: private, no-store" \
    $VERBOSE_FLAG
done < "$STAGE/private.list"

if [ -f "$STAGE/forecast" ]; then
  FCST_PREFIX=$(cat "$STAGE/forecast")
  rclone copy "$STAGE/$FCST_PREFIX/" "$REMOTE/$FCST_PREFIX/" \
    --transfers 8 --checkers 16 \
    --header-upload "Cache-Control: public, max-age=21600, immutable" \
    $VERBOSE_FLAG
fi

# An iOS tick needs the matching projection even without any private profiles.
# Website-only ticks skip it and disable protected lookup in the public pointer.
if [ ! -f "$STAGE/website_only" ]; then
  rclone copyto "$STAGE/protected/manifest.json" "$REMOTE/protected/v/$VERSION/manifest.json" \
    --header-upload "Cache-Control: private, no-store" \
    $VERBOSE_FLAG
fi
rclone copyto "$STAGE/manifest.json" "$REMOTE/manifest.json" \
  --header-upload "Cache-Control: public, max-age=10" \
  $VERBOSE_FLAG

# NOTE: pruning is intentionally NOT done in this deploy step.
# `rclone delete --min-age` uses the SOURCE mtime stored in X-Amz-Meta-Mtime
# headers (not the upload time), which means a freshly-uploaded file can be
# pruned the moment it lands if its source mtime was old. We learned this the
# hard way. R2 storage is cheap; we let versions accumulate and prune via the
# separate `scripts/prune_versions.sh` (run daily from cron, or on demand).

echo "==> Deploy complete"
