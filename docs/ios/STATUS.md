# Status

Kept by the organizer. Short enough to read on a phone.

## December 16, 2026

**G1 Ground is closed on the reduced matrix. G2 is open.** G2 needs an installed offline candidate in the hosted simulators. Physical recovery follows at G3. Ground device registration and the current build’s expiration date still need confirmation.

- [W-10](https://github.com/anilsamoil/orbit-photo-director/pull/417) passed the iPhone and iPad host checks. [W-30](https://github.com/anilsamoil/orbit-photo-director/pull/413) saves plans. [W-31](https://github.com/anilsamoil/orbit-photo-director/pull/423) preserves a queued shot and rating across restarts.
- [W-40(a)](https://github.com/anilsamoil/orbit-photo-director/pull/414) supplies the rights catalogue and publication launcher. The W-40(b) map pack passed local checks. CI still needs to verify the release assets.
- [W-63](https://github.com/anilsamoil/orbit-photo-director/pull/430) tests an older installation that never reported its build. An unreadable update leaves the saved plan inactive and preserves a queued shot and rating. W-70 must record each actual release candidate’s contract.
- The [sharing coordinator](https://github.com/anilsamoil/orbit-photo-director/pull/424) remains behind closed routes. The native bridge and live log delivery are open.

The owner approves the privacy page and W-21 deployment separately and starts the signed workflow. See [owner steps](OWNER_STEPS.md) and [acceptance gates](WORK_PLAN.md#gates).

## Ground evidence and prior decisions

Last updated: 2026-12-03

- **G0 device registration unverified.** The developer membership is active, the app record exists, and the three signing secrets were verified in `ios-release` at 17:20 UTC on 2026-11-26. Confirm at least one ground device is registered before dispatch. [Owner steps](OWNER_STEPS.md#4-a-ground-tester)
- **G1 (W-03 Ground) CLOSED, 2026-11-30.** The owner accepted a reduced matrix instead of all ten checks on every target. Owner, 2026-11-30: "Yes, call Ground done with what we have". This is an owner-accepted close, not a full-matrix pass. Apart from the iPhone Air, this is simulator evidence, not physical-device proof. [Closed matrix and per-target results](G1-HOST-PROOF.md#closed-ground-matrix-2026-11-30)
- **Closed Ground matrix.** Physical iPhone Air (`Y3wfzi`). Unsigned iPhone 17 Pro simulator (`WYpWaQ`). Differences between signed and unsigned builds are untested. iPad Pro 11-inch (M4) simulator, check 7 only (`w03-ipad-m4-sim-e079a262.A0XQCA`). Safari 27.2 on that M4 simulator, iOS 27.2, source `e079a26`, web checks 1, 2, 3, 4, 5 and 8 (`w03-ipad-m4-sim-safari-e079a262.55ZURR`, 22 files verified). The owner dropped the 3rd-gen iPad on 2026-11-29. Safari check 10 was accepted by the owner on a tethered Instruments trace of the simulator (`w03-ipad-m4-sim-safari-check10-mem-e079a262.eYKNuo`, 9 files verified). It is not an exporter or `validate_stress` pass, and `55ZURR` keeps check 10 `open`. Check 9 was not proven on any iPad target and is waived by the reduced close. The folders were not rewritten.
- **Still waiting on the owner, not started.** App Store Connect, Beta App Review, testers, App Store submission, another `ios-release` run or upload, the Ground checks 9 and 10 export regression test PR, and the #399 follow-up plan-label test gaps (minzoom pin, priority order, Canada/Nigeria/France).
- **Done:** W-01 merged as #381 (`26746c9`). iOS run 45870433702 passed OPDKit and both iOS 26.5 launches on iPad Pro 11-inch (M5) and iPhone 17 Pro. Both xcresults show Success and both SNAP-launch screenshots were checked. [W-01 verification](W-01-VERIFICATION.md)
- **W-02 merged** as #383 (`cb0bbd2`). Scoped hosted run 45896800677 passed checks 1, 6 and 8 on both simulators and check 7 on iPhone. Each leg marked its remaining checks “not-run (on-device required)”. [Run 45896800677](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45896800677) · [G1 checks](G1-HOST-PROOF.md#checks)
- **W-03 first TestFlight build.** Build 1.0 (1.1.1) is in internal testing. GitHub Actions run 46178178669 uploaded it from `main` at `e079a26`. [Release and test steps](G1-HOST-PROOF.md#w-03-ground-device-proof)
- **Ground beta.** Build 1.0 (1.2.1) is the external TestFlight upload. GitHub Actions run 46287855941 uploaded it from `main` at `afb22f4`. Archive, export, and upload evidence for that run record build 1.2.1 and an external audience. [Run 46287855941](https://github.com/anilsamoil/orbit-photo-director/actions/runs/46287855941)
- **Step 7a retention defaults, recorded 2026-12-01.** On account deletion, delete that account's data and its contributions to shared profiles. Restrict access to older records while verifying who created them. Cap backup and operational-log retention at 30 days. A legally required retention exception is not stated. [2026-12-01 decision](DECISIONS.md#2026-12-01-decision)
- **Plan:** W-00 landed (#373). Release 1 opens on the offline flat map with the bundled baseline, W-43 Earth pack and W-45 detail packs. Both packs are in Wave 2, with W-43 ahead of W-45. G2 requires offline probes of Earth-pack Blue Marble at zoom 8, Earth-pack Night Lights at zoom 8, and detail-pack imagery at zoom 12. W-44 is scheduled after G2 as the first update after release 1 and opens Map on the globe.
- **Owner steps:**
  - Orbit devices. NASA must approve and install the App Store build on the 11-inch iPad Pro with M4 and the iPhone 17 Pro. See [owner step 4a](OWNER_STEPS.md#4a-approval-for-the-managed-devices).
  - Ground delivery. G1 (W-03 Ground) is closed on the reduced matrix above. App Store Connect, Beta App Review, testers, and App Store submission still wait on the owner. [Ground checklist](W-03-GROUND-CHECKLIST.md)
- **Ground build expiry.** **TODO** Record the TestFlight expiry date.
