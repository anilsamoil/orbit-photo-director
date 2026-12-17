# Signed-out iOS snapshot

Run the offline builder from the repository root in the project Python environment. Supply an explicitly selected local copy of the publisher’s public ISS element file, the independently reviewed SHA-256 of that exact file, an explicit UTC generation time and a new directory outside the source tree. The time must use whole seconds and end in `Z`.

```sh
python -m app.baseline.build \
  --elements "$ELEMENTS" --elements-sha256 "$REVIEWED_SHA256" \
  --generated-at "$BUILD_TIME" --output "$PUBLIC_BASELINE"

python -m app.baseline.build --verify \
  --elements "$ELEMENTS" --elements-sha256 "$REVIEWED_SHA256" \
  --generated-at "$BUILD_TIME" --output "$PUBLIC_BASELINE"
```

Both commands print the SHA-256 of `index.json`. Use the same pinned Python, NumPy and SGP4 environment for build and verification. Verification rebuilds the expected bytes in memory. It rejects missing, extra, altered or linked files.

## Input contract

The local publisher document must contain exactly four JSON fields. The source is `celestrak`, `epoch` is the actual UTC TLE epoch in the publisher's ISO format, and `line1` and `line2` contain the two 69-character ISS lines with checksums. The publisher and build must agree on this shape before a live bundle can be prepared. Obtaining or refreshing the file belongs to the publisher. This command performs no acquisition.

The reviewed repository `targets.json` is the only target input. The Python builder pins the source bytes. Both readers independently pin the SHA-256 of the canonical public payload after sorting object keys and encoding compact UTF-8 JSON with a final newline. Review public catalogue changes before updating the source pin and the two payload pins in `PublicBaseline.swift` and `check-public-baseline.ts`. The historical TLE used by the tests stays outside the build path.

## Bundle integration

1. Run the build and verification steps before packaging the iOS frontend. Place the verified directory in a dedicated `baseline/` resource namespace, apart from application assets, account plans and demo fixtures. Pin the resulting index digest in the trusted build inventory. Preserve paths and bytes exactly.
2. Call OPDKit’s `PublicBaseline(index:sha256:load:)` with the trusted index digest and a loader rooted at that directory. Load only regular bundled files. Keep the resulting immutable object for the lifetime of the public document. Reject an invalid generation as a whole.
3. Return the public startup descriptor with `kind` set to `public` and `snapshotVersion` set to the loaded version. Make `host.snapshot.read()` return the decoded snapshot synchronously before first render. The snapshot has null status, empty published queue slots and no account identity or grants.
4. Serve only exact local GETs accepted by `response(path:)`. The six paths are `/manifest.json` and the versioned `passes`, `top5`, `top_24h`, `targets` and `track` JSON paths. A miss stays a miss. Do not forward a miss to an account store or the network. The index and snapshot are native inputs, excluded from this route set.

Both readers derive the baseline version from the SHA-256 of the sorted five-entry JSON object mapping artifact names to their lowercase digests. The encoding follows the same canonical JSON rule. A changed path or version alone cannot select different content. The account plan parser still requires its normal publisher status and tracked-object files. The public reader uses OPDKit’s JSON, hash and artifact checks without installing an account plan. The manifest reserves the frontend’s cloud fields with an empty composite hour, zero cloud age and `ok` false. It supplies no cloud product. TLE freshness and age are calculated from the public element epoch at generation time.

## Offline proof

Use `python -m pytest -q tests/test_public_baseline.py` for the portable checks. With Swift, Bun and the frontend's frozen dependencies available, add `app/baseline/test_readers.py` to the same command. That suite drives both readers on the same local generation and checks rejection of mismatched versions, private state, wrong paths, populated passes and tampered content. Additional checks replace the whole generation, including every hash and path, to exercise the public catalogue pin, TLE epoch, checksums, declared age, freshness and track sample constraints. Vite integration, refresh selection and device startup remain separate work.
