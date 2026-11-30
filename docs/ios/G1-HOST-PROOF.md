# G1 host proof

W-02 exercises SNAP's real frontend in the default Capacitor 8.6.2 WKWebView at its bundled local origin, with a synthetic plan and external networking disabled. Capacitor is the proposed host. G1 includes these simulator runs and the W-03 signed ground-device checks.

## Simulator runs

The W-02 workflow selects Xcode 26.6 (17F113) on `macos-26`, with an iOS 26.0 deployment target. The matrix uses the same devices and runtime as the successful W-01 launch run 45870433702.

| Destination | Simulator runtime | Orbit device gap | First hosted run artifact |
| --- | --- | --- | --- |
| iPad Pro 11-inch (M5) | iOS 26.5 | iPad Pro 11-inch (M4), iPadOS 26.6.2 | Failed · [Proof artifact](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45885542841/artifacts/15150685412) |
| iPhone 17 Pro | iOS 26.5 | iPhone 17 Pro, iOS 26.6.1 | Failed · [Proof artifact](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45885542841/artifacts/15149826896) |

The first run reported startup errors for checks 1 and 8 on both legs. The driver did not reach the other checks, and both observers timed out during startup.

Hosted simulators cannot sustain WebGL/Metal for G1. On both devices in both runs, `com.apple.WebKit.GPU` repeatedly aborted after losing its XPC connection to `SimMetalHost` (namespace METAL, code 102, `XPC_ERROR_CONNECTION_INTERRUPTED`). WebGL lost context within about 40–60 seconds and WebContent terminated. [Run 45885542841](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45885542841) · [Run 45890306629](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45890306629)

In run 45890306629, checks 1, 6 and 8 passed on both devices. Check 7 passed on iPhone 17 Pro and failed on iPad with “Proof operation timed out”. Checks 2, 3, 4, 5, 9 and 10 failed on both. [Run 45890306629](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45890306629)

Scoped hosted run 45896800677 passed both host-proof legs for revision `b3a4adb` (pull request merge SHA `40aaf58`). Run 45894450939 (`ccdb20b`) also passed both host-proof legs. The exact-HEAD result of the final commit is recorded in the PR checks. Those hosted runs did not waive the remaining checks. G1 (W-03 Ground) later closed on 2026-11-30 on a reduced matrix. [Closed Ground matrix](#closed-ground-matrix-2026-11-30) · [Run 45896800677](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45896800677) · [Run 45894450939](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45894450939)

Offline evidence requires an egress precondition in check 1 and again in the recovered document when check 9 runs. The original WebKit fetch, XMLHttpRequest and WebSocket must each fail with an enforced `connect-src` violation. Calls through the CapacitorHttp alias and native plugin class must both return `G1_BRIDGE_DENIED`.

## Checks

Results are from scoped run 45896800677.

| # | Check | iPad result | iPhone result | Evidence to record |
| --- | --- | --- | --- | --- |
| 1 | Secure context and SHA-256 | Hosted pass | Hosted pass | Local origin, `isSecureContext`, input byte count, both WebCrypto and CryptoKit digests, and the egress-denial results. |
| 2 | Map chunk and MapLibre worker | Hosted not-run (on-device required) | Hosted not-run (on-device required) | Map tab renderer, bundled worker URL and a worker-processed GeoJSON feature query. |
| 3 | WebGL2 | Hosted not-run (on-device required) | Hosted not-run (on-device required) | Actual Map canvas context, GL version and drawing buffer dimensions. |
| 4 | Map local tile | Hosted not-run (on-device required) | Hosted not-run (on-device required) | Green tile pixel count, hidden-layer control, bundled route and `G1-map` screenshot. |
| 5 | ISS local tile and geometry | Hosted not-run (on-device required) | Hosted not-run (on-device required) | Bundled orange raster pixels and hidden-layer control, applied horizon and nadir poses and zooms, and the visible renderer's globe shader, full projection transition and active `vertical-perspective` projection at each pose and applied zoom 12. Reuse the existing ISS geometry assertions, with a visible-frame horizon limb error below 1°. Keep the `G1-iss` screenshot. |
| 6 | Request bridge | Hosted pass | Hosted pass | Native receipts for plan GET, target DELETE, log POST and target PUT. Compare method, paths, headers and exact body bytes. Native rejects body fields on the bodyless routes. |
| 7 | At least 50 tiles/s | Hosted not-run (on-device required) | Hosted pass (100 tiles in 206 ms, 485 tiles/s) | Count, elapsed time, bytes per tile, validated response bytes, native route observations and delivered tiles/s. |
| 8 | localStorage across app relaunch | Hosted pass | Hosted pass | Record app exit and a new launch. Compare storage token, native launch identities and WebView document identities. |
| 9 | WebContent termination and recovery | Hosted not-run (on-device required) | Hosted not-run (on-device required) | WebContent process observation, WebKit termination callback, Capacitor reload, new document identity, same active tab, repeated egress denial and fresh ISS raster pixels with a hidden-layer control. |
| 10 | Ten-minute pan and zoom, peak memory | Hosted not-run (on-device required) | Hosted not-run (on-device required) | Full proof requires 600000 ms, with at least 300000 ms per renderer. Every counted move must reach its requested pan and zoom and show bundled tile pixels in a fresh frame. Each renderer requires a verified move in the first and final 30 seconds of its five-minute half and no gap longer than 30 seconds between verified moves. Record actual duration, moves, verified frame timestamps, minimum tile pixel counts, RSS observation duration, peak WebContent resident bytes and termination count. |

## Proof setup and evidence

The isolated Vite build starts the real frontend with a fixed clock, fixture plan and synthetic imagery. The website bootstrap sees an available fixture transport so it can load the plan. Its proof-only build excludes private crew-roster inputs and the service worker. It reuses the existing ISS G1 geometry probe with local imagery. The bundle records its fixture, tile and asset hashes in `__g1/build.json`. [ISS geometry probe](../../frontend/src/map/adapters/maplibre/iss-g1-page.ts) · [Build instructions](../../app/README.md#w-02-offline-host-proof)

`prepare-ios.py --host-proof` stages the proof separately in `public-proof`. The `HostProof` scheme copies that input into the app bundle and selects the proof controller. The standard app build guards its resource input and bundle against the proof marker. The proof's Content Security Policy, fail-closed WebKit proxy and native navigation policy deny external traffic. The native bridge allows only bundled main-frame calls to the proof plugin and Capacitor console and bootstrap diagnostics. The ingress filter rejects HTTP plugin dispatch before native class lookup.

Capacitor's default asset handler serves static files. The throughput check fetches 100 distinct bundled tile paths through that handler, validates each response and matches each path to a native router observation. The result measures that static route. The tile gateway and offline packs are later work packages.

With `G1_CHECKS` unset, the proof runs all ten checks. In a full simulator run, the observer identifies and terminates the app's WebContent process and samples its resident set size throughout the scripted pan and zoom. The scoped hosted proof skips the renderer screenshots and the stress phase.

For simulator check 9, the report requires a native observer receipt linking the observed WebContent PID to the SIGTERM and observed process exit. The observation, signal and exit timestamps must be in order on the observer's monotonic clock. The WebKit callback and same-tab reload are separate required evidence.

For simulator check 10, the observer samples RSS every 250 ms. The report requires at least two successful RSS samples and zero missing samples. The observed duration must be at least 600,000 ms and at least the actual stress duration rounded down to a whole millisecond. It must be at most the sample count times the longest gap. The gap calculation includes the time from the final sample to the end of observation. The longest gap must be positive and at most 2,000 ms. A recovered process-table read error may remain in the trace if the gap stays within that limit.

XCTest and artifact export each check for the tab's raster color in the central canvas region of the screenshot, green for Map and orange for ISS. Whenever the corresponding probe passes, the exported row requires that screenshot even if XCTest fails overall. A missing or invalid screenshot fails the row. The placeholder launch test retains its dark-background and light-text check.

Each `ios-host-proof-<device>-<run>-<attempt>` artifact retains `proof-results.json`, `checks.md`, build hashes, runner logs, the `.xcresult` and any observer logs and exported attachments. The JSON records the selection, and the report labels excluded checks “not-run (on-device required)”. If a check fails with the default host, record its evidence before trying a custom WKWebView host under the same checks.

## On-device proof (required)

The table below is the original proposed matrix. On 2026-11-30 the owner closed G1 (W-03 Ground) on a reduced matrix instead of all ten checks on every target. Owner, 2026-11-30: "Yes, call Ground done with what we have". The closed matrix, per-target results, and check 9 and 10 status are under [Closed Ground matrix (2026-11-30)](#closed-ground-matrix-2026-11-30). Apart from the iPhone Air, that evidence is from simulators, not physical devices.

| Target | Required proof | Device note |
| --- | --- | --- |
| iPhone 17 Pro | All ten checks in the signed app | |
| iPad M4 (11-inch) | All ten checks in the signed app | |
| 3rd-gen iPad | All ten checks in the signed app | 3rd-gen iPad: owner to confirm exact model, hardware identifier and iPadOS version (must run the iPadOS 26 build) |
| Safari on iPad | Web-only evidence below | Record the actual iPad model, iPadOS version and Safari version. |

All three signed app runs include the CryptoKit digest comparison (1), Capacitor bridge (6), native asset handler throughput (7), `localStorage` across app exit and relaunch (8), and WebContent termination and recovery via Capacitor reload (9).

| Check | Safari on iPad evidence |
| --- | --- |
| 1 | Confirm secure context and match the WebCrypto SHA-256 digest against the expected fixture digest. Record browser egress denial for the offline fixture. CryptoKit comparison and Capacitor HTTP denial are n/a (native only). |
| 2 | Load the Map chunk and MapLibre worker and verify the worker-processed fixture query. |
| 3 | Verify WebGL2 on the Map canvas. |
| 4 | Verify the Map fixture tile, hidden-layer control and screenshot. |
| 5 | Verify the ISS fixture tile, hidden-layer control, geometry assertions and screenshot. |
| 6 | n/a (native only) |
| 7 | n/a (native only) |
| 8 | Verify the same `localStorage` token across tab reload and Safari relaunch. Signed app exit and relaunch evidence is n/a (native only). |
| 9 | n/a (native only) |
| 10 | Run the full ten minutes of verified Map and ISS pan and zoom. Record peak observed browser memory and confirm the run finishes without a page or process termination. |

## W-03 ground-device proof

Before dispatch, verify that the ground device is registered in the Apple Developer account for G0. Automatic archive signing can create a development provisioning profile before the Apple Distribution export. [Owner steps](OWNER_STEPS.md#4-a-ground-tester)

In GitHub Actions, open **iOS release → Run workflow** on `main` and enter the Apple Developer Team ID as `team_id`. Leave `testing_audience=internal` for internal testing, or explicitly select `external` for an owner-authorized external test. Approve the `ios-release` deployment. When Apple finishes processing, assign the build to the intended TestFlight group in App Store Connect. External builds also require Beta App Review approval before distribution. An internal-only upload cannot be converted to external testing. [Release workflow](../../.github/workflows/ios-release.yml)

Get the signed build from TestFlight. The signed job publishes a `snap-release-evidence` artifact with redacted phase summaries, signing facts and the SDK privacy check result. The archive and IPA stay on the runner.

Use the in-app controls to run and export the proof on each signed app target. Follow the ground checklist for exit and relaunch, WebContent recovery, the ten-minute memory trace and Safari on iPad. The recorded close-out is below. [Ground checklist](W-03-GROUND-CHECKLIST.md) · [W-03 work package](WORK_PLAN.md#w-03-signed-host-proof-on-a-ground-device-s)

### Closed Ground matrix (2026-11-30)

The owner closed G1 (W-03 Ground) on 2026-11-30 on a reduced matrix instead of all ten checks on every target. Owner, 2026-11-30: "Yes, call Ground done with what we have". This is an owner-accepted reduced close, not a full-matrix pass.

| Target | Evidence in the closed matrix | Folder |
| --- | --- | --- |
| iPhone Air (physical) | Signed TestFlight 1.0 (1.1.1), iOS 27.0.1, source `e079a26` | `Y3wfzi` |
| iPhone 17 Pro simulator | Unsigned build. Differences between signed and unsigned builds are untested. | `WYpWaQ` |
| iPad Pro 11-inch (M4) simulator | Check 7 only | `w03-ipad-m4-sim-e079a262.A0XQCA` |
| Safari 27.2 on the M4 simulator, iOS 27.2, source `e079a26` | Web checks 1, 2, 3, 4, 5 and 8, and check 10 rendering, 22 files verified | `w03-ipad-m4-sim-safari-e079a262.55ZURR` |
| Safari check 10 memory | Tethered Instruments trace of the simulator, 9 files verified | `w03-ipad-m4-sim-safari-check10-mem-e079a262.eYKNuo` |

The owner dropped the 3rd-gen iPad on 2026-11-29.

Apart from the iPhone Air, this is simulator evidence, not physical-device proof. The evidence folders were not rewritten.

#### Per-target check results

Each cell comes from the folder's `proof-results.json`, `checks.md` or README. "Not run" means the check was not selected for that target. "N/a" means the check is native-only and does not apply in Safari.

| Check | iPhone Air (physical, `Y3wfzi`) | iPhone 17 Pro simulator, unsigned (`WYpWaQ`) | iPad M4 simulator app (`A0XQCA`) | Safari on the M4 simulator (`55ZURR`, `eYKNuo`) |
| --- | --- | --- | --- | --- |
| 1 | Pass | Pass | Not run | Pass |
| 2 | Pass | Pass | Not run | Pass |
| 3 | Pass | Pass | Not run | Pass |
| 4 | Pass | Pass | Not run | Pass |
| 5 | Pass | Pass | Not run | Pass |
| 6 | Pass | Pass | Not run | N/a (native-only) |
| 7 | Pass | Pass | Pass | N/a (native-only) |
| 8 | Pass | Pass | Not run | Pass |
| 9 | Pass (tethered WebContent SIGTERM, one termination callback, one reload) | Pass (exporter, WebContent SIGTERM) | Not run | N/a (native-only) |
| 10 | App JSON `blocked`. Owner accepted the tethered Instruments memory evidence. Not an exporter pass. | Pass (exporter, `ps` RSS at 250 ms, 0 missing samples) | Not run | `55ZURR` keeps check 10 `open` (JavaScript stress passed). Owner accepted the `eYKNuo` tethered Instruments trace. Not an exporter pass. |

The Safari web checks are 1, 2, 3, 4, 5, 8 and 10. Checks 6, 7 and 9 are native-only.

#### Check 9 on iPad

Check 9 was not proven on any iPad target. The M4 simulator app did not run it, and it is native-only in Safari. There is no tethered iPad WebContent SIGTERM receipt, so it stays blocked for iPad. The owner's reduced close waives it.

#### Check 10 in Safari on the M4 simulator

The owner accepted check 10 on a tethered Instruments trace of the iPad M4 simulator in Safari. It is NOT an exporter or `validate_stress` pass. HostProofGround still leaves check 10 `blocked`, and `55ZURR`'s `proof-results.json` keeps check 10 `open`.

- The JavaScript stress run rendered for 600.212 s with 0 visibility losses and 0 page hides or exits.
- Instruments Activity Monitor recorded a peak WebContent resident size of 541,704,192 bytes (516.609 MiB) at 399.16 s into the trace.
- The trace has 576 Instruments samples during stress, a longest gap of 1.205 s, 0 WebContent exits, and a duration of 635.710 s.
- The host `ps` RSS cross-check peaked at 541,720,576 bytes across 2292 samples.

These Instruments samples are not the observe exporter's 250 ms samples. The exporter's `missingSamples`, maximum-gap and renderer-session criteria were not evaluated.

On the iPhone Air, the owner also accepted tethered Instruments evidence for check 10: 700 samples over 720.382 s, a longest gap of 1.097 s, 0 WebContent exits, and a peak resident size of 280,199,168 bytes. That is also not an exporter pass.

The following remain waiting on the owner and are not started:

- App Store Connect
- Beta App Review
- testers
- App Store submission
- another `ios-release` run or upload
- the Ground checks 9 and 10 export regression test PR
- the #399 follow-up plan-label test gaps (minzoom pin, priority order, Canada/Nigeria/France)
