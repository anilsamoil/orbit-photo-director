# Device access (W-20)

#412 (`e78868e0d8bbf6d5223c326d7c52c4a04cc53c12`) adds the Worker routes the SNAP iPhone and iPad app will use: `/d`, `/d/*`, and `/api/device/enroll`, plus the owner routes `/api/owner/devices`, `/api/owner/devices/<id>/revoke`, and `/api/owner/grants`. The code is `worker/src/device-auth.ts` and `worker/src/device-account.ts`. The design note is `docs/ios/DEVICE-ACCESS.md`. Nothing is deployed. The next Worker deploy of any change ships these routes, the `DEVICE_ACCOUNTS` Durable Object, and the `v1-device-accounts` SQLite migration from `worker/wrangler.toml`. W-21 owns that deploy and the Access application for enrollment.

## Sub-features

- `device-gate-order` is the dispatch order in `worker/src/index.ts`. After the method check, `isUngatedDevicePath` sends `/api/device/enroll`, `/d`, and every `/d/` path to `handleDeviceRequest` before preflight handling and before the website Access gate. The website allowlist is not consulted there. `/D/...` is not a device path and stays behind Access.
- `device-closed` is the production realm. `handleDeviceRequest` forces `realm: 'production'`. `GET /api/device/enroll`, `POST /d/enroll`, `POST /d/enroll/apple`, and `POST /d/enroll/apple/session` return 503 `{"error":"enrollment_closed"}`. `POST /d/provider/apple/notifications` returns 503 `{"error":"provider_notifications_closed"}`. Only `handleFixtureDeviceRequest`, which no route in `index.ts` calls, opens enrollment.
- `device-401` is every credentialed device route without a live device token: `/d`, `/d/`, `/d/manifest.json`, `/d/v/*`, `/d/session` (GET and HEAD), `/d/profiles/<name>/targets`, `/d/api/log`, `/d/account/delete`, `/d/challenge`, and `/d/installations/revoke`. A website JWT, the calibration token, or a well-formed unknown bearer gets an empty 401 with `cache-control: private, no-store` and no `Location`. The unknown bearer is looked up under `_device/route/<sha256>` only. A record under the fixture prefix `_fx/` is not read.
- `device-public` is `GET` or `HEAD /d/public/iss-elements.json`. It needs no credential and serves the `SITE` object `public/iss-elements.json` with `cache-control: public, max-age=300` and `vary: origin`. `access-control-allow-origin` echoes only `https://map.astroanil.dev`, `https://map.expedition75.com`, `http://localhost:5173`, or `http://127.0.0.1:5173`. A query string is 404. `POST` is 405. Any other `/d/public/` path is an empty 401.
- `device-owner` is the owner routes. They run after Access and the email allowlist, like any website route, then require the JWT `sub` to be in `ACCESS_OWNER_SUBJECTS` (comma list). No JWT is 401 `{"error":"unauthorized"}`. An off-list email is 403 `{"error":"email_not_allowlisted"}`. An allowlisted non-owner, or any human while `ACCESS_OWNER_SUBJECTS` is unset, is 403 `{"error":"not_owner"}`. The calibration token is 401. An owner `GET /api/owner/devices` with an empty index is 200 `{"devices":[]}`. A cross-origin owner write is 403 `{"error":"cross_origin_write"}`. A same-origin `POST /api/owner/grants` is 403 with the text `sharing not available yet`.
- `device-config` is `worker/wrangler.toml`: `[[durable_objects.bindings]]` `DEVICE_ACCOUNTS` with class `DeviceAccount`, and `[[migrations]]` tag `v1-device-accounts` with `new_sqlite_classes = ["DeviceAccount"]`.

## How to get to it (user POV)

- There is no screen. No iPhone or iPad build calls these routes yet, and the browser app does not either. The user-facing effect today is that nothing opens: the SNAP app on iPhone and iPad cannot enroll until W-21.
- The verify proxy from `up` is not the Worker. It has no `/d` routes. A `GET` of `/d`, `/d/session`, `/d/public/iss-elements.json`, `/api/owner/devices`, or `/api/device/enroll` on the proxy returns 200 `text/html`, the Vite index fallback. A `POST /d/enroll` there returns 404. That 200 is not device access and not a leak.

## Driving it with opd-verify

Preconditions: `worker/node_modules` is installed (`cd worker && bun install --frozen-lockfile`). Nothing here starts wrangler, deploys, reads a secret, or touches R2, KV, or a Durable Object.

- **Production handler probe.** From the repo root:

```bash
cd worker && bunx vitest run --config ../.cursor/skills/verify-opd/scripts/vitest.config.mjs
```

That config runs `scripts/access-gate.test.ts` and `scripts/device-access.test.ts`. The device file imports `worker/src/index.ts` and calls its `fetch` on both `map.astroanil.dev` and `map.expedition75.com` with a stubbed JWKS, an in-memory `SITE` and `CALIB`, and a `DEVICE_ACCOUNTS` stub that throws if it is reached. It is 7 tests: the empty 401 for the 12 credentialed routes under no credential, a website JWT, the calibration token, and a junk 43-character bearer; the five closed enrollment and notification routes under the same four credentials; the fixture route record ignored; the public element set; the owner ladder; the website gate and an open `OPTIONS /d/session` (204, `private, no-store`, no CORS origin) beside it; and the `wrangler.toml` binding and migration. Every unauthenticated case leaves the `DEVICE_ACCOUNTS` stub untouched. Each case prints `<host> <method> <path> <credential> -> <status>`. On `e78868e` it passed 14 of 14 with `access-gate.test.ts`.
- **Mutants.** Each of these edits to `worker/src/device-auth.ts` turns the device file red, then `git checkout worker/src`: `enrollmentOpen` returning `true` fails the closed test; deleting the `not_owner` line in `ownerIdentity` fails the owner ladder; `isUngatedDevicePath` returning `false` fails the 401, closed, and public tests; `public, max-age=300` changed to `private, no-store` fails the public test.
- **Fixture realm.** `cd worker && bunx vitest run test/device-auth.test.ts test/device-sqlite.test.ts` is the product suite for enrollment, sessions, revoke, deletion, and the SQLite account object (46 and 1 tests on `e78868e`). It drives the fixture realm through `handleFixtureDeviceRequest` and some production cases through `worker.fetch`.
- **Browser.** Run `drive map` on desktop, `iphone-17-pro` at 402 by 874, and `ipad-pro-11` at 834 by 1210 with `OPD_VERIFY_FIXED_SURFACE=1`. The website must behave as before. That drive does not reach `/d`.

## Gotchas

- Do not deploy to prove this. A deploy of any Worker change creates the `DeviceAccount` class and its migration on the live account. That is W-21.
- Whether Cloudflare Access covers `/d/*` or `/api/device/enroll` at the edge is not checked here. The Worker does not require it. W-21 decides the enrollment Access application (`DEVICE_ENROLL_AUD`).
- `ACCESS_OWNER_SUBJECTS` is unset in `wrangler.toml`. Until it is set, every owner route is 403 `not_owner` for every human.
- A green `drive` proves nothing here. Neither the proxy nor the Vite fallback imports `device-auth.ts`.
