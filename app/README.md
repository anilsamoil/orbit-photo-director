# Build the SNAP iOS shell

Run the pure Swift package without Xcode.

```sh
swift test --package-path app/OPDKit
```

`PlanStore` keeps one sealed plan file per account. The seal covers the account, profile, revision, removals, floor, and payload, and it is computed before the file is written. Every read takes the caller's activation and verifies that file for the active account, selected profile, and revision. The authorization record lives in `authorization/` beside a lock file sign-out never moves. It holds each profile's latest revision, removal, and missing-field baseline, plus an activation generation that sign-out closes. Reads, commits, and cleanup decide from that record under the lock. A lost or unreadable record fails closed. Ordinary activation does not rewrite it; verified recovery writes a fresh generation before the old seal can be released. The plan stage is opened under the authorization lock and later bytes go to that same descriptor. Each token and attempt stays bound to the generation it was captured in. A private read builds its result and then checks the record once more under the lock before returning it. A file that fails its seal stays in place and serves the bundled baseline. When the sealed floor can still be read, a verified newer plan replaces that file. When the floor cannot be verified, the file stays. The version floor belongs to the account, so a profile or revision change cannot replace it with an older plan. A same-version install is kept only when the verified content changed and it is bound to the current activation, account, profile, and revision. `SyncEngine` verifies the download against the bytes on disk. It replaces that file when the file is absent, when the incoming version is above the sealed floor, or when the same version has new verified content for the current session. A verified newer plan also replaces an invalid file whose sealed floor can still be read. Sign-out revokes the local activation and keeps that account's job before it renames the account directory into `trash/`. The lock file stays put, so a sync admitted before sign-out cannot publish after the generation changes. The outbox stays outside that directory.

This Mac's Swift 6.4 Command Line Tools can omit the installed Swift Testing macro plugin from a clean build. If the compiler reports `plugin for module 'TestingMacros' not found`, use its supported plugin search option:

```sh
swift test --package-path app/OPDKit \
  -Xswiftc -plugin-path \
  -Xswiftc /Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/testing
```

The fresh local build passed with that option. No package dependency or compiler setting is added to OPDKit. The hosted job uses plain `swift test` with full Xcode. [SwiftPM's macro search-path issue](https://github.com/swiftlang/swift-package-manager/issues/8362) describes this plugin directory.

On a Mac with Xcode 26.6 (build 17F113) and the iOS 26.5 Simulator runtime, prepare the static resources and run the launch test.

```sh
python3 app/scripts/prepare-ios.py
DEVELOPER_DIR=/Applications/Xcode_26.6.app/Contents/Developer \
xcodebuild test -project app/ios/App/App.xcodeproj -scheme App \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.5' \
  -only-testing:AppUITests/LaunchTests \
  -onlyUsePackageVersionsFromResolvedFile \
  -parallel-testing-enabled NO -resultBundlePath /tmp/SNAP-launch.xcresult \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=''
```

Repeat with `platform=iOS Simulator,name=iPad Pro 11-inch (M5),OS=26.5` and a fresh result-bundle path. The preparation script replaces the generated `public/` folder with `www/`, copies `capacitor.config.json` into the app resources, and writes the Cordova `config.xml` with the app identifier. These generated copies are ignored. W-01 has no npm dependency, plugins, remote server URL, signing setup, or Apple account requirement.

The launch test requires SNAP in the foreground and the `SNAP placeholder ready` text to be present and hittable in the WebView. The accessibility tree can expose the text before WKWebView presents the page, which can produce a white screenshot on iPad. The test polls captured pixels for the dark placeholder background and light text before attaching `SNAP-launch`. On failure it keeps a diagnostic frame as `SNAP-launch-failed`. CI uploads the `.xcresult` bundle and the exported attachments and manifest. A successful run must have a manifest-matched `SNAP-launch` PNG that passes the same visual checks. A build or simulator failure before the test starts can leave no screenshot. [iPad launch run](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45877212976) · [XCTest hit testing](https://developer.apple.com/documentation/xcuiautomation/xcuielement/ishittable)

The hosted workflow runs on the rolling arm64 `macos-26` image, checks the exact Xcode version and build, and saves `ImageOS`, `ImageVersion`, Xcode, Swift and the available simulator runtimes in `ios-environment.txt`. iOS 26.5 is the closest runtime GitHub lists to the orbit devices on iPadOS 26.6.2 and iOS 26.6.1. The M5 iPad simulator is the closest listed model to the 11-inch M4 iPad. G1 and physical-device acceptance have their own proof steps. [GitHub runner image inventory](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md)

## Offline public planner

Follow the [App preparation and verification steps](baseline/PACKAGING.md#app-target)
to build the signed-out planner with reviewed orbital elements. Test both
simulator destinations above with `SNAP_OFFLINE=YES` and
`-only-testing:AppUITests/OfflinePlannerTests`.

## Template provenance

`ios/` starts from the default SPM template in Capacitor 8.6.2, commit `599fb14bd1ba128b1abc5b2629b9fb1a59bec1be`. `template-provenance.json` records the original paths and Git blob hashes. The bootstrap verified all 20 upstream blobs before decoding them. `CAPACITOR-LICENSE` preserves the upstream MIT license.

The bootstrap copied the pinned template directly. It did not run `cap add ios` or `cap sync ios`. W-01 sets the SNAP display name, `dev.astroanil.snap` app bundle ID, iOS 26.0 minimum and exact Capacitor SPM version 8.6.2. It adds the `dev.astroanil.snap.uitests` target and shared `App` scheme. The AppDelegate and SceneDelegate retain their default behavior.

The `App` scheme bundles the placeholder by default. The signing identity stays under the template's automatic signing settings until W-03. Both simulator jobs pass `CODE_SIGNING_ALLOWED=NO`.

## W-02 offline host proof

From the repository root, build the fixture web assets and prepare the proof app.

```sh
(cd frontend && bun install --frozen-lockfile)
node --test app/host-proof/proof.test.mjs
node app/host-proof/build.mjs
python3 app/scripts/prepare-ios.py --host-proof
```

The shared `HostProof` scheme selects the `HostProof` configuration for testing and archiving. The preparation script writes the ignored `App/public-proof` resource input and a proof-specific launch plist. The build phase copies that input to `App.app/public` and requires the proof marker. Debug and Release default to `App/public` generated by `prepare-ios.py`. Both the placeholder and the public planner reject the proof marker in the input or bundle.

The unsigned workflow builds `HostProof` with `CODE_SIGNING_ALLOWED=NO`. Hosted CI selects checks 1, 6 and 8 on both simulators and check 7 on iPhone 17 Pro. It skips the Map and ISS captures and the stress phase. With `G1_CHECKS` unset, the proof runs all ten checks, including the green Map and orange ISS raster screenshots and ten minutes of pan and zoom with peak WebContent RSS. W-03 required the full on-device proof. Superseded 2026-11-30: G1 closed on the owner-accepted reduced matrix, see [docs/ios/G1-HOST-PROOF.md#closed-ground-matrix-2026-11-30](../docs/ios/G1-HOST-PROOF.md#closed-ground-matrix-2026-11-30). [Workflow](../.github/workflows/ios.yml) · [G1 results and artifacts](../docs/ios/G1-HOST-PROOF.md)

### W-03 signed proof archive

After confirming the ground device is registered for G0, open **Actions → iOS release → Run workflow** on `main`, enter the Apple Developer Team ID as `team_id`, choose `testing_audience`, and approve the `ios-release` deployment. The default `internal` export is limited to internal TestFlight. Choose `external` only for an owner-authorized external test; Apple Beta App Review must approve that build before external testers can install it. An already uploaded internal-only build cannot be converted. Neither option publishes an App Store release.

The workflow builds and tests the proof assets in an unprivileged job. The signing job verifies the asset manifest, archive signing and SDK privacy before TestFlight upload. Its Actions artifact contains redacted release evidence, including `distribution.json` with the requested audience. The archive and IPA stay on the runner. The owner assigns the processed build to the intended TestFlight group. [Release workflow](../.github/workflows/ios-release.yml) · [Ground checklist](../docs/ios/W-03-GROUND-CHECKLIST.md)

## SDK inventory

The app links the local `CapApp-SPM` source package. Its only external dependency is [`capacitor-swift-pm` 8.6.2](https://raw.githubusercontent.com/ionic-team/capacitor-swift-pm/b945758eaf3f034cea377e3138a60611cb40a88b/Package.swift), locked at revision `b945758eaf3f034cea377e3138a60611cb40a88b` in [Package.resolved](ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved). That package declares two binary products and no further package dependencies. Capacitor links Cordova, and Cordova links Apple system libraries. OPDKit has no external dependencies.

| Package or SDK | Version and distribution | Privacy manifest | Vendor signature |
| --- | --- | --- | --- |
| `CapApp-SPM` | Unversioned local source from the 8.6.2 template | None in the source wrapper | Not applicable to the local source wrapper |
| Capacitor | 8.6.2, prebuilt `Capacitor.xcframework` | `PrivacyInfo.xcprivacy` present in device and simulator slices. Both passed plist lint. | Outer XCFramework passed local `codesign --verify --strict` with a Drifty Co. Developer ID signature. Xcode validation pending. |
| Cordova | 8.6.2 Ionic distribution, prebuilt `Cordova.xcframework` | `PrivacyInfo.xcprivacy` present in device and simulator slices. Both passed plist lint. | Outer XCFramework passed local `codesign --verify --strict` with a Drifty Co. Developer ID signature. Xcode validation pending. |

Both published ZIPs matched the SHA-256 checksums in the pinned Swift package manifest. All four inspected privacy manifests declared no tracking, collected data or accessed API types. This Mac has Command Line Tools only. Xcode SDK-origin validation and privacy manifest placement in the selected signed archive remain open for the W-03 check. [Ionic release assets](https://github.com/ionic-team/capacitor-swift-pm/releases/tag/8.6.2) · [Apple's SDK requirements](https://developer.apple.com/support/third-party-SDK-requirements/) · [W-03 archive check](../docs/ios/WORK_PLAN.md#sdk-privacy-check-before-upload)

The W-03 host stores proof results in its own app container using ordinary file reads and writes. The native host code has no identified required-reason API use. The app uses Apple platform cryptography and sets `ITSAppUsesNonExemptEncryption` to false in the plist shared by both builds.
