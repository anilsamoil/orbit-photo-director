# Status

Kept by the organizer. Short enough to read on a phone.

Last updated: 2026-11-28

- **G0 device registration unverified.** The developer membership is active, the app record exists, and the three signing secrets were verified in `ios-release` at 17:20 UTC on 2026-11-26. Confirm at least one ground device is registered before dispatch. [Owner steps](OWNER_STEPS.md#4-a-ground-tester)
- **G1 on-device gate OPEN.** iPhone checks 2, 3, 4, 5, 9, and 10 still need on-device proof. So does iPad check 7. The tethered recovery and memory checks (9 and 10) require Developer Mode on the device. The full matrix remains open. It requires all ten signed checks on the iPhone and on both iPads, plus the Safari-on-iPad evidence. [Required device and Safari runs](G1-HOST-PROOF.md#on-device-proof-required)
- **Done:** W-01 merged as #381 (`26746c9`). iOS run 45870433702 passed OPDKit and both iOS 26.5 launches on iPad Pro 11-inch (M5) and iPhone 17 Pro. Both xcresults show Success and both SNAP-launch screenshots were checked. [W-01 verification](W-01-VERIFICATION.md)
- **W-02 merged** as #383 (`cb0bbd2`). Scoped hosted run 45896800677 passed checks 1, 6 and 8 on both simulators and check 7 on iPhone. Each leg marked its remaining checks “not-run (on-device required)”. [Run 45896800677](https://github.com/anilsamoil/orbit-photo-director/actions/runs/45896800677) · [G1 checks](G1-HOST-PROOF.md#checks)
- **W-03 first TestFlight build.** Build 1.0 (1.1.1) is in internal testing. GitHub Actions run 46178178669 uploaded it from `main` at `e079a26`. [Release and test steps](G1-HOST-PROOF.md#w-03-ground-device-proof)
- **Plan:** W-00 landed (#373). Release 1 opens on the offline flat map with the bundled baseline, W-43 Earth pack and W-45 detail packs. Both packs are in Wave 2, with W-43 ahead of W-45. G2 requires offline probes of Earth-pack Blue Marble at zoom 8, Earth-pack Night Lights at zoom 8, and detail-pack imagery at zoom 12. W-44 is scheduled after G2 as the first update after release 1 and opens Map on the globe.
- **Owner steps:**
  - Orbit devices. NASA must approve and install the App Store build on the 11-inch iPad Pro with M4 and the iPhone 17 Pro. See [owner step 4a](OWNER_STEPS.md#4a-approval-for-the-managed-devices).
  - Ground delivery. Confirm TestFlight access and run the device matrix. [Ground checklist](W-03-GROUND-CHECKLIST.md)
- **Ground build expiry.** **TODO** Record the TestFlight expiry date.
