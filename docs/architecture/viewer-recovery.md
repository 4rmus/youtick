# Google recovery and Market V2

**LOCAL_TEST.** The opt-in sandbox experiment exercises a new card ticket from the
[recovery lab](https://github.com/4rmus/yt-bls-testnet-lab/tree/84c290af8734a32eb650bcc00838832c0d89b356)
against an actual Market V2 WASM in a disposable NEAR sandbox. Neither the app
nor a deployed Worker imports the experiment. It adds no login option or live
trust root. See [the test procedure](../testing.md#offline-google-recovery).
The separate [shared proof service](#shared-proof-service-disabled) runs
with a simulated Market in the mixed load test.

## Two authorities

| | Viewer | Studio |
|---|---|---|
| Principal | A holder of the key on one Market card ticket | A separately verified creator account |
| Recovery authority | A Google-bound proof for a fresh CKD recipient in domain 2, scoped to the recovery gate and path | Separate approval per operation. The lab uses MPC signing in domain 1, a distinct gate, counter, path and purpose |
| Allowed output | A short-lived Market `add_device` for a specific ticket, session key and device epoch | The current Studio still requires NEAR Auth and the existing approval flow for each paid action |
| Excluded | Account funding, purchases, refunds, uploads, withdrawals, arbitrary signing, direct Stream access | A viewer receipt, device key or a matching email cannot authorize Studio |

The Studio lab can approve only its fixed self-transfer. The rehearsal checks
that a Studio challenge and a viewer challenge cannot be interchanged even
with the same issuer, client and synthetic user. It never requests a Studio
transaction. A future Studio gate would need to bind the exact authorized
operation, contract, amount, recipient, network, sequence and expiration.
Do not infer spending authority from the self-transfer demonstration.

## What the rehearsal does

1. A synthetic Google-shaped RS256 login binds a fresh browser recipient pair
   to the lab's fixed `youtick.auth.v3` transcript. The trusted local prover
   handles the signed identity and a random 32-byte salt in memory. The
   separate MPC simulator verifies the public proof through the lab's NEAR
   VM and checks the resulting domain, recipient and path. Only the initiating
   recovery browser opens the encrypted response.
2. Enrollment uses index 3 to test the indexed Market V2 ticket derivation.
   The browser converts the lab's Base58 public key and base64url signatures
   to the existing Market formats. The sandbox payment operator submits a
   fixed synthetic USD 5.00 card ticket. There is no real payment or Cleeng
   request. The first browser context is destroyed.
3. A clean browser gets a different non-extractable device key on the viewer
   origin. The test driver provides the ticket locator. A recovery client on
   a separate origin checks the Market owner and publication, free slot and
   device certificate. A fixture stands in for explicit viewer confirmation.
   The device proves possession over the precise action and separately signs
   the lab consent challenge. A second synthetic Google account is rejected
   at the salt lookup before proving.
4. For the original account a fresh proof recovers the same ticket. The
   independent service checks a receipt against the previously issued
   Market owner and refuses a replay. The client re-reads Market before
   signing and checks the public key, ticket ID, epoch, status and expiry.
   [The adapter](../../apps/web/lib/v2/viewer-recovery.ts) returns only
   canonical `add_device` arguments. The experiment closes the recovery
   page and stops the proof service at this point.
5. The ordinary viewer signs a playback request. The Bridge refuses the
   unlinked device. The test runs the Relayer's device argument checks and
   submits the signed action through a local sandbox account. An unconfirmed
   watch yields no token. The test sends `mark_watched` through the sandbox
   Bridge account, verifies final state, then checks the Bridge's signed
   URL against a synthetic Stream manifest. A second request needs no new
   ZK proof. After `void_card_ticket`, the Bridge refuses new access and
   Market rejects replaying the prior device link.

## Offline cohort

The [optional cohort test](../testing.md#offline-viewer-cohort) gives each
synthetic subject a new salt, browser profiles and ticket. All subjects share
an issuer, a disposable CKD root and one set of public proving parameters.
Two local prover processes load those parameters by digest. The driver runs
the MPC simulation in process and creates a separate lab verifier VM per
identity, preserving its two-use limit. There is one independent recovery
session per viewer. This tests neither isolation between infrastructure
operators nor the capacity of a shared on-chain verifier.

After enrollment, all recovery intents enter a local queue. The driver starts
consent and login only after admission. It rejects another registered account
at lookup and separately tests the browser adapter with a genuine recovered
key against another owner's ticket. It checks the fresh Market state, a
retargeted device signature and a signed playback request for the wrong ticket.
The all-pairs check runs the Bridge decision function on saved watched states.
Only the adjacent wrong-owner playback requests traverse the complete Bridge
handler. Closing a browser models device loss. The original device stays
listed until the test voids the ticket.

The sandbox groups up to ten actions from the same signer into a transaction
and waits for canonical final outcomes. Bridge calls use a serial test backend.
Queue timings include these barriers. They cannot establish production
transaction, payment provider, video delivery or cloud prover capacity.

## Boundaries before activation

- **Compatibility.** Classic CKD uses the existing gate and `v1/<account>`.
  Managed cards use `private:v1`. This fixture uses a different predecessor
  and `yt/auth/v3/<pseudonym>`. Identical ticket formats do not make those
  secrets interchangeable. Keep legacy recovery available. An existing
  ticket needs its original owner proof for any migration. Never match by
  email or silently replace a lost salt.
- **Discovery.** The fixture knows the ticket ID and index. A production
  flow needs private, authenticated discovery or a bounded scan on the
  independent origin. It must not expose the ticket root to the regular
  application.
- **Trust.** The mock issuer, lab binaries, single-owner salt fixture,
  disposable proof setup and simulator are trusted here. The simulator
  owns the full test secret. The test pins the lab source tree and verifier
  WASM, and assumes locally built prover and VM binaries. There is no
  independence from the local machine's administrator. A real rollout
  requires independent client delivery and verifier governance, managed
  salt custody and restore drills, issuer key and layout rotation, and
  review of Google takeover and account loss. Public pseudonyms may link
  operations. Never place a Google token, subject, salt, CKD secret or
  signing key in Market, logs or persistent application storage.
- **Transport.** Browser automation bridges the two origins in the test.
  Production needs authenticated pairing, origin and session checks, a
  trusted confirmation screen and a revocable device session. The local
  submitter exercises Market's ticket signature check, not the Relayer's
  live session, sponsorship or quota system. The Stream endpoint, RPC
  transport and Google issuer are simulated. Already issued Stream tokens
  remain subject to their normal expiry.
- **Capacity.** Proof setup and recovery are separate from routine playback.
  The [mixed rehearsal](../testing.md#mixed-playback-and-recovery) can run
  the shared queue locally. It provides no evidence of hosted capacity.

## Testnet provider checks

Run these checks from the repository root with Node 24 and the locked
Web dependencies. The second command reads the Google OpenID directory
and two FastNEAR testnet endpoints. It never starts login or submits a
transaction. A null result indicates an incomplete read. A successful
process exit means the diagnostic completed, not that a trial can start.

```bash
node --test apps/web/scripts/viewer-recovery/testnet.test.mjs
node apps/web/scripts/viewer-recovery/testnet.mjs
```

The historical gate `yt-salt-261227.testnet` consumed both calls in
[the original experiment](https://github.com/4rmus/yt-bls-testnet-lab/actions/runs/52124163649).
It is ineligible for new sessions. The archive check binds each hash and
argument digest to a final self-call, follows the returned promise through
MPC and validates the encrypted reply format. It cannot establish who
logged in, recover an old ticket or prove playback.

The [testnet profile](../../workers/relayer/src/recovery/profile.ts) is
unconfigured. Setting a mode flag cannot activate a Google client or
adopt keys from a request. The [Google verifier](../../workers/relayer/src/recovery/google.ts)
checks the exact reviewed issuer key and ordered claim layout, including
the recipient nonce. The Google signing directory must still list that
same key. A changed key or layout stops the flow before salt access.

Before activation, verify the separate viewer OAuth client and exact
redirect URI, then match the client, signed layout and public parameters
to a reviewed verifier. Check its code, setup history, restricted authority
and remaining capacity before exposing a viewer pseudonym. The existing
private login, classic CKD and Studio profiles cannot substitute for it.
The new device also needs an authorized Relayer session, a matching Market
ticket, a free slot and a fresh Stream authorization. Verify advancing video
on a clean device separately from the transaction and manifest checks.

## Multi-user viewer salt (disabled)

The [salt service](../../workers/relayer/src/recovery/salt.ts) adapts the
[single-viewer lab vault](https://github.com/4rmus/yt-bls-testnet-lab/blob/84c290af8734a32eb650bcc00838832c0d89b356/cloud/worker.mjs)
for the shared proof path. It has two private operations, `enroll` and
`recover`. The [salt](../../workers/relayer/recovery/salt/wrangler.json)
and [backup](../../workers/relayer/recovery/backup/wrangler.json) Workers
default to off. Neither exposes HTTP enrollment, lookup, reset or export.
Only the local driver supplies the synthetic issuer, caller and storage keys.

1. The independent fixture signs the action, network, gate, ephemeral
   recipient pair and exact ID token with a separate Ed25519 key. The salt
   service checks the caller signature and validates the signed login again
   against the configured fixture modulus, issuer, client, time window and
   original lab nonce. An approval for recovery cannot enroll an account.
2. An HMAC over the versioned scope and verified subject selects an account
   Durable Object. No caller supplies an account ID or salt. The object
   serializes access and records a nonce hash before processing. At most
   64 unexpired hashes can be outstanding per account. Every retry requires
   a fresh recipient and login, including after an uncertain write.
3. First enrollment creates 32 random bytes. The service saves an encrypted
   primary and registration marker together before requesting a write-once
   backup. Each AES-256-GCM envelope binds the account, version and replica
   role, with distinct wrapping keys and random IVs. The backup Worker gets
   only opaque IDs and ciphertext. Subsequent enrollment reuses the original.
4. Both copies must authenticate and agree when present. A missing copy
   is restored from its healthy peer. A corrupt or conflicting copy, an
   unreachable archive, or a missing record during recovery stops the
   request. If both copies disappear the registration marker prevents
   replacement. Complete loss of both stores and the marker requires
   external disaster recovery before accepting new enrollments.
5. The salt service sends the witness privately to the proof service and
   checks the returned pseudonym against the exact original scope, subject
   and salt. Only the pseudonym and proof points return to the caller.
   Existing device consent, verifier, ticket-owner and playback checks
   still apply. Normal playback never contacts the salt service.

These workers run together in local tests. Separate bindings alone cannot
establish independent administration. The salt service and prover both
handle sensitive inputs in memory. A hosted system still needs isolated
operators, a separately protected backup environment, durable custody of
the index and wrapping keys, and a verified restore drill. Preserve the
index key and its pinned fingerprint across restarts. Changing the issuer,
client, gate or derivation scope requires an explicit migration. No live
salt, legacy ticket or Studio account is imported here.

## Shared proof service (disabled)

The [proof Worker](../../workers/relayer/src/recovery/worker.ts) shares the
Relayer toolchain only. It has a [separate configuration](../../workers/relayer/recovery/wrangler.json),
no public HTTP API, no Relayer bindings and no selected image. Only the
local driver enables its synthetic input format. No login, purchase,
legacy recovery or playback endpoint calls it.

1. The independent recovery fixture verifies device consent and login
   before requesting a recovery proof through the salt service. The proof
   Worker accepts one fixed lab layout and cannot choose its issuer,
   salt, verification key or MPC recipient.
2. The coordinator receives a domain-separated nonce hash and a deadline.
   It retains spent hashes in SQLite for the five-minute login freshness
   window. Requests wait in memory in arrival order. Eviction drops waiting
   RPCs. A lost response requires a fresh login and nonce. There is no
   automatic resubmission or fallback to a different authority.
3. Each burst uses one slot per 20 outstanding requests, rounded up, with
   a high-water mark until drain. Demand is capped at 1,000 jobs and 50
   named slots. A free slot takes the oldest pending job. Expiry or a
   mismatched completion cannot release another job's slot.
4. The requesting Worker sends the witness directly to its assigned
   producer. A lane starts its Container on demand with 2 vCPUs, 1 GiB RAM,
   outbound networking disabled and a 60-second inactivity timeout. Only
   readiness probes may repeat. The queue and its storage never receive
   the signed claims, salt or proof. The requesting Worker and producer do
   see the witness and are inside the local trust boundary.
5. The Container returns proof bytes and the public pseudonym. The existing
   fixture checks the expected pseudonym, verifies the proof in its VM and
   checks the exact CKD domain, path and recipient before simulated MPC.
   A proof result grants no device, spending or playback authority.

The [private port](../../workers/relayer/recovery/server.mjs) expects Node 24,
the pinned `./out/prover serve` executable and `out/parameters.bin` with a
reviewed public `PROOF_PARAMETERS_SHA256` supplied by the image. Before a
hosted trial, validate a compatible Linux image under the actual memory and
startup limits, pin it as `images.proof`, and review witness confidentiality,
parameter rotation and the independent service binding. The earlier cloud
benchmark used a different producer. Do not route real identities to this
fixture or reuse its temporary setup for a live verifier.
