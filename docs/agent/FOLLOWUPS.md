# Follow-ups

Open defects and stale documentation from architecture and feature work. Each entry names the evidence so a later change can start from a failing test.

## Behavior defects

**GEO IR has no tile-health legend.** The row `IR · <label> · feed unavailable` is only `run.unavailable`: the hold expired or the scan failed. It does not read tile results. Design input if a later change adds tile health: retry and decode facts, wrap-shared attempt keys, and same-frame parent coverage. The removed ledger recorded a failure by reconciling when the view settled. That implementation was rejected. A retry must not clear a failure before the new body is known. A decode failure and an empty body are facts, not successes. Attempt keys must not be shared across world copies. A same-frame parent that this source owns still counts as coverage. Do not read MapLibre's private tile manager.

**An empty GEO IR 200 or 204 is cached as a blank tile, and a corrupt 200 is dropped.** `geo-ir-tiles.ts` returns the body of a 200, including a zero-length body and a body that is not a PNG. MapLibre caches the empty body as a transparent tile and drops a corrupt decode without a legend signal. Pin both before treating either as a healthy frame.



**The 1 Hz countdown tick overwrites the offline banner.** `rerenderCountdowns` at `main.ts:643` ends with an unconditional `setBanner(bannerWithLaunchesOverlay(bannerFromManifest(...)))`. It ignores `currentlyOffline` and it ignores the tappable "sign in again" banner that `doRefresh` sets when the Access session has expired. Once a manifest exists, either banner survives for at most one second. Pin the offline banner first, then fix.

**Map pin filtering and queue filtering can disagree for a signed-in crew member.** `readActiveDistanceThresholdKm` in `map.ts` resolves the profile with `parseProfileFromURL` only. `main.ts` filters the queue from `currentProfile`, which comes from `resolveAccountProfile`. When those two resolve to different profiles, the map and the queue show different passes for the same operator. The structural work made this visible rather than fixing it: both callers now share one predicate in `pass-filter.ts`, and each still reads its own threshold. `queueDistanceThresholdKm` in `main.ts` is the other half. Deciding which read is correct is a product call.

**GIBS imagery never advances past the date it was built with.** `buildStyle` bakes `yesterdayIso()` into the `gibs-clouds` tile URL at `map.ts:568`, and no code calls `setTiles` on that source. A tab left open across UTC midnight keeps painting the previous day's composite. The imagery badge is the only signal to the operator.

**The follow button ships off while follow starts on.** `#bearing-iss` now ships `active`, matching `readBearingMode` in `follow-iss/index.ts`, which defaults to `iss-up`. The follow button still ships without `active`, while follow starts on. The first paint shows follow off until bind runs.

**The test reset helper disagrees with production.** `_resetMapStateForTest` at `map.ts:517` sets `bearingMode = 'north'`. Production defaults to `iss-up`. Any test that relies on the reset is asserting against a default the app never has.

**A second `renderMap` during the first load throws "Style is not done loading".** `renderMap` assigns `core` before it awaits `vendor.whenLoaded()`, so a call that arrives during that await sees a map, skips the wait, and its first `setGeoJson` reaches MapLibre's `addSource` while the style is still loading. `main.ts` catches the rejection and logs `map pane failed to load`, and the map still paints because the first call finishes. The slice 5 walkthrough hit it on every page reload, on the build before the slice and the build after, because the Map tab click and the manifest arrival both call `renderMap` within a few hundred milliseconds. Pin it with two overlapping `renderMap` calls against the double, then make the second call wait on the first.

**The pin popup's add-to-targets controls paint light text on a light button.** `.pin-add-button` and `.pin-add-cancel` in `style.css` set `background: #f2f5f9` and `font: inherit` with no `color`, so they inherit the dark popup's light text. In a real browser the labels "➕ Add to my targets" and "Cancel" are near-invisible; only the ➕ glyph and the blue Save button read. Seen in the slice 4 walkthrough screenshots, identical on the build before the move, so it is a styling defect and not a regression. Fix is one `color` rule in each selector, after a pin on the computed color.

**The desktop Map verifier finds two narrow layout failures on main.** On `2d6cd112` and the W-10 branch, `OPD_VERIFY_SURFACE=desktop` with `opd-verify.mjs drive all` reaches `proveNarrowDockScrollport` after Upcoming. At 430×400 with the shot list open, the dock has zero height and taps hit the canvas and Map tab. Starting with `drive map` instead passes that check, then `proveTightChromeReflow` reports a clipped imagery date in a 44 px Legend panel at 360×538 with no left inset. Keep both assertions in `.cursor/skills/verify-opd/scripts/drive.mjs` and compare the two starting states before changing layout.

## Behavior the reshape dropped

**A persisted satellite whose TLE fetch failed at boot is no longer retried on the next manifest.** Before slice 5, `renderMap` called `restorePersistedSatellites()` on every run, so a key that failed (no cache and CelesTrak unreachable) was fetched again when a newer manifest re-rendered the map. The satellites feature restores once, at mount. No test pinned the retry and the old comment did not name it, so it is recorded here rather than rebuilt. If it is wanted, the feature needs a signal that the map re-rendered; today nothing outside `map.ts` has one.

## Dead code

**Six Earth radius constants carry two different values.** `iss-sgp4.ts`, `pin-drop.ts` and `terminator.ts` use 6378.137, the equatorial radius. `photo-conditions.ts`, `moon.ts` and `beta-angle.ts` use 6371, the mean radius. Distances computed in one module are therefore not comparable with the other, and the 0.11% difference is large enough to move a nadir distance by kilometres near the threshold. Collapsing them would change output numbers, so it cannot ride inside a structural change. Decide which radius each computation should use, then pin the new numbers.

**The forecast cloud layer is gated off.** `FORECAST_CLOUDS_UI = false` at `map.ts:207` disables a full raster path that still has `nearestForecastFrame`, `refreshForecastCloudLayer`, an `addSource` site, an `addLayer` site, and a test file. Decide whether it is a capability or dead weight before moving it.

## W-30 left for a later pass

**An invalid plan whose sealed floor cannot be read is not replaced.** A verified newer response replaces an invalid file when the seal still yields a floor. A file whose seal does not verify stays in place and serves the bundled baseline. There is no separate reset short of sign-out.

**The transport does not enforce the plan size budget while streaming.** The store rejects an encoded plan above `PlanLimits.encodedBytes`, and a read that finds one extra byte past that cap fails. `PlanTransport` still buffers each artifact before the store sees those bytes. A later pass should stop the stream at the same budget.

**Error names are still coarse.** `StoreFailure.io` carries a short reason string. A later pass can split access, size, and I/O without changing the plan file.

**Directory fsync after power loss is not proved.** The rename and the directory fsync are separate steps and the crash tests stop the process in one run. They do not reboot a disk.

**Duplicate-key detection is a set, and that change has no timing test.** A linear scan of the same keys still accepts and rejects the same documents.

**The crash matrix covers the four plan-file steps.** It does not add a case for every probe event.

## Stale documentation

**`docs/TEST_PLAN.md` describes tests that do not exist.** Line 69 claims Playwright E2E flows. No Playwright dependency exists in `frontend/package.json` or `worker/package.json`. Line 70 claims `make test` emits a coverage report. It does not. Line 67 claims a 90% line and 100% branch gate on `score.py`. CI enforces 85% across `generator/`.

## Enforcement gaps

**Coverage thresholds never execute.** `frontend/vite.config.ts:324` sets thresholds of 80/80/75/80 and excludes `src/main.ts` and `src/map.ts`. The frontend CI job runs `vitest run` with no `--coverage`, so neither the thresholds nor the exclusions have any effect today.

**No JavaScript or TypeScript linter runs anywhere.** `eslint-disable` comments exist in `frontend/src` and `worker/src`, but no ESLint config or dependency exists. `ruff` covers `generator/` and `tests/` only, not `scripts/`.
