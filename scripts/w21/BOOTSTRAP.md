# Preview and apply an inventoried target edit

This opt-in path needs the guarded machine route and a controlled source store.
The default invocation still writes through the legacy path. Retire that path
and verify the guarded clients before reopening target writes at cutover.
See [W-21](../../docs/ios/WORK_PLAN.md#w-21-deploy-device-access-s-owner-approves) and the
[source policy](../../docs/ios/ARCHITECTURE.md#personal-target-import-sources).

Use an isolated deployment for the proof. Configure machine access privately,
set `OPD_BOOTSTRAP_ORIGIN` to its exact HTTPS origin and `OPD_BOOTSTRAP_STORE`
to the absolute, resolved path to a controlled export outside the checkout.
Each approval has a lowercase UUIDv4 directory containing the original
`source.json` and a store-issued `approval.json`. Reject unidentified,
copied or retired inputs at the source store and on the server.

```sh
python3 scripts/bootstrap_profile.py "$PROFILE" --base "$OPD_BOOTSTRAP_ORIGIN" \
  --preview "$APPROVAL"
```

Compare the counts with the complete edit in the private source store. The CLI
checks the canonical pair, scope and strong ETag. It reports counts, any
reordered targets and a fingerprint. After review use that fingerprint
for this edit.

```sh
python3 scripts/bootstrap_profile.py "$PROFILE" --base "$OPD_BOOTSTRAP_ORIGIN" \
  --apply "$APPROVAL" --reviewed "$FINGERPRINT"
```

The client submits one conditional replacement, then checks both the reply
and an independent read for the next revision and unchanged hide list.
After HTTP 412 obtain a new approval and review again. Reconcile any unverified
outcome against the server's transaction record before taking further action.

## Store contract

- `approval.json` holds `profile`, `origin`, `profileGeneration`, `dataRevision`,
  `revision`, `sourceApproval`, `sourceSHA256`, `payloadSHA256` and `removedSHA256`.
  The fingerprint covers this entire document. The server must independently
  check the live approval, exact source version, contributor lineage, destination,
  revision and body digest at admission and commit.
- `sourceSHA256` covers the exact source bytes including local-only fields.
  `payloadSHA256` covers the submitted body with `replacement.targets`,
  `profileGeneration`, `dataRevision`, `sourceApproval` and `sourceSHA256`.
  A legacy handler rejects this shape. `removedSHA256` covers the canonical
  object containing `removedCuratedIds` and `removedCuratedUpdatedAt`.
- Use lowercase SHA-256 hex digests. For generated JSON use UTF-8 bytes from
  [encode](bootstrap.py), including numeric formatting and no trailing newline.
  The [synthetic CLI tests](../../tests/test_bootstrap_profile.py) run offline.
