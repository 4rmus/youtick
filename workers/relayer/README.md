# youtick relayer

The new [direct profile](../../docs/architecture/direct-identity.md) has only local evidence.
It disables the broker, account and funding routes and uses a restricted Market gas key.
The release history and full-access configuration below apply to the older profile.

Optional [Google Studio recovery](../../docs/architecture/direct-identity.md#managed-google-option)
reuses the private identity binding and existing Google client. The public
relayer verifies the active device session and creator for both
`/v1/identity/challenge` with `method: "studio-google"` and
`/v1/identity/finish` with `studio_google: true`. The private Worker alone
uses the separate Studio root. The response grants one scoped signature.
Sponsor `/v1/studio/enroll-google` or `/v1/studio/recover` only with both
signatures. Never put recovery roots on the relayer or forward a credential
to Market. Keep the feature off until a separate restore drill succeeds.

Status: `DEPLOYED_ON_V2_TESTNET / NOT_ON_MAINNET`. Deployed only through `.github/workflows/deploy-v2-testnet.yml`; the workflow first ran with `PASS` on 2026-10-11, and upload fee and purchase relays were accepted on 2026-10-13 (PROVIDER, testnet; `docs/v2-testnet-runbook.md`, "E5b acceptance"). These are dated records, not a statement about what is running now. The tests in this directory are LOCAL_TEST only. Device linking (`/v1/devices`) has no testnet acceptance record. Roadmap gate E5c, decision D7.

A Cloudflare Worker with its own NEAR account and key, separate from the Livepeer Bridge. It pays
gas and small amounts for NEAR Auth users so that sign-in and the invite credit need no wallet:

| Endpoint | Input | What it does |
|---|---|---|
| `POST /v1/private-login` | `{ id_token, verifier, fingerprint, invite, device_key_hash? }` | Testnet-only managed card ticket key, plus an optional revocable device session. Does not call NEAR. The browser must never persist the response. |
| `POST /v1/accounts` | `{ id_token, purpose, account_id }` or `{ id_token }` | For interactive setup, verifies a fresh token bound to `upload` or `usdc` and matches the derived account to the expected one. Sends `ACCOUNT_FUNDING_YOCTO` only for a missing account. Only `usdc` and the original invite/legacy request also register with USDC. The response reflects readiness for the requested purpose. |
| `POST /v1/ckd` | `{ gate_account_id, args: { jwt, app_public_key: { pk1, pk2 } }, device_key_hash? }` | Calls `request_key` on a configured `ckd-gate` (rule a only) and returns the `on_ckd` value. The token's `nonce` must equal the gate binding for `pk1`/`pk2`. The gate response is encrypted to the browser’s ephemeral key. With device linking enabled, the optional browser key hash requests an additional off-chain `device_session` on success. |
| `POST /v1/invites/redeem` | `{ id_token, code }` | Pays the code's USDC credit from the relayer account with `ft_transfer` and records the account as an invited creator. A code works once, and an identity can redeem one code. |
| `POST /v1/purchases` | `{ access_token, args: { receiver_id, amount, msg }, nonce, max_block_height }` | A V2 crypto purchase approved on the NEAR Auth screen (E7b). The relayer **rebuilds** the only delegate it sponsors: the user's account calling USDC `ft_transfer_call` to `MARKET_V2_CONTRACT_ID` with a `buy_ticket_v2` message, 300 TGas and 1 yocto. It requires those bytes to equal the token's `fatxn`. It then gets the MPC signature from `fast-auth.sign` and checks it against the user's key before relaying it as a signed delegate. The delegate's nonce makes the purchase run at most once. Returns `{ purchaseId, state, txHash }`: `200` with `state: "submitted"` once the relay landed, `202` while `signing` or `relaying`. The client reads the result from `get_ticket`. |
| `POST /v1/purchases/status` | `{ purchase_id }` | Finishes or reads a purchase by the `purchaseId` returned above, without a token: the signing token outlives neither MPC signing nor the relay, and the user's nonce has moved once the relay landed. Same response shape; `404 purchase_not_found` for an unknown id. |
| `POST /v1/uploads` | `{ access_token, args: { receiver_id, amount, msg }, nonce, max_block_height }` | An upload fee payment approved on the NEAR Auth screen (E5b). Same pattern as purchases: the relayer rebuilds the user's account calling USDC `ft_transfer_call` to `MARKET_V2_CONTRACT_ID` with a plain `create_paid_job` message (protocol `upload_msg`: no sponsor quote, no playback session), 100 TGas and 1 yocto, and requires those bytes to equal the token's `fatxn`. Before signing it checks what the Market would refund or reject: the exact fee, purchases not paused, the Stream descriptor, no beta requiring a quote (`quote_required`), and no job under this id (`job_exists` when this creator's identical job is already authorized, `job_conflict` otherwise). Returns `{ uploadId, state, txHash }` like purchases. The client reads the result from `get_media_job`. |
| `POST /v1/upload-keys` | `{ access_token, args: { job_id, new_public_key, expires_at_ms }, nonce, max_block_height }` | `replace_upload_key` on Market V2 for a job this creator owns, when the per-job upload key was lost (E5b). Gas only: 100 TGas, no deposit. Refused unless the job exists, belongs to the creator and is still authorized (`job_not_found`, `job_conflict`, `job_published`). Same response shape and counters as uploads. |
| `POST /v1/uploads/status` | `{ upload_id }` | Finishes or reads an upload or upload-key relay by its `uploadId`, without a token. `404 upload_not_found` for an unknown id or a purchase id. |
| `POST /v1/devices` | `{ device_session, ticket_id, session_public_key, certificate_sha256, device_epoch, expires_at_ms, signature }` | Links or renews a playback device on a V2 ticket (decision O12). Requires an active session for that browser and the ticket key’s `add_device` signature. The relayer sends Market V2 `add_device` from **its own account** (30 TGas, no deposit), one of two direct device methods. Answers `200 { deviceRequestId, state: "submitted", txHash }` once the transaction succeeded, `409 eviction_not_confirmed` if adding a fourth device would exceed the limit, `200 { state: "listed" }` with no transaction when the device is already linked for more than seven days, and `202 { state: "pending" }` while it settles. Off (`503 devices_disabled`) unless `DAILY_DEVICE_LIMIT` and `TICKET_DAILY_DEVICE_LIMIT` are set. |
| `POST /v1/devices/revoke` | `{ device_session, ticket_id, session_public_key, device_epoch, expires_at_ms, signature }` | Verifies the ticket signature over `revoke_device` and the selected session. Uses the existing device limits, 30 TGas and zero deposit. Already absent devices return `removed` without a transaction. The client must verify final state for every affected ticket. |
| `POST /v1/devices/session` | `{ device_session }` | Returns `200 { active: true }` or `401 device_session_revoked` for an unknown, expired or revoked login. No transaction. |
| `POST /v1/devices/status` | `{ device_request_id }` | Finishes or reads a device action by its `deviceRequestId`; `404 device_request_not_found` for an unknown or expired id. |
| `POST /internal/invites` | `{ amount_usdc_micro }`, admin bearer token | Creates a code. The code is returned once; only its SHA-256 is stored. |
| `GET /internal/invited-accounts/<account>` | admin bearer token | `{ invited }`, for the Bridge upload allowlist (E6). |

`/v1/*` accepts only `ALLOWED_ORIGINS`. Everything is off unless `RELAYER_ENABLED=true`, and
nothing is signed unless `RELAYER_MUTATIONS_ENABLED=true`.

## Safety

- **Managed card mode.** Off by default. See the [custody and recovery drill](../../docs/architecture/managed-card-recovery.md).
  Bind only the dedicated testnet relayer to the private service in
  `wrangler.managed.toml`. Keep `PRIVATE_TICKET_KEY_V1` and optional
  `PRIVATE_TICKET_KEY_V2` on that service alone. Pin the same public
  `PRIVATE_TICKET_FINGERPRINT` on both Workers and the browser. The service
  checks the signed authentication time and derives the per-viewer inputs.
  The relayer consumes the nonce before forwarding the result. It sees the
  viewer's material in transit. The original object pins the first root and
  any subsequent two-root rotation. Maintain separate deployment permissions,
  off-site encrypted backups and wrapping key custody. Never replace a root
  in place. A compromised service can reproduce card keys. Managed mode
  requires mutations enabled, blocks public CKD and new USDC purchases and
  requires a credit nonce for unscoped setup. Keep legacy clients separate.
  A new device link must be authorized within five minutes of authentication.
  Active devices renew without an additional approval while still linked.
- **Rollout.** Deploy the relayer before the web client. Ordinary sign-in and ticket recovery skip
  `/v1/accounts`. Invite sign-in retains the original request before CKD for USDC credit.
  Older clients can still request both operations. The relayer rejects setup with a CKD token
  it already submitted. The browser checks final access key and, for USDC, registration state
  before displaying a funding destination or enabling a new payment that requires them.
- **Key (D7).** The relayer account holds a full-access key, because it sends transfers. Keep its
  balance low and top it up in small steps. It is a different account from the Bridge operator,
  which can move escrow.
- **Limits.**
  - Daily caps, all in configuration: new accounts, CKD requests overall and per identity, and
    invite USDC.
  - The storage deposit is capped (`MAX_STORAGE_DEPOSIT_YOCTO`).
  - Invite amounts come from a fixed list.
- **Identity.** Records use `sha256("youtick-relayer-identity|iss|sub")`, never the raw subject.
  - A verifier for one issuer and client shares a single in-flight JWKS read and import
    within a Worker isolate. This covers cold starts, expiry and key rotation. Only
    imported public keys are shared. Every request verifies its own signature, claims
    and operation binding. The cache lasts ten minutes. An unknown key ID can trigger a
    refresh once the cached set is at least one minute old. A failed read clears the
    pending operation and never grants access with expired keys.
  - The initiating request keeps the key refresh alive with `waitUntil`. The relayer,
    payment reviewer and creator report use `handle_cross_request_promise_resolution`
    so each continuation runs in the right request context. These Workers have separate
    caches. A new isolate or a different issuer/client can require another read.
  - After token verification, a ready account can be looked up by its identity hash.
    The browser checks the returned ID against its independent derivation before requesting
    CKD or redeeming an invite. New and incomplete registrations still verify the provider.
    Purchases and invite credits always require their own full checks.
- **Outbox.** All transactions go through one Durable Object (`RelayerControl`).
  - Reserving the nonce, signing and broadcasting happen under one lock. Before sending,
    the relayer saves signed bytes for recoverable transfers and only transaction metadata for CKD.
  - Afterwards a record changes only on evidence:
    - a final status from `tx`;
    - a resend rejected because the block hash expired;
    - or, per operation, `UNKNOWN_TRANSACTION` after the key's nonce has passed and the 3-minute
      landing window is over.
  - Any other RPC error or timeout is `unknown` and is never read as "did not happen".
  - **Recovery per operation:**
    - After a pending CKD response the client polls the original transaction by repeating
      the same authenticated request. It backs off after each 202. No new CKD transaction
      is signed during polling.
    - Account funding and USDC registration are signed again only if the chain shows the effect is
      missing.
    - An invite `ft_transfer` is never signed a second time. It becomes `STUCK`
      (`tx_needs_review`) until someone checks the chain.
  - A code goes back to `open` only after a final on-chain `Failure` of its own transaction.
- **CKD records.** Concurrent requests for the same nonce share one attempt. A poll can
  collect the encrypted result once. Neither the signed CKD request nor its result is saved
  in new records. Cleanup waits ten minutes before retiring an abandoned request. The replay
  marker retains the transaction hash after delivery, failure or expiry. It does not prove delivery.
- **Rate limit.** `RELAYER_RATE_LIMITER` limits `/v1/*` per IP. The daily caps alone could still
  be used up by throwaway identities.
- **Purchases.**
  - Before any gas is spent, the relayer checks the token's audience (the fast-auth guard), `azp`,
    the exact bytes, the delegate nonce (above the key's, below `block_height × 1e6`, within u64)
    and expiry (at most 1,200 blocks), and the user's USDC balance.
  - It also checks what Market V2 would refund, so failed purchases cannot drain the shared limit
    and gas: purchases are not paused and no public testnet beta has ended, the publication is
    active and its price (at least 5 USDC) equals the amount, the ticket key is unused, both
    signatures expire between one minute and one hour from now, the device signature is by the
    ticket key and the VAT attestation is signed by `get_vat_public_key`. `msg` must be compact
    JSON exactly as `JSON.stringify` writes it, and signatures canonical base64: the Market
    refunds duplicate keys and non-zero trailing bits that a lenient parser would accept.
  - Uploads and upload-key replacements (E5b) use the same relay path with their own daily and
    per-identity caps (`DAILY_UPLOAD_LIMIT`, `IDENTITY_DAILY_UPLOAD_LIMIT`, one counter for both),
    and their own pre-checks against `get_media_job`, the Stream descriptor and the fee
    formula. An upload relay is refunded by the Market once its upload key has expired, so a
    relay first sent that late is failed as `upload_key_expired` instead.
  - Limits: a daily cap and a per-identity cap, charged once per purchase in the same storage
    transaction that records it.
  - A purchase is recorded under the SHA-256 of its delegate bytes. The approval token is kept only
    until fast-auth has signed, then replaced by the verified MPC signature. The alarm finishes a
    purchase the client stopped asking about, fails one still unsigned after 10 minutes and
    deletes finished records after a day. An expired purchase keeps its sign transaction hash and
    is not started again with the same bytes, because an unseen signature may already be on
    chain; a new approval has new bytes and the same nonce, so only one of them can execute. A
    relay is not sent when the message signatures expire within 30 seconds. A guard that rejects
    the token ends the purchase as `approval_rejected` instead of repeating the same answer.
- **Device links.**
  - The browser supplies SHA-256 of the UTF-8 session public key during CKD. The verified
    token's issue time and the original request time bound the start of the login. Polls
    must preserve the binding. The relayer returns a random session once, stores its digest
    with pseudonymous viewer and browser scopes, and expires it after 30 days. These scopes
    let the relayer correlate logins and device requests. Keep session values out of logs,
    URLs and chain calls. Market still verifies the original ticket signature.
  - Pending removals block conflicting links. Once final state shows a newer epoch and
    the selected key absent, reject every earlier login for that viewer and browser.
    A ticket-specific cutoff also rejects older logins for the same key on that ticket.
    Only the initiating login can finish removing its own pre-existing links for up to
    ten minutes. A failed removal leaves the login active. Status reads and outbox
    recovery can finish a removal after the requesting tab closes.
  - Checked before any gas, the way `add_device` checks them: canonical fields, a 43-44 character
    session key (the Bridge plays no other), a signature expiring between one minute and one hour
    from now, a ticket that is `purchased`, `watched`, `watched_in_escrow` or `released`, a
    publication that is not taken down, the ticket key's `add_device` signature for this network
    and Market, the current `device_epoch`, and a storage runway of at least 26,000 bytes (the
    Market asserts 25,000 after every call, renewals included). Errors: `device_invalid`,
    `ticket_not_found`, `ticket_not_playable`, `publication_unavailable`, `device_epoch_stale`,
    `signature_expired`, `storage_unavailable`.
  - A device already linked for more than seven days is answered `listed` without a transaction,
    also when its epoch has moved since. A full ticket requires an explicit removal before a new link.
  - Limits: `TICKET_DAILY_DEVICE_LIMIT` per ticket and day for every link, and `DAILY_DEVICE_LIMIT`
    in total for links of a device not yet listed. Each is charged once per link, in the storage
    transaction that records it (`ticket_limit_reached`, `daily_limit_reached`).
    - Renewals are not charged against the daily total. Otherwise new links on many tickets could
      use it up and let devices expire. A renewed device is answered `listed` for the next 23 days,
      so renewals limit themselves to three per ticket in that time.
    - A `listed` answer is not charged.
    - The device variables are optional on purpose: without them only the device routes are off.
      Links already recorded still settle from the alarm.
  - A link is recorded under `sha256("device|ticket_id|session_public_key|certificate_sha256|device_epoch|expires_at_ms")`,
    without the signature (protocol rule 3), so repeated or concurrent requests send one
    transaction. Recovery is `check`: a transaction the chain does not know is signed again only
    while the ticket does not list the device as authorized since the request, and never after the
    signature has expired. A failed transaction is never sent again. The pre-check then runs once
    more to name the reason, or answers `listed` when another request linked the device; otherwise
    `502 device_add_failed`. The alarm finishes links the client stopped asking about and deletes
    records after a day.
  - Removals use a separate `revoke_device` request ID domain. After a lost broadcast,
    a newer device epoch and an absent target are both required to infer success. No fresh
    transaction is signed and no broadcast is replayed for an uncertain removal. A failed
    confirmation read leaves the original ID pollable. Session checks and attempts to link
    also reconcile a pending removal against its own final ticket. Earlier logins remain
    invalid after confirmation, including logins started while removal was pending.
  - The relayer account must hold no Market role (Bridge, platform, payment operator, admin); the
    device calls are pinned to `add_device` and `revoke_device` on `MARKET_V2_CONTRACT_ID`.
- **Verification.** id_tokens are checked with RS256 against the issuer's JWKS: issuer,
  audience/`azp`, expiry and `sub` limits. ckd-gate verifies the token again on chain.
- **RPC trust.** The browser must read the expected account from an RPC this relayer does not
  control (see `apps/web/lib/near-auth/ckd-sign-in.ts`).

## Not done here

- Deployed only to V2 testnet, through `deploy-v2-testnet.yml`; not run yet.
- The Bridge does not read the invite allowlist yet (E6).
- Old daily counters and replay markers are not cleaned up. The storage they use is small, but it
  grows.
- A `STUCK` invite needs an admin endpoint or runbook to resolve (later gate).
- Real NEAR Auth tokens, a testnet `ckd-gate`, and real USDC and MPC are EXTERNAL_NOT_RUN.
- Device linking and removal still need testnet acceptance against a Market that refuses
  implicit eviction. Check the deployed methods and device limits before enabling the UI.
  The 30 TGas allowance for removal is unmeasured on testnet.

## Checks

```bash
cd workers/relayer
npm ci
npm test -- --run
npm run check
```
