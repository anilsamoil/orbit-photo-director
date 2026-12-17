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
publisher freshness or authorize a release. The placeholder and HostProof
preparation scripts, native app target and release workflow remain separate.

Run `python -m pytest -q app/baseline/test_package.py` for the offline tests.
