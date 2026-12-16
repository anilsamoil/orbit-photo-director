# SNAP build compatibility

Each directory holds two descriptions of the same build. Keep the build ID, superseded flag, enrollment state and reported build number identical in both files. Neither test runner selects builds by usage or enrollment.

- `artifacts.json` describes required fields on the public and protected plan outputs. An object lists required keys, a one-element array describes all rows and a longer array describes a fixed tuple. Additional object fields are allowed. The test runs the publisher with local synthetic inputs.
- `worker.json` describes the public ISS response and the result of asking for protected data before enrollment. It also preserves synthetic session and log response examples for the installed-client recovery test. Those examples are independent of the active Worker routes.

`snap-synthetic-1` represents a superseded, unenrolled installation that has never reported its build. It establishes no distribution history.

For each W-70 candidate, record its actual reader requirements in a new directory. Keep the first distributed App Store build and every later distributed App Store build throughout release 1, including superseded builds with no report. Keep ground fixtures until verified replacement or expiry. W-72 still needs to prove session recovery and acknowledgment handling on the installed client.
