# Follow-ups

Real problems found during iOS work that were not fixed in the work package that found them. It serves the app the way `docs/agent/FOLLOWUPS.md` serves the map.

Each entry says what is wrong, where, how to reproduce it, and which work package found it.

## W-02 host proof

Astra round 3 raised these findings during W-02.

**Fixed in W-03.** The exporter validates the evidence for each passing check. Incomplete evidence, including `{"placeholder": true}`, fails the row in both `proof-results.json` and `checks.md`. A malformed duplicate ID such as `8.0` or `"8"` also invalidates the corresponding row.

**The process observer can select a WebContent process that belongs to another WebView.** `app/scripts/observe-host-proof.py` identifies the candidate by its shared `launchd_sim` parent. Exercise selection with a synthetic process table where another client owns the sole new WebContent process under that parent. The observer accepts it. Pausing and resuming the sampler during stress can also leave a long gap between successful samples without increasing the missing-sample count. Correlate the PID with SNAP's active `WKWebView` before termination and again after reload. Require the post-reload PID to stay the same throughout stress and reject excessive gaps between memory samples.

**Fixed in W-03.** HostProof uses a dedicated persistent `WKWebsiteDataStore` with a stable UUID. Runtime verification still needs a disposable simulator or device. Write a distinct `localStorage` value in each build and switch builds in place. Verify each build can read only its own value and that the proof value survives a proof relaunch.

**Automatic Screen Capture in the hosted test plan.** Review the implicit capture setting for the hosted `HostProof` XCTest run in `ios.yml`. W-03 leaves that setting for a later change.

## W-03 signed host proof

**Re-pin browser setup waits for unrelated imagery.** Found while validating the W-03 external TestFlight option: run `46220355938`, frontend shard 2, timed out in three Chrome cases at `map-repin-safe-area.test.ts`'s `isStyleLoaded()` wait, before the interaction assertions. The same unchanged cases passed previously and locally; the hosted timeout alone does not identify which source stayed busy. Reproduce the overly broad setup condition by keeping one raster tile pending after the fixture track is installed: the original wait times out although the track renders. The separate re-pin readiness follow-up requires the loaded track source, rendered track, marker, and nonempty canvas instead. It retains the 12-second setup limit, 30-second case limit, and all trusted-input, safe-area, pin-position, time, and popup assertions; an extra case per browser holds imagery pending and asserts the style is still busy before continuing.

**Re-pin Chrome teardown can hang.** The full local suite passed all 3,496 tests (37 existing skips), including all twelve re-pin cases, but the re-pin Chrome `afterAll` exceeded its 30-second `browser.close()` limit. The same test-only follow-up adopts the existing `launchTracked`/`closeBrowser` helper used by adjacent browser suites, keeping the hook limit unchanged. The helper closes or kills only the test's tracked browser process; its existing tests cover stuck children, sibling isolation, and running/stopped Chrome and WebKit.

**Ground proof loses earlier evidence on exit or retry.** Exit SNAP during checks 1–7 and reopen it, or retry a blocked recovery or stress check. The ground controller loses the completed rows on exit and clears earlier evidence on retry. Persist each completed row and allow the tester to retry the blocked stage directly. [`HostProofGround.swift:132`](../../app/ios/App/App/HostProofGround.swift#L132)

## W-30 plan sync

**W-32 needs the complete target document from the approved device transport.** With a synthetic account and no targets, feed the JSON from `AccountGate.emitTargets` at `/d/profiles/<profile>/targets` to `ProfileDocumentParser.parse`. The device response has `targets` and `revision`. Parsing fails at `profile.removedCurated` because the response omits `removedCuratedIds` and `removedCuratedUpdatedAt`. The architecture specifies a revision-bound read at `/d/api/browser/profiles/<profile>/targets`. Verify both fields, full target records, and revision changes end to end when connecting that route. Only an authoritative response can say that no curated targets were removed. Keep missing fields invalid.

## W-40 baseline map pack

**Real Blue Marble, Black Marble 2016, and Natural Earth image bytes are still not in git.** W-40(a) does not contain the pack builder. W-40(b) owns `app/tiles/build.py`, the latitude and TMS tests, and the workflow lock check. The design estimate for the real imagery remains 68,250,000 payload bytes (1,365 tiles per raster, two rasters, 25,000 bytes each).

**Two credit strings differ between the machine catalogue and `SOURCES.md`.** The files were stored verbatim. `black-marble-2016-baseline` attribution in `tile-layers.json` is the HTML night-lights line. `SOURCES.md` uses a plain sentence and a separate GIBS acknowledgement. `natural-earth-lines-labels` attribution in the JSON is the HTML coastline credit plus "Made with Natural Earth." `SOURCES.md` lists two shorter alternatives. The pack copies the JSON attribution.

**The website still prefetches and disk-caches Esri, and it still keeps a 7-day GOES cache.** `frontend/src/sw-runtime-caching.ts` writes `opd-tiles-esri`, `opd-tiles-esri-base`, and `opd-tiles-dark-base` (the Esri imagery and dark-base entries use a 30-day Workbox limit). The same file writes `opd-tiles-gibs` and `opd-tiles-gibs-base` with a 7-day limit, which is the website cache for GOES IR. The browser host still builds those precache URLs. ARCHITECTURE says the browser keeps world-view prefetch. Changing the website Esri prefetch, the 30-day Workbox caches, or the 7-day GOES cache is a website go-live and is out of scope here. On the iOS host, `retainPrecacheUrl` drops a layer when it is disabled, unknown, or when `mayPrefetch` or `mayPersist` is false, which covers Esri (`online`) and GOES IR (`session`).

**The generator still calls CelesTrak, ARISS, Where The ISS At, NICT, and EUMETSAT.** Release 1 does not change `generator/`. The frontend refuses those URLs when Capacitor reports the `ios` platform. The browser host still makes the existing CelesTrak and Nominatim calls.
