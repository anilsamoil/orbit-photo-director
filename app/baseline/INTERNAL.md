# Transfer the signed-out planner

Use two clean checkouts of the same reviewed commit. Keep the inputs, work directories and handoff outside the checkouts. The producer needs the regular [offline build tools](PACKAGING.md), frozen frontend dependencies and local verified data. The receiver uses Python 3.11 or later, the standard library and Git. Neither command signs or uploads an app.

## Owner dispatch

The [manual workflow](../../.github/workflows/ios-release.yml) defaults to `host_proof`. For the signed-out trial, the owner selects `offline_planner` on `main`, chooses `internal`, enters the exact reviewed commit in `reviewed_main` and the reviewed ISS file digest in `elements_sha256`. Set `orbit_cleared` only with written coverage for internal distribution. Keep the owner approval pending until the private handoff is ready.

The hosted preparation step prints the run ID and attempt. Use these as `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT` on a clean preparation Mac. Use the reviewed commit as `GITHUB_SHA` and the ISS digest as `REVIEWED_SHA256`. Keep the release number separate from the run ID. Do not reuse an earlier attempt's package.

## Prepare

Set up a new absolute `PRIVATE_WORK` directory outside the checkout. Set `ELEMENTS` and `MAP_ARCHIVE` to the local verified inputs. Use a reviewed CelesTrak ISS pair and its independently verified SHA-256, plus the pinned baseline map ZIP. For a distribution build confirm the data rights for the intended audience first. Use the actual build time. The orbit must remain under 48 hours old at every check.

```bash
set -euo pipefail
umask 077
NEW_DIRECTORY="$PRIVATE_WORK/payload"
(cd frontend && bun install --frozen-lockfile)
GENERATED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
identity=(--source "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID"
          --attempt "$GITHUB_RUN_ATTEMPT" --generated-at "$GENERATED_AT"
          --elements-sha256 "$REVIEWED_SHA256")
DIGEST=$(python3 -IB app/scripts/planner_payload.py package \
  --artifact "$NEW_DIRECTORY" "${identity[@]}" \
  --elements "$ELEMENTS" --map-archive "$MAP_ARCHIVE")
```

Package only the generated `payload` folder.

```bash
ZIP="$PRIVATE_WORK/snap-planner-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.zip"
ditto -c -k --norsrc --noextattr --keepParent "$NEW_DIRECTORY" "$ZIP"
python3 -IBS app/scripts/release-support.py scan "$ZIP"
```

## Private handoff

Keep the ZIP and source data off public Actions artifacts. Stage the ZIP under a new object key in a dedicated private R2 bucket with no public domain or Worker route. Verify the stored object's SHA-256 against the local ZIP. Use a path-style [presigned GET](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) for that one object, with only the host signed and a lifetime of at most 3,600 seconds. The receiver accepts the standard account R2 endpoint, a lowercase bucket name, and a simple path such as the filename above. It refuses redirects.

Supply the GET URL as `SNAP_PLANNER_URL` and the local producer's `DIGEST` as `SNAP_PLANNER_MANIFEST_SHA256` in the protected `ios-release` environment. Keep these out of dispatch inputs, shell history and logs. The manifest digest is independent of the URL and covers the generation time, run, attempt, source and files. Do not substitute the ZIP digest. [GitHub reads environment secrets at job start](https://docs.github.com/en/actions/reference/security/secrets). Check the selected commit, run, attempt, audience, build number and orbit age before the owner approves. Keep one handoff active at a time. Retire the temporary object and these two transfer values after the run.

The planner uses the `xcode-27` runner with Xcode 27.2 build 27B52 and iOS SDK 27.2. The private download step receives no Apple credentials. The workflow checks the verified package before archiving, after archiving and before upload. The [archive and exported product](PACKAGING.md#w-70-internal-planner-readback) must match the selected version and internal-only options. Verify processing, expiration and the intended internal group after upload.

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
