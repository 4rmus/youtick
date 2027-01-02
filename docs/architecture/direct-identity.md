# Direct sign-in, Studio and wallet payments

**LOCAL_TEST, testnet only, disabled by default.** This is the proposed fresh
application profile. It does not activate a deployment, change a provider, grant
an allowance or migrate existing accounts. Keep the legacy client, records and
contracts intact. The profiles do not share an identity namespace.

## What users need

| Action | Confirmed authority |
| --- | --- |
| Sign in or recover card tickets | Direct Google Identity Services or a discoverable passkey |
| Add a passkey to an existing account | A fresh Google login on this device, explicit enrollment and a user-verified passkey signature |
| Watch on an additional device | Recent login, explicit request, ticket signature, current device epoch and final Market record |
| Watch your own published work | Current Studio signature and matching final Market publication |
| Start Studio | Sign in explicitly and enroll the original browser's independent Studio public key |
| Set up Studio recovery | Original browser approval after the first paid activation, plus either fresh Google verification with managed custody or a verified PRF-capable passkey |
| Move Studio to a new browser | Same YouTick account, the enrolled method, explicit consent and a new non-extractable browser key |
| First upload | Card fee, verified order, Studio approval, per-job upload key |
| Request card earnings | Current Studio signature and an externally verified bank beneficiary |
| Review a card payout | Designated reviewer with fresh Google verification and a pinned passkey for each action |
| Turn on USDC sales | Active eligible Studio key and an irreversible payout wallet binding. Bind before moving Studio with Google |
| Subsequent USDC upload fee | Studio approval plus the previously bound wallet's token transfer |
| USDC ticket and refund | A separate wallet-derived ticket key, with payment signed in the NEAR wallet |
| Withdraw USDC | The payout wallet's own Market call. Check the completed transfer before clearing a pending withdrawal |

There is no CKD, MPC, NEAR Auth, 1Click, proof generation or account funding
in this profile. The old browser routes for V1 remain retired. Legacy NEAR
Auth flows and the [proof lab](viewer-recovery.md) remain separate.
Never use a ticket recovery credential to approve a payout.

## Identity and recovery

1. The browser and the private Worker agree on network, Market, exact origin,
   Google client, RP ID and the public root fingerprint. The browser sends a
   digest of its non-extractable playback public key. The relayer forwards only
   allowed request fields to its private service binding. A fresh challenge and
   an independent verifier expire in three minutes and are consumed once.
2. The [Google sign-in button](https://developers.google.com/identity/gsi/web/reference/js-reference)
   uses explicit popup selection with auto-selection disabled. The identity
   object [verifies the ID token](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
   with Google's fixed HTTPS issuer and JWKS endpoint. It checks RS256, key ID,
   audience, authorized party, expiry, issuance and nonce. A fresh token proves
   response to this challenge. It cannot prove that Google asked the user to
   enter a password again. Only public keys are cached. The registry stores a
   digest of issuer and subject mapped to a random 32-byte YouTick account ID.
   Never match by email or log a response, subject, signature or credential.
3. A new passkey account uses a separate random ID. Linking from My tickets
   consumes a short-lived Google enrollment token bound to the browser, account
   and still active relayer session. A registration with no attestation requires
   a second signed assertion before installation. [SimpleWebAuthn](https://simplewebauthn.dev/docs/packages/server)
   validates ES256 with user verification, exact RP and origin. Cross-origin
   ceremonies are refused. One unique discoverable passkey is supported per
   account. Keep canonical public credentials, hashed credential IDs and counters.
   A passkey-only user needs that credential on the new device. A lost,
   unsynced passkey cannot be replaced through a matching email.
4. The managed Worker derives the scoped input from
   `SHA256hex("youtick.direct.v1|" + accountId)`. The existing
   [card root custody and rotation procedure](managed-card-recovery.md#custody-and-recovery-drill)
   applies to the root generations. The outer relayer can see per-user
   responses. The private Worker can reproduce card ticket keys. Neither path
   receives wallet seeds or the Studio private key. Link completion replaces
   the previous device session. Sign-out drops memory and asks the relayer to
   delete the session. Device removal and playback remain governed by Market
   and the Bridge, including the three-device limit and 180-second token cap.

**Recovery dependency.** Preserve the original SQLite-backed DirectIdentity
namespace, object name, account mappings, credential records and counters.
A restored root alone cannot reconstruct the random account IDs. Preserve
RelayerControl ownership, key pins, transaction records and revocations
separately. Before opening a service, establish protected point-in-time
recovery of both objects and a restore drill with known cards and revoked
sessions. Freeze writes before a restore, check the same issuer, RP, market,
keys and public IDs, reconcile pending operations and never revive old
challenges or sessions. A local runtime restart only tests persistence.
A lost browser Studio key is never regenerated. A prior enrollment allows
the artist to replace it using the procedure below.

## From checkout to playback

Card checkout sets Cleeng's `paymentSuccessRedirectUrl` to the public
screening URL with the fragment `#ticket-player`. The page normalizes
the address before opening the widget so the return stays in the same
document and keeps the in-memory login. The fragment can dismiss the
form while the order is checked. It grants no access. A full reload
or a new browser still requires sign-in.

Wait for the original order and its matching final Market ticket. A
temporary read failure only delays confirmation. Never resubmit a payment
on return. The confirmed ticket opens the player for its listed device
on the same page. The viewer must press Play before the first playback
request. The player uses the same refund and device checks as My tickets.

## Watching your own work

In Studio, the artist can start playback after publication and from the
dashboard. Discover shows the same option on the screening page. A viewer
sign-in can reuse an existing Studio key for this account in this browser
without registering a key or starting recovery. Signing in elsewhere does
not transfer Studio authority.

For each `POST /v3/studio-playback-tokens` request,
the Bridge checks the current signer and publication in the same final
Market block. After checking Stream readiness and signed delivery, the
Bridge repeats the checks and requires a Direct job and an unfrozen Bridge.
Only the matching creator and generation of an active or sales-suspended
work qualify. A takedown or signer replacement blocks new tokens. A token
already issued can remain valid for up to 180 seconds.

The artist path creates no order, ticket or watch event and leaves any
existing ticket untouched. Ticket playback still requires the registered
device and a confirmed first watch.

## Studio key recovery

**Opt-in, direct testnet only.** After activating a paid upload, choose
one permanent recovery method from the original Studio. Confirm the choice
and keep that browser and its site data until Market confirms enrollment.
The relayer requires a device session less than five minutes old for each
change. Neither method can be added retroactively after losing the only
Studio key. Linking another sign-in method does not change the enrollment.

### Managed Google option

1. Sign in with Google. Select Google in Studio and tick the consent box.
   On a new browser, sign in to the same account and explicitly authorize
   publishing there. Both actions require a separate, fresh Google response.
   They work without the old phone, a passkey or a recovery code.
2. The relayer resolves the active session and both directions of the
   creator mapping. The identity object binds one nonce and verifier to that
   session, account, device, creator, deployment, root fingerprints and
   exact operation. It consumes the challenge once and checks the verified
   Google subject against the existing mapping. This approval cannot add
   a login method, create a session or return ticket material.
3. The private Worker derives a dedicated per-creator recovery signer.
   It signs only the requested enrollment or replacement. The browser
   verifies the signature, creator, account, keys and current state before
   co-signing. Market checks both signatures and the operation scope.
   The method, public keys and signatures are public. Google identifiers,
   tokens, email addresses and the opaque YouTick account stay off chain.
4. **Trust boundary.** YouTick can regenerate the managed recovery signer
   and could authorize a browser it controls. Compromise of the Google
   account or this service can therefore take over publishing and reports.
   The recovery key cannot sign wallet transactions. Market preserves an
   existing payout wallet and permanently blocks a first binding after
   the first managed move. An unbound artist can still use card uploads
   and sales. The managed path cannot recover an independent passkey setup.

### Passkey option

Google users choosing this option first add a passkey to their existing
account. Use a passkey available on the replacement device that supports the
[WebAuthn PRF extension](https://www.w3.org/TR/webauthn-3/#prf-extension).
Successful setup on one authenticator alone does not demonstrate that a
second device can produce the same output.

1. The browser requests a one-use, user-verified `studio` assertion from
   the existing identity registry. The response contains the verified
   account and scope only. It does not create another session, return
   card material or issue a passkey-link capability. The browser explicitly
   serializes allowlisted WebAuthn fields without extension output.
2. In the browser, the PRF input binds the origin, testnet, Market, opaque
   account and original creator. HKDF-SHA-256 separates the recovery signer
   from login and ticket keys. Raw PRF output and derived seeds stay local
   and are cleared after use. Only the two public keys, the scope and
   signatures are needed on chain. The Studio key and recovery key both
   approve enrollment. The recovery key is fixed for this prototype.

### Moving either enrollment

1. After browser data loss, sign in to the same account and explicitly
   confirm the move. A browser without the active key has viewer access
   only. A new non-extractable Ed25519 key is staged under the next
   epoch before signing. The new key and enrolled recovery key must both
   approve the same replacement. The relayer checks viewer ownership,
   session age, activation, allowed methods, expiry, quotas and Market state.
   The contract validates the signatures and current epoch independently.
2. The public relayer response does not grant access. The browser checks
   the exact final signer, recovery key and epoch and registers the same
   creator on that browser. A lost response can be reconciled on reload.
   While an approval may still land, use the status check. Never submit
   another payment to recover a signing key.
3. Market rejects old Studio approvals, including outstanding wallet
   binding and upload fee signatures. New reports and screening edits
   check current authority and recheck before completion. The old browser
   checks on resume and every 30 seconds while visible. Published works,
   viewer tickets, creator ID, escrow and payout binding are unchanged.
   Only a passkey replacement retains the original ability to approve a
   first binding with a separate signed wallet transaction. A recovery
   credential alone cannot sign withdrawals or change a bound wallet.

An unfinished direct upload needs a fresh per-job key and signed intent
over the same job and file fingerprint. A ready Stream asset alone cannot
trigger publication. The Bridge and Market tie finalization to the exact
upload key and expiry. Old uncertain outbox entries remain separate.
With a matching local draft and source, resume the paid job without
charging again. A complete site wipe also removes local draft and order
markers. Studio recovery does not reconstruct the source file or search
for pending provider payments. Reconcile missing orders against the
original payment ledger and Market before considering any further charge.

The testnet limit is 32 rotations per paid creator to bound permanent
key history. Retired keys cannot be reused. Missing enrollment, unavailable
credentials or a changed account or Market must stop recovery. A PRF
enrollment additionally requires its original origin and compatible passkey.
Matching email, the card root and a payout wallet cannot bypass it. Mainnet
requires physical device and platform sync tests, registry restore, a
review of the permanent authority model and an independently verified
migration and rollback plan.

### Managed Studio backup and recovery drill

Use an independent random 32-byte Studio root and a separate offline
wrapping key. Keep both apart from card keys, gas sponsorship, payment
operators and each other. Pin the lowercase SHA-256 fingerprint of the
decoded root in an independently trusted deployment record. Use the
offline `workers/relayer/scripts/managed-backup.mjs` helper with
`purpose: 'google-studio'`, network `testnet`, the exact Market, issuer
`https://accounts.google.com`, original Google web client ID and fingerprint.
The authenticated envelope has a separate domain from card backups.

Keep redundant encrypted copies and independently protected access to the
wrapping key. Use `rewrapRoot` for custody rotation and keep the old copy
until a separate restore drill succeeds. Freeze changes before restoration.
Restore the same identity and ownership records, discard stale sessions
and challenges, restore the pinned root and compare a known test creator's
derived public key and epoch with final Market before reopening. Reconcile
outstanding changes without automatically replaying them. Never print
secrets or pass them as command-line arguments. Clear decoded buffers.

Replacing a lost root with another value strands existing enrollments.
If compromise is suspected, suspend sponsorship and approvals and use
the reviewed Market pause process. A leaked signing root can be used
outside the service. Rewrapping cannot revoke it. Root replacement for
enrolled creators requires a separately reviewed migration before mainnet.

## Artist approval and settlement

The browser generates an independent non-extractable Ed25519 key in IndexedDB
for each YouTick account, Market, network and origin. Studio registers a
one-to-one creator binding by signing the current session digest. A conflicting
browser key cannot overwrite it. Keep the Bridge's creator admission and
Stream profile preflight before any fee. A verified card payment reserves a
job with no upload key. The artist signs its initial key, and the relayer
sponsors only the approved activation. Check final Market state before the
first Stream request. Replacements require another approval. Resolve an
uncertain request against the original order and job without paying again.

Video bytes go directly to Cloudflare Stream. Stream Bridge still verifies
the asset and signed intent, then finalizes publication. A separate Studio
signature covers each screening edit and report. The Bridge consumes a report
nonce once. Avoid attributing wallet-wide withdrawals to individual works.
Payment D1 remains authoritative for card orders, reversals and fiat balances.
On-chain sales show recorded transactions, not independent proof of bank
settlement.

The initial job is card-paid. An activated creator may bind a single payout
account with both a Studio signature and the wallet's own direct call. The
address is public and permanent. An unbound publication can still sell card
tickets. Market returns the full transfer for a USDC ticket without a bound
payee. Ticket attribution stays with the original creator. Only the creator
share of a released direct ticket is credited to the immutable wallet after
the existing escrow window. Refund, chargeback, callback restoration, first
watch and legacy payout rules are unchanged. The order of signed fields is in
the [Market protocol](https://github.com/4rmus/youtick/blob/main/protocol/youtick-market-v2/README.md).

## Manual card payouts

The artist dashboard shows the settled amount and latest request per
currency. A replacement Studio key may request payment to the same verified
beneficiary. It cannot select or change the recipient. A request covers
the full payable amount at submission. Pending, disputed and unpriced
shares are excluded. Only one request or approval may remain open for
each creator and currency. A request or approval never reduces the balance.

The payment Worker checks the current Studio key at final Market state.
The signature covers the Market, payment service, browser origin, creator,
key, issue time, nonce, action and all request fields. No blockchain write,
wallet, new contract or new identity service is involved. An artist may
check status after losing a response without sending a second request.

The payment Worker separately verifies a fresh Google response and a
user-verified passkey for every administrative read or decision. A ticket
session or a Studio recovery approval cannot act as reviewer. The reviewer
compares the full creator and beneficiary reference with independently
verified bank records. Transfer manually at the bank and record an opaque
receipt after checking the result. Bank details stay out of the application.
Only the matching receipt reduces the available balance.

The local direct testnet build uses `NEXT_PUBLIC_V2_CARD_PAYOUTS=true` with
the existing payment origin and `CARD_PAYOUTS_ENABLED=true` on the payment
Worker. Both default off. See the
[reviewer pins and banking controls](https://github.com/4rmus/youtick/blob/main/workers/payment-service/README.md#creator-balances-testnet-only).
Legacy deployment automation keeps both payout routes closed.

## Wallet boundary

Wallet support is optional. [NEAR Connect](https://docs.near.org/web3-apps/tutorials/wallet-login)
is loaded on demand with no remote manifest or downloaded executors. This
prototype requires a single compatible injected testnet wallet, the same
Ed25519 full-access key and deterministic NEP-413 signing. The message includes
origin, Market, network, account and public key. Its signature is secret
ticket recovery material used locally, never a reusable server login.
Only sign that message on the intended site. Key rotation, another origin or
a wallet that changes its signing key can make earlier USDC tickets unavailable.
The payment itself requires a separate wallet transaction. The card key cannot
supply the wallet's ticket or refund key. Do not enable this profile for
production until wallet compatibility and recovery across key changes are resolved.

## Local configuration boundaries

- Web requires `NEXT_PUBLIC_V2_DIRECT_LOGIN=true`, `NEXT_PUBLIC_NEAR_NETWORK=testnet`,
  a Google web client in `NEXT_PUBLIC_GOOGLE_CLIENT_ID`, the public
  `NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT`, device linking enabled and the
  existing HTTPS relayer, payment and Stream endpoints. Use the same testnet
  Market for both public Market IDs. Omit NEAR Auth, CKD and legacy private
  login flags. Keep the card rail on Sandbox only. Set
  `NEXT_PUBLIC_V2_CRYPTO_RAIL=on` only to opt into wallet support. Existing
  per-language exclusions still apply to sales. Keep multi-asset payments off.
- Relayer and bound recovery Worker use `DIRECT_LOGIN_ENABLED=true`,
  `GOOGLE_CLIENT_ID`, matching origin, Market and fingerprint. The recovery
  Worker alone has `PASSKEY_RP_ID` matching the app hostname, `DIRECT_IDENTITY`
  and the card roots. It has no public route, RPC, finance key or logging.
  The relayer uses `PRIVATE_TICKET_RECOVERY`, its own control object,
  explicit device and upload quotas, origin and IP limits. Its dedicated
  [function-call key](https://docs.near.org/protocol/accounts-contracts/access-keys)
  must have a positive finite allowance and exactly `activate_card_upload`,
  `add_device` and `revoke_device` on this Market with recovery off.
  For recovery use `NEXT_PUBLIC_V2_STUDIO_RECOVERY=true` on Web and
  `STUDIO_RECOVERY_ENABLED=true` on the relayer. Add precisely
  `enroll_studio_recovery` and `recover_studio` to those three methods.
  Managed Google additionally requires `NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY=true`
  on Web, `GOOGLE_STUDIO_RECOVERY_ENABLED=true` on both Workers and
  `enroll_google_studio` as the sixth allowed function. Only the private
  Worker receives `GOOGLE_STUDIO_RECOVERY_KEY_V1` (64 lowercase hex digits)
  and `GOOGLE_STUDIO_RECOVERY_FINGERPRINT`. Reuse the same Google web client.
  All switches default off. Never supply a FullAccess signer.
  The switches control UI and sponsorship. A direct testnet Market
  independently checks two signatures for every recovery.
- Before enabling this profile, reconcile or drain older direct upload
  intents. Deploy compatible Market, Bridge, relayer and Web revisions
  together via reviewed releases only. Confirm the new Market views and
  finalization field before releasing Web. Even with Google paused, an
  enrolled Studio requires `is_google_studio_recovery`. Once enrolled, keep
  epoch-aware reads, the Google policy marker and signature checks in every
  build. Never roll back to a version that would accept a retired key or
  allow a managed replacement to choose a payee. Preserve the registry,
  signer mappings, outbox entries and historical payment records. If
  recovery needs to stop, freeze affected operations and use a compatible
  fix-forward. Disabling the flags can prevent access from rotated browsers.
- Stream Bridge uses `DIRECT_LOGIN_ENABLED=true` for Studio reports, an
  explicit artist allowlist, the original operator boundary and fresh
  Market bindings. Do not enable legacy administrator login on the direct client.
- A **fresh** testnet Market must be kept closed during setup. The current
  constructor does not pause purchases. Keep all application and operator
  paths disabled and verify an explicit administrative pause in final
  state before selecting direct Studio. `enable_direct_studio` is an
  admin-only, one-way selection while purchases are paused, outside public
  beta. It closes legacy creation of new jobs. Never point legacy fee senders
  at this deployment. Existing jobs keep their original authority. Preserve
  historical records and reconcile pending orders before any transition.
- Existing protected release workflows target the previous sign-in profile.
  No live provisioning is included. A reviewed deployment plan, authenticated
  backup drill, fresh testnet artifacts and approvals are required before an
  external trial. Mainnet remains unavailable. See [local checks](../testing.md#direct-sign-in-and-studio).

## Isolated testnet preparation

The [protected direct-01 setup](../direct-testnet-setup.md) has its own Market, gas sponsor, Bridge
operator, payment operator and tax account. The five names are children
of the existing testnet parent. None of the commands below reserves a name,
creates an account, deploys code or sends funds. The target is fixed in
`protocol/youtick-market-v2/direct-testnet.json`. Keep the existing shared
Market, browser origin, Workers and every previous bootstrap policy intact.

From the repository root on Node 24.19 or a compatible Node 24 release:

```bash
mkdir -p tmp
node scripts/prepare-direct-testnet.mjs --local tmp/direct-01
node scripts/prepare-direct-testnet.mjs --check-accounts
node scripts/prepare-direct-testnet.mjs --check-funding
```

The first command with `--local` produces a planning file and two fresh
SQLite images in a new directory. It fails on an existing target. Keep
any partial output for inspection and choose an unused path for a new run.
Both images are disposable rehearsals. Do not import them into hosted D1.
The public name check accepts only an explicit unknown-account response
for the expected role at one final testnet block. Availability expires as
soon as another transaction can land. Repeat the check before provisioning
and reconcile any occupied name or uncertain result before proceeding.

### Funding and phone acceptance

`--check-funding` also compares the parent account's liquid balance after
storage to the full setup ceiling at the same final block. It reports a
category only. Missing data, a changed storage price or a protocol change
blocks this check. All amounts below are test NEAR.

| Allocation | Maximum |
| --- | ---: |
| New Market | 11.00 |
| Relayer | 0.80 |
| Bridge operator | 0.60 |
| Payment operator | 0.50 |
| Tax account | 0.05 |
| Setup transaction fees | 1.05 |
| **Total** | **14.00** |

The budget is a planning limit. Before signing, recompute storage using
the exact attested WASM, state, keys, operational reserve and minimum
runway. Quote the actual actions and check the remaining debit before
each submission. Stop on an unknown receipt or excess fees. Do not
create a CKD gate or register USDC for this trial.

The isolated Web build uses `directWebEnvironment` and `directWebWorker`
from `scripts/direct-testnet-web.mjs`. Use a clean build directory and
only the reviewed Google Web client ID, public ticket root fingerprint
and Stream customer code. Do not merge previous environment variables.
The Web origin is `https://direct-01-testnet.youtick.net`. Register this
exact JavaScript origin in the Google Web client and use its hostname as
the passkey RP ID. Match the client and fingerprint in the two identity
Workers. Keep Studio key recovery, USDC and payouts disabled. The relayer
must have only the three base methods. The local sandbox uses six because
it also tests Studio recovery. The local sandbox must stay on loopback.

Use separate event destinations for the two services.

- Cleeng Sandbox delivers `transactionCreated` and `paymentRefunded` to
  `https://pay-direct-01-testnet.youtick.net/webhooks/card`.
- Stream uses a dedicated [event subscription and queue](../direct-testnet-setup.md#stream-delivery-and-failures)
  on the existing media account. Preserve the original account-wide signed
  webhook. The new Bridge rejects the classic webhook in this mode.

Keep the first Studio browser intact. Register the artist before opening
uploads and allow only that creator on the Bridge. Use a separate Google
account as viewer. Test the phone in a supported browser over HTTPS.
Confirm one upload, one sandbox ticket, playback progress, a second
device link and revocation. Check expiry separately from sign-out.

### Remaining release work

1. Require a successful protected main build, verified runtime provenance
   and the reviewed direct-01 setup workflow. The plan
   is intentionally incomplete as deployment input. It contains no secrets,
   database IDs, signing keys, authorizations or gas quotes.
   Review the exact owners, guardian, operational reserve, storage, allowances
   and total test NEAR budget before any signing. Keep owner keys and manual
   refund authority out of every Worker.
2. Bind new, distinct payment and catalog databases to the new Worker names.
   Compare **IDs** against both existing environments and verify emptiness
   before any migration. The Bridge reads only the new catalog. Set the
   ingestion boundary from the confirmed new Market initialization block.
   Use new Durable Object namespaces, independent recovery roots and backups,
   new signing material, reviewer pins and separate rate limits. Do not copy
   historical identities, orders, outboxes, sessions or ledger snapshots.
3. For card earnings only, share a fresh read credential between the new
   payment Worker (`CARD_EARNINGS_TOKEN`) and new Bridge
   (`DIRECT_CARD_EARNINGS_TOKEN`). Leave the legacy Bridge token unset
   on the new instance. Never reuse the previous token. Bind the verified
   payment origin before enabling the reader. A direct report with an
   unknown Market or missing credential omits the card summary.
4. Keep the original Google origin and passkeys functional. Verify the
   proposed site origin, RP ID and client registration separately. Confirm
   independent routing for Stream events and Cleeng Sandbox deliveries
   without replacing a shared webhook or accepting legacy orders. Stop if
   provider isolation has not been established.
5. Keep sales paused and Workers disabled until the approved owners check
   the new Market's empty publication and escrow state, role separation,
   signer permissions and recovery backups. Direct Studio selection is
   one-way. Confirm it on the new Market before any acceptance-mode opening.
   Rehearse closure without deleting either environment. Follow the
   [acceptance checklist](../testing.md#public-checks-before-a-direct-testnet-trial).
