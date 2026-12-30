# V2 testnet runbook

For the Google phone trial use [Direct-01 setup](direct-testnet-setup.md). The shared setup below must not be reused.

## Stream acceptance bootstrap (261215)

The [protected setup](https://github.com/4rmus/youtick/actions/runs/49620374234) completed
on 2026-12-15 with seven verified entries. The Market was reconciled and six remaining
transactions were submitted. The total parent debit was 10.0553962623694863 test NEAR.
The Market had zero publications and zero escrow. All three USDC registrations were verified
by block 282290778. The policy is spent. Do not dispatch it again.

The deployment targets the `261215` accounts, operator epoch 2 and read-model block
282290607. The relayer state is scoped by its NEAR account. The active CKD gate belongs
to the new Market. The October Market and its gate are a separate test environment.
Card payments stay off. Use the [local acceptance instructions](./testing.md#local-run-against-the-v2-testnet).

### Setup record

The single-use policy targets six new accounts under `youtick-dev-v3.testnet`. The
October bootstrap (run 37832347847, suffix `261007`) already ran. Never replay it or
treat its receipt as proof of this setup. The dated records below describe that environment.

[Run 49606619782](https://github.com/4rmus/youtick/actions/runs/49606619782)
verified the Market at block 282283468 and stopped at the gate with an ambiguous response.
At final block 282283888 the Market was empty, the parent nonce still matched the
Market transaction, the gate transaction was unknown and the remaining accounts were absent.
The original plan SHA-256 was `c4211ed26b7dc0dca6ee44d75b3db67ad738b1e155971792fee7a6629ae34e77`.

[Run 49613374549](https://github.com/4rmus/youtick/actions/runs/49613374549)
stopped on an RPC transport error before recording any submission. At block 282287007
the new gate hash was also unknown and the same parent nonce was still current.
Check both gate hashes before signing. Space RPC calls, retry only transient read
failures and resolve any ambiguous submission by hash. Neither prior plan may be replayed.

1. Use the protected NEAR workflow with the reviewed continuation policy and its own attested
   main build. The new accounts retain the existing testnet role public keys. The
   operator's function-call permission targets only the new Market. The CKD gate
   has no keys. The six transfers total 10 test NEAR and three USDC registrations
   cost 0.00375. The fee budget is 0.65 and the parent debit limit is 10.7 test NEAR.
2. The continuation reconstructs both original hashes, verifies the Market and
   checks the gate transaction is unknown. It never signs or resends the Market.
   The gate must use the original next nonce. The six remaining transactions use
   the protected testnet RPC for submission and the pinned public RPC for checks.
   Stop on any other partial state. Never rerun the original plan.
3. Require a successful receipt with seven verified entries including the reconciled Market. The Market
   postcheck requires zero publications and zero escrow. Reconcile a partial run
   using the recorded transaction hashes before considering any further action.
4. Verify the gate code, configuration and absence of access keys against the
   attested WASM, then check the MPC domain key on testnet. Only then pin the
   new gate in the web client and update the Worker account IDs, operator epoch,
   read-model start block and refund tool in the cutover PR.
5. Deploy the Workers and Stream Bridge through their protected testnet workflows.
   Use the localhost acceptance origin, Stream enabled, the neutral operator
   permission and explicit `card_path=off` during bootstrap. Use funded NEAR Auth test accounts for
   upload and purchase. USDC registration alone does not fund invite credits.

## What the bootstrap creates

All accounts are direct children of the parent (`youtick-dev-v3.testnet`, the V1 testnet parent).

| Role | Keys | Contract |
|---|---|---|
| `market_v2` | owner full-access key | Market V2, `new` (purchases open, Bridge active) |
| `ckd_gate` | **none, ever** | ckd-gate, initialized for the shared NEAR Auth testnet client |
| `relayer` | full-access key (becomes `RELAYER_PRIVATE_KEY`) | — |
| `bridge_operator` | management full-access key and a function-call key limited to `finalize_publication`, `suspend_sales`, `mark_watched`, `release_expired` on the new Market | — |
| `payment_operator` | full-access key for the owner-operated refund tool. The October card permission does not carry over. | — |
| `tax` | full-access key | — |

A last transaction registers `market_v2`, `relayer` and `tax` with Circle's testnet USDC
(`3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af`). This is the only token Market
V2 accepts on testnet (`TESTNET_USDC` in `contracts/market-v2/src/lib.rs`). The `usdc.fakes.testnet`
name in the protocol golden vectors is signing context only.

Market V2 takes its admin and guardian from the V1 governance accounts. It also needs two signing
keys:

- **Quote key.** Used for upload quotes.
- **VAT key.** Used by the VAT attestation service in E7. Only its public key goes on chain.

## Original owner steps (October 2026)

The following steps document the original setup. For the new accounts use the policy and budget above.
These steps need the owner. They involve keys, secrets and on-chain writes.

1. **Wait for the code.** #275 (ckd-gate) and this PR must be on `main`.
2. **Generate keys on your own machine,** in a new directory outside the repository:
   ```bash
   node workers/stream-bridge/scripts/v2-testnet-keygen.mjs ~/youtick-v2-testnet-keys
   ```
   - It prints only public keys. Each private key is written to its own file, with mode 0600.
   - Never commit, paste or upload the private key files.
3. **Fill in `workers/stream-bridge/scripts/v2-testnet-bootstrap-policy.json`:**
   - Replace every `REPLACE_…` value with a public key from step 2. `quote_public_key_base64` is
     the printed `quote_base64`.
   - Set `wasm_sha256.market_v2` and `wasm_sha256.ckd_gate` from the `SHA256SUMS` file in the
     `v2-contracts-<sha>` artifact of the latest successful `main` CI run.
   - Delete the `status` line. Validation refuses the file while it is still there.
4. **Merge the policy through a PR.** Changing this file runs the contract jobs, so the merge
   commit gets its own attested `v2-contracts-<sha>` artifact.
   - The bootstrap needs `wasm_sha256` to match those bytes. If the hashes differ, update the
     policy and merge again.
5. **Create the GitHub environment.**
   - Create `v2-testnet` with at least one required reviewer.
   - Add the secret `V2_TESTNET_BOOTSTRAP_PARENT_PRIVATE_KEY`: the parent's key matching
     `parent.public_key`.
6. **Fund the parent.** The planned transfers total about 15.7 NEAR plus fees. `max_parent_debit`
   is 20 NEAR.
7. **Run the workflow.** Start *V2 Testnet NEAR Bootstrap* on `main` with:
   - `sha`: the current main commit;
   - `ci_run_id`: the main CI run for that commit;
   - `policy_sha256`: `sha256sum` of the policy file;
   - `confirmation`: `CREATE_V2_TESTNET`.

   Then approve the environment.
8. **Check the result.** The workflow uploads `v2-testnet-bootstrap-receipt-<run>`, which must
   show `PASS`. Status `AMBIGUOUS` or `FAILED_RECONCILE_REQUIRED` means: do not rerun. Reconcile
   from the published plan's transaction hashes first.

## After a PASS

Each of these is its own gate, done by Claude Code unless marked.

- **Pin the gate.** Done in #304: `v2-ckd-gate-261007.youtick-dev-v3.testnet` with the
  `v1.signer-prod.testnet` domain 2 key.
- **Deploy the relayer and payment service.** See [Workers](#workers).
- **Deploy the Bridge on Market V2.** See [Bridge](#bridge).
- **Owner:** send a little NEAR and Circle testnet USDC (from Circle's testnet faucet) to the
  relayer account, for gas and invite credits.
- **Local acceptance.** The shared NEAR Auth testnet client only allows `http://localhost:3000`,
  so run `apps/web` there with the V2 variables (`apps/web/README.md`).
  - Purchases need E7 (checkout and the VAT service).

## Workers

`.github/workflows/deploy-v2-testnet.yml` deploys two Workers from the exact `main` commit. The
release logic is `scripts/v2-testnet-release.mjs`.

| Worker | Domain |
|---|---|
| `youtick-relayer-v2-testnet` | `relayer-v2-testnet.youtick.net` |
| `youtick-payment-service-v2-testnet` | `pay-v2-testnet.youtick.net` |

What the workflow does:
- **Prepare job** (no secrets):
  - builds both Workers with `wrangler deploy --dry-run`;
  - writes the deployed `wrangler.toml`: entry `index.js`, `workers_dev` and preview URLs off, and
    no `NEAR_RPC_URL` var;
  - dry-runs the exact deploy command;
  - attests the files.
- **Deploy job** (environment `v2-testnet`):
  - verifies the attestations and checksums;
  - checks on chain that the relayer key is a full-access key of `v2-relayer-261007` and that the
    VAT key equals Market V2 `get_vat_public_key({ key_version: 1 })`;
  - deploys each Worker with `--domain`;
  - runs a smoke test and writes `v2-testnet-workers-receipt-<run>`.
- **Modes:**
  - `closed`: every route answers 503.
  - `acceptance`: both Workers accept only `http://localhost:3000`.
- **Public vars** (fixed in the script):
  - the V2 accounts, the pinned gate and the shared NEAR Auth testnet client;
  - the device-link limits (decision O12): `DAILY_DEVICE_LIMIT=1000` and
    `TICKET_DAILY_DEVICE_LIMIT=6`. Without them the relayer's `/v1/devices` routes answer
    `devices_disabled`.
- **Smoke test:**
  - a CORS preflight from the allowed origin, and a refused foreign origin;
  - for the relayer, an unknown device-link id must return 404 `device_request_not_found`
    (this proves the device routes are on; nothing is signed);
  - for the payment service, an unknown publication must return 404 (this proves the RPC works
    and the VAT key is registered).
- **No rollback.** A failed smoke marks the receipt `FAILED` and leaves the new version live. Deploy
  `closed` to shut both Workers.

### Owner steps

1. **Add the environment secrets.** Add these to GitHub environment `v2-testnet`. Pipe each value
   so it is never printed:
   ```bash
   jq -r .private_key ~/youtick-v2-testnet-keys/relayer.json | gh secret set V2_RELAYER_PRIVATE_KEY --env v2-testnet --repo 4rmus/youtick
   jq -r .private_key ~/youtick-v2-testnet-keys/vat.json | gh secret set V2_VAT_SIGNER_PRIVATE_KEY --env v2-testnet --repo 4rmus/youtick
   openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' | gh secret set V2_RELAYER_ADMIN_TOKEN --env v2-testnet --repo 4rmus/youtick
   ```
   Then add these three in the GitHub UI:
   - `V2_CLOUDFLARE_ACCOUNT_ID`;
   - `V2_CLOUDFLARE_API_TOKEN`: Workers Scripts edit, Workers Custom Domains (or Routes) and DNS
     edit on `youtick.net`, and since W3 **D1 edit** (the deploy job applies the read-model
     migrations; without it the job stops with Cloudflare error 7403 before any Worker is touched);
   - `V2_NEAR_RPC_URL`: a dedicated HTTPS testnet RPC, not `rpc.testnet.near.org`.

   Keep a copy of the admin token offline. It is needed for `POST /internal/invites`.
2. **Fund the relayer.** Send Circle testnet USDC from the faucet to
   `v2-relayer-261007.youtick-dev-v3.testnet`. It already has 5 NEAR for gas.
3. **Run the workflow.** Start *V2 Testnet Workers* on `main` with these inputs, then approve the
   environment:
   - `sha` and `ci_run_id`: the current main commit and its CI run;
   - `mode`: `acceptance`, or `closed` to shut the Workers;
   - `card_path`: leave `auto` for Sandbox on localhost or select `off` to disable card checkout;
   - `confirmation`: `DEPLOY_V2_TESTNET_<mode>`.

## Bridge

The protected `deploy-v2-testnet-bridge.yml` workflow targets the media account.
Use the exact reviewed main SHA, its successful push CI ID, the neutral operator
method set and a separate environment approval for each operation. Keep the
other testnet Workers on the same revision. Select `card_path=off` during migration and recovery.

### Stream Bridge migration

The destination is `youtick-stream-bridge-v2-testnet.kocoinci.workers.dev`.
Preserve the 261215 Market, Bridge signing account, epoch 2, object names,
admission limits, stored schemas and signed message bytes. The historical
`V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN` authenticates YouTick operations.
It grants no Stream API access.

1. Verify the [four archived records](#four-bridge-broadcasts-from-december-17)
   and the closed Workers. Check the exact source version in the approval
   summary. Run `retire-predecessor` in `closed` mode with Stream off and
   `compare`. Type `RETIRE_V2_TESTNET_PREDECESSOR_9bfe60b3-4063-4c61-a0b4-dc696268c245`.
   The operation checks all six counts on the original services, replaces the
   pinned Worker with HTTP 410, defers existing alarms and detaches its secrets.
   Require a RETIRED receipt, no cron and no remaining secret bindings.
2. Run `transfer` in `closed` mode, Stream on, webhook preflight `provider`.
   Type `TRANSFER_V2_TESTNET_STREAM_261215`. The workflow verifies retirement,
   checks the on-chain authority and moves the single Stream webhook only from
   the verified source URL. It reads back the new signing secret in the protected
   job. The [transfer migration](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/)
   moves `LivepeerControl` to `StreamControl`. Never create an empty destination
   class first. Verify the transferred archive, admission and catalog counters,
   DISABLED health, configured Stream and HTTP 503 on upload and playback.
3. Run the [queue check](#closed-testnet-queue-check) against the destination.
   Require six zeros. Wait at least five minutes from final predecessor retirement
   before opening. Run `deploy` with `acceptance`, Stream on, `provider` and
   `DEPLOY_V2_TESTNET_BRIDGE_acceptance`. Keep using `provider` until the owner
   independently updates the GitHub webhook secret. Open the three testnet Workers
   for localhost acceptance only. Follow [the upload and playback checks](testing.md#local-run-against-the-v2-testnet).
   Verify a new signed webhook timestamp separately from publication and playback.

For emergency closure run `deploy` with `closed`, Stream off and
`DEPLOY_V2_TESTNET_BRIDGE_closed`. The job requires no RPC preflight or new
signing material. Verify both disabled routes and close the other Workers.
To reopen, first deploy `closed` with Stream on and `provider` again.
After an interrupted transfer, inspect both versions, namespace ownership and
the webhook before retrying. A completed webhook move is never repeated by the
transfer. Keep the original Worker retired. Do not roll back across the class
transfer, delete storage, replay the bootstrap or activate two signers.

### Recover the December 18 Stream publication

Only for the paid 261215 job with SHA-256 of its job ID starting with
`e71476e7`. Do not pay again, upload a replacement, repeat the transfer or
replay the bootstrap. Read the final Market job and publication first. If
already published, verify the matching publication and let the catalog catch up.

1. Keep catalog ingestion running. Deploy the Bridge with `deploy`, `closed`,
   Stream on, `neutral` and webhook preflight `provider`. Verify the closed
   version and the disabled upload and playback routes.
2. On the same approved main revision, select `recover-publication` with
   those closed settings and `RECOVER_STREAM_PUBLICATION_e71476e7`. Require
   exactly one unpublished job and one unresolved publication broadcast with
   no invalid records. The original job alarm can only retry its saved signed
   bytes after checking the job, final publication, transaction and operator
   key. No new signing, public operations or scheduled releases are enabled.
3. Allow up to 15 minutes for the next existing job alarm. A deployment receipt
   only verifies the release. Verify the final job is `Published`, the exact
   publication is active and the catalog has caught up. Stop on conflicting
   state. To disarm recovery, deploy ordinary `closed` again with Stream on.
4. Verify recovery is absent. Close the other Workers on the same revision
   with cards off. Require a fresh six-zero queue report before ordinary
   localhost acceptance. Keep cards off. Never delete the pending record.

### NEAR Auth creators (E5b, decision D11)

A creator who signed in with Google or a passkey uploads from their implicit account: the fee
goes through the relayer (`POST /v1/uploads`, a plain `create_paid_job` with no sponsor quote),
and the Bridge admits the upload only if that account is in `MEDIA_CREATOR_ALLOWLIST`. The
list is static in this phase:

1. The creator redeems the invite code on `/invite`; the web shows the account id (64 hex
   characters).
2. Confirm it with the relayer: `GET /internal/invited-accounts/<account id>` with the admin
   token must report the invite as paid.
3. Add the account id to `NEAR_AUTH_CREATOR_ALLOWLIST` in `scripts/v2-testnet-bridge-release.mjs`
   (the test refuses anything but a 64-character hex id), merge the PR and deploy `acceptance`
   again. One deploy per added creator; a signed attestation from the relayer replaces this list
   after the Gala.

Sponsored uploads stay off: the V2 upload path needs no Bridge quote and no sponsor relay.

## Milestone W3: read model and `release_expired`

The *V2 Testnet Workers* workflow deploys a third Worker, the read model of Market V2, and the
*V2 Testnet Bridge* workflow binds the Bridge to its database and schedules the 30-day release.

| Worker | Domain |
|---|---|
| `youtick-market-read-model-v2-testnet` | `read-v2-testnet.youtick.net` |

What differs from the V1 read model:
- **Own D1 database** `youtick-market-read-model-v2-testnet`. Its id is the repository variable
  `V2_READ_MODEL_D1_ID`; both release scripts refuse the V1 testnet id and a missing variable, so
  **every Bridge deploy after W3 needs the variable set**.
- **Bundle and config.** Built with the Bridge's wrangler (`--cwd read-model`), as on the public
  testnet; the repository `read-model/wrangler.toml` is sanitized to `index.js`, the V2 database
  and the fixed vars: `VIDEO_ENVIRONMENT=v2-testnet`, `READ_MODEL_CONTRACT_ID` and
  `MARKET_CONTRACT_ID` = Market V2, `READ_MODEL_START_BLOCK_HEIGHT=272905000` (Market V2's first
  job, publication and ticket events of 2026-10-13 come after it; the bootstrap-only governance
  events before it are not indexed), `READ_MODEL_WEB_ORIGIN=http://localhost:3000` (the V2
  instance is the only one that accepts a plain-HTTP origin), one-minute cron, backfill off.
  `READ_MODEL_NEAR_RPC_URL` is the `V2_NEAR_RPC_URL` secret.
- **Scanner (W3.5).** `v2-testnet` reads only the blocks with Market V2 events, found through
  FastNEAR's transaction index, and moves the watermark over the blocks between them (details in
  `read-model/README.md`). The W3.4 linked scan of every block could not keep up: free neardata
  answers 30 blocks a minute and the chain makes about 100 (2026-10-14: 40 blocks in 3 minutes
  against 320, every run ending `neardata_unavailable`). Each run logs `escrow.matched`, which
  compares Market V2's escrow at the watermark with the purchased crypto tickets in D1; a mismatch
  means the index missed an event and the affected release waits.
- **Migrations** `read-model/d1/0001` to `0010` travel in the attested packet and the deploy job
  applies them with `wrangler d1 migrations apply --remote` before the Workers go out; wrangler
  skips the ones the database already records.
- **Modes.** `closed`: `READ_MODEL_ENABLED` and `READ_MODEL_INGESTION_ENABLED` off, health says
  `DISABLED`. `acceptance`: both on; the smoke test expects `/__health` to report `ENABLED`,
  `testnet`, Market V2, the start block and `ingestionEnabled: true`.
- **Bridge.** The Bridge release adds `[[d1_databases]] MARKET_READ_MODEL` (same database) and
  `[triggers] crons = ["*/15 * * * *"]`; `MARKET_V2_RELEASE_ENABLED` is now a mode flag (`true` in
  acceptance). Every 15 minutes the Bridge reads up to 25 purchased crypto tickets older than 30
  days whose publication is not taken down from `market_v2_tickets` and sends `release_expired`
  through the operator outbox. Nothing is due until 2026-11-12 at the earliest.

### Owner steps (W3)

1. **Create the database** (provider write; wrangler is signed in locally):
   ```bash
   cd workers/stream-bridge && npx wrangler d1 create youtick-market-read-model-v2-testnet
   ```
   Copy the `database_id` from the output.
2. **Record the id** as a repository variable (not a secret; it is not sensitive):
   ```bash
   gh variable set V2_READ_MODEL_D1_ID --repo 4rmus/youtick --body "<database_id>"
   ```
3. **Deploy the Workers:** *V2 Testnet Workers* on `main` in `acceptance` (same inputs as W1;
   the packet now lists three Workers and the D1 migrations run in the deploy job).
4. **Deploy the Bridge:** *V2 Testnet Bridge* on `main` in `acceptance`, so the Bridge gets the
   binding and the cron.
5. **Check:**
   - `https://read-v2-testnet.youtick.net/__health` → `stage: ENABLED`, `contractId` Market V2,
     `startBlockHeight: 272905000`, `ingestionEnabled: true`;
   - `https://read-v2-testnet.youtick.net/v1/publications` with `Origin: http://localhost:3000`
     → the `lp-bcc8f530…` publication once the scanner has passed block 272924271 (about two
     hours after the first run at 150 blocks a minute); until the first run commits a watermark
     the endpoint answers 503 `read_model_unavailable`;
   - the ticket row, from the owner's machine (remote D1 read, approval):
     ```bash
     cd read-model && npx wrangler d1 execute youtick-market-read-model-v2-testnet --remote --command "SELECT ticket_id, status, purchased_at_ms, settled_at_ms FROM market_v2_tickets"
     ```
     expected: one `watched` ticket of 2026-10-13;
   - Bridge logs: `market_v2_release_failed` must not appear; `market_v2_release_scheduled`
     appears only once a ticket is 30 days old.

### Read model stall, 2026-10-26

After the M1.5 move the media-account read model rescanned from block `272905000` into an empty
D1 and stopped at block `272925231` (an event block of 2026-10-13): `/__health` said `ENABLED`, but
`/v1/publications` never listed `lp-fd581713…`. The sparse scanner wrote the two discovered event
blocks, then asked `READ_MODEL_NEAR_RPC_URL` for the coverage height's header. A regular RPC node
keeps only a few epochs, answers `UNKNOWN_BLOCK` for older heights, and the scanner read that as
a skipped height: every run ended without a write and without an error. The old-account instance
never hit this because it started when its start block was recent.

The fix reads the coverage block from neardata (archival, already the event-block source) and
fails a run with `read_model_header_unavailable` after ten unreadable heights. Catch-up runs at up
to 100,000 blocks a minute; while the watermark is older than the RPC node's history, the escrow
check reports `matched: null` with `read_model_rpc_unavailable`.

Owner steps after the fix is on `main`:
1. Run *V2 Testnet Workers* on that `main` commit in `acceptance`, with the same `card_path` as the
   last run (the workflow deploys all three Workers). No D1 write by hand: the watermark moves on
   from `272925231`.
2. Check `/v1/publications` (Origin `http://localhost:3000`): the watermark climbs every minute and,
   within about half an hour, `lp-fd581713…` appears and the watermark is within a few hundred
   blocks of final. Worker logs show `escrow.matched: true` once it is caught up.

## Refund rule (2026-10-14)

Owner decision 2026-10-10: USDC tickets follow the card provider's refund rule (technical
failure, content not as described, takedown; no change-of-mind refunds). Contract, protocol,
Bridge, read model and web follow it on `main` (`contracts/market-v2/README.md`, "Settlement").

- **On testnet since 2026-10-14.** The deployed Market V2 (`v2-market-261007.youtick-dev-v3.testnet`)
  was moved to this rule through the self-upgrade path (owner-signed, see "Refund acceptance").
  Before that it ran the earlier rule: a watch paid the creator, and the buyer refunded an
  unwatched ticket alone with `refund_unwatched`.
- **Both codes are safe for the consumers.** The Bridge plays `watched_in_escrow` tickets and
  releases them after 30 days. The read model treats a `ticket_watched` event without `settled`
  (earlier code) as settled and one with `settled: false` as still in escrow.
- **Earlier tickets after the upgrade.** Crypto tickets the earlier code settled stay `watched`:
  they play, and they are never refunded or released. Unwatched tickets keep their escrow and
  fall under the new rule.
- **Upgrade order.** Deploy the read model, then the Bridge and the web, then upgrade the
  contract. An old Bridge refuses `watched_in_escrow` tickets, and an old read model marks every
  watch as settled, so the release job would skip those tickets (recoverable: `release_expired`
  is open to anyone and D1 can be rebuilt).
- **Upgrade moment.** Freeze the Bridge first and execute the upgrade only when no
  `mark_watched` or `refund_unwatched` receipt is pending. The new code no longer has
  `on_creator_payout`, so a creator push that fails across the upgrade would not be credited. A
  pending refund callback still restores its ticket (`restore_status` absent means `purchased`).
- **Refund requests.** The web page signs a `refund_ticket` request (recipient: the buyer's own
  account, valid 7 days) and posts it with the buyer's description to the payment service inbox
  (`POST /v1/refund-requests`); without the inbox it falls back to an e-mail to
  `contact@youtick.net`. youtick replies within 72 hours. The page offers the request until day 27,
  so a decision fits in the 30-day window. For a taken-down video the ticket shows "This video was
  removed" and "Get your money back" with no deadline and no description to write; the owner
  refunds those with `refunds.mjs approve-takedowns` (no review).
- **Operator tool.** `workers/payment-service/scripts/refunds.mjs` (`list`, `approve`, `decline`,
  `record`) runs on the owner's machine with `REFUND_ADMIN_TOKEN` in the environment. `approve`
  signs `refund_ticket` with `~/youtick-v2-testnet-keys/payment_operator.json`; that key never goes
  to Cloudflare or GitHub. Details: `workers/payment-service/README.md`.

### Owner steps (refund inbox)

1. Create the D1 database `youtick-payments-v2-testnet` in the Cloudflare account and set its id
   as the repository variable `V2_PAYMENTS_D1_ID` (the release refuses the all-zero placeholder
   and the V1 read-model id, and requires an id different from `V2_READ_MODEL_D1_ID`).
2. Generate a token of 32–256 characters from `[A-Za-z0-9_-]` (for example
   `openssl rand -hex 32`), store it in your password manager and add it as the `v2-testnet`
   environment secret `V2_REFUND_ADMIN_TOKEN`. It must differ from `V2_RELAYER_ADMIN_TOKEN`.
3. Run *V2 Testnet Workers* on the merged `main` commit. It applies
   `workers/payment-service/migrations` to the new database before deploying.
4. Check: `REFUND_ADMIN_TOKEN=… node workers/payment-service/scripts/refunds.mjs list` prints
   `No pending refund requests.`

### Refund acceptance, 2026-10-14 (PROVIDER, testnet)

Before the inbox existed; the request went through the e-mail fallback and the command line.

| Step | Evidence |
|---|---|
| Purchase on the upgraded Market V2 | ticket `7041fe9f…b9fa` (publication `lp-bcc8f530…`, buyer `37729f76…23d9`); escrow 0 → 5000000 |
| First play | `ticket_watched` with `settled: false`; status `watched_in_escrow`; escrow stays 5000000; creator, tax and platform balances unchanged |
| Refund request | web "Request a refund": `refund_ticket` signature valid ~168 h |
| Operator refund | `refund_ticket` tx `9DnzFAJjxjX2xsi6K3ZbESRUjp2RKxvLu45ntYAUzngf` by `v2-payments-261007…`; `ft_transfer` 5000000 and `ticket_refunded`; ticket `refunded`, 0 devices; escrow 0; buyer USDC 3558333 → 8558333 |

Contract upgrade the same evening (self-upgrade path, owner-signed): code hash
`Y3N2FUdLQYosZp8LSR7fYdGHAo15wvo3UEavBaSPrXz` = CI WASM sha256 `07f3ad22…b489` of `f0a73bf`; the
E5b ticket of 2026-10-13 stays `watched`. Not yet shown: `release_expired` on a watched ticket
(earliest 2026-11-13).

### Refund inbox acceptance, 2026-10-15 (PROVIDER, testnet)

| Step | Evidence |
|---|---|
| Inbox ready | #329 (`89b5737`); D1 `youtick-payments-v2-testnet` `9a8f4b05-325f-4348-bca4-e2357c9da9f5`; Workers runs 38630374991 (migration `0001` applied) and 38633161197 (new `V2_REFUND_ADMIN_TOKEN`), both PASS |
| Operator tool | `refunds.mjs list` printed `No pending refund requests.` with the owner's admin token |
| Purchase and play | local web `89b5737`; ticket `823ad1ac…e555`, `watched_in_escrow`, escrow 5000000 |
| Request | "Request a refund" posted to the inbox; `list` showed it |
| Approve | `refunds.mjs approve` with the payment operator key file, confirmed with `REFUND`; tx `6rJYVE4DdAWj26fRA2Dw4RkDNzadRh2YqSvS7TQFKEDY` by `v2-payments-261007…`: `ft_transfer` 5000000 and `ticket_refunded`; ticket `refunded`, 0 devices, escrow 0, buyer USDC back to 8558333; the tool recorded the request as refunded |

The owner keeps the admin token and the payment operator key file backed up: without them no
refund can be listed or sent. `decline` was not run against the live inbox.

### Takedown refund acceptance, 2026-10-15 (PROVIDER, testnet)

| Step | Evidence |
|---|---|
| Upload | local web `19fba6d` (#331); creator `37729f76…` uploads `lp-eb0d11d0-8d41-48c5-9816-b3a5015f658d`, `ACTIVE` 11:35 UTC, fee 0.5 USDC (platform 1208333 → 1708333) |
| Purchase and play | ticket `20024216…2751`, `watched_in_escrow`, escrow 5000000 |
| Takedown | guardian `GOVERNANCE_DECISION` `acceptance-takedown-20261015` at 11:54; publication `TAKEDOWN`, ticket stays in escrow; the other publication `lp-bcc8f530…` stays `ACTIVE` |
| Request | web "Get your money back" (no deadline, no description) posted to the inbox |
| Approve | `refunds.mjs approve-takedowns`, one `REFUND` confirmation; tx `AK3bR79SPYy1BDEBgbc9khGqkaM8y8ZeCUqu4ZJwCbm4` by `v2-payments-261007…`: `ft_transfer` 5000000 and `ticket_refunded`; ticket `refunded`, 0 devices, escrow 0; buyer USDC 3058333 → 8058333; creator and tax balances unchanged |

### E8.0 upgrade and card operator key, 2026-10-15 (PROVIDER, testnet)

Owner-signed; command sheet kept outside the repository. The card path stays off.

| Step | Evidence |
|---|---|
| Artifact | main CI run 38746374767 (`647f2bb`, #333); `SHA256SUMS` and `gh attestation verify` (`ci.yml@refs/heads/main`); `youtick_market_v2.wasm` sha256 `f64a5d37f86a71c4cab6e6fd394b8127a387c23bddea91c7f185d9d010161c3d`, 502746 bytes |
| Freeze | guardian `freeze_bridge` 15:37 UTC → `bridge_frozen: true` (block 273203714); escrow 0 |
| Propose | admin `propose_code_upgrade` → pending `f64a5d37…1c3d`, timelock 0 (block 273204527) |
| Execute | `execute_code_upgrade` signed by `youtick-dev-v3.testnet` (the admin's 0.19 NEAR does not cover the call); code sha256 `f64a5d37…1c3d`, hash `HaR4aT4zVJwvjcY1SfnrsRzUwgp2oW3oBUDRhZLmdvM2`; no pending upgrade; governance state unchanged; storage 509007 → 509408 bytes; reserve headroom 0.80592 NEAR, `reserve_covered: true` |
| Unfreeze | admin `request_bridge_unfreeze` + `unfreeze_bridge` → `bridge_frozen: false` (block 273205472) |
| Card operator key | `add-key` on `v2-payments-261007…` signed with its full-access key: `ed25519:CcjcZpiL1eHCdZYLJbCJWFeSpyDpXWZmM8XpdKAZZmmy`, `FunctionCall` to `v2-market-261007…`, methods `issue_card_ticket`, `void_card_ticket`, allowance 1 NEAR (block 273208028). The owner keeps the key file as `~/youtick-v2-testnet-keys/payment_operator_card_fc.json`; it becomes `PAYMENT_OPERATOR_PRIVATE_KEY` only when the card path is enabled (E8.3) |

Not yet shown: an `issue_card_ticket` or `void_card_ticket` call on the new code, and the payment
service reading a real `reserve_exhausted` RPC failure.

## MC cutover: provider-neutral Market V2 names

> Historical October migration. Do not repeat this procedure for the 261215 deployment.

Status: `RUN` on 2026-10-22 (PROVIDER, testnet); see
[MC and Stream cutover record](#mc-and-stream-cutover-record-2026-10-22-provider-testnet). The
steps below are kept as the procedure that was followed. Owner decision OD6 renames the Market V2 surface (gate
MC): profile id `paid-media-livepeer-v1` → `paid-media-v1`; `finalize_livepeer_publication` →
`finalize_publication`; `suspend_livepeer_sales` → `suspend_sales`; `takedown_livepeer_publication`
→ `takedown_publication`; `LivepeerPublicationSubmission` → `PublicationSubmission`. Storage
prefixes, the Borsh layout and `MARKET_STATE_VERSION` (3) are unchanged, so this is a same-layout
upgrade: `migrate` only clears the pending record (sandbox test
`self_upgrade_reverts_a_failed_migrate_then_deploys_the_proposed_code`, LOCAL_TEST).

**Precondition (satisfied by gate M2-G0 once it is merged):** the Bridge renames its outbox
methods and profile checks. A Bridge built before M2-G0 calls `finalize_livepeer_publication` and
`suspend_livepeer_sales` and checks `paid-media-livepeer-v1`; against the upgraded Market every
finalize and suspension would fail. The commit deployed in step 7 must therefore contain M2-G0.
The Bridge instance is the media-account one (owner decision 2026-10-22, after milestone M1.5,
gate M1.5-G3, with fresh Durable Object state); it moves to that account before the cutover from a post-MC `main` commit that predates M2-G0 (the Bridge code still signs the legacy method names; the release preflight accepts the legacy operator-key set during the transition, `OPERATOR_KEY_SET=any`, see "Media account (2026-10-22)"), and only step 7 deploys the M2-G0 commit to it. An M2-G0 Bridge started before
step 5 fails its preflight with `operator_key_not_on_chain` and, at runtime, with
`runtime_not_configured`. The pre-MC publications keep playing because the M2-G0 Bridge accepts
both profile ids on stored publications (the contract never rewrites a stored `profile_id`).

Bridge lockstep as implemented in M2-G0 (`workers/stream-bridge/src/index.ts`, keyed on
`isMarketV2(env)`; V1 keeps every V1 name; LOCAL_TEST only, no provider or testnet run):
- Profile id: new upload intents and `/internal/finalize` submissions accept only
  `marketProfileId(env)` (`paid-media-v1` on V2). `/v2/playback-tokens` accepts both ids on V2;
  `/v3/playback-tokens` never checked the profile id. The public-testnet policy reads, the V1
  sponsored request parser, the control-envelope domain `youtick.paid-media-livepeer-v1.control`
  and the JSON-RPC ids keep the V1 strings.
- Method names: `finalizeMethod(env)` / `suspendMethod(env)` sign `finalize_publication` /
  `suspend_sales` on V2; the operator key check requires exactly `finalize_publication`,
  `suspend_sales`, `mark_watched`, `release_expired`. Stored records of either generation stay
  valid for `operator-outbox-status` and the archive (`operator-outbox-archive.ts`, D1 `0011`).
- Sponsored and compact quotes: the V2 Bridge fails closed (`runtime_not_configured`); it never
  quotes or relays a compact upload, so no compact vector with the new id ships in this gate.
- Durable Object state under the old id (defensive; the media-account Bridge starts empty): an
  unpublished job (`AUTHORIZED`, `LEASED`, `PROVIDER_CREATE_PENDING`, `UPLOAD_READY`,
  `UPLOADING`, `PROCESSING`) becomes `UPLOAD_EXPIRED` on its next alarm or provider event; an
  `AUTHORIZED` job has no provider asset, so it is expired only when an alarm fires. A job
  holding a publication (`READY_VERIFIED`, `FINALIZE_QUEUED`, `FINALIZE_RETRY`) is never
  forwarded for finalization and never re-verified with the provider: it becomes
  `ONCHAIN_PUBLISHED` if that publication is final on chain, otherwise `UPLOAD_EXPIRED`.
  `CREATE_PENDING` and `CREATE_AMBIGUOUS` jobs are left untouched (`JOB_STATE_TRANSITIONS` has no
  `UPLOAD_EXPIRED` edge from them): no retry loop and no finalize; their admission reservation
  expires on its own. `ONCHAIN_PUBLISHED` jobs stay and keep reconciling. A confirmed
  `suspend_livepeer_sales` / `finalize_livepeer_publication` operator record is reported as done;
  an unconfirmed suspension is re-signed as `suspend_sales`; an unconfirmed legacy finalization
  returns `outbox_conflict`.

**Do not deploy post-MC `main` to V2 testnet before the cutover.** A *V2 Testnet Workers* run
would ship a relayer that sends `paid-media-v1` to the old contract (every upload refused and
refunded), and a *V2 Testnet Bridge* run stops at `operator_key_not_on_chain`. Until the cutover
a hotfix waits, or is deployed from a pre-MC commit with the fix cherry-picked onto it.

Exception for the move (M1.5-G3): the Bridge and the read model may be deployed from a post-MC `main` commit that predates M2-G0, because the Bridge release preflight accepts the legacy operator-key set during the transition. The *V2 Testnet Workers* run of that move also redeploys the relayer with `paid-media-v1`, so V2 uploads are refused (fee returned by the relayer) from that run until the cutover completes: schedule the move and the cutover back to back.

The bootstrap is single-use and is never re-run.
`workers/stream-bridge/scripts/v2-testnet-bootstrap-policy.json` is now a template for a fresh
environment with the new method names, not the executed policy: the 2026-10-08 run used the file
as merged in #303 (`9592674`, sha256
`1607887c0af91217abc09ac8c0aa809d11da4fdca9504ddb6f44537646db4a96`).

Migration `0011` lives in the shared `read-model/d1` directory, so the Preview and V1 read-model
databases also apply it on their next release. That is harmless: it keeps every row and still
accepts the V1 method names their Bridges write.

Order, each step with its approval class (project rules: NEAR transactions, deploys and
live-data writes need the owner):

| # | Step | Approval |
|---|---|---|
| 1 | Pick the merged `main` commit that holds MC and M2-G0. From its CI run take the V2 runtime artifact, check `SHA256SUMS` and `gh attestation verify` (`ci.yml@refs/heads/main`), and note the `youtick_market_v2.wasm` sha256. Also confirm that the rollback WASM is still retrievable: the E8.0 artifact of CI run 38746374767 (`647f2bb`), `youtick_market_v2.wasm` sha256 `f64a5d37f86a71c4cab6e6fd394b8127a387c23bddea91c7f185d9d010161c3d`, downloaded and hash-checked. Do not start if it has expired | none (read-only) |
| 2 | First require an empty operator outbox on the Bridge instance currently serving V2 testnet (after milestone M1.5 that is the media-account host; today `https://bridge-v2-testnet.youtick.net`): `GET /v1/operations/operator-outbox-status` with the Bridge operator bearer token (the `operator-outbox-status.yml` workflow targets Preview only) must show `confirmedRecords == totalRecords` (this implies `invalidRecords: 0`), so no record is `PENDING`, `RESERVED`, `SIGNED` or `BROADCAST`. An in-flight `mark_watched` also blocks and is merely conservative: a non-confirmed `mark_watched` / `release_expired` record counts as invalid there, and confirmed ones are deleted. The endpoint covers only the operator Durable Object, not the per-job Durable Objects holding `FINALIZE_QUEUED` / `FINALIZE_RETRY` jobs or their `outbox:<job>:suspend-sales` records, so also confirm that no upload is in flight (`/v1/operations/admission-status`). Then guardian `freeze_bridge`; check `bridge_frozen: true`. Every Bridge method (`finalize_*`, `suspend_*`, `mark_watched`, `release_expired`) now fails, so no first play settles during the window | NEAR transaction (owner-signed) |
| 3 | Admin `propose_code_upgrade { code_sha256 }` with the step 1 hash; testnet timelock 0 | NEAR transaction (owner-signed) |
| 4 | `execute_code_upgrade` with the raw WASM as input (as in E8.0, signed by `youtick-dev-v3.testnet` if the admin lacks NEAR). Check: code hash equals step 1, `get_pending_code_upgrade` is `null`, `get_governance_state` unchanged apart from the freeze, `get_publications_count` unchanged, `get_publication` of `lp-bcc8f530…` still `ACTIVE` | NEAR transaction (owner-signed) |
| 5 | On `v2-bridge-261007…`, signed with its management full-access key, one transaction with `DeleteKey ed25519:BDyHUFs1wbkaQJQ2Tq4AcyJWHanaC8j4spLQRwAKiYed` then `AddKey` of the same public key as `FunctionCall` to `v2-market-261007…` with `finalize_publication`, `suspend_sales`, `mark_watched`, `release_expired` and allowance 0.5 NEAR. Re-adding the same public key keeps `V2_BRIDGE_NEAR_OPERATOR_PRIVATE_KEY` unchanged (no secret write); the key's nonce restarts, and the Bridge reads it from chain | NEAR transaction (owner-signed) |
| 6 | *V2 Testnet Workers* on the step 1 commit (same `mode` and `card_path` as before). It applies D1 migration `0011_operator_outbox_neutral_methods.sql` to `youtick-market-read-model-v2-testnet` and deploys the relayer that sends and checks `paid-media-v1`. `0011` rebuilds `operator_outbox_archives` with every row kept and accepts both the old and the new method names; the V2 Bridge does not write that table (`OPERATOR_OUTBOX_ARCHIVE_ENABLED=false`) | deploy + D1 write (environment approval) |
| 7 | *V2 Testnet Bridge* on the step 1 commit in `acceptance`. The preflight now requires the step 5 key | deploy (environment approval) |
| 8 | Admin `request_bridge_unfreeze` + `unfreeze_bridge`; check `bridge_frozen: false` | NEAR transactions (owner-signed) |
| 9 | Acceptance: a new upload from the local web at the step 1 commit (job `profile_id` `paid-media-v1`), Bridge `finalize_publication`, purchase, first play (`mark_watched`); and playback of `lp-bcc8f530…` (stored V1 id) | testnet NEAR transactions and Livepeer writes (owner) |

Effects to expect:
- A job still `Authorized` under `paid-media-livepeer-v1` cannot be finalized. The contract
  would let its creator `restart_paid_job` it under `paid-media-v1`, but neither the web nor the
  relayer implements that call, and a NEAR Auth creator has no wallet to sign it. Such jobs are
  therefore abandoned (owner accepted for testnet content); their upload fee is not returned.
- Between steps 4 and 6 the deployed relayer still sends `paid-media-livepeer-v1`; the Market
  rejects it and the USDC transfer is returned. Keep the window short or run step 6 right after
  step 4.
- Rollback: the same steps 2-4 with the previous WASM (E8.0, sha256 `f64a5d37…1c3d`) and step 5
  with the old method names, then the previous Workers and Bridge commits. `0011` stays; it
  accepts both names.
- **Rollback is a one-way door after the first `paid-media-v1` finalize.** The rolled-back
  contract accepts only `paid-media-livepeer-v1`: a `paid-media-v1` job can no longer be
  finalized or restarted, and the pre-MC Bridge refuses to play publications stored under
  `paid-media-v1`. Roll back only before step 9's first finalize, or accept that those
  publications become unplayable.

Evidence today: LOCAL_TEST only (contract unit, integration and sandbox tests; protocol vectors;
relayer, web, read-model and release-script tests). No step above has run.

## Card path on testnet (E8.3)

In **V2 Testnet Workers**, the default `card_path=auto` selects Cleeng Sandbox for
`acceptance` and keeps cards off in `closed` and `preview`. The default release mode
remains `closed`. Explicit `sandbox` requires `acceptance`. Explicit `off` disables cards
for that deployment. Each run resolves the setting again and records `sandbox` or
`off` in the approval summary and manifest.

- **What `sandbox` sets:** `CARD_PATH_ENABLED=true`, `PAYMENT_OPERATOR_ID=v2-payments-261215.youtick-dev-v3.testnet`,
  `CLEENG_ENVIRONMENT=sandbox` and `CLEENG_PUBLISHER_ID=154746265` (the owner's Cleeng sandbox
  account, created 2026-10-15), plus four secrets.
- **Every release** ships the `CardOperator` Durable Object (migration `v1`) and a `*/5` cron; both
  do nothing while the card path is off. The payments D1 migrations (`0002_card_orders.sql`) are
  applied by the same idempotent step as the refund inbox.
- **Preflight.** The existing `V2_PAYMENT_OPERATOR_CARD_PRIVATE_KEY` secret supports a single
  key or a comma-separated list of two to four distinct keys on the same operator account.
  Every key must target only the configured Market V2. Ticket-only keys allow exactly
  `issue_card_ticket` and `void_card_ticket`. Studio payments require both `issue_card_upload`
  and `void_card_upload` in addition on the first key. Additional keys require positive
  allowances and ticket-only scope. Account owners approve and provision keys separately.
  Allocate an aggregate gas budget across keys. Verify D1, RPC and subrequest capacity
  for up to 40 orders per alarm before enabling parallel sends. For rollback to an older
  Worker, return to a single primary key through the protected process, preserving
  pending hashes, D1 and the operator object. Reconcile outstanding orders before retiring keys.
- **Coordinated upgrade:** keep new uploads closed while updating the catalog consumers, Market
  code, relayer, Bridge, payment service (including migration 0005) and Web to the same fee policy.
  Preserve the Market state and existing payment database. Confirm the operator scope and allowance
  before enabling sandbox checkout. The owner signs the Market upgrade and key changes separately.
- **Studio acceptance:** use a creator with zero USDC and `NEXT_PUBLIC_V2_CARD_RAIL=sandbox`.
  Confirm $5 through 10 GB, then $0.50 per started GB up to 20 GB. Confirm the signed sandbox sale,
  final `CARD_USD` job, creator key approval, interrupted transfer recovery and Stream publication.
  Reverse a separate unpublished job and verify it cannot publish. Reconcile both orders against
  the ledger. A published reversal requires manual review and preserves viewer tickets.
- **Smoke:** an unsigned `POST /webhooks/card` must answer `401 invalid_webhook` with the card path
  on and `503 card_path_disabled` with it off.

### Stage 4.4 private viewer acceptance (261215)

Keep `private_login` off by default. Reserve a dedicated testnet relayer for
the localhost rehearsal. Never interrupt a legacy client or run a second signer
for the same account. Before any release, confirm a separately authorized private
`youtick-card-recovery-v2-testnet` Worker and an independently verified
[restore drill](architecture/managed-card-recovery.md#custody-and-recovery-drill).
Its protected provisioning is outside this workflow. Configure the same testnet
Market, NEAR Auth client, localhost origin and public fingerprint on that Worker.
The protected environment variable `V2_PRIVATE_TICKET_FINGERPRINT` holds only the
public pin. Never give this job a root. Back up and verify any earlier V1 root
before the relayer release overwrites its obsolete binding with a disabled marker.

1. Verify the reviewed main CI artifacts and current Market and gate identities.
   Follow the closed Workers, closed Bridge and [fresh queue check](#closed-testnet-queue-check)
   sequence. Preserve payment data, operator permissions and pending operations.
2. The private viewer path works with the existing Market. To verify packed storage
   on testnet, obtain separate owner approval and signatures for the Market upgrade.
   Pause purchases and freeze the Bridge, check no transfers or callbacks are pending,
   and use the attested Market WASM for the existing self-upgrade. Verify state version
   4, the code hash, cleared upgrade, balances, reserve, publications and old tickets
   before reopening. Use only version 4 compatible recovery code. Never bootstrap again.
3. Use the same reviewed SHA for Bridge acceptance and Workers acceptance. Select
   `card_path=sandbox` and `private_login=true` on Workers only. Verify the receipt's
   public `private_key_fingerprint`, rejected CKD and new USDC ticket requests,
   and the private route's empty-body response. These checks do not prove sign-in.
4. Build the [private localhost client](testing.md#local-run-against-the-v2-testnet)
   using that public fingerprint, device linking on and crypto off. No old test-ticket
   recovery is expected. With explicit approval for one new Sandbox sale and full
   reversal, check one ticket, two browsers, removal, sign-in, explicit re-link and
   playback. Confirm the refund disables new playback on both devices, clears devices
   and reverses the creator share once. Reconcile uncertain outcomes before any retry.
   No real card, Studio upload approval or live payout belongs in this rehearsal.
5. Stop on a mismatched identity or fingerprint. A closed Workers release disables
   private login and omits the service binding. Preserve both root generations,
   backups and the original object. Do not use old clients for the trial.

### Creator earnings and manual review on localhost

The protected Workers workflow applies pending payment migrations through 0011 before deploying.
Migration 0009 adds ticket refund evidence for new deliveries. Verify a new, payment-matched
full refund without an operator report. Keep the original Stage 3 transactions closed.
Reconcile legacy charges against provider records.
Use the same approved revision for both deployments. In the `v2-testnet` environment:

- `V2_CARD_EARNINGS_TOKEN` is a dedicated random secret (32–256 base64 or base64url
  characters). The Sandbox payment service and acceptance Bridge share this read-only
  permission. Never reuse an operator credential. Rotate it on both services together.
- `V2_CARD_PAYOUT_REVIEWER_ID` retains the stable 64-character audit ID for the
  Sandbox payment service. It cannot authorize a review. The legacy workflow
  leaves `CARD_PAYOUTS_ENABLED=false` and omits the old login client from this
  service. The direct flow needs independent Google and passkey pins and verified
  beneficiary versions. See [manual card payouts](architecture/direct-identity.md#manual-card-payouts).
  Migrations 0010 and 0011 add payout requests, proof digests and counters.
  They do not activate either route or alter previous payment records.

Check the allowed localhost origin and a rejected origin on both report routes.
With the legacy Sandbox workflow, an empty JSON POST to `/v1/payout-review`
must return 503. Verify a real reviewer login separately only with approval. Never enter a receipt
without evidence of the matching transfer. The local backup drill does not back up D1.

### Stage 3 acceptance on 2026-12-21

[Workers](https://github.com/4rmus/youtick/actions/runs/50785722959) and
[Bridge](https://github.com/4rmus/youtick/actions/runs/50785733321) ran revision
`0cef3e3` in localhost acceptance with Cleeng Sandbox. Both test tickets played.

| Testnet check | Result |
|---|---|
| USDC refund | PASS. The operator returned 5 test USDC once. The ticket became `refunded`, with no devices. |
| Automatic card revocation | FAILED. Cleeng charged TRY 263.51 for the USD 5 offer. After the full Sandbox cancellation, a new playback token was issued and the video played again. |
| Manual reconciliation | PASS. The payment-bound TRY confirmation produced one refund debit and one `card_ticket_voided` event. Both ticket tabs removed playback. Studio showed zero remaining share and commission for both sales. |

The signed refund notice matched the payment and amount but supplied no currency.
The service stored `XXX` and `review_required`. For this test only, the operator
matched the cancelled provider transaction to its original charge and used the
recorded notification time because a separate refund time was unavailable.
Do not repeat either refund. A future automated acceptance run must verify a full
reversal without the manual report, reject new playback and keep ambiguous or
partial refunds out of the automatic void path. See the TRY fallback test in
`workers/payment-service/src/cleeng.test.ts`.

### Card upload upgrade on 261215

The original 261215 Market uses a byte-based USDC price. Upgrade the existing Market
before reopening this revision. Both Studio and the relayer now expect 5 USD or 5 USDC
through 10 GB and 0.50 per additional started GB. Existing paid jobs keep their fee.

1. Verify the approved main CI checksums and attestations. Deploy the Bridge closed
   with Stream configured and the other Workers closed with cards off. Require a
   [fresh queue check](#closed-testnet-queue-check) with six zeros.
2. The owner pauses purchases, freezes the Bridge and upgrades the Market in place
   through `propose_code_upgrade` and `execute_code_upgrade` with the verified WASM.
   Check the final code hash, pending upgrade, published jobs, tickets and balances.
3. On the payment account, replace the existing ticket key permission in one atomic
   transaction. Keep the same public key, Market receiver and remaining allowance.
   Allow exactly the two ticket and two upload methods listed above.
4. While the Workers are closed, the owner unfreezes the Bridge and unpauses purchases.
   Require `get_card_upload_fee` to return 500 cents for the small test file and check
   the operator allowance before enabling localhost acceptance. Verify the Sandbox
   webhook and use a fresh local web build from the same revision.
5. On interruption, check final state before any retry. Preserve orders and the
   original upload job. Never rerun bootstrap or charge a paid upload again.

### Closed testnet queue check

After verifying the closed Workers and Bridge receipts for the same revision,
run **Actions → V2 Testnet Queue Check → Run workflow** on `main`. Approve
the `v2-testnet` environment for that run. There are no inputs. The protected
job uses the existing Bridge operator and refund admin secrets for their
respective GETs. It cannot deploy, sign or modify any orders.

Review the six counts in the run summary. Only a successful `PASS` run
produces a one-day `v2-queue-check-<run>-<attempt>` artifact containing
`queue-check.json`. Use this fresh report alongside the owner signing tool.
`BLOCKED` means work remains. `UNPROVEN` means the check could not verify both
responses. Neither result authorizes an upgrade. Never reuse an earlier report.

- The Stream Bridge serves `/v1/operations/queue-status` with the existing media
  operator permission. Verify the target Market and epoch 2. Check `activeUploads`
  (stored reservations), `unpublished` (catalog jobs without a matching publication),
  `unconfirmed` (operator records outside confirmed state) and `invalid` (a subset).
  An unmatched job can be expired or still finalizing. Inspect it before proceeding.
  For up to six unconfirmed operator records, the closed Bridge also returns the method,
  stored state and final NEAR transaction result without identifiers. It checks the hash,
  signer, Market, call and arguments. `INVALID` denotes a malformed record. `NO_HASH`,
  `UNKNOWN` and `MISMATCH` leave the result unverified. Neither `SUCCESS` nor `FAILURE`
  changes the record or clears the gate. Check final Market state before reconciliation.
- The payment service serves `/internal/queue-status` with the existing refund admin
  permission. Check `paid` (including bound or in-flight payments) and `void_pending`
  (including issued orders with a recorded reversal). No Cleeng session is created.

Proceed only if both responses match the expected deployment and all counts are zero.
Treat unavailable data, an uninitialized catalog or an incomplete scan as unknown.
These checks cover recorded work. They cannot account for undelivered provider callbacks.
Preserve the original records and reconcile any findings before changing permissions.

### Voided watch from December 23

The closed Bridge operation `archive-voided-watch` is limited to the one December 23
watch whose payload digest starts with `9212c3a7`. Use it only with specific approval
on the reviewed main SHA, Stream enabled, provider preflight and confirmation
`ARCHIVE_VOIDED_WATCH_9212c3a7`. It leaves mutations and public access closed.
The protected deploy first checks the existing queue. An empty queue needs no write.
Only a sole unconfirmed watch matching the pinned minute, signed action, operator
permission, unused nonce, final voided card ticket and empty device list can move.
The operator atomically retains the original record with the final evidence. It
does not classify the missing receipt as a successful transaction or send it again.

Require the closed receipt, then the regular six-zero queue check. On an uncertain
result, stop and reconcile before retrying. Normal deployments disable this route.

### Four Bridge broadcasts from December 17

The [incident check](https://github.com/4rmus/youtick/actions/runs/50030009519)
reported one watch and three sales suspensions. The
[protected review](https://github.com/4rmus/youtick/actions/runs/50101565784)
found one superseded watch and three retired-Market outcomes.
[Reconciliation](https://github.com/4rmus/youtick/actions/runs/50101846733)
archived all four original records and their evidence. The
[original queue check](https://github.com/4rmus/youtick/actions/runs/50102085160)
then reported six zeros. The incident write route is retired. The destination
queue check requires the original archive digest and four records on the
261215 Market. Obtain fresh counts before opening.

### Owner steps (E8.3)

Each value goes from a file to GitHub; none is printed. All files live in `~/youtick-v2-testnet-keys`.

1. **Reference secret** (32 random bytes, never rotated while card orders are open):
   ```bash
   (umask 077 && openssl rand -hex 32 > ~/youtick-v2-testnet-keys/card_reference_secret)
   ```
2. **Register the webhook** (a Cleeng sandbox write; it returns the signing secret once):
   ```bash
   node workers/payment-service/scripts/cleeng-webhook.mjs register --token-file ~/youtick-v2-testnet-keys/cleeng_sandbox_publisher_token --secret-out ~/youtick-v2-testnet-keys/cleeng_sandbox_webhook_secret
   ```
   It subscribes `https://pay-v2-testnet.youtick.net/webhooks/card` to `transactionCreated` and
   `paymentRefunded`. Deliveries fail until the card path is deployed; nothing is sold before that.
3. **Environment secrets** (`v2-testnet`):
   ```bash
   jq -j .private_key ~/youtick-v2-testnet-keys/payment_operator_card_fc.json | gh secret set V2_PAYMENT_OPERATOR_CARD_PRIVATE_KEY --env v2-testnet --repo 4rmus/youtick
   tr -d '\n' < ~/youtick-v2-testnet-keys/card_reference_secret | gh secret set V2_CARD_REFERENCE_SECRET --env v2-testnet --repo 4rmus/youtick
   tr -d '\n' < ~/youtick-v2-testnet-keys/cleeng_sandbox_publisher_token | gh secret set V2_CLEENG_PUBLISHER_TOKEN --env v2-testnet --repo 4rmus/youtick
   tr -d '\n' < ~/youtick-v2-testnet-keys/cleeng_sandbox_webhook_secret | gh secret set V2_CLEENG_WEBHOOK_SECRET --env v2-testnet --repo 4rmus/youtick
   ```
4. **Deploy** *V2 Testnet Workers* on the merged `main` commit with `mode: acceptance`,
   `card_path: sandbox` and confirmation `DEPLOY_V2_TESTNET_acceptance`, then approve the
   environment. A later `acceptance` release can leave `card_path` at `auto`. To disable cards,
   select `off` and omit `NEXT_PUBLIC_V2_CARD_RAIL` from the local web build.
5. **Acceptance walk:** the local web (docs/testing.md) with `NEXT_PUBLIC_V2_CARD_RAIL=sandbox`; pay
   with Cleeng's sandbox test card; the ticket counts only when `get_ticket` shows it with rail
   `card`.


The bootstrap is covered by `workers/stream-bridge/scripts/v2-testnet-bootstrap.test.mjs`
against a simulated chain (LOCAL_TEST), and its workflow ran with `PASS` on testnet (PROVIDER).
The Workers release is covered by `scripts/v2-testnet-release.test.mjs` with a simulated chain,
Wrangler and Workers (LOCAL_TEST); its workflow ran with `PASS` on 2026-10-11 (PROVIDER). The
Bridge release is covered by `scripts/v2-testnet-bridge-release.test.mjs` in the same way
(LOCAL_TEST); its workflow ran with `PASS` on 2026-10-12 (PROVIDER). A workflow `PASS` counts
as PROVIDER (testnet) evidence only. It is never mainnet evidence.

### E5b acceptance, 2026-10-13 (PROVIDER, testnet)

Run from `http://localhost:3000` (docs/testing.md, "Local run against the V2 testnet") with
the relayer at `938e706`, the Bridge at `c463f04` and Market V2 `v2-market-261007…`:

| Step | Evidence |
|---|---|
| Google creator (`37729f76…c23d9`) pays the upload fee | relayer `/v1/uploads` 200 at 18:07:21 UTC; USDC 5.1 → 4.6; job `lp-bcc8f530-a21d-4413-9812-8a544306ab82` `Authorized` with `fee_quote_hash: null` |
| Livepeer processes the 17 MB AV1 source | asset `c8337aa2-2d13-4d12-91bc-7d0f905dcde5`, `asset.ready` at 18:11:30; every V2 webhook delivery 2xx |
| Bridge publishes | operator key nonce +1; `get_publication` `ACTIVE`, playback `c8336t5rvxsr5dl3`, `published_at_ms` 1791915092282 (18:11:32) |
| Passkey buyer (`9db6cbd9…d21a`) buys the ticket | relayer `/v1/purchases` 200 at 18:47:37; USDC 21.4 → 16.4 |
| First play settles the escrow | operator key nonce +1 (`mark_watched`); creator USDC 4.6 → 8.558333, exactly the protocol split of a 5 USDC gross ticket (VAT 0.833334, platform 0.208333, creator 3.958333) |

Not covered by this walk: the upload resume after a closed tab, a refund, the 30-day release,
and anything on Preview, Production or mainnet. The first upload of the day
(`lp-ae49e444…`) is the stranded job described under "Webhook secret and tokens".

### W3 deploy, 2026-10-13 (PROVIDER, testnet)

| Step | Evidence |
|---|---|
| D1 created and recorded | `youtick-market-read-model-v2-testnet` (`66b1c905…`), repository variable set 19:36 UTC |
| Two Workers runs fail before any deploy | runs 38461890976 and 38463105753: `wrangler d1 migrations apply` → `code: 7403`; the V2 API token had no D1 permission (D1 edit added to the token, no secret change) |
| Workers run 38474775574 `PASS` (22:03 UTC) | migrations 0001–0010 applied; relayer `085a8378`, payment service `b76b0918`, read model `d8dc8dc6` with the `MARKET_READ_MODEL` binding and `schedule: * * * * *` |
| Read-model health | `/__health` → `ENABLED`, `testnet`, Market V2, `startBlockHeight 272905000`, `ingestionEnabled true` |
| First scan | not observed: the cron never fired in the first 32 minutes (no Cron Events, 0 subrequests) during the Cloudflare incident "Cron Trigger Activation Issues" (`cbvocc87nsne`, open since 15:18 UTC; new or modified schedules do not run). `/v1/publications` stayed 503 `read_model_unavailable` |
| Bridge acceptance deploy | not run yet (its new `*/15` cron would meet the same incident) |

Open after this walk: the first watermark and the `lp-bcc8f530…` publication in `/v1/publications`,
the `watched` ticket row, the Bridge binding and cron, and the 30-day release (earliest
2026-11-12).

### MC and Stream cutover record, 2026-10-22 (PROVIDER, testnet)

Transcribed on 2026-11-26 from the owner's cutover evidence note, which is kept outside the
repository. Nothing was re-read from the chain or the Workers for this transcription. Times are
UTC.

| Step | Evidence |
|---|---|
| Cutover commit | `0e6010a` (#360), main CI run 39827749561 `success`; the contract jobs were skipped because M3 did not touch `contracts/` |
| Artifact | `git diff dd44112 0e6010a -- contracts/` is empty, so the MC push CI run 39759849289 (`v2-contracts-dd441127…`) was used; `SHA256SUMS` 7/7 and `gh attestation verify` passed; `youtick_market_v2.wasm` sha256 `4edfd54d40a5fac9092d3da4464bcf9bfffd1eeaaa1c8a36deff5d54224ff0fd` |
| Before | code sha256 `f64a5d37…1c3d` (E8.0); `bridge_frozen: false`, `state_version: 3`, no pending upgrade; 2 publications |
| Operator outbox | not verified before the freeze (owner decision to continue). Read after the freeze: 4 records, 3 confirmed on chain and waiting only for the D1 archive, 1 failing schema validation with content not visible from the endpoint. The runbook criterion `confirmed == total` was not met |
| Freeze | `B2vodAh6ccDmJNwfW45Jth1wcj2dY2kc8CHipYM1C8zz`, block 274285551 → `bridge_frozen: true` |
| Propose | `3NTCTubYp3dFrijDNQJfB5D4Pajxjc2p8z2uPthzPiHX`, block 274285801; pending `4edfd54d…f0fd`, timelock 0 |
| Execute | `HAaGwpDiXzK5hbn9uWB55iQSUY96RucnSoTSgz1wiL6T`, block 274285860, signed by `youtick-dev-v3.testnet`; `code_upgraded`, `state_version: 3`; code sha256 `4edfd54d…f0fd`; no pending upgrade; still 2 publications, `lp-bcc8f530…` `ACTIVE` with `profile_id: paid-media-livepeer-v1` |
| Operator key | `7vGhtfS1A5DJd7QnsxR6LqCz1ar2oiUmRH8JjowGjRuF`: one transaction, delete-key and add-key for `BDyHUFs1…`; now `finalize_publication`, `suspend_sales`, `mark_watched`, `release_expired`, allowance 0.5 NEAR; the V1 names are gone. near-cli-rs 0.29.0 takes `--contract-account-id` and `--function-names` |
| Workers run 39833549956 | `FAILURE` before any deploy: the D1 migration step got `Authentication error [10000]` with the media account token. No Worker was deployed |
| Workers run 39839510694 | `SUCCESS` after the owner rolled the media deploy token (`acceptance`, `card_path: off`); both D1 steps "No migrations to apply"; relayer `9f44e81c-…`, payment service `4d34cdf1-…` (card webhook 503, off) and read model `f17a44d9-…` verified |
| Bridge `closed` run 39840491333 | `SUCCESS`; receipt `PASS`, `operatorKeySet: neutral`, Stream webhook binding and secret `matched`; version `3171f0f0-fc08-4162-9645-8410aea223cc`; health `DISABLED`, `mediaProvider.kind: stream`, `streamConfigured: true` |
| Bridge `acceptance` run 39846569198 | `SUCCESS`; receipt `PASS`; version `56dc5862-4494-4c2d-82df-e7489bc42431`; health `ENABLED`, upload, control plane, playback and operator mutations ready; allowed origin 204, denied origin 403, empty `/v3/playback-tokens` 400 |
| Unfreeze | request `AgkmpERetWarpK6XTbLVtoNgxGcpEvqAbHBo3WgXvjbe` (block 274296742), unfreeze `AvQjvVGFX6iZNuM7my5NXsJq1h738LhkX22zA8j57hb9` (block 274296773) → `bridge_frozen: false`; governance as before the cutover. Frozen from block 274285551 to 274296773 |
| Stream canaries | provider, reservation, playback, ladder and keys `PASS`; webhook `OPERATOR_CHECK` with five checks ok, and the Bridge's `lastWebhookAtMs` moved from `null` to `1792701249480`. A first webhook run failed on `lastWebhookAtMs: null` of a fresh Bridge, a canary defect fixed later in #378. The temporary signing key was deleted; nothing was left on the provider |

Not covered by this record: an upload, purchase and play on Stream. The first such walk was done
from the local web on 2026-10-26 and is not transcribed here; its fixes are in #365–#369 and #378.
Not shown anywhere yet: playback on iPhone Safari, the 30-day `release_expired` on a Stream
ticket, and anything on Preview, Production or mainnet.

## Media account (2026-10-22)

> Historical account setup. Use the current [Bridge procedure](#bridge) for 261215.

Step M1.5 of the Cloudflare Stream migration moves the Bridge and the read model into a separate
Cloudflare account, the "media" account. Both then serve from that account's `workers.dev`
subdomain. The owner decided this on 2026-10-22 (OD2, OD14, OD16, OD17, OD18). The relayer, the
payment service and the payments D1 stay where they are, with the same specs and configs. For
the relayer and the payment service, the `write-config` output before and after this change is
byte-identical.

| Worker | Cloudflare account | Host |
|---|---|---|
| `youtick-relayer-v2-testnet` | default (`V2_CLOUDFLARE_*`) | `relayer-v2-testnet.youtick.net` (unchanged) |
| `youtick-payment-service-v2-testnet` | default (`V2_CLOUDFLARE_*`) | `pay-v2-testnet.youtick.net` (unchanged) |
| `youtick-market-read-model-v2-testnet` | media `6caaaf27c430b5da0ce18f68f35c1dcb` (`V2_MEDIA_CLOUDFLARE_*`) | `youtick-market-read-model-v2-testnet.<subdomain>.workers.dev` |
| `youtick-stream-bridge-v2-testnet` | media (`V2_MEDIA_CLOUDFLARE_*`) | `youtick-stream-bridge-v2-testnet.<subdomain>.workers.dev` |

D1 `youtick-market-read-model-v2-testnet` moves to the media account. D1
`youtick-payments-v2-testnet` stays in the default account. The web keeps its origin.
`ALLOWED_ORIGINS`, `READ_MODEL_WEB_ORIGIN` and `LIVEPEER_JWT_ISSUER` do not change.

What the release tooling does now:
- **Media account constant.** `MEDIA_ACCOUNT` in `scripts/v2-testnet-release.mjs` holds the account
  id and the workers.dev subdomain. The subdomain is `kocoinci` (registered on the media account, read from the dashboard on 2026-10-22; until then it was the sentinel `<register-on-the-media-account>`)
  until the owner registers one. Every path that needs a media host stops with
  `media_account_unconfigured`. In both workflows that is the `check` command in the prepare
  job's build step, with the summary step as a second guard. So before M1.5-G2, neither workflow
  reaches environment approval.
- **Read model.** The deployed config sets `workers_dev = true` and `preview_urls = false`, and there
  is no `--domain`. The read model deploys with `MEDIA_CLOUDFLARE_*`. Every release deploys all
  three Workers, so the release checks the media account and this pair before its chain preflight
  and before any Worker deploys. A missing pair stops it with `media_credentials_missing`; a pair
  for another account stops it with `cloudflare_account_not_media`. The default pair must not be
  the media account (`cloudflare_default_account_is_media`). The read-model D1 migrations run with
  `V2_MEDIA_CLOUDFLARE_*`. The payments D1 migrations still run with `V2_CLOUDFLARE_*`.
- **Bridge.** The deployed config sets `workers_dev = true`, and there is no `--domain`.
  `CLOUDFLARE_ACCOUNT_ID` must be the media account. The smoke test calls the workers.dev host.
  The Livepeer webhook URL must be exactly `https://<bridge host>/v1/livepeer-webhooks`, or the
  release stops with `webhook_binding_mismatch`. (Superseded (2026-10-22, OD19): the V2 release checks
  the Stream webhook `https://<bridge host>/v1/stream-webhooks` instead, failing
  `stream_webhook_binding_mismatch`.) The Bridge workflow no longer fingerprints
  `https://youtick.net`: the Bridge is no longer in the `youtick.net` zone, so it cannot affect
  the root origin. *V2 Testnet Workers* still fingerprints it.
- **Environment URL.** The prepare job derives the Bridge's environment URL with `bridgeHost()`
  and passes it to the deploy job as the output `health_url`. The workflow holds no literal host.
- **Workers releases are all-or-nothing.** *V2 Testnet Workers* always deploys all three Workers.
  Until M1.5-G2 is done, the relayer and the payment service cannot be released on their own.

### Owner steps (M1.5-G2)

1. **Register the workers.dev subdomain** on the media account (dashboard, Workers & Pages).
   If no subdomain exists, wrangler asks for one interactively. The CI jobs are non-interactive,
   so a deploy without a subdomain fails. Then put the subdomain in
   `MEDIA_ACCOUNT.workersSubdomain` (`scripts/v2-testnet-release.mjs`) with a one-line commit on
   the open M1.5 branch.
2. **Create the read-model D1 in the media account.** Wrangler must be signed in to that account:
   ```bash
   cd workers/stream-bridge && CLOUDFLARE_ACCOUNT_ID=6caaaf27c430b5da0ce18f68f35c1dcb npx wrangler d1 create youtick-market-read-model-v2-testnet
   ```
   Before recording the id, confirm that this id belongs to the media account, for example with
   `wrangler d1 info youtick-market-read-model-v2-testnet` and the media credentials. The release
   checks only the id's format and refuses the V1 id (`read_model_d1_is_v1`). It cannot tell
   which account an id belongs to. Then record the id:
   ```bash
   gh variable set V2_READ_MODEL_D1_ID --repo 4rmus/youtick --body "<database_id>"
   ```
   Both workflows read this variable, so afterwards the old account's read model and Bridge can no
   longer deploy from them.
3. **Create the API token** in the media account, with the same scopes as the current
   `V2_CLOUDFLARE_API_TOKEN` (OD18), D1 edit included.
4. **Add the environment secrets** to `v2-testnet`. The account id is not sensitive, but the
   workflows read it as a secret:
   ```bash
   printf %s 6caaaf27c430b5da0ce18f68f35c1dcb | gh secret set V2_MEDIA_CLOUDFLARE_ACCOUNT_ID --env v2-testnet --repo 4rmus/youtick
   ```
   Add `V2_MEDIA_CLOUDFLARE_API_TOKEN` in the GitHub UI.
5. **Check the media account's Workers plan** at deploy time. The two Workers need Durable
   Objects (SQLite), D1 and two cron triggers: the read model every minute and the Bridge every 15
   minutes.

### Cutover order (M1.5-G3)

> Superseded (2026-10-22, OD19): the Studio steps below (the webhook repoint in step 3 and the Studio-era Bridge
deploys in step 4) no longer apply to the V2 Bridge; the first media-account Bridge deploy is the M2
build together with the MC cutover ("Stream cutover inputs (M2)"). Steps 1, 2, 4.1 and 5 stand.

Order matters. The old Bridge's release compares the Studio webhook URL with
`bridge-v2-testnet.youtick.net`. Once the webhook is repointed, an old-Bridge deploy fails with
`webhook_binding_mismatch`. So shut the old Bridge and drain its outbox first. Then repoint the
webhook, and only then deploy into the media account.

1. **Shut the old Bridge.** The old Bridge in the default account and the new one sign with the
   same NEAR operator key. Both would run the `*/15` `release_expired` scan, and their operator
   outboxes would race for nonces. Deploy the old Bridge `closed` before this change reaches
   `main`: after the merge, the workflows only target the media account. Otherwise, remove the
   old Bridge's cron trigger in the dashboard. Also stop the old read model's cron. Delete
   nothing until M4 reaches `PASS`.
2. **Drain and check the operator outbox.** Step 2 of the MC cutover shows the check. Leave no
   upload in flight. The Bridge's Durable Object state does not move between accounts: upload jobs
   and the operator outbox start empty in the media account.
3. **Point the Studio V2 webhook** (`f7a3992a-…`, OD17) at
   `https://youtick-livepeer-bridge-v2-testnet.<subdomain>.workers.dev/v1/livepeer-webhooks`.
   Use the dashboard or the API. Keep the events and the signing secret. Then read the webhook
   back and check two things: `url` is the new one, and `sharedSecret` still equals
   `V2_LIVEPEER_WEBHOOK_SECRET`. From now on the old Bridge receives no deliveries.
   > Superseded (2026-10-22, OD19): the repoint was done on 2026-10-22, but the V2 release no longer
   compares the Studio webhook or its `sharedSecret`; the Studio V2 webhook is retired with the
   Stream-only Bridge.
4. **Deploy into the media account:**
   1. Run *V2 Testnet Workers*. The read-model D1 migrations `0001`–`0011` apply to the new, empty
      database, and the read model rescans Market V2 from block `272905000`
      (`READ_MODEL_START_BLOCK_HEIGHT`).
   2. Run *V2 Testnet Bridge* `closed`. (Superseded (2026-10-22, OD19): cancelled: the first
      media-account Bridge deploy is the M2 build.)
   3. (Superseded (2026-10-22, OD19): cancelled: the first media-account Bridge deploy is the M2 build;
      the read-model catch-up condition still applies to its `acceptance` run.) Run *V2 Testnet
      Bridge* `acceptance` only after the read model has caught up. Its
      `/__health` must show ingestion current. `acceptance` turns on `MARKET_V2_RELEASE_ENABLED`,
      and the 30-day `release_expired` scan reads the read model's `market_v2_tickets`. The first
      release is possible on 2026-11-12. What the scan does against an incomplete read model is
      UNPROVEN.
   4. Set `NEXT_PUBLIC_MEDIA_BRIDGE_URL` and `NEXT_PUBLIC_MARKET_READ_MODEL_URL` to the two
      workers.dev URLs for the local run against the V2 testnet.
5. **Leave the old Workers disabled** in the default account until M4 reaches `PASS`.

### Operator key set during the MC transition

The transition is complete. Only `operator_key_set=neutral` is supported. The deployment
preflight checks that the operator key targets Market V2 and grants exactly
`finalize_publication`, `suspend_sales`, `mark_watched` and `release_expired`.
A legacy, mixed or incomplete set fails before deployment. The reviewed choice is recorded
in the attested manifest and the release receipt.

For parallel first plays, the protected `V2_BRIDGE_NEAR_OPERATOR_PRIVATE_KEY`
binding accepts the same pinned primary key followed by up to three comma-separated
watch-only keys. Each extra key must be distinct and registered on that Bridge
account with a positive allowance for only `mark_watched` on the same Market.
Provisioning, gas budgets and deployment require separate owner approval.
Keep the primary and epoch stable. Before changing the list, its order or rolling
back to a single key, close issuance and reconcile pending records with the
original signers. A different key cannot reuse a pending reservation or retry a
throttled broadcast. The existing closed queue inspection covers all signers.

Known gaps:
- The Bridge caches publication covers with `caches.default`. How that cache behaves on a
  workers.dev host is UNPROVEN; M1.5-G3 checks it.
- `SMOKE_DELAYS_MS` was sized for a new custom domain. Whether it fits a new workers.dev host is
  UNPROVEN.

Older sections and `docs/testing.md` still name `bridge-v2-testnet.youtick.net` and
`read-v2-testnet.youtick.net`. After the move those hosts are historical. The text gets fixed
once M1.5-G3 is done.

## Stream cutover inputs (M2)

> Historical setup. Use [Stream Bridge migration](#stream-bridge-migration) for the 261215 target. Never run the original webhook setup during a transfer.

Status: `RUN` on 2026-10-22 together with the MC cutover (PROVIDER, testnet); see
[MC and Stream cutover record](#mc-and-stream-cutover-record-2026-10-22-provider-testnet). Owner decision OD19 makes the V2 Bridge Stream-only: the
first Bridge deploy into the media account is the M2 build (Stream adapter and M2-G0 names) together
with the on-chain MC cutover. Cloudflare Stream lives in the same media account (`6caaaf27…1dcb`) as
the Worker, so `STREAM_ACCOUNT_ID` is that account id. The release no longer reads the Studio
webhook and deploys no `LIVEPEER_API_KEY`, `LIVEPEER_WEBHOOK_SECRET` or `LIVEPEER_JWT_PRIVATE_KEY`;
`V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN` stays (it is the Bridge operator token, not a Studio
secret). This supersedes the Studio steps of "Webhook secret and tokens" and of "Cutover order
(M1.5-G3)" step 3 for the V2 Bridge; the V1 pilot is retired.

Every step below is an owner action (provider write, GitHub secret write, commit or deploy). Run
the M0 proof round before step 3: its webhook proof (`stream-probe webhooks`) takes the account's
only webhook slot and deletes it at cleanup, which would remove the Bridge's webhook.

### Owner steps

1. **Stream API token.** Cloudflare dashboard, media account, Manage account → API tokens →
   Create token → Custom: permission *Account · Stream · Edit*, account resources *only the media
   account*. Store it at once: `gh secret set V2_STREAM_API_TOKEN --env v2-testnet` (paste at the
   prompt). In the shell for steps 2–4: `export STREAM_ACCOUNT_ID=6caaaf27c430b5da0ce18f68f35c1dcb`
   and `read -rs STREAM_API_TOKEN; export STREAM_API_TOKEN`.
2. **Signing key.** One `POST /stream/keys`; the response is shown once and holds the private
   half, so it goes to a 0600 file outside the repository and never to the terminal:

   ```bash
   umask 077; KEYS=$(mktemp)
   curl --fail -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$STREAM_ACCOUNT_ID/stream/keys" \
     -H "Authorization: Bearer $STREAM_API_TOKEN" -o "$KEYS"
   jq -r .result.id "$KEYS"                                     # STREAM_SIGNING_KEY_ID (step 6)
   jq -r .result.pem "$KEYS" | base64 -d | head -1              # format line only
   jq -r .result.pem "$KEYS" | base64 -d | openssl pkey -pubout | base64 | tr -d '\n'; echo   # STREAM_SIGNING_PUBLIC_KEY (step 6)
   ```

   If the format line is `-----BEGIN PRIVATE KEY-----` (PKCS8):
   `jq -j .result.pem "$KEYS" | gh secret set V2_STREAM_SIGNING_KEY_PEM --env v2-testnet` (`-j`: no trailing newline).
   If it is `-----BEGIN RSA PRIVATE KEY-----` (PKCS1, which Web Crypto in the Bridge cannot import
   and the release refuses with `stream_signing_key_pkcs1`), convert it first:
   `jq -r .result.pem "$KEYS" | base64 -d | openssl pkcs8 -topk8 -nocrypt | base64 | tr -d '\n' | gh secret set V2_STREAM_SIGNING_KEY_PEM --env v2-testnet`.
   Stream returned the PKCS1 form on 2026-10-22 (key `a9f988cd…`; M0-P8/U24 closed, PROVIDER), so the
   conversion is the normal path. Then `rm -P "$KEYS"`.
3. **Webhook.** One `PUT /stream/webhook` to the Bridge's workers.dev URL. Stream issues the
   signing secret in the response, so it goes straight to GitHub:

   ```bash
   SECRET=$(curl --fail -sS -X PUT "https://api.cloudflare.com/client/v4/accounts/$STREAM_ACCOUNT_ID/stream/webhook" \
     -H "Authorization: Bearer $STREAM_API_TOKEN" -H 'Content-Type: application/json' \
     -d '{"notificationUrl":"https://youtick-livepeer-bridge-v2-testnet.kocoinci.workers.dev/v1/stream-webhooks"}' \
     | jq -er .result.secret) && [ ${#SECRET} -ge 16 ] && printf %s "$SECRET" | gh secret set V2_STREAM_WEBHOOK_SECRET --env v2-testnet; unset SECRET
   ```

   Deliveries before the Bridge deploy fail; nothing uploads to Stream before it. Every later PUT
   issues a new secret: rotation is PUT, `gh secret set`, then a Bridge deploy, with a gap in
   between (a two-secret overlap does not help on Stream unless M0-P4 shows the old secret
   surviving). `V2_STREAM_WEBHOOK_SECRET_PREVIOUS` is optional and normally unset.
4. **Customer code.** Already recorded: `7v4my51gigdqb5jn` (host
   `customer-7v4my51gigdqb5jn.cloudflarestream.com`, dashboard read of 2026-10-22,
   `claudedocs/stream-m0-pano-kanitlari-2026-10-22.md`); committed in `STREAM.customerCode` on
   2026-10-22 (nothing left to do in step 6 for it). To read it again from any video of the media account:
   `curl --fail -sS "https://api.cloudflare.com/client/v4/accounts/$STREAM_ACCOUNT_ID/stream?limit=1" -H "Authorization: Bearer $STREAM_API_TOKEN" | jq -r '.result[0].playback.hls' | sed -E 's#^https://customer-([a-z0-9]+)\.cloudflarestream\.com/.*#\1#'`.
   It is a public value (the web build carries it too).
5. **Canary signing key and video ids** (for the M4-G2 canaries `playback` and `ladder`). Mint a
   separate canary key, never the Bridge's, and keep `{id, pem}` in a 0600 file outside the
   repository (the canaries refuse a key file inside it):

   ```bash
   umask 077; CANARY_KEY=~/.youtick-stream-canary/key.json; mkdir -p "$(dirname "$CANARY_KEY")"
   curl --fail -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$STREAM_ACCOUNT_ID/stream/keys" \
     -H "Authorization: Bearer $STREAM_API_TOKEN" | jq '{id: .result.id, pem: .result.pem}' > "$CANARY_KEY"
   jq -r .id "$CANARY_KEY"   # the canary key id, to delete it later
   ```

   `--uid` is a ready video of the media account (for example the first acceptance upload, or a
   sample uploaded for M0 with `--keep`); `--other-uid` is a second ready one (optional, a random
   uid is used otherwise). List ready videos with
   `curl --fail -sS "https://api.cloudflare.com/client/v4/accounts/$STREAM_ACCOUNT_ID/stream?limit=20" -H "Authorization: Bearer $STREAM_API_TOKEN" | jq -r '.result[] | select(.readyToStream) | .uid'`.
   After the canaries, delete the key (`DELETE /stream/keys/<id>`) and the file. Then
   `unset STREAM_API_TOKEN`.
6. **One-line commits** on the milestone branch (or the next PR), each a public value:
   - `scripts/v2-testnet-bridge-release.mjs`, `STREAM.customerCode`: done on 2026-10-22 (`7v4my51gigdqb5jn`);
     the `<record-after-first-upload>` sentinel is only for a different media account.
   - same file, `STREAM.signingKeyId` and `STREAM.signingPublicKey` together: done on 2026-10-22 (key
     `a9f988cd…`); for another media account replace `<create-with-post-stream-keys>` in both (one without
     the other fails `stream_signing_key_incomplete`).
   - `scripts/v2-testnet-release.mjs`, relayer `UPLOAD_PROFILE_HASH_ALLOWLIST`: done on 2026-10-22
     (M3) with the `hash` of `protocol/paid-media-v1/stream-profile.json`
     (`1128da32…ea5f4c64`; `node scripts/check-paid-media-v1.mjs` prints it). It takes effect with
     the cutover's *V2 Testnet Workers* run (MC cutover step 6): from that run on, only a web build
     with `NEXT_PUBLIC_V2_MEDIA_PROFILE=stream` (and `NEXT_PUBLIC_STREAM_CUSTOMER_CODE`,
     docs/testing.md) can start a V2 upload; a build that sends another hash is refused by the
     relayer with `profile_not_allowed` before any fee is paid.
7. **Check the constants** offline: start *V2 Testnet Bridge* with `stream_enabled=true`; its
   prepare job fails on any remaining sentinel (`stream_*_unconfigured`). Reject the environment
   approval to stop there. The secret, key and webhook checks run only in the deploy job, and a
   deploy job that passes them **deploys a Worker version** (in `closed` mode a `DISABLED` one):
   it is not a dry check. Run it as MC cutover step 7 below, after steps 2–5 (outbox drained,
   Bridge frozen, contract upgraded, operator key swapped to the `neutral` set): before step 5 a
   run pinned to `operator_key_set=neutral` stops with `operator_key_not_on_chain`. The active
   procedure now requires a verified webhook secret. Follow the
   [transfer steps](#stream-bridge-migration) for the 261215 Market.

### Deploy order on the cutover

The MC cutover table above stays, with these changes:

- Step 6 (*V2 Testnet Workers*) runs on the commit that carries the relayer allowlist (step 6 of
  "Owner steps" in this section), so the relayer accepts only the Stream descriptor hash from then
  on.
- Step 7 becomes two *V2 Testnet Bridge* runs on the same commit, both with
  `operator_key_set=neutral` and `stream_enabled=true`: first `closed` (all Stream checks; it
  deploys a `DISABLED` version whose smoke requires `streamConfigured: true`), then `acceptance` (smoke requires `streamConfigured: true` and the `stream`
  block in `/__health`). `acceptance` with `stream_enabled=false` is refused
  (`acceptance_requires_stream`).
- After step 8 (unfreeze), the M4-G2 Stream canaries with `STREAM_CANARY_MUTATIONS=true`
  (`docs/testing.md`, Stream Bridge): `canary:stream:webhook` with
  `--bridge-health-url https://youtick-livepeer-bridge-v2-testnet.kocoinci.workers.dev/__health`
  first, then provider, reservation, playback, ladder and keys. The webhook canary's video
  carries no `meta.jobId`, so it passes only if the Bridge advances `stream.lastWebhookAtMs` for
  every validly signed delivery, routable or not; a reachable `/__health` without that field
  fails the canary.

Effects to expect: with the OD3 defaults (`STREAM_MAX_DURATION_SECONDS` and
`STREAM_RESERVATION_SECONDS_BUDGET` both `7200`) only one Stream upload can be open at a time, so
a second creator who starts an upload while another is open is refused with `reservation_budget`.
That is the routine denial until the owner raises the budget (a commit to
`STREAM.reservationSecondsBudget`, at most what the 1,000-minute storage allows) and redeploys.
`STREAM_MAX_DURATION_SECONDS` accepts 1..7200 only, the descriptor cap the Bridge enforces.
Old Studio videos and uploads are retired. With `stream_enabled=false` the release
passes no Stream credentials and application media operations remain closed.
The Stream canaries are documented in [Testing](testing.md#stream-bridge).
