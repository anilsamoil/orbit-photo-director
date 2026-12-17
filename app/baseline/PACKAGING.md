# Unsigned signed-out resources

From a clean source tree, use the project Python environment with `python3`, Node 22,
Bun, the frozen frontend dependencies and Swift 6.2 or later. Follow the
[public baseline input contract](README.md). Supply a new directory outside the
source tree with an existing parent.

```sh
python -m app.baseline.package \
  --elements "$ELEMENTS" --elements-sha256 "$REVIEWED_SHA256" \
  --generated-at "$BUILD_TIME" --output "$OUTPUT"

python -m app.baseline.package --verify \
  --elements "$ELEMENTS" --elements-sha256 "$REVIEWED_SHA256" \
  --generated-at "$BUILD_TIME" --output "$OUTPUT"
```

Each command runs `bun --no-install run build:ios` in a fresh source copy.
It compiles the resulting inventory pin with OPDKit and opens the resources with
the Swift reader. The first command publishes the complete directory by rename
after that check succeeds. Verification independently rebuilds the expected
files and compares every path and byte, including the route catalogue. It
compiles only the freshly generated source. An older, internally consistent
package can still fail this check. Use the same toolchain and explicit inputs
for both commands.

Compile `PublicBuild.swift` from the verified build as native source. Copy
`Resources` intact. Use `PublicBuild.inventorySHA256` and the bytes of
`Resources/routes.json` with the `Resources/dist-ios` web root and
`Resources/dist-ios-native` native root as shown in
[check_package.swift](check_package.swift). The route catalogue comes directly
from `frontend/src/host/routes.json`. Keep the native files outside the web
root. Never derive a replacement pin from resources received at runtime.

The source tree and build environment supply the trust for this unsigned step.
Verification checks reproducibility with those inputs. It cannot establish
publisher freshness or authorize a release. The release workflow selects its own inputs.

Run `python -m pytest -q app/baseline` for the offline tests.

## App target

Use the same reviewed inputs and toolchain as above. Both commands regenerate
the package in isolation. Run the second immediately before building to check
all staged bytes, including the compiled pin and scene configuration.

```sh
python3 -m app.baseline.prepare_ios \
  --elements "$ELEMENTS" --elements-sha256 "$REVIEWED_SHA256" \
  --generated-at "$BUILD_TIME"
python3 -m app.baseline.prepare_ios --verify \
  --elements "$ELEMENTS" --elements-sha256 "$REVIEWED_SHA256" \
  --generated-at "$BUILD_TIME"

xcodebuild build-for-testing -project app/ios/App/App.xcodeproj -scheme App \
  -destination 'generic/platform=iOS Simulator' -configuration Debug \
  -onlyUsePackageVersionsFromResolvedFile -disableAutomaticPackageResolution \
  -skipPackageUpdates SNAP_OFFLINE=YES CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO
```

For installed tests, run the [App launch command](../README.md) with
`SNAP_OFFLINE=YES` and `-only-testing:AppUITests/OfflinePlannerTests`. Use a
current reviewed orbit. The test opens the queue and checks an on-device
prediction in Upcoming, opens Settings, checks that the privacy link is
hittable, then terminates and repeats. It leaves the link unopened.

The App scheme defaults to the placeholder. Debug and Release select the
planner only with `SNAP_OFFLINE=YES`. The build compiles the generated
`PublicBuild.swift`, copies the web files into `public/` and keeps the plan
and route catalogue in `SNAPOffline/`. The ignored source directory
`app/ios/App/App/public-offline/` is disposable. A HostProof build rejects
the offline selection.

At launch, the native reader verifies the package before the browser loads.
A committed main document receives read access to the public snapshot, plan
and labels. The WebView has no persistent data store. A tap can open the exact
privacy policy URL in the system browser. The planner has no account or sync
operations. Orbit age comes from the bundled epoch.
