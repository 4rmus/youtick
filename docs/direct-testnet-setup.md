# Direct-01 phone trial

This runbook covers `.github/workflows/setup-direct-testnet.yml`. It targets only
`https://direct-01-testnet.youtick.net`, the five child accounts in
`protocol/youtick-market-v2/direct-testnet.json`, and the corresponding
`youtick-direct-01-*` Workers. Never run the spent V2 bootstrap, change the
shared Stream webhook, point the local sandbox at these services, or publish
its test issuer.

## Approvals and inputs

Use a reviewed current main commit and the successful push CI run for that
exact SHA. The run must have retained and attested Market V2. The workflow
checks the source, workflow, run attempt and signature. A fresh dispatch
builds an attested packet and publishes a digest before approval. Do not
rerun a failed setup. Inspect the receipt and final state first.

Keep required reviewers on the GitHub `v2-testnet` environment. Limit
deployments to main in environment settings. Review the stage, SHA, budget,
provider charges, public bindings, owner keys and rollback plan before
authorizing an action. Use separate approvals for account setup, provider
changes, each dispatch and acceptance. The owner performs real NEAR
signatures. Use only synthetic card data. There is no mainnet or payout step.

Use repository **variables** for public inputs. These can appear in build
artifacts. Never put private material in them.

- `DIRECT_01_PINS` is a JSON object with exactly ten distinct public
  `ed25519:` values. Use `marketOwner`, `relayerOwner`, `bridgeOwner`,
  `paymentsOwner`, `taxOwner`, `relayer`, `bridge`, `payments`, `vat` and
  `quote`. The first five are management keys held by the owner. Each
  operator has its own limited key. Preserve the serialized pins between stages.
- Keep `V2_PAYMENTS_D1_ID` and `V2_READ_MODEL_D1_ID` unchanged. The
  inventory matches those names and IDs to their accounts. No legacy
  database contents are read or migrated.
- Leave `DIRECT_01_RESOURCES` unset for provisioning. Store the verified
  receipt's `resources` object afterwards, including `payments`, `catalog`,
  `queue`, `dlq` and `subscription`. The pinned reconciliation below
  uses the five verified `created` IDs as its expected values.
- Leave `DIRECT_01_VERSIONS` empty for the first closed deployment.
  For each later stage supply the current six Worker versions from the
  preceding receipt. The workflow checks 100% traffic and never changes
  a different deployment. After a partial failure reconcile each version
  before preparing a close.
- For login, `DIRECT_01_SETTINGS` is a JSON object with `googleClientId`
  matching `DIRECT_GOOGLE_CLIENT_ID`, `streamCustomerCode` matching the
  existing media account and `ticketFingerprint`, the 64 lowercase hex
  SHA-256 of the new raw 32-byte ticket root. Keep these stable. Verify
  backups and restoration of the root and the direct identity registry.
- For acceptance also add `creatorIds` (one to ten explicit Studio IDs),
  `startBlockHeight` (confirmed Market initialization height as a decimal
  string), `cleengPublisherId` (Sandbox decimal string),
  `streamSigningKeyId` and `streamSigningPublicKey` (base64 of canonical
  SPKI PEM). Provision a new Stream signing key in the existing media
  account. Never reuse its legacy signing key.

Keep provider credentials in the protected environment only. Existing
Cloudflare account pairs use the `V2_CLOUDFLARE_` and
`V2_MEDIA_CLOUDFLARE_` prefixes with `ACCOUNT_ID` and `API_TOKEN`. The
primary pair needs Worker, domain and D1 permissions. The media pair needs
Worker, D1, Queue and event subscription access. Use the dedicated
`V2_NEAR_RPC_URL`. Limit all new secrets to the intended roles.

| Stage | New environment secrets, each prefixed with `DIRECT_01_` |
| --- | --- |
| Login and acceptance | `PRIVATE_TICKET_KEY_V1`, `RELAYER_PRIVATE_KEY` |
| Acceptance only | `VAT_SIGNER_PRIVATE_KEY`, `PAYMENT_OPERATOR_PRIVATE_KEY`, `NEAR_OPERATOR_PRIVATE_KEY`, `CARD_REFERENCE_SECRET`, `CARD_EARNINGS_TOKEN`, `CLEENG_PUBLISHER_TOKEN`, `CLEENG_WEBHOOK_SECRET`, `MEDIA_OPERATOR_TOKEN`, `STREAM_API_TOKEN`, `STREAM_SIGNING_KEY_PEM` |

The owner, guardian, administrator and quote private keys never enter
Actions. Only the private recovery Worker receives the ticket root. Only
the two direct services share the aggregate card earnings read credential.
Keep card payout, USDC, CKD and Studio key recovery disabled. Use an
independent Cleeng Sandbox endpoint for `transactionCreated` and
`paymentRefunded` at `https://pay-direct-01-testnet.youtick.net/webhooks/card`.
Do not overwrite a legacy delivery or use a production publisher.

## Diagnose an incomplete provision

Keep sales paused. A `reconcile_provisioning` receipt with an empty `created`
map means no create was confirmed. The first payment database request may
still have reached Cloudflare. Never repeat a write based on that map.

1. Inspect the receipt and job log. The optional `failure` field identifies
   the stage, check, reason, HTTP status and first bounded numeric provider
   error code when available. A later page also includes its page number.
   For example, `preflight / media_queues / http` points to a list request.
   `payments / create_payments / transport` leaves the first write uncertain.
   Older receipts cannot establish which check failed.
2. With separate owner approval for this read and no setup in progress,
   dispatch `.github/workflows/check-direct-testnet-resources.yml` on the
   reviewed current main. Supply `sha`, the successful main push `ci_run_id`
   and `CHECK_DIRECT_01_RESOURCES` as the confirmation. Review the
   `v2-testnet` request. The check uses the same two Cloudflare account
   and token pairs as setup. Its requests are restricted to paginated GETs
   for both D1 lists, media queues and media event subscriptions. It has
   no SQL, message consumption, webhook, Worker or NEAR operation.
3. Confirm the inventory step ran and check the summary even on failure.
   A skipped job provides no evidence. A name marked `present` needs
   owner reconciliation. It proves neither ownership nor a valid setup.
   `unknown` means the list or legacy identity could not be verified.
   Review the reported check, access scope and response format. Other
   lists are still checked independently. Never post raw responses, URLs,
   headers or tokens in an issue.
4. `clear: true` requires complete lists, both legacy identities and all
   five names absent. It describes the current inventory only. It cannot
   establish historical state or write permission. No result authorizes a
   retry, resource adoption, deletion or the next setup stage.

### Queue response checks

Cloudflare documents optional `success` and `errors` fields on
[queue lists](https://developers.cloudflare.com/api/queues/methods/list/)
and [queue creation](https://developers.cloudflare.com/api/queues/methods/create/).
The inventory reports the names of these fields in `queueOmissions` when
omitted from otherwise readable pages. For queue lists and creates only,
`errors: null` requires explicit `success: true` and the same result checks
as an empty error list. The inventory flags `queueErrorsNull: true` if it
reads this form on any page. An explicit failure, a nonempty error list or
any other invalid error field still stops setup. For `invalid_errors`,
`errorsType` identifies the JSON type without exposing the value. Other
APIs keep their strict response checks.

For queue response failures, `missing` lists known absent field names when
available. It never copies provider values or arbitrary field names. For
example, `missing_result` and `null_result` both leave queue presence
unknown. Only an actual array with verified pagination, counts and row
identities can establish absence. A create still needs the requested name
and a valid distinct queue ID. Preserve confirmed IDs and reconcile any
ambiguous write before authorizing another operation.

### Reconcile the direct-01 queue postcheck

Run `53049366078` created all five resources and failed the queue identity
check after creation. Preserve its failed status. Never replay provision.
Only this run, its original main SHA and the reviewed SHA-256 digest of
`receipt.json` are eligible for `reconcile`. A partial create, another
failure or a different receipt requires separate review.

1. Independently compare every name and ID with the provider, including
   the disabled subscription's destination and event set. With owner
   approval set `DIRECT_01_RESOURCES` to the exact `created` object from
   that receipt. Keep `DIRECT_01_VERSIONS` empty and the same owner pins.
2. On the reviewed new main with its successful push CI, dispatch
   `reconcile` with `previous_run_id=53049366078` and
   `DIRECT_01_RECONCILE`. Review the protected request. This stage checks
   the paused Market, both legacy anchors, all five current resources,
   no producers or consumers, six absent Workers and two empty schemas.
   Only read-only checks are performed, including a D1 SQL schema count.
   It cannot migrate, deploy, enable delivery or create resources.
3. Require a successful run and a `reconciled_disabled` receipt with
   the original `sourceRun`, matching IDs and no Worker versions.
   With separate approval use this new run as the predecessor for
   `closed` on that same main SHA. All live checks run again before
   migration. Stop on any discrepancy or partial result.

## Stage order

Select one stage with its confirmation, e.g. `DIRECT_01_CLOSED`.
For closed, login and acceptance, also pass the preceding successful
setup run ID on the same main SHA. Keep the revision unchanged through
the trial. Preserve both the plan and the per-stage receipts.

1. **plan** creates unsigned instructions. Inspect `packet/near.json`
   and `packet/market.wasm`. Confirm the exact WASM hash, account absence,
   funding and current fees again before each signature. The [budget](architecture/direct-identity.md#funding-and-phone-acceptance)
   includes the five deposits and setup fees under 14 test NEAR. Each
   limited signer has a 0.20 test NEAR allowance within its balance.
   Create Market last. Keep creation, key, code and initialization actions
   in one transaction. Keep all public services off. The constructor starts
   open, so the guardian must pause immediately. Verify the pause and
   empty Market before the administrator enables direct Studio once.
   Stop before both unpause steps. Resolve an uncertain result by its
   transaction hash and final state before considering any new action.
2. **provision** verifies the paused Market, creates only absent databases
   and queues and registers a disabled Stream subscription. Review and
   record the IDs. This step creates billable resources if applicable.
3. **closed** requires successful provision or the pinned reconciliation
   above. It checks both fresh databases before any migration and installs
   the isolated Workers with operations disabled. Check the HTTP 503 test
   page and the disabled service probes. Record the six version IDs.
4. **login** requires the same empty paused Market. Test the Google popup
   over HTTPS on the phone with the configured test user. Register the
   artist from the original Studio browser and record its public creator ID
   for the allowlist. Retain this browser. Cards and media stay off.
5. Obtain separate opening approval. The owner submits the two remaining
   administrator actions in order with final confirmation between them.
   **acceptance** verifies that the Market is open and checks each
   service key against the approved binding. It deploys the Bridge consumer
   and verifies the native subscription before opening checkout and Web.
   Run `node scripts/check-direct-testnet.mjs --isolated`, then perform
   the [phone checks](testing.md#public-checks-before-a-direct-testnet-trial).
   Confirm the exact order, publication, ticket and advancing video. Check
   removal and expiry separately. Public health and CORS alone are insufficient.
6. **close** has no previous-stage prerequisite. Supply the reconciled
   current version IDs. The workflow attempts to close every pinned Worker
   and disable the direct subscription. Inspect unresolved components even
   if the job fails. Independently confirm that checkout, new uploads and
   fresh playback authorizations are refused. An earlier playback grant
   may remain valid for up to 180 seconds. Ask the guardian to pause
   purchases separately if required. Preserve all financial and recovery data.

## Checkout player update for the active trial

The protected workflow supports one update from the verified acceptance
run `53207584713`. Use the reviewed squash commit directly on top of
`8f3232d779b7b978f64711b329b1f55e6d025a02` and its successful main push CI.
Select `acceptance`, set `previous_run_id` to `53207584713` and confirm with
`DIRECT_01_ACCEPTANCE_UPDATE`. The ordinary same-revision stage order still
applies to a first deployment.

Before approval, match the previous workflow, receipt digest, settings,
Market binary, new CI provenance and the packet's `update` list. The
protected job checks the resource IDs, active subscription, operator pins,
ticket fingerprint and all six current versions. It deploys only Web and
uses no application secrets. It rechecks active delivery and every version
without changing Bridge, payments, relayer, recovery, catalog, the Stream
subscription or the database schemas. Keep the previous receipt until the
new Web version is verified.

Require all six version checks and the public probes, including Studio
playback CORS. Only a verified receipt can replace `DIRECT_01_VERSIONS`.
After a partial result reconcile the actual deployments before any further
write. Never replay the first opening or automatically close the trial.
With a test buyer, verify that a successful Cleeng Sandbox return preserves
the session. The confirmed ticket must open the player without starting a
watch until the buyer presses Play. Never buy again to recover a pending order.

## Stream delivery and failures

[Cloudflare Stream subscriptions](https://developers.cloudflare.com/stream/event-subscriptions/)
are account-wide. The separate subscription `youtick-direct-01-stream-state`
routes `video_state.ready` and `video_state.errored` to
`youtick-direct-01-stream-events-testnet`. Restrict producers to this
subscription and restrict access to the queue and its dedicated dead-letter
queue. Keep the original signed webhook endpoint and signing secret unchanged.

A matching event only advances the alarm for an existing paid upload.
The Bridge re-reads Stream, checks the asset, signed intent, job and generation
and uses its existing finalization path. Never import an event as a payment
or an authorization. Do not log payloads, headers or signed URLs. On a
failed delivery, inspect the original job and its current provider state
before taking action. The periodic poll continues if delivery is lost.

If the first migration completed but the second failed, do not delete either
database. Preserve the run, verify the exact account, database IDs and applied
migration records, and review a scoped continuation. The workflow intentionally
refuses to adopt pre-existing resources or to repeat a partial migration.
A failed opening can leave some services active. Use the recorded stage,
check live version IDs and disable the affected direct paths promptly through
an approved close. Never reroute or reset the shared environment.
