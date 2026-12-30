# Google recovery and Market V2

> Deferred research. The historical portal integration described below has been
> disconnected from checkout and My Tickets. The independent fixtures and source
> remain available. Use [managed card recovery](managed-card-recovery.md) for the
> first release. Building the separate Viewer Gate artifact is opt-in.

**LOCAL_TEST.** The opt-in sandbox experiment exercises a new card ticket from the
[recovery lab](https://github.com/4rmus/yt-bls-testnet-lab/tree/84c290af8734a32eb650bcc00838832c0d89b356)
against an actual Market V2 WASM in a disposable NEAR sandbox. Neither the app
nor a deployed Worker imports the experiment. It adds no login option or live
trust root. See [the test procedure](../testing.md#offline-google-recovery).
The separate [shared proof service](#shared-proof-service-disabled) runs
with a simulated Market in the mixed load test.

## New card tickets (disabled by default)

The [reviewed browser profile](https://github.com/4rmus/youtick/blob/main/apps/web/lib/v2/viewer-site.ts) and
[Worker profile](https://github.com/4rmus/youtick/blob/main/workers/relayer/src/recovery/profile.ts) both default
to absent. These are build-time decisions. Changing the URL, a login, an
environment flag or a key returned by RPC cannot enroll a new issuer.
The existing card, private-login and classic CKD paths remain in place.
There is no migration, change to Market V2 storage, or email-based matching.

In the experimental integration, BuyTicket rechecked existing ownership and
opened a separate, reviewed HTTPS origin for new card orders.
The [portal](https://github.com/4rmus/youtick/blob/main/apps/web/lib/v2/viewer-portal.ts) checks the popup source
and both origins and uses a one-session MessageChannel. The
[client](https://github.com/4rmus/youtick/blob/main/apps/web/lib/v2/viewer-client.ts) requests a fresh encrypted
domain-2 key bound to its ephemeral recipient and verifies the pairing
against the pinned MPC root. It scans the new key space privately using
final Market reads and the existing 20-index gap. It exposes a public
ticket locator and a scoped authorization for the approved device, price,
publication and exact order. No root or unrestricted signer goes to the app.
A held order stops checkout. Resolve it with the payment service and final
Market records before attempting another purchase. Neither a failed
login nor a missing salt switches the order to another key space.

The experimental My Tickets integration kept the previous key scans. A separate
Google action discovered the new cards. One approval can link the selected device to a
specific ticket within five minutes of the fresh login. Revocation, a
different epoch, expiry or abort invalidate the link. The app checks the
signature and forwards the canonical add_device with the authenticated
device session. Only confirmed Market state enables playback. Discovery
does not mark a watch. Cached public IDs last only for the current login.
This path does not grant a general device-removal or spending capability.

The independent origin hosts the static viewer and Google callback,
with the access Worker serving only POST /v1/viewer/exchange. Keep the
callback free of third-party scripts, history, referrers, query logs and
service workers. The caller authorizes a single enroll or recover command.
The private Salt Worker verifies the signed login, checks both registry
reads, obtains the correct salt and requests a queued proof. The separate
MPC Worker receives public data only. It checks the ephemeral pair, serializes
nonce reservation and broadcast per signing key, and follows final receipts
outside the signing lane. A lost response is never permission to resubmit.
A browser checks the encrypted response independently before using a key.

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
   [The adapter](https://github.com/4rmus/youtick/blob/main/apps/web/lib/v2/viewer-recovery.ts) returns only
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

### Viewer gate candidate

See the [protected installation runbook](../viewer-gate-testnet.md) for the
separate disabled policy, owner signature and read-only reconciliation.

The [viewer verifier](https://github.com/4rmus/youtick/blob/main/contracts/viewer-gate/verifier.rs) fixes both
the account and the login challenge to `yt-viewer-v3.testnet`. It uses
a BLS verifier with two additional public inputs for the issuer fingerprint. Only a self-call may
initialize the verifier once or request domain-2 CKD for the proved
`yt/auth/v3/` path. Each request returns the MPC promise directly.
No legacy gate, Studio signer, payment operator or Market account is changed.

The 1,024-entry replay table occupies a fixed 40,960 bytes. A verified
nonce stays consumed until the earlier of token expiry and five minutes
after issue. A full table rejects work until capacity returns. Downstream
MPC failure does not restore a nonce. Reconcile the original transaction
and require a new login and recipient before another attempt.

Build and exercise the candidate with Rust 1.97.1, the wasm32-unknown-unknown
target and Node 24. The second command needs the [pinned recovery lab](../testing.md#offline-google-recovery)
and its locked VM dependencies in the local Cargo cache. It adapts the
meter account in a disposable copy and leaves the original lab unchanged.

```bash
bash contracts/viewer-gate/check.sh /tmp/new-viewer-gate-output
YOUTICK_RECOVERY_LAB=/absolute/path/to/yt-bls-testnet-lab bash contracts/viewer-gate/verify-local.sh
```

The VM test checks four real proofs from two synthetic accounts, expiry,
wrong predecessors, changed recipients, changed pseudonyms, duplicate setup,
two signed Google rotations, retirement and replay. It uses a real queued
prover behind a local port and a simulated MPC reply in the Web client.
The same card is recovered after changing the issuer key. It inspects the outgoing MPC call without sending it. Its
temporary verifier key must never initialize a hosted account.

The separate CI artifact is a build candidate. Before any creation, check
the exact reviewed main SHA, successful push CI and attestation. Inspect
both final account reads. Only an explicit `UNKNOWN_ACCOUNT` for that
account and block establishes absence. An occupied name, incomplete
response or ambiguous previous setup requires reconciliation.

The fee diagnostic reserves 64,000 storage bytes, 350 Tgas for setup and
two calls including overhead, and two yoctoNEAR. It uses integer units,
protocol 89 and a one-test-NEAR reserve ceiling. The bootstrap accepts
a pre-funded balance up to 10 test NEAR. Its recovery key allowance has
a separate one-test-NEAR cap. Recheck actual funding, fees and storage
before submitting. This estimate neither authorizes a release nor
accounts for ticket issuance, device linking or playback transactions.

### Automatic Google signing-key updates

The ZK setup stays fixed for one audited client, RS256 header layout,
ordered claim layout and circuit. The [prover overlay](https://github.com/4rmus/youtick/blob/main/contracts/viewer-gate/prover.patch)
takes a 2048-bit Google modulus and 40-character lowercase key ID per
proof. It binds the JWT header and RSA check to the same key via two
public 128-bit halves of SHA-256 over the ASCII kid and the 256-byte
big-endian modulus. The exponent is 65537. Append these 32 bytes after
the two public recipient strings and before the proof points in recover.
The issuer key never enters the ticket KDF. A new claim layout, client,
circuit or MPC root requires a separate compatibility review.

1. Initialize the fresh gate once by self-call with the verified 2,025-byte
   Groth16 verifier followed by three distinct raw Ed25519 public keys in
   approved operator order. These keys and the circuit verifier are fixed.
   Keep RELAYER, payment signing, publisher and voter permissions separate.
2. Three independently administered [observers](https://github.com/4rmus/youtick/blob/main/workers/relayer/src/recovery/observer.ts)
   each obtain the complete [Google signing directory](https://www.googleapis.com/oauth2/v3/certs)
   from the fixed URL. Each signs the domain in registry.rs and the whole
   canonical snapshot. Use different operators, hosting accounts and key
   custody. Three hostnames alone do not establish independence.
3. The [publisher](https://github.com/4rmus/youtick/blob/main/workers/relayer/src/recovery/publisher.ts) checks
   every minute. It skips an already finalized period and requires two
   matching signatures. A snapshot contains an eight-byte little-endian
   five-minute period, one count byte and eight 32-byte slots. Sort one to
   eight fingerprints strictly and zero unused slots. Append two ascending
   zero-based signer indices, each followed by its 64-byte signature.
   The public rotate_verifier method checks both votes independently.
   The dedicated publisher account can call only that method. Its request
   cannot change the trusted verifier, signer list or nonce history.
4. The gate accepts one update per period. The complete set replaces the
   previous one. Overlap exists only while Google publishes both keys.
   A snapshot from the preceding period covers a delayed update. An older
   snapshot stops new proofs. A separate live Google lookup also rejects
   removed keys before salt access. An outage may therefore stop recovery.
   Authorized playback continues under the normal Market and Bridge rules.

**Hosted activation remains disabled.** Review code and key pins, setup
history, the production-quality proving ceremony, observer independence,
recovery signer replacement and allowance renewal before locking the
account. A lost recovery key or depleted allowance can still halt service.
The pre-salt check reads two endpoints run by the same RPC provider.
These reads cannot prove historical exclusivity. The gate holds 1,024 live
nonces. Simultaneous enrollment and recovery share this limit.
Enforce admission limits and measure receipt throughput before rollout.

Before activation, verify the separate viewer OAuth client and exact
redirect URI, then match the client, signed layout and public parameters
to a reviewed verifier. Check its code, setup history, restricted authority
and remaining capacity before exposing a viewer pseudonym. The existing
private login, classic CKD and Studio profiles cannot substitute for it.
The new device also needs an authorized Relayer session, a matching Market
ticket, a free slot and a fresh Stream authorization. Verify advancing video
on a clean device separately from the transaction and manifest checks.

## Multi-user viewer salt (disabled)

The [salt service](https://github.com/4rmus/youtick/blob/main/workers/relayer/src/recovery/salt.ts) adapts the
[single-viewer lab vault](https://github.com/4rmus/yt-bls-testnet-lab/blob/84c290af8734a32eb650bcc00838832c0d89b356/cloud/worker.mjs)
for the shared proof path. It has two private operations, `enroll` and
`recover`. The [salt](https://github.com/4rmus/youtick/blob/main/workers/relayer/recovery/salt/wrangler.json)
and [backup](https://github.com/4rmus/youtick/blob/main/workers/relayer/recovery/backup/wrangler.json) Workers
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

The [proof Worker](https://github.com/4rmus/youtick/blob/main/workers/relayer/src/recovery/worker.ts) shares the
Relayer toolchain only. It has a [separate configuration](https://github.com/4rmus/youtick/blob/main/workers/relayer/recovery/wrangler.json),
no public HTTP API, no Relayer bindings and no selected image. The local
driver enables synthetic inputs. The new private route requires a complete
reviewed profile. Legacy recovery and playback never call this queue.

1. The independent recovery fixture verifies device consent and login
   before requesting a recovery proof through the salt service. The proof
   Worker checks the configured claim layout. The circuit verifies the
   supplied issuer key and the gate checks its approved fingerprint.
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

The [private port](https://github.com/4rmus/youtick/blob/main/workers/relayer/recovery/server.mjs) expects Node 24,
the pinned `./out/prover serve` executable and `out/parameters.bin` with a
reviewed public `PROOF_PARAMETERS_SHA256` and `PROOF_VERIFIER_SHA256` supplied by the image. Before a
hosted trial, validate a compatible Linux image under the actual memory and
startup limits, pin it as `images.proof`, and review witness confidentiality,
parameter rotation and the independent service binding. The earlier cloud
benchmark used a different producer. Do not route real identities to this
fixture or reuse its temporary setup for a live verifier.
