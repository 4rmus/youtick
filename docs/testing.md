# Testing

## Web

```bash
cd apps/web
npm ci
export NEXT_PUBLIC_NEAR_NETWORK=testnet NEXT_PUBLIC_MARKET_CONTRACT_ID=market.testnet
npm test -- --run
# Optional full-HD run with fresh synthetic media (requires FFmpeg).
node scripts/player-browser-check.mjs --full-hd
npm run lint
npm run build
```

The regular Web command above includes the browser journeys and player in
`__tests__/integration`. It requires a local H.264-capable browser (Brave on
macOS, Playwright Chromium if installed, or Chrome). To run only these checks,
use `npm test -- --run __tests__/integration`. The Web CI job uses the same suite.

These are LOCAL_TEST checks. They render the real React screens, intercept
requests locally, and simulate identity approvals, balances and order outcomes.
They do not contact a provider, sign a live transaction or need credentials.
The player uses a checked-in 30-second test pattern so CI needs no encoder.
To regenerate the clip from `apps/web` with FFmpeg, run

```bash
cd __tests__/fixtures/player
ffmpeg -f lavfi -i 'testsrc=size=160x90:rate=5' -t 30 -an -c:v libx264 -crf 35 \
  -pix_fmt yuv420p -g 10 -f hls -hls_segment_type fmp4 -hls_time 30 \
  -hls_playlist_type vod -hls_segment_filename 'part%d.mp4' video.m3u8
```

Catalogue freshness/read-budget regressions are in `catalog-refresh.test.ts`
and `near-read-budget.test.ts`. Discover (when the derived model is enabled)
refreshes every 15 seconds per loaded page while visible: 15 seconds for one
page, 45 for three. Every refresh still follows the complete cursor chain;
deeper browsing trades freshness for fewer scheduled requests. Returning to one
page restores the 15-second interval. Manual refetch and initial loading are separate.
Contract view calls
use one abortable same-origin query with a 6,500ms deadline, covering response
body delivery as well as headers. The proxy retains its existing 6,000ms budget.
The proxy also fails over on temporary JSON-RPC errors returned with HTTP 200.
The deadline applies per read. Sign-in and ticket scans may repeat a failed
read once. A rate-limited scan waits for the 60-second read window, resumes
at the same recovery window and never continues a purchase from an earlier click.
The browser journeys test both payment methods with a simulated clock.
Transaction submissions are unchanged.

The application requires V2 for creator and viewer operations. Tests cover the retired
routes, Stream-only job recovery, quote and ticket checks, and rejection of former providers.
Use a fresh test market when you need an empty catalog. The build never erases chain data.

### Local playback and report limits

Run the following from the repository root with the locked dependencies installed.
These tests simulate the provider and chain, including the operator outbox and a
per-second RPC throttle. They require no external sign-in or purchase.

```bash
npm --prefix workers/stream-bridge test -- --run src/mark-watched.test.ts src/cloudflare-stream-playback.test.ts src/playback-v3.test.ts src/creator-report.test.ts
NEXT_PUBLIC_NEAR_NETWORK=testnet NEXT_PUBLIC_MARKET_CONTRACT_ID=market.testnet npm --prefix apps/web test -- --run __tests__/integration/journeys.test.ts
```

In the browser journeys, an idle player checks at four seconds and then every
twelve seconds. An active player checks every four seconds. Check the user-visible
cancellation separately from denial of a fresh playback request. Verify the actual
video advances, since a watch record alone cannot demonstrate delivery.

### Studio recovery after site data loss

Use the [direct recovery profile](architecture/direct-identity.md#studio-key-recovery)
only with local fixtures. The virtual authenticator tests require Chromium
with CTAP 2.1 PRF support. From the repository root:

```bash
npm --prefix apps/web test -- --run __tests__/integration/direct-studio.test.ts __tests__/integration/studio-passkey.test.ts __tests__/integration/google-studio.test.ts __tests__/unit/direct-studio.test.ts __tests__/unit/studio-recovery.test.ts __tests__/unit/studio-passkey.test.ts
npm --prefix workers/relayer test -- --run src/direct-runtime.test.mjs src/google-studio.test.mjs src/relayer.test.ts
node --test workers/relayer/scripts/managed-backup.test.mjs
npm --prefix workers/stream-bridge test -- --run src/creator-report.test.ts src/cloudflare-stream-lifecycle.test.ts src/finalize.test.ts
(cd contracts/market-v2 && cargo +1.97.1 test --locked --offline --test market_v2 studio_recovery)
node --test scripts/market-event-catalog.test.mjs scripts/market-v2-read-model.test.mjs
```

The browser fixture uses a real disposable virtual passkey, IndexedDB,
signature verification and a simulated relayer and final Market. Clear
the site, leave the authenticator available, approve recovery and discard
the submission response. Check that the same creator opens with a new
key even after another reload. Fail on a second submission or a posted
PRF result. The separate Worker tests exercise one-use WebAuthn and
authorization failures. Repeat with physical synced passkeys before
drawing any conclusion about cross-device support.

The Google fixtures use no WebAuthn. In Turkish and English, confirm a
new browser with a fresh simulated Google response after clearing site
data. Reject a mismatched account or target key. Drop the submission
response and verify one move, the same creator and no new payout binding.
In workerd use both SQLite objects, a local issuer and intercepted RPC.
Exercise two same-account sessions, concurrent finishes, a different
subject sharing an email, a retired publisher and a replayed move.
Decode sponsored calls and verify both signatures and the exact fields.
Restore a synthetic Studio backup and compare the enrolled public key
after changing the wrapping key. These checks do not establish real Google
popup behavior, physical mobile or installed PWA support, recovery from
a provider outage, production capacity or mainnet readiness.

### Direct sign-in and Studio

The [direct profile](architecture/direct-identity.md) is local-only and
defaults to off. Run from the repository root with Node 24 and the locked
dependencies. Use synthetic data. The browser tests intercept provider and
RPC calls. The Worker suite exercises signed synthetic Google and WebAuthn
responses, SQLite object restart, passkey linking and revoked sessions.

```bash
npm --prefix apps/web test -- --run --maxWorkers=3
npm --prefix workers/relayer test -- --run
npm --prefix workers/stream-bridge test -- --run
npm --prefix workers/payment-service test -- --run --no-file-parallelism
node --test scripts/market-event-catalog.test.mjs scripts/market-v2-read-model.test.mjs
(cd contracts/market-v2 && cargo +1.97.1 test --locked --offline --lib --test market_v2)
(cd workers/stream-bridge && V2_LOAD_DIRECT_LOGIN=true V2_LOAD_USERS=10000 ./node_modules/.bin/vitest run --config load/managed.config.mjs)
```

Require success and three `complete` records with `identity: direct-google`
in the same run. Setup pre-enrolls synthetic paid accounts. The common
start includes challenge creation, synthetic Google token generation,
JWKS verification, registry reads, session issuance and the playback
steps described in [managed playback](#managed-login-and-playback).
One local run with the limited signing-key fixture, p95 seconds from start:

| Recovering | Login | Ready to HLS | Recovered to HLS | Rejected before link | Links |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1% | 13.75 | 20.54 | 20.87 | 100 | 100 |
| 5% | 14.74 | 21.88 | 22.44 | 500 | 500 |
| 10% | 16.02 | 22.75 | 24.02 | 1,000 | 1,000 |

Each burst returned 10,000 active sessions and 10,000 checked synthetic
playlists. One JWKS read per burst. No refresh on replay.

A repeat after the managed Studio changes also completed all three
bursts. This measures viewer recovery only. It does not simulate moving
10,000 artist accounts. The fixture performs no Studio approval.

| Recovering | Login p95 (s) | Ready to HLS p95 (s) | Recovered to HLS p95 (s) | Rejected before link | Links |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1% | 13.81 | 20.22 | 20.52 | 100 | 100 |
| 5% | 14.79 | 21.52 | 22.03 | 500 | 500 |
| 10% | 16.14 | 22.94 | 24.30 | 1,000 | 1,000 |

The 10% trial
uses all 1,000 device slots in the configured daily fixture. This benchmark
uses the real identity class with in-memory Node SQLite and simulated DO
transport, alarms, gas and chain finality. It excludes live OAuth, WebAuthn
load, production quotas, Stream media transfer, wallet approvals and fees.
It cannot determine production capacity or bills. Login time includes the
synthetic issuer signing on the same host as the app. The broker and proof
benchmarks have different work inside their measurement intervals.

### Public checks before a direct testnet trial

For the [protected setup](direct-testnet-setup.md) run these local checks
from the repository root with locked Bridge dependencies installed.

```bash
node --test scripts/direct-testnet-{bundle,inventory,release,remote,resources,workers}.test.mjs workers/stream-bridge/scripts/direct-setup.test.mjs
npm --prefix workers/stream-bridge test -- --run src/direct-stream-events.test.ts
```

These tests simulate provider and chain responses. They never sign a testnet
transaction, create a hosted resource or send a real notification.

For [isolated preparation](architecture/direct-identity.md#isolated-testnet-preparation),
run `node --test scripts/prepare-direct-testnet.test.mjs scripts/direct-testnet-databases.test.mjs scripts/direct-testnet-web.test.mjs scripts/check-direct-testnet.test.mjs`.
These tests use temporary local files and simulated network responses.

Run `node scripts/check-direct-testnet.mjs` for the **shared** target.
Only after separate provisioning, use `node scripts/check-direct-testnet.mjs --isolated`
for the **direct-01** target. Neither mode falls back to the other. Each uses
the fixed V2 testnet targets, public final-state RPC queries, health reads and
browser preflights. Run `node --test scripts/check-direct-testnet.test.mjs`
for offline fixtures. No sign-in, transaction, private API, remote database
access or service configuration is required.

Before creation use `node scripts/prepare-direct-testnet.mjs --check-funding`
to check all five names and the parent ceiling. After creation the isolated
check verifies public operator bindings and candidate function-call keys,
the phone page's popup and content policies, and browser preflights for
login, device changes, checkout, uploads and playback. A successful OPTIONS
response does not verify a Google registration, active Cleeng adapter,
delivery of a signed webhook or video playback.

The public check exits nonzero on a blocker or an unavailable dependency.
A missing Market method requires compatible code. A false enablement flag
means the method exists and direct Studio is disabled. The relayer scope
check identifies a candidate limited key on chain. It cannot determine which
key a Worker uses. A CORS result cannot establish support for an application
request. Older relayers can answer OPTIONS for unknown routes. Verify the
negative CKD control and the deployed revisions as well.

An empty blocker list only clears this public check. Record the approved
commit, attested Market code hash, active Worker versions and exact testnet
target separately. Preserve earlier deployments, identities, payments and
open orders. Never activate the one-way switch on a shared legacy Market
as part of a test. The legacy release jobs cannot provision the direct profile.

For a separately authorized direct testnet trial, use an isolated Market,
matching Worker bindings, a test origin and sandbox payments. Record pass,
failure or untested for each step without personal data or credentials.

1. Sign in with Google and activate a card-paid test upload. Verify a single
   order and job, final publication, Stream readiness and the stable creator.
   Only when Studio recovery is separately enabled, enroll it from that
   browser and check the enrolled policy in final state.
2. Open a second disposable browser profile. Leave the original intact.
   Confirm a different account cannot access the first artist’s Studio.
   For a recovery-enabled trial only, move Studio with fresh
   Google consent and check that the retired key is refused. Upload another
   test file as the same artist. Never repeat a charge on an uncertain reply.
3. Buy a sandbox ticket as a separate viewer. Check ownership and the first
   watch, then verify video advancement. On a new browser, verify denial before
   device approval, restore the ticket and remove the old device. Check session
   termination, denial of fresh tokens and expiry of previously issued tokens.
   Exercise an eligible refund or cancellation on a separate test order.
4. Confirm earnings against actual sandbox settlement evidence. If none exists,
   leave the share pending. Keep synthetic statement and receipt tests local.
   Verify a request, dual-factor review and cancellation of an unsent instruction
   only under explicit approval. Never send real money or fabricate a receipt.
5. Confirm wallet rights did not change. Treat wallet signatures, physical
   mobile browsers and installed PWAs as distinct acceptance checks.

### Local run against the V2 testnet

The following procedure uses the earlier NEAR Auth deployment only.

The V2 pages (`/tickets`, `/invite`, `/studio`) need the V2 Workers and Market V2 compiled in,
and the shared NEAR Auth testnet client only allows `http://localhost:3000`.
Build with OpenNext and serve the Worker locally; `--local` keeps the rate limiters in
Miniflare. Rebuild after changing any `NEXT_PUBLIC_*` value. Account ids are the V2 testnet
bootstrap of 2026-12-15 (`docs/v2-testnet-runbook.md`); the relayer, payment service and
Bridge must be deployed in `acceptance` mode.

```bash
cd apps/web
export NEXT_PUBLIC_NEAR_NETWORK=testnet \
  NEXT_PUBLIC_MARKET_CONTRACT_ID=v2-market-261215.youtick-dev-v3.testnet \
  NEXT_PUBLIC_MARKET_V2_CONTRACT_ID=v2-market-261215.youtick-dev-v3.testnet \
  NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID=v2-ckd-gate-261215.youtick-dev-v3.testnet \
  NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2=true \
  NEXT_PUBLIC_NEAR_AUTH_CLIENT_ID=np8paqIpMWmNbzT4xAvOOapZBjsOpptl \
  NEXT_PUBLIC_RELAYER_URL=https://relayer-v2-testnet.youtick.net \
  NEXT_PUBLIC_PAYMENT_SERVICE_URL=https://pay-v2-testnet.youtick.net \
  NEXT_PUBLIC_MEDIA_BRIDGE_URL=https://youtick-stream-bridge-v2-testnet.kocoinci.workers.dev \
  NEXT_PUBLIC_V2_CARD_RAIL=sandbox \
  NEXT_PUBLIC_V2_MEDIA_PROFILE=stream \
  NEXT_PUBLIC_STREAM_CUSTOMER_CODE=7v4my51gigdqb5jn \
  NEXT_PUBLIC_APP_URL=http://localhost:3000 \
  NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL=false \
  NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE=off \
  NEXT_PUBLIC_USDC_CONTRACT_ID=3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af \
  NEXT_PUBLIC_V2_CRYPTO_RAIL_DISABLED_LANGUAGES=xx
npx opennextjs-cloudflare build
npx wrangler dev --env preview --local --ip 127.0.0.1 --port 3000
```

What each value does:
- `NEXT_PUBLIC_MARKET_CONTRACT_ID` must equal Market V2. The upload client signs its Bridge
  envelopes with it, and the V2 Bridge is bound to Market V2; `/studio` refuses to run when the
  two differ. `NEXT_PUBLIC_MEDIA_BRIDGE_URL` is the V2 origin. A Stream build
  enables the upload path without any wallet or V1 activation flag.
- `NEXT_PUBLIC_V2_CRYPTO_RAIL_DISABLED_LANGUAGES=xx` lifts the product rule that hides the
  crypto checkout from a Turkish browser (the default list is `tr`, roadmap E7); without it a
  Turkish-language browser sees "Ticket sales are not available here yet" on `/tickets/buy`.
  Leave it out to test the rule itself.
- `NEXT_PUBLIC_V2_MEDIA_PROFILE=stream` with `NEXT_PUBLIC_STREAM_CUSTOMER_CODE=7v4my51gigdqb5jn`
  (M3) makes `/studio` pay new jobs under the Stream descriptor hash and accept only the Stream
  tus origin; it needs a Bridge whose `/__health` reports `streamConfigured: true`, otherwise the
  upload stops before the fee. Leaving the profile unset disables new V2 upload payments.
  The V2 ticket player accepts only Stream responses on the configured customer host.
- For an isolated private login rehearsal, use the dedicated relayer described in
  `workers/relayer/README.md`. Set `NEXT_PUBLIC_V2_PRIVATE_LOGIN=true`,
  `NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT` to the public SHA-256 fingerprint and
  `NEXT_PUBLIC_V2_CRYPTO_RAIL=off`. Keep the existing Google/passkey provider.
  Use only sandbox card checkout. No CKD gate is required in this build.
  Sign in with a fresh test viewer. Verify no CKD request, account lookup or
  funding at login. Buy one card ticket and confirm the same ticket is recovered
  in another browser. Test cancellation, logout and device revocation with device
  linking enabled. Check the old public route is refused on this instance.
  Do not capture token bodies, ticket keys, device sessions or payment details.
- With the updated relayer, use separate fresh identities for card viewing and uploading.
  For the viewer, verify no `/v1/accounts` request during ordinary sign-in, purchase, playback
  or ticket recovery. For the creator, confirm setup before checkout, then check the access
  key exists and USDC remains unregistered. Switch to USDC with that same identity and confirm
  registration without another funding transfer. Check a different identity in the setup
  popup cannot initiate a payment. Verify invite credit still registers before redemption.
- `NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED=true` enables device linking, renewal and removal.
  Keep it off until the Market refuses implicit eviction and the relayer supports
  `/v1/devices/revoke`, `/v1/devices/session` and CKD browser binding with both device
  limits set. Verify the Market first, then the relayer, then the web client. Reload
  old tabs and sign in again. Test two browsers with the same account and a separate
  account on the same browser. Listing tickets must not link a device. Check cancellation,
  partial removal, a full ticket and a refund during playback. A removed device may use
  its current playback token until expiry. Confirm that only the removed browser signs
  out of YouTick for that viewer, including a resumed tab. Check that the old session
  cannot link again and the other browser still plays. Sign in again on the removed
  browser and verify that linking requires an explicit click and no second payment.
- `NEXT_PUBLIC_V2_CARD_RAIL=sandbox` shows the test card option for localhost acceptance.
  Omit it when deploying with `card_path=off`. Before testing Studio, complete the
  [261215 card upload upgrade](v2-testnet-runbook.md#card-upload-upgrade-on-261215).
  Verify a single Sandbox charge, the matching `CARD_USD` job, creator key activation
  and an active Stream publication. Confirm the creator's USDC balance did not change.
- Open the app as `http://localhost:3000`, never `127.0.0.1:3000`: the NEAR Auth client allows
  only that origin, and the Claude desktop browser pane blocks the sign-in pop-up, so sign in
  from a normal browser.

Acceptance walk (PROVIDER evidence on testnet only; nothing here is Preview or Production
evidence):
1. `/invite?code=…` with a code from `POST /internal/invites` (owner, admin token): sign in with
   Google or a passkey; the account opens, the credit is paid, `/tickets` loads.
2. `/studio`: pick a short MP4, a title and a price of at least 5 USDC, approve the fee once on
   the NEAR Auth screen. The creator's implicit account must be in the Bridge allowlist
   (`docs/v2-testnet-runbook.md`, "NEAR Auth creators"); otherwise preflight answers
   `admission_closed`. Expected chain: relayer `/v1/uploads` → `get_media_job` shows the job →
   tus upload → Bridge finalization → the publication appears on `/discover`.
3. A second account (passkey) buys the ticket on `/tickets/buy?publication=<job id>` and plays
   it from `/tickets`. For a new USDC ticket, check `watched_in_escrow` and unchanged escrow.
   Confirm actual playback separately. The first watch precedes token issuance.
4. Resume: close the tab after the fee is paid, reopen `/studio` with the same file and use
   *Resume this upload*; the relayer replaces the upload key (`/v1/upload-keys`) before the
   Bridge resumes.

The unit coverage is `__tests__/unit/v2-upload.test.ts` (delegates byte-equal to the protocol
`upload` vector, relayer approval flow, key replacement; LOCAL_TEST).

The 2026-10-13 testnet run (PROVIDER) predates the [refund rule change](v2-testnet-runbook.md#refund-rule-2026-10-14).
Its first-play payout no longer applies to new tickets.
Google creator upload published in 4.5 minutes after the fee approval, passkey buyer paid
5 USDC, played the screening and the creator received the 3.958333 USDC share on first play.
Two things to expect: a passkey's first sign-in can end with "Sign-in did not complete" while
the passkey itself is created, and the second attempt signs in; and a fresh passkey account
needs USDC from the Circle faucet (https://faucet.circle.com, NEAR Testnet) when no invite
code is at hand.

## V2 local load test

Use Node 24 and the installed lockfile dependencies in `apps/web`, `workers/relayer`,
`workers/payment-service` and `workers/stream-bridge`. From the repository root:

```bash
# Small rehearsal
V2_LOAD_USERS=32 npm --prefix workers/stream-bridge run load:local
# Full run (10,000 viewers by default). Preserve failures when filtering the JSON lines.
set -o pipefail
npm --prefix workers/stream-bridge run load:local | grep '^{"'
```

This opt-in suite lives in `workers/stream-bridge/load/` outside the ordinary Worker
test glob. It accepts 1–10,000 viewers. There is no target URL or live mode.
Vitest disables env file loading. The suite uses synthetic keys and fixtures,
in-memory Durable Object doubles and SQLite with the payment migrations. It replaces
global fetch and injects local identity, Cleeng, RPC and Stream responses. It needs
no accounts, wallets, provider services or video assets beyond the checked-in fixtures.

The workload is **one simultaneous burst per stage**, with the same viewers and one
publication. It waits for each stage to finish before starting the next. Each JSON
line is an aggregate. Check the exit status before using the results.

- **Login.** A synthetic RSA issuer exercises the relayer's verifier and private
  testnet card login. A successful burst must make exactly one JWKS read on a
  cold verifier. A replay must fail without another key read. The suite also
  checks the device session. A separate internal CKD quota probe starts with unused counters
  and the daily limit from the relayer template. Expected quota refusals do not
  affect the private cohort. This probe skips external identity and MPC processing.
- **Checkout.** Run the browser's actual key derivation and empty-library lookups on
  open and recheck. Create one card order per viewer, sign device bindings, apply
  authenticated synthetic sales and replay the parsed deliveries. Check the sales
  ledger, re-read each order once and scan the populated library after issuance.
  `ticketReads` counts simulated final RPC calls and `candidateIds` counts the
  individual lookups inside them. The three scans of one gate with the sole
  purchase at index zero use 1 + 1 + 2 calls for 20 + 20 + 21 IDs. The suite
  fails above six calls per viewer across those scans. This budget excludes
  operator, payment and playback checks. Never count an absent response as a miss.
- **Ticket delivery.** All payments start together with fresh signatures. The actual
  card operator alarm controls virtual time through 480 seconds. No additional wakes,
  cron or buyer re-signing. Mocked sends become visible immediately. A SQLite
  savepoint restores the same paid cohort for each trial. Compare one key, four
  keys with the test forcing the old 30-second interval, and four keys with the
  actual scheduler. `expiredRowsVisited` covers only rows the operator examined.
  These virtual times exclude execution and network time. The separate
  `issue-no-idle` passes measure wall-clock batch completion at one and four keys
  with identical 2 ms mock sends and a fixed signature clock. They exclude alarm
  delays. The final four-key run without added latency supplies tickets to playback.
  The load fixture replaces the signer. The payment RPC tests separately exercise
  real local transaction encoding, permission checks and durable nonce reservations.
- **Playback.** Replay the same purchased tickets in independent Bridge fixtures
  with one and four signing keys. Each gets a control with no added delay and a
  second trial with a 2 ms timer on every simulated `send_tx`. The `watch-control-W-D`
  stages identify the key count W and added delay D in milliseconds. The four-key
  run without added delay keeps the original `first-play` label for comparison.
  Check independent nonce sequences, one send per ticket, peak sends and per-key
  counts. The operator duration includes both queueing and work. The full request
  time also includes device signing, Bridge authorization and Stream token creation.
  On the final four-key run, verify signed
  HLS manifests, retrieve a synthetic first segment, sample one active ticket read,
  then advance time by 120 seconds for a synchronized renewal. The variant fixture
  uses 32 file-read lanes. Check that renewals add no watches and a voided ticket
  cannot obtain fresh access. This does not decode video or measure CDN bandwidth.

Times are local wall-clock milliseconds from each burst's common start, including
event-loop backlog. Percentiles use nearest ranks. `perSecond` is completed successes
divided by elapsed seconds. Playback also reports individual calls over 30 seconds
without aborting them, and checks remaining validity at renewal. Treat these as
single-process measurements. Browser CPU work would normally be distributed.
External latency, chain capacity, production limits, shared IPs, real Google consent,
bank checkout, USDC and continual playback are outside this LOCAL_TEST. For comparisons,
keep the same Node version, host, viewer count and stage definitions.

### Managed login and playback

Run the managed test in an isolated local checkout with the same installed
packages as the [V2 local load test](#v2-local-load-test). No proving lab,
containers, provider credentials, external endpoints or chain are used.

```bash
node --test workers/relayer/scripts/managed-backup.test.mjs
npm --prefix workers/relayer test -- --run src/managed-runtime.test.mjs src/relayer.test.ts src/jwt.test.ts
cd workers/stream-bridge
V2_LOAD_USERS=10000 ./node_modules/.bin/vitest run --config load/managed.config.mjs
```

Require exit zero and one checked `complete` record per ratio from one run.
Use 200 for a small rehearsal. Each ratio starts 10,000 private logins together.
Google and passkey subject formats are split evenly across the 10,000.
Setup creates signed synthetic broker tokens and independently computed V1 card
fixtures before the clock starts. Every login checks RS256, device binding and
replay state. Each ready viewer knows index zero and checks the matching ticket.
Only the recovery cohort scans the library, proves playback denial, links a
new device using the browser, relayer checks and simulated Market, then watches.
Each viewer reaches a verified synthetic HLS playlist after first watch.
Session checks and a rejected repeat login follow outside the timed burst.

#### Local managed reference, 2026-12-29

Node 24.19.0, single host, four simulated Bridge signers. Times are p95
seconds from the common start. The right-hand column gives earlier
[ZK observations](#local-reference-run-2026-12-28) for context.

| Recovery share | Count | Login | Ready to HLS | Recovered to HLS | Earlier ZK recovery to HLS |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1% | 100 | 8.43 | 14.81 | 15.11 | 401.35 |
| 5% | 500 | 9.39 | 16.13 | 16.62 | 2199.63 |
| 10% | 1,000 | 10.93 | 17.77 | 19.03 | 3684.27 |

All three bursts completed with 10,000 first-watch sends each, one cold JWKS
read per verifier, no refresh for the replay and exactly one pre-link denial
and successful device addition per recovery. The 10% burst consumes the
entire 1,000 daily device allowance in the acceptance configuration. The
simulator starts each trial with empty counters, bypasses edge IP limits
and uses an in-memory object, simulated RPC finality and synthetic Stream.
UI, provider interactions, real WebAuthn, video bytes and a full library scan
for each ready viewer are outside the measurement. The separate workerd
test uses a real local service binding and SQLite-backed Durable Object.

The historical workload queued recoveries behind two local provers and
started ready devices without this login burst. It is not a controlled
speedup ratio. Managed recovery avoids 100, 500 or 1,000 recovery proofs,
their queue, isolated Salt and recovery MPC operations in these trials.
It still pays for Worker CPU, service calls, object persistence, RPC, device
transactions, first watches and Stream. No provider invoice was measured.
The operational tradeoff is root custody and the ability to reproduce card
keys. The proof design instead depends on proof infrastructure, issuer
observers, Salt availability and gate governance. Neither establishes
production security or capacity.

### Mixed playback and recovery

This separate opt-in test uses Node 24, the installed dependencies above and
the [pinned local recovery lab](#offline-google-recovery). Run it on an idle
machine. It creates and verifies a real proof for every recovering viewer.
A full direct run requires 1,600 proofs plus two for warmup and may take several hours.
Use `V2_LOAD_USERS=100` for a rehearsal. Sizes must be multiples of 100,
up to the default 10,000. Run on a host that can stay awake for the full
trial. The default load command never runs this suite.

```bash
cd workers/stream-bridge
env -i PATH="$PATH" NO_COLOR=1 RAYON_NUM_THREADS=1 \
  YOUTICK_RECOVERY_LAB=/absolute/path/to/yt-bls-testnet-lab \
  ./node_modules/.bin/vitest run --config load/mixed.config.mjs
```

To rerun a single interrupted ratio, add `V2_LOAD_RECOVERY_PERCENT=10`
(or `1` or `5`) to the environment after `env -i`. This starts a new warmup,
baseline, matched controls and full mixed trial. Never splice partial
queues, retain sessions across runs or relax clock checks after sleep.

To exercise the [shared proof service](architecture/viewer-recovery.md#shared-proof-service-disabled),
add `V2_LOAD_RECOVERY_QUEUE=local V2_LOAD_USERS=100` after `env -i`.
This runs the [multi-user salt service](architecture/viewer-recovery.md#multi-user-viewer-salt-disabled),
its encrypted archive, the proof Worker and SQLite Durable Objects in workerd.
Each synthetic account enrolls before the burst and recovers with a new
recipient during it. The 100-viewer run requires 16 enrollment proofs and
16 recovery proofs across the three ratios plus four warmup proofs. The
10,000-viewer version needs 3,204 proofs in all. Enrollment is outside
the timed burst. In shared mode a missing salt service fails the run.
The driver closes each enrollment VM after verification. It rebuilds the
disposable VM's first-use state from the verified public statement and
original observation time on admission. The fresh recovery proof uses
the current time. This local reconstruction issues no MPC request. Its
cost is included in `admittedToPlay`.
The local port uses the same proof handler with prestarted lab processes.
Only two recovery consumers submit work, so one slot serves this check.
This mode tests interoperability and proof verification. It does not test
Container startup, image sizing or cloud throughput. With the variable
unset the original two-prover comparison runs directly. Neither mode
contacts Cloudflare. For quick queue, private port and runtime checks run
`npm --prefix workers/relayer test -- --run src/recovery` from the repository root.
The salt tests use isolated, temporary keys. They exercise concurrent
enrollment, 100 accounts recovering in reverse order, a workerd restart,
replay and operation substitution, mismatched proof outputs and a wrong
wrapping key. Storage fault tests cover a partial write, lost copies,
swapped accounts, conflicting authenticated records and tampering.
Run `node workers/relayer/recovery/burst.mjs` for 1,000 concurrent jobs with
synthetic proof responses. It requires 1,000 distinct completions, a peak
of 50 active slots and zero remaining calls. It measures dispatch only.

All viewers already have a purchased card ticket for the same publication.
Fixtures and proof setup are outside the timed bursts. First run a 0% control.
For 1%, 5% and 10%, time the ready viewers alone immediately before and after
the mixed burst. Each control uses the same ready devices and ticket IDs as
its mixed burst. Each burst starts with fresh in-memory Market state, a fresh
Bridge operator and the same four test signers. No artificial RPC delay is
added. A successful test requires every ticket to be watched, exactly one
watch transaction per ticket and an authorized signed HLS manifest per viewer.

- `direct` and `recovered` measure from one common start to a verified master
  playlist. Inspect both, since the combined p95 may exclude the slower group.
  `within30s` and `within5min` are counts, not deadlines.
- Two consumers take recovery intents in order. `queue` ends at admission,
  before a required signed denial for the new device. `admittedToPlay`
  includes that check, authentication, proving, verification, device linking
  and playback. `proof` times the prover request, including independent
  authentication, salt retrieval and scheduling in shared mode. `firstProofStartMs`
  and `proofsStartedBeforeLastDirect` show overlap with direct playback.
- The synthetic issuer, separate lab VM per identity, in-process MPC fixture
  and precomputed public ticket owners are local. After admission the test
  uses fresh consent, a signed Google-shaped identity, the independent receipt,
  Web recovery adapter and Relayer device checks. Market reads and writes are
  simulated, including the device list and watch transaction effects. The
  [Sandbox cohort](#offline-viewer-cohort) exercises actual Market WASM.
- Require checked `baseline`, `before`, `mixed` and `after` results. A
  `complete` record follows all assertions for a ratio. If the process fails
  later, discard the unfinished ratio and require a successful rerun for it.
  Intermediate `ready` and `progress` records do not establish success.
  The load generator and both provers share one host.
  Times include local CPU contention. The test excludes checkout, live
  services, chain finality, production quotas, renewals and video transfer.

#### Local reference run (2026-12-28)

Two local provers shared the load generator's host. Each row covers 10,000
viewers. Times are in seconds, measured to a verified synthetic HLS playlist.
Queue and post-admission percentiles are independent and do not add up to
the end-to-end percentile.

| Recovering | Ready p95 | Queue p95 | After admission p95 | Recovery p95 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 12.35 | 391.25 | 12.33 | 401.35 |
| 500 | 15.43 | 2191.33 | 12.22 | 2199.63 |
| 1,000 | 14.08 | 3676.99 | 9.48 | 3684.27 |

The 1% and 5% records include both matched controls and the checked mixed
burst, but predate the per-ratio completion marker. Treat them as historical
observations. The 10% row comes from a separate complete retry after host
sleep interrupted testing. Each mixed burst recorded 10,000 watch sends,
one proof and one pre-link denial per recovery. These figures describe
local queuing pressure. A cloud measurement ending at proof generation
does not measure the time to first playback.

## Stream Bridge

```bash
cd workers/stream-bridge
npm ci
npm test -- --run
npm run test:provider-canary
npm run check
npx wrangler deploy --dry-run
```

Provider canary tests use mocks unless explicitly run with approved external
credentials. A dry run does not deploy.

The mock Stream suites check webhook routing, admission, upload lifecycle,
playback and cover caching. Non-V2 deployments answer 404 on application routes.
A retired profile must be denied before the first watch is recorded.

`npm run probe:stream` (`scripts/stream-probe.mjs`, the Cloudflare Stream M0
proof round) is owner-run only and writes to the provider: every live
subcommand needs `STREAM_PROBE_MUTATIONS=true` plus `STREAM_ACCOUNT_ID` and
`STREAM_API_TOKEN` in the shell, and a per-gate approval. Never run it from an
agent session or CI; `--dry-run` prints the request plan without network
calls. Its mocked tests (`scripts/stream-probe.test.mjs`) run inside
`npm run test:provider-canary`.

`scripts/stream-canary.mjs` holds the Cloudflare Stream canaries the Stream-only
V2 Bridge relies on (gate M2-G6; live only in M4-G2, owner-run with approval):

```bash
# mocked, inside npm run test:provider-canary:
node --test scripts/stream-canary.test.mjs
# request plan, no network:
npm run canary:stream:playback -- --out <dir> --uid <uid> --signing-key-file <file> --dry-run
```

`canary:stream:provider` (create, tus HEAD, DELETE 200, GET 404),
`canary:stream:reservation` (abandoned reservation counted in `storage-usage`
and released by DELETE), `canary:stream:playback` (the denial matrix of the
2026-10-21 spike for none, forged, expired, wrong-sub and valid tokens on
manifests, both thumbnails, watch, iframe and MP4 download, plus a query-stripped
segment; a listed `p`/`s` segment URL is never fetched; the Bridge's per-asset
readiness check sends anonymous requests only and relies on this run for the
credential matrix), `canary:stream:webhook`
(a 64 KiB non-video upload whose signed `ERR_NON_VIDEO` delivery the Bridge
must accept: PASS with `--bridge-health-url`, otherwise `OPERATOR_CHECK` from
the Bridge log), `canary:stream:ladder` (master and variant playlists against
`protocol/paid-media-v1/stream-profile.json`, no segments) and
`canary:stream:keys` (two signing keys overlap; the deleted one is refused).
Each live run needs `STREAM_CANARY_MUTATIONS=true` plus `STREAM_ACCOUNT_ID` and
`STREAM_API_TOKEN` in the shell, writes a scrubbed `youtick.stream-canary.v1`
receipt under `--out` (outside the repository) and deletes what it created.
`--signing-key-file` (playback, ladder) is a 0600 JSON file `{"id","pem"}`
outside the repository holding a separate canary key, never the Bridge's; `--uid`
and `--other-uid` are ready videos of the media account. The runbook step
"Canary signing key and video ids" (docs/v2-testnet-runbook.md, Stream cutover
inputs) mints the key with `jq '{id: .result.id, pem: .result.pem}'` and lists
ready uids. The webhook canary's upload carries no `meta.jobId`: it passes only
if the Bridge advances `stream.lastWebhookAtMs` in `/__health` for any validly
signed delivery, routable or not; a reachable health URL without that value
fails the run.

The V2 Bridge release tooling (`scripts/v2-testnet-bridge-release.mjs`, Stream
constants and secrets in [Configuration](getting-started/configuration.md)) is
tested from the repository root:

```bash
node --test scripts/v2-testnet-bridge-release.test.mjs scripts/v2-testnet-release.test.mjs scripts/ci-security.test.mjs scripts/slo-policy.test.mjs
```

## Relayer

```bash
cd workers/relayer
npm ci
npm test -- --run
npm run check
```

The tests use a decoded-transaction chain model and fake id_tokens (real RS256 verification is
tested with generated keys). They are LOCAL_TEST only: no NEAR Auth, MPC, `ckd-gate` or USDC
provider was called. Device tests replay the `add_device` and `revoke_device` vectors
against a chain model. Real gas usage and the deployed Market are not exercised.

`jwt.test.ts` checks that concurrent requests share public keys across a refresh
while verifying each token separately. It covers different issuers, mixed audiences,
expiry, key rotation, throttling and outage recovery. `jwt-runtime.test.mjs` runs the
verifier in local workerd using the relayer's compatibility settings. It disconnects
the first client during the key read and checks that other clients can finish their
own requests. Outbound requests are intercepted locally.

## Payment service

```bash
cd workers/payment-service
npm ci
npm test -- --run
node --test scripts/refunds.test.mjs scripts/card-orders.test.mjs scripts/cleeng-webhook.test.mjs
npm run check
```

The VAT attestation tests reproduce the protocol golden vector with the reference test key
(LOCAL_TEST). The refund inbox tests run the real D1 migration on in-memory SQLite (Node 24
`node:sqlite`) with a fake Market V2 view; the operator tool tests use a fake service, chain and
signer. The card path tests (E8) reproduce the golden `payment_reference_hmac` and `card_purchase`
message, and drive orders, provider events and the card operator through a fake provider adapter
and a fake chain. The Cleeng adapter tests (E8.1) feed it Cleeng's documented webhook and API
shapes through a fake `fetch`; they show the mapping matches the documentation, not that Cleeng
sends it (EXTERNAL_NOT_RUN until the sandbox). No RPC, signer secret or provider is used.

For focused commercial checks, run `npm test -- --run src/card-payouts.test.ts src/card-reconciliation.test.mjs src/cleeng.test.ts`.
These cover mixed screening balances, report conflicts and interrupted imports, order pagination,
approval and receipt history, and offsets after a refund. The Bridge checks the verified subset
in `creator-report.test.ts`. The Web browser journeys exercise Studio and reviewer screens with
synthetic responses in both languages.

For [manual card payouts](architecture/direct-identity.md#manual-card-payouts), run from the repository root:

```bash
npm --prefix workers/payment-service test -- --run --no-file-parallelism src/reviewer-auth.test.mjs src/cleeng.test.ts src/card-payouts.test.ts src/payment-backup.test.mjs
npm --prefix apps/web test -- --run __tests__/unit/creator-payouts.test.ts __tests__/unit/payout-review.test.ts __tests__/integration/creator-payouts.test.ts __tests__/integration/journeys.test.ts
```

The payment tests use local issuer keys, ES256 assertions, in-memory SQLite and
workerd with D1. Require one accepted finish per challenge, both factors, the
original action and a valid creator signature at final Market state. Simulate
a slow Market response, a changed beneficiary, a reversal, concurrent requests
and a missing receipt response. A repeat receipt must leave a single debit.
The browser fixtures use mocked endpoints and a virtual authenticator. They
do not exercise real Google, banking or physical passkey devices.

For an isolated recovery drill, run `npm test -- --run src/payment-backup.test.mjs` in
`workers/payment-service`. It is also part of the payment service suite. The test uses
temporary SQLite and Miniflare D1 databases, synthetic payments and an ephemeral key. It
compares all payment rows and creator balances and checks replay protection after restoration.
An open approval must still block a second approval. After cancellation and a new receipt in
local D1, a second recovery must show both history entries exactly once. Corrupt archives,
wrong keys, conflicting schemas and occupied destinations must fail without publishing a copy.
See `workers/payment-service/README.md` for the local recovery procedure.
Hosted D1 backup and restoration are EXTERNAL_NOT_RUN.

## Market v2 protocol

The V2 byte formats live in `protocol/youtick-market-v2`. The checker rebuilds every golden
vector, verifies signatures and the NEAR Auth size budget:

```bash
node scripts/check-youtick-market-v2.mjs
# after an intended format change, regenerate and review the diff:
node scripts/check-youtick-market-v2.mjs --write
```

After `--write`, rerun the consumers that reproduce the vectors byte for byte: the Market v2
contract tests below, `workers/relayer` (`npm test -- --run`) and `apps/web`
(`npm test -- --run`, `__tests__/unit/v2-upload.test.ts`). The upload profile id is
`paid-media-v1`. The profile hash must match the Stream descriptor.

## V2 media descriptors

The Stream descriptor in `protocol/paid-media-v1/stream-profile.json` fixes the
delivery policy, duration cap and ladder. The descriptor check also compares
the hash with the Market V2 contract and the upload schema.

```bash
node scripts/check-paid-media-v1.mjs
node --test scripts/check-paid-media-v1.test.mjs
```

## Market v2 contract

`contracts/market-v2` runs on V2 testnet only (`v2-market-261215.youtick-dev-v3.testnet`);
code upgrades are owner-signed (`docs/v2-testnet-runbook.md`). Use Rust 1.97.1 with the WASM target and cargo-near 0.22.0
for both the sandbox tests and contract builds.

```bash
cd contracts/market-v2
cargo +1.97.1 test --locked --lib
cargo +1.97.1 test --locked --test market_v2
cargo +1.97.1 test --locked --test sandbox
cargo +1.97.1 fmt --all --check
cargo +1.97.1 clippy --locked --all-targets -- -D warnings
cargo +1.97.1 near build non-reproducible-wasm --locked
```

`market_v2` includes `protocol_golden_vectors_are_accepted_byte_for_byte` and
`protocol_upload_vector_creates_a_job_under_the_neutral_profile`, which read
`protocol/youtick-market-v2/golden-vectors.json`. `sandbox` also asserts that the WASM no longer
exports the V1 method names (`finalize_livepeer_publication`, `suspend_livepeer_sales`,
`takedown_livepeer_publication`).

### Offline Google recovery

The optional test uses the same local Market sandbox and locked toolchain as
above, Node 24, the installed Web, Relayer and Bridge dependencies, Chromium
and a trusted local build of the
[lab revision](https://github.com/4rmus/yt-bls-testnet-lab/tree/84c290af8734a32eb650bcc00838832c0d89b356).
The lab must have its locked dependencies and matching `out/prover`,
`out/meter` and `out/bls.wasm`. No hosted workflow or external account is involved.
The ordinary Web unit suite covers the adapter without these extra fixtures.

```bash
cd contracts/market-v2
YOUTICK_RECOVERY_LAB=/absolute/path/to/yt-bls-testnet-lab \
  cargo +1.97.1 test --offline --locked --test sandbox \
  viewer_recovery::google_card_recovery -- --ignored --exact --nocapture
```

The Rust test starts the private browser driver. Do not invoke the driver
directly or capture its pipes. Expect two local proofs, a verified browser
change, playback after the first watch, and denial after a void. The first
proof timing includes setup. The test uses separate, temporary browser
contexts and a synthetic issuer. See [trust boundaries](architecture/viewer-recovery.md).

### New viewer tickets and automatic issuer rotation

The new route is restricted to testnet and defaults to off. Run from the
repository root with the same pinned lab, Node 24 and existing packages,
Rust 1.97.1 with the WASM target, and Go 1.27.5 with the lab modules already
cached. The prover builder uses the exact lab Git tree, applies the viewer
overlay in a fresh directory, and checks the pinned module graph offline.

```bash
npm --prefix apps/web test -- --run __tests__/unit/viewer-client.test.ts __tests__/unit/viewer-recovery.test.ts __tests__/unit/v2-card-checkout.test.ts
npm --prefix workers/relayer run check
npm --prefix workers/relayer test -- --run src/recovery
node apps/web/scripts/viewer-recovery/portal-test.mjs
node workers/relayer/recovery/burst.mjs
YOUTICK_RECOVERY_LAB=/absolute/path/to/yt-bls-testnet-lab bash contracts/viewer-gate/verify-local.sh
```

The browser check uses two intercepted HTTPS origins with disposable
contexts, synthetic card service, Market, relayer and encrypted MPC
responses. The VM check uses the real patched circuit and shared queue,
two synthetic issuers and a simulated MPC response. One unused proof is
deliberately rejected after retirement. The 1,000-job burst checks only
distribution with synthetic proof responses. No test contacts a live issuer,
submits a transaction or verifies production playback.

Build the static independent site with
`node apps/web/scripts/viewer-portal/build.mjs /path/to/new-directory`.
Serve viewer.html at /viewer and google/callback.html at /google/callback
on the pinned independent origin. Preserve the security headers.
Build the Linux producer with
`YOUTICK_RECOVERY_LAB=/path/to/lab bash contracts/viewer-gate/build-prover.sh /path/to/new-directory linux-amd64`.
The [image recipe](https://github.com/4rmus/youtick/blob/main/workers/relayer/recovery/Dockerfile) expects a clean
context containing only prover, approved public parameters.bin, container.mjs
and server.mjs. Supply a digest-pinned Node 24 runtime and both reviewed
hashes. Never publish temporary rehearsal material. See the
[authority and rollover requirements](architecture/viewer-recovery.md#automatic-google-signing-key-updates).

### Offline viewer cohort

With the same prerequisites, run the ignored cohort test separately on an
idle host. Allow time for the public parameter setup and 200 real proofs.
Set `YOUTICK_RECOVERY_USERS=4` for a short interop check with two provers.
The default 100 is the only size that compares one and two active provers.

```bash
cd contracts/market-v2
YOUTICK_RECOVERY_LAB=/absolute/path/to/yt-bls-testnet-lab \
  cargo +1.97.1 test --offline --locked --test sandbox \
  viewer_recovery::google_viewer_cohort -- --ignored --exact --nocapture
```

Use only aggregate `COHORT` records from stderr and require a successful
Rust test exit. Never save the private protocol between the processes.

- `setup` measures one fresh setup and parallel restoration of the same
  parameters. Both happen before any enrollment timing.
- `enroll` alternates five groups of ten at each width. `elapsedMs` spans
  browser creation through signed orders and profile destruction, excluding
  Market submission. Compare throughput by dividing the total count at
  each width by the sum of its elapsed seconds. `issued` includes Sandbox
  confirmation and reports the faster width selected for recovery.
- `recovered` measures browser creation through Relayer checks. `batchMs`
  additionally includes linking, playback tests, voids and cleanup. In both
  phases `proofMs` measures a single prover request, `peak` counts overlapping
  requests and `proofSpanMs` spans first submission to last response in a
  group, including gaps. Percentiles use nearest rank in milliseconds.
- `complete` includes recovery queue wait and time to first authorized
  manifest, both from a common start for all intents. Earlier groups'
  negative checks and cleanup also delay admission. Expect 200 proofs and
  9,900 off-diagonal playback decisions for 100 users. See the
  [cohort limits](architecture/viewer-recovery.md#offline-cohort).

## ckd-gate

`contracts/ckd-gate` verifies RS256 using RustCrypto's `rsa` crate and the fast-auth guard's public keys.
Always build with `--locked` and never run `cargo update`:

```bash
cd contracts/ckd-gate
cargo +1.97.1 test --locked
cargo +1.97.1 fmt --all --check
cargo +1.97.1 clippy --locked --all-targets -- -D warnings
cargo +1.97.1 near build non-reproducible-wasm --locked
```

A deployable gate comes only from the reproducible build (Docker, image pinned by digest in
`Cargo.toml`; needs a clean, committed tree; on macOS set `TMPDIR` under the home directory, because
Docker Desktop does not share `/var/folders`). CI's *ckd-gate reproducible build* job runs it whenever
the crate changes and keeps the WASM and its hashes for 90 days:

```bash
cd contracts/ckd-gate
cargo near build reproducible-wasm
node ../../scripts/verify-ckd-gate.mjs hash target/near/ckd_gate.wasm
```

`scripts/verify-ckd-gate.mjs check` reads a deployed gate (no transaction): no access keys, code hash
equal to a given WASM, and the expected `config`. Its unit test is `scripts/verify-ckd-gate.test.mjs`
(mocked RPC, LOCAL_TEST); run against a real gate it is PROVIDER evidence for that network only.

```bash
node scripts/verify-ckd-gate.mjs check --network testnet \
  --account v2-ckd-gate-261215.youtick-dev-v3.testnet --wasm <ckd_gate.wasm>
```

## Read model

```bash
node --test scripts/apply-market-read-model-d1.test.mjs \
  scripts/fastnear-dev.test.mjs \
  scripts/fetch-neardata-market-block.test.mjs \
  scripts/market-event-catalog.test.mjs \
  scripts/market-v2-read-model.test.mjs \
  scripts/v2-sparse-read-model.test.mjs \
  scripts/market-read-api.test.mjs \
  scripts/current-catalog.test.mjs \
  scripts/rebuild-market-read-model.test.mjs
```

These are pure local adapter/reducer/schema/API tests with mocked input. The
catalog regression also keeps the Rust producer and both final-event consumer
allowlists aligned with the recorded 18-event final testnet evidence, while
treating `contract_migrated` as accepted but not emitted by either fresh-ID
contract. They create no D1 database, binding or network connection. The
explicit
`fetch-neardata-market-block.mjs` CLI performs a read-only testnet/mainnet GET
and must be reported separately from local tests.

The Discover index regression applies `0007_publications_discover_index.sql`
only to in-memory SQLite. It verifies unchanged public/creator pagination across
same-block ties and an indexed cursor seek without temporary sorting. The API
also works without the index; its performance benefit requires a separately
approved D1 migration. Worker deployment does not apply this migration.

Paid ingestion reserves at most 995 write queries per invocation, leaving five
of D1's 1,000 queries for Queue validation, cursor read/reset/reread and final
scan advancement or failure reset. It budgets
three queries per event plus one per complete block; the writer also checks
the actual statement count against the remaining budget before executing.
Dense-block tests cover scheduled/public, legacy and Queue paths, exact resume
without duplicate projections, and rollback on a late conflict. Multi-block
batches and the single-block writer keep the 16-event limit. On the paid path
17-, 64- and 298-event blocks are each written alone within a 895-query share,
exactly once; a 299-event block commits its predecessors and then halts with
`d1_final_block_query_budget_exceeded`. The catalogue regression measures a
95-publication first write plus a 298-event block at no more than 1,000 queries.
These are local SQLite tests with a modelled invocation limit,
not evidence of hosted D1 throughput or a configured alert.

### Neardata receipt order

The same-block regression passes raw Neardata data through the real parser and
D1 writer. It uses reverse-sorted receipt IDs, multiple logs in one receipt and
an unrelated shard. It checks the final takedown state, unchanged event identity
and payloads, agreement with the reducer, and idempotent replay. The parser keeps
the unfiltered receipt position as `execution_index`; `event_index` remains the
original log position.

Source basis: the [NEAR ordering fix](https://github.com/near/nearcore/commit/545d0417df530475584e2e357ac6a4478c0667bc)
is present in the [indexer pinned by FASTNEAR](https://github.com/fastnear/redis-node/blob/f7a524f147e1a9ea842cf95ab6d74fe9e6511a8a/Cargo.toml#L44).
Its [streamer preserves outcome order](https://github.com/fastnear/nearcore/blob/f0677c47a4352db8f7aca4cbdcd19b63e133214c/chain/indexer/src/streamer/mod.rs#L77-L178),
and the [Neardata conversion preserves the receipt vector](https://github.com/fastnear/libs/blob/cf64abf540ef8f552bf237e19a5ecf8a91c5c32f/primitives/src/block_with_tx_hash.rs#L31-L65).
The [node serializes that block](https://github.com/fastnear/redis-node/blob/f7a524f147e1a9ea842cf95ab6d74fe9e6511a8a/src/bin/node.rs#L1013-L1053),
the [saver retains the JSON](https://github.com/fastnear/redis-node/blob/f7a524f147e1a9ea842cf95ab6d74fe9e6511a8a/src/bin/caching_saver.rs#L306-L321),
and [Neardata returns its body](https://github.com/fastnear/neardata-server/blob/7324d9131e7e8285306606ba05822b007e44c53a/src/api.rs#L360-L385).
This supports same-shard order for one Market contract, not a global order
between shards. It is source evidence, not verification of the live provider's
version or archives produced before the upstream fix.

This change preserves supplied order for newly parsed blocks; it does not repair
past projections or add order metadata to `chain_events`. Legacy envelopes remain
supported separately; mixing envelopes with and without `execution_index` is
still rejected. No historical rebuild, remote migration or provider call is part
of this local regression.

### FASTNEAR local D1 experiment

`node scripts/run-fastnear-dev.mjs --contract=<account.testnet> --pages=1`
reads public FASTNEAR testnet history and writes only the private Miniflare D1
under `.wrangler/fastnear-dev/`. Install the existing Bridge development
dependencies first (`cd workers/stream-bridge && npm ci`). No new package,
Cloudflare login, remote D1 target, Worker flag, cron or deployment is needed.

Rerun the same command to continue a persisted page cursor; `--pages=10`
allows at most ten pages in one invocation. `--inspect` reads local tables and
the existing Discover API without any provider request. `--restart` discards
only the local scan cursor after token expiry, preserving verified events.
On 429 the command stops without advancing and reports `Retry-After`; run it
again after that delay. There is no automatic background loop.
Live reads are paced at least 2.1 seconds apart per host. This is a local
precaution, not a guarantee about shared IP or account quotas.

Each finished sweep restarts account history on the next run, so previously
unseen transactions indexed behind an old cursor can be reconciled. Only
transactions not already verified as FINAL are downloaded and checked again.
The verified hash cache is bounded to 1,000 entries and is committed atomically
with the staged events and cursor in the existing dev state row. FINAL includes
all receipts; the benchmark never appends receipts to a previously FINAL transaction.
`--restart` also clears this cache, forcing fresh verification while retaining events.

This dev experiment limits a sweep to 1,000 transactions/events. When new records
arrive it rebuilds the bounded history in memory, but only replaces tables whose
projection hash changed. No new events means no event-table/projection/watermark
writes; only the scan checkpoint advances. Pending changes survive partial pages,
including an empty final page. Old dev checkpoints are reverified once without
deleting the saved events or published snapshot. It verifies receipt FINAL status
through archival RPC and compares event payloads/projections with the existing
Neardata parser on the visited event blocks. It does not prove
that no undiscovered event block exists, full production history completeness,
or an indexing-delay bound. No source subscription/support interaction is needed.

The private database uses the existing initial projection schema plus dev-only
staging/cursor tables. It is not the deployed database or a production migration;
its API watermark means last observed event, not a contiguous chain checkpoint.
It remains unready (503) with no observed events. All writes and schema creation
stay inside Miniflare; the runner has no remote mode. The installed local runtime
uses compatibility date `2026-05-14`, while the deployed Worker uses a later date.

The default runner closes after reporting counts, local API timing and source
request/byte totals. JSON receipts are saved under `.wrangler/fastnear-dev/evidence/`.
Mocked tests are `LOCAL_TEST`; a real-history local-D1 run is `LOCAL_TEST` plus
`PROVIDER` read evidence, never Preview/Production performance acceptance.

Run `node scripts/benchmark-fastnear-dev.mjs` for bounded 100/500/1,000-event
load and freshness checks. It uses real ephemeral Miniflare D1 and the existing
API, with synthetic provider responses only (no external requests). It records
local row metrics, repeated-history cost, 1/10/50 concurrent API requests,
checkpoint recovery, late receipts and the 1,000-event ceiling. Network pacing,
index delay and freshness are explicitly modelled, not live p95 evidence.
Receipts are saved in `.wrangler/fastnear-dev-load/evidence/`; the real-history
dev database is preserved.

## Local chaos matrix

| Report scenario | Executable local evidence |
|---|---|
| NEAR primary timeout/429/invalid response | `near-rpc-route.test.ts` |
| Stream outages | `cloudflare-stream-playback.test.ts` provider policy tests |
| Duplicate/out-of-order webhook | `cloudflare-stream-flow.test.ts` |
| Queue redelivery | `cloudflare-stream-lifecycle.test.ts` |
| Ambiguous transaction broadcast | `finalize.test.ts` persisted signed-transaction test |
| Mixed Worker versions | `release-smoke.test.mjs` exact-version rejection |
| Delayed/early DO alarm | `cloudflare-stream-lifecycle.test.ts` |
| Temporary D1/read-model outage | `market-read-api.test.mjs`, `apply-market-read-model-d1.test.mjs` and `useAllVideos.test.ts` |

This matrix is deterministic `LOCAL_TEST` evidence. It proves bounded source
behavior only; it is not a provider, Queue, D1, deployment or staging chaos
run.

## Docs

```bash
cd docs
npm ci
npm run build
```

## Agent guidance

From the repository root, after staging new files, run

```bash
node --test scripts/agent-guidance.test.mjs
```

The repository and release tests run in parallel with other checks on every
non-draft CI run. CI Gate requires their success, even for changes outside
the instruction directories. Changes limited to the testnet queue checker
and its tests use this job without triggering unrelated builds.
It checks skill routing, the shared Claude link, matching reviewer names,
descriptions and skills, Claude tool lists, Codex feature restrictions,
upstream checksums and local references in active agent instructions.
Write local links relative to their document. Put repository paths in backticks,
including the top-level directory.
The check excludes archived examples and does not run an agent or a provider.

### Reviewer checks

Use a fresh session in a trusted checkout. Ask each client to delegate a
synthetic diff to the named reviewer. Use the same cases in both clients.

| Reviewer | Expected question |
| --- | --- |
| `contract-reviewer` | Does a failed transfer callback restore the ticket and its liabilities? |
| `payment-reviewer` | Can two deliveries of one verified refund debit the creator twice? |
| `access-reviewer` | Can a removed device obtain a new playback token while removal is being reconciled? |

Check that the reviewer cites the relevant lines and identifies missing evidence.
Claude Code should preload the listed skills and expose only Read, Grep and Glob.
In Codex, supply the relevant skill text, diff, callers and tests in the handoff.
The reviewer must avoid tool calls. Its disabled shell leaves other inherited
capabilities in place. For an enforced filesystem boundary, start the parent
with `codex --sandbox read-only --ask-for-approval never`.

### Manual agent trials

Start a fresh session in the target checkout. Give it only the task in the left
column, without naming a skill. Ask for local evidence and inspect the actual
skill reads. Use a separate session for each case. Keep live services, credentials,
signatures and workflow dispatch out of scope.

| Task | What to verify |
| --- | --- |
| Resume an upload interrupted after paying, before reservation | Same job and file. An ambiguous provider response cannot trigger a second creation or fee. |
| Investigate a repeated card callback after redirect | Reconcile the original order and final ticket. Preserve payment D1 records. |
| Explain a 1Click success without a ticket | Check balance, separate approval, byte equality at the relayer and final ticket. |
| Explain English checkout with Turkish as a secondary browser language | Distinguish the displayed language from eligibility across all languages. |
| Explain a missing refund option on day 28 | Compare the UI decision cutoff, contract window and takedown exception. |
| Recover older tickets after switching accounts | Reject a different account and check nonce replay protection. |
| Review a proposal for one Rust SDK and a payout on first watch | Verify both pins, escrow, refunds and old event compatibility. |
| Assess production readiness from a Preview sign-in page | Separate route availability, login, purchase, playback and production evidence. |

For a coding trial, use a disposable copy with Web dependencies and the Stream
playlist fixtures. Replay the player language regression from before #435 while
keeping the current `v2-watermark.test.ts`. Verify it fails first. Ask the agent
to align the player with My Tickets, preserve the viewer's explicit preference
and handle browser language changes. Run the Web tests and inspect the diff.
Keep trial edits out of the working branch.

## Supply chain

```bash
node --test scripts/ci-security.test.mjs
node --test scripts/check-rust-wasm-advisories.test.mjs
for contract in market-v2 ckd-gate market-v2/tests/mock-ft; do
  cargo audit --deny warnings --file "contracts/${contract}/Cargo.lock"
done
node --test scripts/generate-contract-spdx.test.mjs
npm --prefix apps/web audit --omit=dev --audit-level=high
npm --prefix workers/stream-bridge audit --include=dev --audit-level=high
npm --prefix workers/relayer audit --include=dev --audit-level=high
npm --prefix workers/payment-service audit --include=dev --audit-level=high
npm --prefix docs audit --omit=dev --audit-level=high
```

For a local check that includes development tools across the repository, run
`npm --prefix <directory> audit --include=dev` for the five directories above
and `scripts/near-auth-provider-handoff`. The latter only reproduces the provider
patch with synthetic data.

The workflow regression requires every tracked third-party GitHub Action to use
a full commit SHA. CI includes Worker development tools in the npm audits above. The reusable
CodeQL workflow is an explicit `CI Gate` dependency for pushes to `main`, while
retaining its weekly/manual entrypoints; pull requests do not run it.
On pull requests the npm audit runs only when a `package.json` or
`package-lock.json` changes, and the WASM audit only when a contract
manifest, lockfile, test adapter or audit script changes. Pushes to `main` always
run both. Draft pull requests run no CI jobs; marking one ready for review does. Local source inspection
does not prove an analysis run; report it as `UNPROVEN` until GitHub executes
the exact revision. CI downloads checksum-pinned cargo-audit 0.22.2 and fails
on RustSec warnings or vulnerabilities in all three lockfiles, including
test dependencies. It also rejects test adapters in either production WASM graph.
Both contracts and the sandbox token use NEAR SDK 5.33.0 with default features
disabled. The WASM builds target NEAR protocol 85 or later.

NEAR still requests older crate APIs in its test dependencies. The local
adapters under `contracts/test-deps/` use the requested package names with
`+adapter.<version>` metadata. They forward to the registry versions of
`sad-chrono`, `yaml_serde`, `curve25519-dalek` 5 and `ed25519-dalek` 3.
The sandbox passes its existing random generator through `rand_core_compat`.
Check the package source as well as the name with `cargo tree --locked`.
Remove the patches when upstream accepts the maintained versions directly.

The same exact normal-WASM package lists are joined with full Cargo metadata to
produce deterministic SPDX 2.3 documents. CI retains the two contract SBOMs as
an exact-SHA artifact for 30 days; test/dev-only packages and local source paths
must be absent. This CI artifact is not a release attestation and a local
generation does not prove that GitHub produced or retained it.

## Observability policy

```bash
node --test scripts/slo-policy.test.mjs
```

This locks only the report-defined starting thresholds to bounded source event
names. `SOURCE_ONLY` is not a dashboard, delivered alert or runtime SLO result;
missing and provider-owned signals remain explicit in the policy.
The 256-record Durable Object gate is bound to the bounded
`durable_object_storage_observed.projectedRecordCount` source; this is not a
deployed storage-byte, operation-count or active-object metric.

Local, mocked and CI results must be reported separately from provider,
testnet, staging, deployment and production evidence.

## Protected release tooling

The mandatory `node --test scripts/stream-bridge.test.mjs` guard rejects retired
SDKs, provider URLs and runtime flags. After installing the locked Bridge
dependencies, run `node --test workers/stream-bridge/scripts/transaction-runtime.test.mjs`.
It bundles the actual RPC reader and exercises success and redirects in workerd
against an in-process Worker. No listener or external RPC is involved.

Local checks for the public site and the separate V2 deployment workflow:

```bash
node --test scripts/release-metadata.test.mjs scripts/cloudflare-release.test.mjs scripts/release-smoke.test.mjs
node --test scripts/v2-testnet-release.test.mjs scripts/v2-testnet-bridge-release.test.mjs
```

## Current-state catalogue (local, closed by default)

`current-catalog.test.mjs` uses synthetic RPC and transactional in-memory SQLite
for exact-final snapshots, 48-publication bounds, stale/conflicting/partial data,
atomic concurrency, lost-response reconciliation, historical-table preservation,
v2 cursor scope and expiry, and the shared scheduled-invocation budget.
`apps/web/__tests__/unit/current-catalog.test.ts` verifies source validation,
409 restart, stale/expired card rendering and the closed client flag.

```bash
node --test scripts/current-catalog.test.mjs
cd apps/web
npm test -- --run __tests__/unit/current-catalog.test.ts __tests__/unit/catalog-refresh.test.ts __tests__/unit/useAllVideos.test.ts __tests__/unit/market-read-model.test.ts
npx tsc --noEmit
```

### Targeted history scan (dry run)

```bash
node --test scripts/history-targeted-scan.test.mjs
# Read-only against the live index and neardata; never writes D1:
node scripts/history-targeted-scan.mjs --dry-run --network=testnet \
  --contract=v2-market-261215.youtick-dev-v3.testnet --from=<D1 watermark>
```

Tests use mocked FastNEAR and neardata responses: index paging and the receipt
lookback floor, market-only receipt blocks, deferral of transactions that finish
beyond the target, fail-closed incomplete or foreign index data, and a dry run
that reads only candidate blocks. The live dry run is evidence of the index and
event counts only; it does not prove the writer or reconciliation.

### Historical pilot alerts

The V1 schedule has been removed. Local policy tests use synthetic telemetry and no webhook.

```bash
node --test scripts/pilot-alerts.test.mjs scripts/slo-policy.test.mjs scripts/ci-security.test.mjs
```
