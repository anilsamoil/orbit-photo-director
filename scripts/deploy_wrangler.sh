#!/usr/bin/env bash
# scripts/deploy_wrangler.sh — fallback deploy using wrangler r2 object commands.
#
# Slower than rclone (one HTTP round-trip per file) but works with the OAuth
# session that `wrangler login` creates. Use when R2 API keys aren't yet
# generated. Once you have an S3-compatible R2 token (Cloudflare dashboard →
# R2 → Manage API Tokens), prefer scripts/deploy.sh which uses rclone.
#
# Same atomic-publish ordering as deploy.sh: copy versioned dir first, then
# manifest.json, then prune old versions.

set -euo pipefail

OUT_DIR="${OPD_OUT:-out}"
BUCKET="${OPD_R2_BUCKET:-map-astroanil-dev}"

if ! command -v wrangler >/dev/null 2>&1; then
  echo "ERROR: wrangler not installed" >&2
  exit 2
fi

if [ ! -f "$OUT_DIR/manifest.json" ]; then
  echo "ERROR: $OUT_DIR/manifest.json not found. Run 'make tick' first." >&2
  exit 3
fi

# The fallback cannot upload the forecast tile set. Omit it from both views.
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
VERSION=$(python3 "$(dirname "$0")/stage_plan.py" "$OUT_DIR" "$STAGE" wrangler)
# A failed listing must fail the publisher, including on a tick without profiles.
find "$STAGE/protected" -type f -path "$STAGE/protected/v/$VERSION/private/*" -print > "$STAGE/private.list"
find "$STAGE/v/$VERSION" -type f -print > "$STAGE/public.list"
while IFS= read -r FILE; do
  REL_PATH="${FILE#$STAGE/}"
  wrangler r2 object put "$BUCKET/$REL_PATH" \
    --file "$FILE" --content-type "application/json" \
    --cache-control "public, max-age=3600, immutable" --remote >/dev/null
done < "$STAGE/public.list"

while IFS= read -r FILE; do
  REL_PATH="${FILE#$STAGE/}"
  wrangler r2 object put "$BUCKET/$REL_PATH" \
    --file "$FILE" --content-type "application/json" \
    --cache-control "private, no-store" --remote >/dev/null
done < "$STAGE/private.list"

# Only an iOS tick owns the versioned protected pointer.
if [ ! -f "$STAGE/website_only" ]; then
  wrangler r2 object put "$BUCKET/protected/v/$VERSION/manifest.json" \
    --file "$STAGE/protected/manifest.json" --content-type "application/json" \
    --cache-control "private, no-store" --remote >/dev/null
fi
wrangler r2 object put "$BUCKET/manifest.json" \
  --file "$STAGE/manifest.json" --content-type "application/json" \
  --cache-control "public, max-age=10" --remote >/dev/null

echo "==> Deploy complete. Version: $VERSION"
