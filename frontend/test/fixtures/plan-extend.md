# W-12 pass reference

[The Python vector producer](../../../scripts/iss_pass_vectors.py) uses [the archived orbital elements](../../../tests/fixtures/), synthetic points and [the generator pass finder](../../../generator/orbit.py). [The compact fixture](plan-extend.json) keeps the original input hashes, row count, first four passes and last pass in each seven-day window. These cover pre-roll, a grazing pass with no earlier encounter and all three lighting regimes. [The calculator test](../plan-extend.test.ts) checks the archived input hashes before calculating. It requires exact sampled times and checks geometry and three score terms independently.

To reproduce the fixture, run these commands from the repository root in the project Python environment with the frontend dependencies installed.

```sh
scratch=$(mktemp -d)
python -m scripts.iss_pass_vectors --output "$scratch/full.json"
python - "$scratch/full.json" "$scratch/compact.json" <<'PY'
import json,sys
from pathlib import Path
vectors=json.loads(Path(sys.argv[1]).read_bytes())
for case in vectors["cases"]:
    rows=case.pop("passes")
    case["count"]=len(rows)
    case["samples"]={str(i):rows[i] for i in (0,1,2,3,len(rows)-1)}
Path(sys.argv[2]).write_text(json.dumps(vectors,sort_keys=True,indent=2)+"\n")
PY
cmp "$scratch/compact.json" frontend/test/fixtures/plan-extend.json
(cd frontend && bun run test test/plan-extend.test.ts --maxWorkers=1 --minWorkers=1)
```

The `cmp` check compares bytes. Math libraries on different platforms can round the last digits of a floating-point result differently. If the bytes differ, inspect the JSON diff and run the calculator test against the checked-in fixture. Check the input hashes, row counts, sampled times and categories exactly. Investigate any change beyond floating-point rounding before replacing a fixture.

For a full comparison in a disposable checkout, replace `(0,1,2,3,len(rows)-1)` with `range(len(rows))` and copy the resulting file over the fixture instead of running `cmp`. Run the same test. Leave the compact fixture in version control. These calculations validate numerical agreement. Calibration of the approximate marker requires the separate reboost comparison.
