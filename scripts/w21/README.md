# Check legacy PUT settlement evidence

Use Python 3.11 or later to check redacted receipts for the [W-21 write pause](../../docs/ios/ARCHITECTURE.md#log-acknowledgment-and-recovery). Run these synthetic examples from the repository root.

```sh
d=scripts/w21/examples
python3 -IB scripts/w21/preflight.py before "$d/scope.json" "$d/inventory.json"
python3 -IB scripts/w21/preflight.py after "$d/scope.json" "$d/inventory.json" "$d/inventory-closed.json"
python3 -IB scripts/w21/preflight.py before "$d/scope.json" "$d/support.json"
python3 -IB scripts/w21/preflight.py after "$d/scope.json" "$d/support.json" "$d/support-closed.json"
```

Keep real receipts outside the repository. Supply an independently reviewed scope with the original bucket reference, both prefixes, the four writer classes in the order shown, and a UTC cutoff. Use whole seconds ending in `Z`. Represent sensitive identifiers with `ref-` and eight lowercase hexadecimal digits. Retain the original scope and plan for the second check.

- **Before scheduling a pause**, document a complete inventory with continuous capture and a way to settle each request. Alternatively, document production support eligibility and Cloudflare's written agreement covering all requests, including those without IDs.
- **After closure**, record the last possible dispatch, closure before cutoff and subsequent confirmation. Each inventory snapshot must reconcile with independent totals by source. Preserve earlier dispatches and record one committed or permanently rejected result for every request. A late result can settle an on-time dispatch. A late dispatch needs new coverage. The support path requires written confirmation that every request has settled and none can still commit.

Exit 0 means the receipts are structurally consistent. Exit 1 means missing, malformed or contradictory evidence. Exit 2 means invalid command syntax. Run `pytest tests/test_w21_preflight.py` with the project's development dependencies to exercise both paths.

The checker only reads local files. It cannot authenticate references, prove inventory completeness or infer settlement from a timeout or missing object. Keep writes running and deletion disabled if neither readiness path is established. A passing check grants no operational approval. Follow the [W-21 plan](../../docs/ios/WORK_PLAN.md#w-21-deploy-device-access-s-owner-approves) for independent verification, migration, readback and cutover.

## Adopt retained logs

Keep legacy dispatch closed. After the terminal evidence check and independent verification, scan every retained month with the original paths and exact bodies. Use the private realm's `MonthlyAuthority` with `legacyLogR2` bound to the original bucket on every restart. Call `adoptLegacyLogs(objects, resolve, settled)` with the complete scan, the registry lookup from each stored alias to its authorized current scope (including the explicit default for an absent alias), and a live check of settlement for that scan. Never use a request parameter for these decisions.

Require a true result before reopening through the shared writer. On an uncertain result repeat the identical scan. A different inventory, failed readback or lost authority requires investigation while writes stay paused. Unknown authors remain unassigned and give no rating links. A profile purge or expiry cannot be undone by repeating the import.

This is an internal operation. The live collector, migration registry, settlement authority, public routing and historical read and provenance review remain separate cutover work. Keep deletion disabled until the full W-21 evidence is recorded.
