# Device access

W-20 design note for the Worker gate. Reviewed against [ARCHITECTURE.md](ARCHITECTURE.md#sign-in-and-device-access) before the route code. This note is the implementer's review. An independent review still has to sign off before W-21 deploys anything.

The website Access allowlist, the same-origin write check, and the machine profile routes stay as they are. This change does not deploy, does not create Cloudflare resources, and does not write live KV, D1, or R2 data.

## Threat model

The Worker already treats a Cloudflare Access JWT plus the website allowlist as a human, and `x-calib-token` as the generator machine. A device is neither. Google will not sign in inside the app web view, an Access cookie expires, and a copied cookie must not become a long-lived installation credential.

What we are defending against:

- A request with no credential, a website cookie, or a machine token calling a device route.
- A device token copied to another installation that does not hold the enrolled key.
- Replay of an enrollment code, an Apple session, an assertion challenge, or a provider notification.
- A token used after owner revocation, sign-out, or account deletion.
- Enrollment of a subject Apple has reported as deleted.
- One account reading or writing another profile's artifacts.
- Enrollment bypassing the website allowlist check on website routes, or the website allowlist being applied to device enrollment.
- Secret values in logs, URLs other than the one-time enroll redirect, or error bodies.

The native app is a public client. Anything it stores can be extracted from a stolen unlocked device. Theft of both the token and the installation private key is a stolen-device problem. Owner revocation and sign-out are the response. The Worker cannot tell those two copies apart while both hold the key.

## How a device gets access

Two sign-in choices. Neither one uses the website email allowlist.

Google runs in the system browser, against a separate Access application and audience (`DEVICE_ENROLL_AUD`). `GET /api/device/enroll?challenge=<sha256 of verifier>` verifies that audience and stores a one-time code bound to the verified issuer, subject, and challenge. The response is a redirect to `snap-enroll://done?code=...` with `Referrer-Policy: no-referrer`. The code is valid for five minutes, works once, and is stored only as a hash.

The app then `POST /d/enroll` with the code, the verifier, and an installation proof. The code is bound, in that same record, to the verified subject, the generation, and the account id at the moment it was issued. A code from a retired generation does not open the next one. The verifier's SHA-256 must match the stored challenge. The proof is a P-256 public key and a signature over that challenge, and the app id must match `SNAP_APP_ID`. The Worker compares the hashes with a fixed-length constant-time compare.

Sign in with Apple starts at `POST /d/enroll/apple/session`, which returns a session id and a nonce and stores only the nonce. `POST /d/enroll/apple` verifies the incoming identity token (Apple issuer, fixture audience, signature, expiry, nonce), consumes that unexpired session once, and only then calls Apple's token endpoint. The request includes an ES256 `client_secret` signed with the key the owner configures outside the repository. If that key is missing, the Worker does not call Apple. The returned identity token must carry the same subject and the same nonce. The nonce claim is the raw nonce when the client sends it raw. A credential is staged and becomes live only when its installation is marked committed. An uncommitted installation is removed on the next enrollment for that account, and it cannot authenticate. Enrollment stays closed on the production handler.

Native-first Google and Apple accounts are created with no operator approval. The profile name is `u-` plus a hash of issuer, subject, and generation. The account starts with that profile only. After a SNAP deletion, the next enrollment uses the next generation and therefore a new profile name. A website Access JWT is not a device token. A device token is not a website session.

## How a device proves access

The enroll response is `{ token, revoke_proof, profile, device_id }`. The Worker stores SHA-256 of the token and of the revoke proof, plus the public key. It does not store the token.

Protected `/d/*` routes require the bearer token and a fresh assertion. `POST /d/challenge` takes the token and returns only a challenge id. It returns no account data. The assertion signs the challenge id, token hash, method, path and query, body hash, counter, and purpose. The purpose is `access` or `delete`, and it has to match the route. The counter is inside the signature, so changing it invalidates the proof. The challenge lasts 60 seconds, works once, and is issued for one purpose. A copied token without the enrolled key fails. An assertion replay, a reused challenge, or a changed path fails.

`GET /d/session` for a live installation matches the `/api/browser/session` shape: `{ ok, profile, profiles }`. `profiles` contains that account's own profile.

These paths do not take a device token. Each has its own proof, and each is still fail-closed:

- `GET /api/device/enroll` uses the enrollment Access audience.
- `POST /d/enroll` and `POST /d/enroll/apple` use enrollment proofs.
- `POST /d/enroll/apple/session` is rate limited and returns only a nonce.
- `GET /d/public/iss-elements.json` is the exact public element-set read. A query string is rejected. No build number and no credential.
- `POST /d/installations/revoke` accepts the revoke proof, or the live token plus an assertion. The proof cannot read `/d/session`.
- `POST /d/account/delete/challenge` returns a single-use delete challenge and shares the hourly challenge limit. `POST /d/account/delete` checks the primary key before any receipt already on file. It requires a fresh `delete` assertion, the primary key, a receipt, and an attempt id. The attempt id is stored and compared as a fixed-length digest. The receipt hash is claimed once. A different attempt does not fence the account. The account gate commits the fence, invalidates access, and binds the job in one transition. The response is `202` only after that transition. A refused retirement is `401`. The job then reports `retired`. Account-data cleanup and provider revocation stay open, so it does not report completion. `POST /d/account/delete/resume` continues that same account and generation from the receipt. `GET /d/account/delete/status` returns acceptance only after that fence. A claim that has not been fenced is not accepted. The spare verifier is not accepted as the primary key.

Website routes keep `calibration-auth.ts`. The allowlist is not consulted on `/d/*` or `/api/device/enroll`. Owner list and revoke require a verified owner subject in `ACCESS_OWNER_SUBJECTS` after the allowlist check, plus the same-origin write rule. The grants route uses that same owner check and answers that sharing is not available yet. An allowlisted person who is not an owner is refused. With the variable unset, every owner route is refused.

## Lifetimes

| Credential | Lifetime | Storage |
| --- | --- | --- |
| Google enrollment code | 5 minutes, one use | SHA-256 only |
| Apple session nonce | 5 minutes, one use | SHA-256 of the lookup id; nonce retained until consume, then dropped |
| Assertion challenge | 60 seconds, one use | bound to the token hash |
| Device token | until revocation, sign-out, or deletion | SHA-256 only |
| Revoke proof | until the installation record is removed by deletion | SHA-256 only |
| Deletion key | until the generation is retired | SHA-256 verifier only, client-supplied |
| Provider validation | not claimed here | daily Apple refresh checks are not implemented |

A crash after the code is consumed and before the account write leaves no credential. That is the fail-closed direction. A crash after the account write and before the response leaves an installation the client did not see. It counts toward the installation quota. The owner can revoke it. R2 conditional put is the single-use lock. It is per object, not a multi-object transaction.

## Revocation

Ordinary owner revoke and sign-out mark that installation revoked. The next use of its token is `401` with an empty body on every route, including `/d/session`. The revoke proof remains able to repeat that revoke and remains unable to read data.

Account deletion checks the primary key, marks the generation deleted inside the account object, and revokes its installations in that same transaction. There is no separate deleted-token marker. `/d/session` for that installation is the only route that answers, with `410` and `{ "code": "account_deleted" }`. Every other route stays an empty `401`. The subject row is cleared only when its account id and generation are the retired binding, and a provider-deletion fence already on that row stays set. If that write is interrupted, the next enrollment finishes it from the retired account and can then open the next generation. This does not purge published R2 objects. That purge is part of deployment.

A fixture-mode Apple notification is a signed envelope whose `events` claim is the JSON event, including `type`, `sub`, and `event_time`. A flat event claim is rejected. `consent-revoked` applies only to installations issued at or before `event_time`, so a newer installation stays authorized. A bearer alone then gets an empty `401`. `/d/session` returns `{ "code": "provider_revoked" }` only after a fresh assertion. Other routes stay an empty `401`. Account data is kept. A later verified enrollment gets a new installation. An `account-deleted` notification fences that Apple subject. Further enrollment is rejected. Cancellation of that fence is not implemented, because Apple's notifications do not prove cancellation. The production handler does not accept notifications.

## Rate limits and quotas

Limits fail closed. A storage error is `503`, not a bypass. Counters can overshoot by concurrent requests. That is accepted for this cap.

- Google code issuance: 20 per UTC day per subject.
- Apple session issuance: 5 per hour per client address hash.
- Assertion challenges: 30 per hour per installation.
- Installations: 8 per account.
- Personal targets on the device route: 200.
- Log admission count: 500. `POST /d/api/log` increments the counter for an admitted batch and then returns `log_settlement_closed` without storing the body. The monthly log writer is not this route.
- Personal target writes go to the account that owns the profile. The installation check and the target revision are one transition. A stale revision is rejected and does not roll back a newer write.
- Device bodies are read with a streaming cap of 64 KiB. A larger body is rejected without buffering the rest.

## Fail closed

Every `/d` path is handled by the device router. An unknown path or an unknown token is an empty `401`. The router does not fall through to the public bucket.

Fixture enrollment is a test-only entry. It uses the `_fx/` prefix and fixture audiences that are not the website audience. The production handler forces its own realm, returns `enrollment_closed` for enrollment and notifications, and rejects a record whose realm is fixture even if the bytes were copied onto the production prefix. A production read does not look at fixture keys.

This change is one account. A device reads its own profile from its own Durable Object. A foreign artifact path and an unlisted path both return an empty `404`. The grants route and a target route for another profile return `403` with the body `sharing not available yet` and `private, no-store`. There is no grant record and no grant removal. Cross-account sharing is W-20(c).

In the single-account implementation, authorization takes effect at admission on the device routes. The Durable Object checks the account epoch, the revision, and retirement when it admits the request. A response admitted before a revoke may send its headers, and every later chunk pull rechecks and cancels. This admission rule covers manifest, artifact, and personal API reads on the device route. Before enabling shared profiles, [W-20(c)](DECISIONS.md#w-20c-protocol-for-shared-profiles) requires a fresh check at the public handoff for headers and each body chunk. The object's private response is returned unchanged. A denial is `private, no-store` and carries no object metadata.

Retirement, ordinary revoke, and provider withdrawal are each one transaction in that object. There is no begin, commit, abort, or pending flag. A provider deletion notice is recorded only after the deletion and the subject fence commit, so a notice that arrives during a withdrawal stays retryable. Enrollment issues an installation only after the R2 profile route for that subject and generation is present, and it resumes that route instead of creating another account. Issuance does not count or return an installation for a retired account.

A path is classified before any manifest or existence lookup. A directory under `/profiles/<name>/` is that profile. A flat file is private when its stem is `passes`, `top5`, `top_24h`, or `status` and it has a `_<profile>` suffix. `top_24h.json` is common. `top_24h_<profile>.json` is that profile. Allowed artifacts come from the caller's own projection plus the common entries. An unlisted path and a foreign path return the same empty `404` and do not open a candidate object.

The object reads an artifact from the same R2 object that supplies its metadata, in 64 KiB chunks, and does not read the body for `HEAD`. No device client sends `Range`, so a `Range` header is ignored and the response is `200` with the full body. The R2 body is canceled when the response has no body, including both `304` results, and when a later chunk is revoked. `ETag` is that object's `httpEtag`. `If-None-Match` is a list of quoted tags, weak or strong, and a comma inside quotes stays inside that tag. `*` matches only when it is the whole field. An empty `If-None-Match` stays present and does not match. `Last-Modified` is sent on a `200`. `If-Modified-Since` accepts IMF-fixdate, asctime, and RFC 850. An RFC 850 year that would fall more than 50 years ahead rolls back a century. An impossible calendar date does not match. Comparison is at one-second resolution. A target replacement requires exactly one strong quoted `If-Match` equal to the current revision. A missing condition is `428`. A present but empty `If-Match`, a star, a list, or a weak tag is `412`. Private `OPTIONS` is handled by the device router before the public CORS handler. The public element response sets `Vary: Origin` and is the only device response that adds the allowlisted CORS header.

The website same-origin rule still applies to website writes. Device routes do not use it, because the native client has no website origin. They also do not accept a cookie or an Access JWT as a device session.

App Attest's certificate chain, receipt, and environment are not checked. The fixture proof is only a P-256 signature. WebAuthn recovery credentials are not accepted. The Sign in with Apple private key is not in the repository. The Worker reads it only from the owner-held configuration, and it does not call Apple when that configuration is missing. Browser migration, calendar handoff, place search, the smoke app, and deployment are not in this change. W-21 needs the owner's explicit approval and is not part of this work.

## Review

The gate matches the access rules above. The production handler cannot open fixture enrollment. Secrets are hashed before storage, compared at fixed length, and omitted from error logs. Routes that are not implemented as real writers stay closed. Enrollment and WebAuthn recovery stay closed.

Part (b) is in the Worker and covered by behavior tests:

- Delete challenge, receipt, fence, and job. One receipt claim, one fence, and the same job on retry. The job reports `retired`; cleanup and provider revocation stay open.
- The assertion signature includes the counter and the purpose.
- A Google code is bound to the subject generation and the account id in the record that issues it.
- Apple token requests send an owner-configured `client_secret`, or they do not leave the Worker. A credential is live only after commit.
- Apple notifications use the signed `events` envelope and `event_time` ordering. A seconds-scale event covers that whole second plus clock skew, and an enrollment already covered by withdrawal is rejected before it takes a slot.
- An uncommitted installation is reconciled on the next enrollment, including when that attempt is rejected as already covered by withdrawal, and it cannot authenticate.

Still open before W-21: App Attest chain and receipt checks, a verified WebAuthn recovery credential, the guarded monthly log writer, and an independent review of this note with the deployment approval.
