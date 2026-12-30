# youtick payment service

Status: `DEPLOYED_ON_V2_TESTNET / NOT_ON_MAINNET`. Deployed only through `.github/workflows/deploy-v2-testnet.yml`; the workflow first ran with `PASS` on 2026-10-11, and the refund inbox was accepted on 2026-10-15 (PROVIDER, testnet; `docs/v2-testnet-runbook.md`, "Refund inbox acceptance"). These are dated records, not a statement about what is running now. The tests in this directory are LOCAL_TEST only. Roadmap gate E7a; E8 adds the card path (disabled, see "Card path").

This Worker issues **VAT attestations** for V2 crypto purchases
(`protocol/youtick-market-v2`, "VAT attestation"), counts **checkout funnel steps** (E7e) and keeps
**USDC refund requests** until youtick decides. It never moves money. The only personal data it
stores is the text a buyer writes in a refund request.

| Endpoint | Input | Output |
|---|---|---|
| `POST /v1/vat-attestations` | `{ ticket_id, publication_id }` | `{ gross_usdc_micro, vat_usdc_micro, expires_at_ms, key_version, signature }` |
| `POST /v1/funnel` | `{ step, rail, code? }` | `204` |
| `POST /v1/refund-requests` | `{ ticket_id, refund_to, expires_at_ms, signature, reason }` | `201 { request_id, status, answer_by_ms, refund_window_closes_at_ms }` |
| `GET /internal/refund-requests?status=pending` | bearer `REFUND_ADMIN_TOKEN` | `{ requests }` (at most 100) |
| `POST /internal/refund-requests/<id>/decision` | bearer; `{ decision: "refunded", tx_hash }` or `{ decision: "declined", note }` | `{ request }` |

## Rules

- **Gross amount.** It is read from the Market V2 publication (`price_usdc`) in final state, never
  taken from the request.
  - The publication must be `ACTIVE`.
  - The price must be at least 5 USDC.
  - The `ticket_id` must not exist yet; the contract would refund a duplicate.
- **VAT.**
  - The price is VAT-inclusive. VAT is `gross × rate / (10000 + rate)`, rounded up.
  - It falls back to rounding down only when rounding up would cross the contract's 27% cap.
- **Policy.**
  - Only `VAT_POLICY=fixed-testnet` exists: one rate for every buyer, testnet only.
  - The request accepts no buyer country, identity or account.
  - Mainnet is refused until the tax adviser's evidence policy (roadmap X3) is implemented.
- **Signing key.**
  - Before signing, the Worker checks that Market V2 `get_vat_public_key(VAT_KEY_VERSION)` equals
    the signer's public key. The result is cached for 60 s.
  - A revoked or rotated key therefore stops attestations instead of producing purchases the
    contract would reject.
- **Expiry.** An attestation expires 10 minutes after it is issued. The contract allows at most
  one hour.
- **Access.** `ALLOWED_ORIGINS`, plus a per-IP rate limiter.
- **Funnel.**
  - `step` and `rail` come from fixed lists in `src/funnel.ts`. `code` is allowed only with
    `purchase_failed`; a value outside the fixed failure list is counted as `other`.
  - Each event is one Workers Analytics Engine data point (`FUNNEL` binding, dataset
    `youtick_checkout_funnel`) holding the step, the rail and the code. No IP, account, session
    id, user agent or publication is written, so steps cannot be joined into one person's path.
  - The IP is used only as the rate-limiter key. Without the binding, events are accepted and
    dropped.

## Refund requests

Refund rule (owner decision 2026-10-10): technical failure, content not as described or takedown;
no change of mind. youtick answers within 72 hours.

- **Request.** The web page has the ticket key sign `refund_ticket` (recipient: the buyer's own
  account, valid up to 7 days) and posts it with the buyer's description (10–1000 characters).
- **Checks before storing** (the same the contract makes on submit): the ticket exists, is crypto
  and `purchased` or `watched_in_escrow`; it is less than 30 days old unless its publication is
  taken down; the signature verifies against the ticket's own public key; it expires in the future
  and at most 7 days ahead. One pending request per ticket (D1 partial unique index). The reason
  is counted in characters (code points), as SQLite counts them.
- **Answer time.** 72 hours, capped at the moment the contract's 30-day window closes
  (`refund_window_closes_at_ms`; `null` after a takedown, which has no limit). After that moment
  anyone may call `release_expired`, so a late answer could no longer refund.
- **Decision.** The operator tool (`scripts/refunds.mjs`) lists pending requests, submits approved
  refunds with the payment operator key from the operator's own machine, then records
  `refunded` with the transaction hash. The service accepts `refunded` only when Market V2
  `get_ticket` reads `refunded`. A decline needs a note; nothing goes to the chain.
- **Storage.** `REFUNDS` D1 (`migrations/`): ticket id, publication, recipient account (a
  pseudonymous NEAR account tied to the ticket), signed arguments, the buyer's text, status and
  decision. No e-mail, IP or sign-in identity. A retention rule waits for the privacy review
  (roadmap X4).
- **Known limits.** The list returns at most 100 requests per status, oldest first. `record`
  trusts the hash it is given once the chain shows the ticket refunded.
- **Access.** The public endpoint follows `ALLOWED_ORIGINS` and the rate limiter. The internal
  endpoints need `REFUND_ADMIN_TOKEN` (secret, at least 32 characters) and accept no browser origin.

## Operator tool

```bash
cd workers/payment-service
export REFUND_ADMIN_TOKEN=…   # from the owner's password manager; never a file in the repository
node scripts/refunds.mjs list
node scripts/refunds.mjs approve <request_id> --key-file ~/youtick-v2-testnet-keys/payment_operator.json
node scripts/refunds.mjs decline <request_id> --note "The video plays normally."
node scripts/refunds.mjs approve-takedowns --key-file ~/youtick-v2-testnet-keys/payment_operator.json
```

`PAYMENT_SERVICE_URL` (default `https://pay-v2-testnet.youtick.net`), `NEAR_RPC_URL` (default
`https://rpc.testnet.near.org`), `MARKET_V2_CONTRACT_ID` and `PAYMENT_OPERATOR_ID` (V2 testnet
defaults) can be overridden. `list` sorts by the moment each refund window closes and flags those
closing within 72 hours. `approve` re-reads the ticket, refuses a closed window, checks that the key
file's public key is an access key of the payment operator, asks for confirmation, prints the
transaction hash before sending (for `record` if the run stops), sends `refund_ticket` and waits
for the final outcome. `approve-takedowns` does the same, after one confirmation, for every
pending request whose video is taken down: a takedown needs no review, has no time limit and is
not stopped by the purchase pause. One failed refund does not stop the others; it stays pending.
The private key is read only by the approving commands and never printed.

## Card path

Cleeng Sandbox is enabled by default only for localhost testnet acceptance.
Every card endpoint answers `503 card_path_disabled` unless `CARD_PATH_ENABLED`
is `true` and the Cleeng sandbox configuration is complete.

| Endpoint | Input | Output |
|---|---|---|
| `POST /v1/card-orders` | `{ publication_id, ticket_public_key, consent_version }` (the instant-access consent the buyer ticked; stored on the order, migration `0003`) | `201 { order_id, status, ticket_id, payment_reference_hmac, gross_minor, currency, needs_signature, checkout }` |
| `POST /v1/card-orders/<id>/checkout` | `{}` | the order with a new `checkout` (while `created` or `awaiting_payment`) |
| `POST /v1/card-orders/<id>/device` | `{ session_public_key, certificate_sha256, expires_at_ms, signature }` (`card_purchase`) | the order |
| `GET /v1/card-orders/<id>` | — | the order |
| `POST /webhooks/card` | the provider's delivery, authenticated by the adapter | `{ received }` |
| `GET /internal/card-orders?status=&after=&after_id=` | operator tool token, last creation time and order ID | `{ orders }` (at most 100, no keys or signatures) |
| `GET /internal/card-ledger` | operator tool token | `{ entries }` |
| `POST /internal/card-events` | operator tool token, `{ provider_event_id: "report:…", kind, provider_order_id, provider_payment_id, amount_minor, currency, occurred_at_ms }` | `{ outcome }` |
| `POST /internal/card-costs` | operator tool token, one verified provider report line (below) | `{ outcome }` |
| `POST /internal/card-earnings` | dedicated read token, no browser origin, `{ market, creator }` | `{ market, creator, items, balances }` |
| `POST /internal/card-settlements` | operator tool token, one verified provider settlement line | `{ outcome }` |
| `POST /internal/card-payouts` | legacy token, exact reconciliation of a pre-approval receipt only | `{ outcome: "duplicate" }` |
| `POST /v1/creator-payouts` | current Studio signature over a list or full-balance request | that creator's balances and latest status per currency |
| `POST /v1/payout-review` | challenge then Google and passkey verification for one list, approval, decline, cancellation or receipt | account balances and receipt history |

- **Order.** The price comes from Market V2 (`ACTIVE`, at least 5 USDC) in USD cents; a USDC price
  that is not whole cents is refused. The adapter makes the provider order;
  `payment_reference_hmac` is HMAC-SHA256 of the provider order id under `CARD_REFERENCE_SECRET`
  (32 bytes, hex), as the protocol golden vector computes it. One order per ticket key.
- **Signature.** The ticket key signs `card_purchase` over the reference and the amount. The
  service checks it as the contract will and accepts an expiry at most one hour ahead. A payment
  that lands after the signature expired waits as `paid` with `device_signature_expired`; the
  buyer's page signs again (`needs_signature`).
- **Events.** Only an adapter-authenticated webhook or an operator-imported report event changes
  an order; a browser redirect never does. Each event is stored once under the provider's id (for
  Cleeng the delivery id). A purchase for another amount or currency than the order is refused
  (`amount_mismatch`). A confirmed full refund or lost chargeback cancels an order before any send and turns an
  issued (or in-flight) one into `void_pending`. Opened and won chargebacks are recorded only.
- **Operator.** One Durable Object (`CardOperator`) sends `issue_card_ticket` and
  `void_card_ticket`, both without a deposit: the ticket's storage comes from the Market's reserve
  headroom (gate E8.0). `PAYMENT_OPERATOR_PRIVATE_KEY` accepts one restricted Ed25519 key
  as before, or a comma-separated list of up to four distinct keys of the same account.
  Only the first can serve uploads and then needs all four methods below. Additional
  keys must have positive allowances and exactly the two ticket methods on this Market.
  Each key needs exclusive use by this operator. The keys never enter D1.
  Each transaction hash is stored before sending. A final access-key read supplies the
  block hash and chain nonce. The object reserves a strictly higher nonce per public
  key in durable storage, including across restarts. A failed order claim can leave a gap.
  The sender requests
  `INCLUDED_FINAL`, checks the stored hash with `tx` using `NONE`, and confirms access from the
  matching final Market ticket. A timeout, rate limit, missing transaction or intermediate
  response never permits a fresh send. Only fixed outcome codes are logged.
  The five-send cap still allows read-only reconciliation of the last pending hash.
  After an unknown issuance, the operator can retire the hash when a finalized block at or
  beyond device signature expiry also shows no ticket at that exact block hash. A paid order
  then waits for a new signature (or review at the cap). Cancellation requires a recorded
  refund or chargeback. An outstanding void is checked separately from issuance and the
  original signature expiry cannot authorize a second void. When the Market
  refuses because its headroom cannot pay for the storage, the order keeps `reserve_exhausted`
  without using up an attempt and the cron retries it (each retry costs the operator gas);
  `card-orders.mjs reconcile` reports it as `stuck_paid_reserve_exhausted` after 15 minutes, and
  the fix is NEAR on the Market account, not on the operator. That headroom also holds the
  platform's NEAR upload fees, so a leaked operator key can spend them on tickets (never the
  reserve or the storage stake); the guardian's purchase pause stops it.
- **Scheduling.** One alarm selects up to ten orders per key, reserves primary capacity for
  uploads, then processes each key's batch serially in parallel with the others. Pending
  hashes stay with the order and can be checked by any lane using the same sender account.
  When a full multi-key batch is issued and confirmed in both Market and D1, the next
  alarm for remaining work runs after one second. Single-key operation, partial batches,
  voids and failures retain the 30-second retry interval. Parked orders keep their
  existing cron and reconciliation rules. No extra keys or live permissions are provisioned.
- **Ledger.** One ticket sale and at most one confirmed full reversal per order, independent of
  delivery IDs. Original historical rows stay intact. The monthly tool refuses duplicate ticket
  rows and charges without confirmed amounts. Missing historical charges require manual review.
- **Stored per order.** Publication, creator, ticket and device public keys, the device
  signature, amounts and transaction hashes. No e-mail, name, IP or card data.

Use a unique `report:` ID per statement line. The event time in milliseconds must fall
between the payment and the import. A conflicting ID returns 409. Check the original line
before resolving a conflict. An interrupted import holds the ticket's proceeds until the
same line is reconciled. A previously unmatched report needs a new ID after matching.

### Ticket earnings (testnet only)

Migration `0006_ticket_finance.sql` preserves the USD offer separately from the actual payment.
Import one reconciled provider report line per payment via `/internal/card-costs`. The input is
normalized by the operator, with a unique line reference and integer amounts in the charged
currency. No fee is assumed when the report is missing. Example with synthetic values:

```json
{"report_id":"cost:line-1","provider_order_id":"S229081230_US","provider_payment_id":"1536331075","currency":"GBP","gross_minor":400,"vat_minor":67,"fee_minor":29}
```

The provider payment, order, charged price, currency, available tax evidence and single sale
must match. Identical repeats are safe. Conflicts return 409 without replacing the first line.
The example gives 333 pence before VAT, a 17 pence commission (5%, half cents round up per
ticket) and a 287 pence creator share after one 29 pence processing fee. USD, EUR, GBP and TRY
stay separate. A confirmed full reversal removes the entire share and commission without
deducting another fee. These figures do not initiate transfers or determine payout dates.

After verifying the creator, the testnet Bridge can request per-screening summaries using a
separate `CARD_EARNINGS_TOKEN` shared only by the two services. Keep it distinct from
`REFUND_ADMIN_TOKEN`. No payment database, signing key, operator permission or buyer identity
is shared. The reader is off without this secret. Missing fees keep figures pending. Ambiguous
payments, unsupported currencies, conflicting rows and open disputes require reconciliation.
The report covers issued tickets and their reversals. Uploads are excluded.

### Creator balances (testnet only)

Migration `0007_creator_balances.sql` keeps provider credits and creator payments in separate
tables in the payments database. Migration `0008_payout_approvals.sql` adds the approval
history and links new receipts. Migration `0010_creator_payout_requests.sql`
stores artist requests and declines. Migration `0011_payout_proofs.sql` adds
short-lived replay guards and reviewer passkey counters. Preserve legacy records.
These payout screens and routes never send money or change ticket access.

1. An issued ticket with verified tax and costs starts pending. When the provider has paid
   YouTick, submit `market`, `creator`, `provider_order_id`, `provider_payment_id`, a unique
   `settlement_ref` per statement line, `currency`, `amount_minor` and `received_at_ms` to
   `/internal/card-settlements`. Match the credit to the original charge less VAT and processing
   costs (304 pence above). There is no age threshold. The share (287 pence) becomes payable
   immediately unless held. Unallocated, converted or inconsistent statements need review.
2. The artist opens card payouts on the Studio dashboard, selects a currency and confirms
   the full payable balance. The current Studio key signs the request. A single SQL write
   checks available funds and excludes any open request or approval for that currency.
   The server pins the current external beneficiary version. After a lost response,
   check the latest status. Never retry a bank transfer based on the browser result.
3. Open `/admin/payouts` with the designated reviewer. Check the complete creator ID,
   currency, requested amount and beneficiary version against the verified external record.
   Approve the exact request or decline it before a transfer. The approval ID equals the
   request ID. Approval leaves the balance intact until a receipt is recorded.
4. Refresh and check the open approval, recipient and available credit immediately before
   sending. Use the approval ID to reconcile with the bank and coordinate a single sender.
   No database constraint can prevent two independent manual bank sends.
   Complete the transfer separately at the bank. The same reviewer confirms the exact transfer
   using a unique opaque receipt reference and the local transfer time. The server checks the
   approval and funds again, including the transfer date and any later payments. If the amount
   changed, reconcile it first. Cancel an approval only after confirming no transfer was sent.
5. Check the current approvals and receipt history after any lost response. Never send the
   transfer again based on a timeout. Exact repeats are idempotent. Conflicts (409) require
   reconciliation. Keep receipt files and bank details outside YouTick.

#### Local setup and custody

Only the direct testnet profile supports this flow. The Web and payment flags
`NEXT_PUBLIC_V2_CARD_PAYOUTS` and `CARD_PAYOUTS_ENABLED` default off. Use the
existing testnet payment origin, allowed Web origin, card path and synthetic
fixtures for local checks. No real credentials or live transfers are needed.
Before a separately approved trial, independently verify the designated reviewer
and their existing Google and discoverable passkey enrollment. Pin the verified
values in protected payment configuration. Never trust a browser-proposed pin.

| Setting | Meaning |
| --- | --- |
| `CARD_PAYOUT_REVIEWER_ID` | Stable 64-character lowercase hex audit ID. Preserve the original reviewer attribution for existing approvals |
| `GOOGLE_CLIENT_ID` | Same Google web client as the direct site |
| `PAYOUT_REVIEW_ORIGIN` | Exact authorized HTTPS origin, whose hostname is the passkey RP ID. HTTP localhost is for local tests |
| `PAYOUT_GOOGLE_SUBJECT_HASH` | Lowercase SHA-256 hex of UTF-8 `youtick-relayer-identity\|https://accounts.google.com\|<sub>`, as in the verified identity registry |
| `PAYOUT_PASSKEY_ID_HASH` | Lowercase SHA-256 hex of UTF-8 `JSON.stringify(['passkey', credentialId])`, using the canonical base64url credential ID |
| `PAYOUT_PASSKEY_PUBLIC_KEY` | Unpadded base64url of the verified ES256 COSE public key |
| `CARD_PAYOUT_BENEFICIARIES` | Comma-separated `creator=version` pairs, 64 and 32 lowercase hex characters respectively. Use a unique random reference per external bank record version. Missing entries block requests |

The reviewer needs both pinned proofs for every read and write. The private recovery
Worker cannot replace the pins. The one-use challenge lasts at most three minutes and
covers the action, pagination, origins, Market and reviewer configuration. Credentials
and bank details must stay out of logs, D1 and the blockchain. No operator token
belongs in the browser. The legacy `CARD_PAYOUT_TOKEN` can only confirm an exact
repeat of a historical receipt.

Verify a new or changed beneficiary outside YouTick through an independent identity
and bank ownership check. Google recovery, email or a support message alone cannot
change it. Pause transfers, reconcile prior requests and bank activity, retire the
old version and provision a fresh reference through a separate authorized change.
Never repoint a reference. Decline stale requests and cancel only confirmed unsent
approvals. Record a completed transfer against the original approval. Do not start
new transfers from legacy approvals. Reconcile open approvals before changing reviewer.
If a reviewer loses a factor, close review and verify replacement pins independently.
No self-service reviewer reset is supported.

Named accounts, accounts with no supported charge currency and creators above the
10,000-ticket report limit are listed for separate review without payment controls.
Their presence does not block the other accounts or the receipt history.

The report groups balances by creator and currency across all screenings. Only confirmed
payments reduce payable credit. A full reversal removes the original share once. An uncovered
amount appears as `offset` for review and reduces later credits in the same currency. A pending
reversal or open dispute alone cannot create an offset. Report chargebacks with the same
`dispute_id` on opening and resolution. Only a later win matching the payment, case, amount
and currency clears that hold. Legacy disputes without case evidence remain under review.

### Local payment backup and recovery

`scripts/payment-backup.mjs` handles a **local SQLite image** of the dedicated payments
database. It never contacts Cloudflare, Cleeng or NEAR. It does not execute SQL dumps.
Keep all migration files with the recovery tooling. A snapshot retains its original
schema and indexes, including Wrangler's migration history when present. The tool recognizes
complete migration prefixes and rejects unknown schemas or conflicting histories.

The current schema covers `refund_requests`, `card_orders`, `card_events`, `card_ledger`,
`card_settlements`, `creator_payout_approvals`, `creator_card_payments`, `creator_payout_requests`,
`payout_proofs` and `payout_passkey_counters`. This includes pending transaction hashes,
charge evidence, decisions and receipts. The separate catalog projection and on-chain
USDC balances are outside the payments database.

Freeze writes and transfers before restoration. Keep both payout routes closed until
the maximum proof lifetime has elapsed since the last issuance (three minutes plus
clock margin). Verify clock consistency and reconcile passkey counters against the
latest trustworthy values. Never reduce a counter or reuse an outstanding challenge.
Reconcile bank transfers, beneficiary versions, provider reversals and receipts after
the snapshot before reopening. A restored approval is never permission to resend.

Run from `workers/payment-service` under Node 24. Supply a dedicated random 32-byte key as
64 hexadecimal characters through a private stdin pipe on each invocation. Keep the same key
available independently of the archive. Never put it in arguments, logs or the repository.
The commands below show the receiving side of the pipe.

```sh
node scripts/payment-backup.mjs backup /private/source.sqlite /private/new-backup.ytb
node scripts/payment-backup.mjs restore /private/new-backup.ytb /private/new-recovery.sqlite
```

- Use private, encrypted, unsynced local storage for temporary files and the restored database.
  Both destinations must be new files outside the checkout. Use a filesystem supporting hard
  links. Keep the source beside its SQLite journal files. Do not copy the main file alone.
- Backup reads a consistent committed snapshot, seals it with AES-256-GCM and rehearses
  recovery before publishing the archive. Restore authenticates the archive before opening
  the recovered database. Both operations check the schema, integrity and foreign keys.
  Compare the creation time, migration name and per-table counts printed on success.
  An older snapshot can legitimately lack the settlement and receipt tables.
- The recovered SQLite file is **plaintext**, restricted to the file owner. Normal completion
  and handled failures remove temporary copies. After an abrupt stop, check the private
  temporary directory for `youtick-verification-*` and the destination for `.youtick-backup-*`.
- Do not attach a recovered database to an active payment operator. First reconcile all
  provider activity, receipts and chain results since the snapshot, including pending hashes,
  before considering any retry. A local drill does not authorize remote D1 access or activation.

### Studio uploads (sandbox only)

Migration `0005_card_uploads.sql` adds an optional upload request to the original order book.
The shared provider payment, event and reference constraints apply to both purposes. An upload
reserves the future publication ID and uses a domain-separated digest in the legacy ticket index.
It has no ticket or device key. Treat order IDs as private recovery references.

- `POST /v1/card-uploads` receives a random 32-hex order ID and the fields in the
  [card upload protocol](../../protocol/youtick-market-v2/README.md#card-uploads). The service
  checks the final Market quote and restricted operator permission before offering checkout.
  An exact repeat returns the same order and can refresh an unpaid checkout.
- `GET /v1/card-uploads/<id>` reads status. A bound payment awaiting its ledger update returns
  `confirming` and cannot open another checkout. `POST /v1/card-uploads/<id>/cancel` only closes
  an unpaid, unbound order. A late payment needs manual reconciliation.
- The existing sandbox path uses a one-time Cleeng offer labelled video upload and processing.
  The provider checkout may add tax. Creation and reversal require the ticket methods plus
  `issue_card_upload` and `void_card_upload` on the same restricted Market key.
  Reconciliation compares the final job and payment reference. An ambiguous send stays pending.
- The monthly ledger groups upload revenue under `[platform uploads]` separately from creator sales.
  Review late or extra payments, unresolved refunds and reversals after publication against provider
  reports. Never infer a USD refund amount from an unknown currency or delete payment records.

### Cleeng adapter (E8.1)

The 2026-12-16 sandbox run reached checkout. The purchase callback returned 401 and the
refund was unmatched. The first rejection's precise cause was not recorded.

- **One offer per order.** Cleeng's webhooks carry no order id, but `transactionCreated` and
  `paymentRefunded` both name the offer. `createOrder` therefore makes a `vod` offer
  (`POST /3.1/offers`) at the order's price in USD, with `externalProperties` `order_id` and
  `publication_id`. The offer uses a [tax-exclusive US base price](https://publisher.support.cleeng.com/hc/en-us/articles/217887868-Tax-Management-by-Cleeng-s-Merchant)
  to keep the signed USD subtotal in whole cents. The customer's actual country stays separate.
  The returned [longId](https://developers.cleeng.com/reference/create-an-offer) is the provider order id (and the input of
  `payment_reference_hmac`). Its one-hour Cleeng entitlement is unused: access is the ticket on NEAR.
- **One customer per order.** `POST /3.1/customers` with `<order id>@buyers.youtick.invalid`
  (Cleeng documents `.invalid` for users without e-mail), `externalId` = order id, and the buyer's
  country. youtick sends and stores no e-mail, and no ticket is tied to a person.
- **Country.** Cloudflare's `cf.country` for the request, passed to Cleeng for tax and not stored.
  A request without a real country (none, `XX`, `T1`, …) gets `403 buyer_country_unknown`.
- **Checkout.** `POST /sso/auths` (MediaStore) returns the customer's session (`jwt`,
  `refresh_token`), sent to the buyer's page as `checkout` with the `offer_id` and `publisher_id`
  (public, the widget's `data-cleeng-publisher-id`) for Cleeng's hosted checkout and never stored. `POST /v1/card-orders/<id>/checkout` makes a new one.
- **Webhooks.** `POST /webhooks/card` checks `X-Webhook-Signature` over the raw body
  (`CLEENG_WEBHOOK_SECRET`), requires `X-Webhook-Delivery-Id` and the envelope's `broadcasterId` =
  `CLEENG_PUBLISHER_ID`; the event id is `<delivery id>:0`.
  Authentication errors return 401. Invalid signed payloads return 422. Logs contain a fixed
  rejection reason only. A short offer ID and its localized ID must identify one order.
  Migration `0004` adds customer and payment IDs to the private order book. An authenticated
  refund cannot void an issued legacy ticket without a matching payment ID. Reconcile such
  transactions with the provider report before taking any action.
  - `transactionCreated` → `purchase` at `offerPrice` / `offerCurrency`: the price the ticket key
    signed. Store `transactionPriceInclTax` with `transactionCurrency` for supported ticket charges.
    Accept `applicableTax` when it agrees with `transactionPriceExclTax`.
  - Only [`paymentRefunded`](https://developers.cleeng.com/docs/webhook-topics) confirms completion.
    Ignore `refundPayment` requests. Keep an omitted currency as `XXX` on the original notice.
    Migration `0009_ticket_refund_evidence.sql` stores the signed payment and customer IDs,
    eligible gateway and charge on new ticket events. It leaves historical rows unchanged.
  - For [Cleeng Merchant web refunds](https://publisher.support.cleeng.com/hc/en-us/articles/360005417994-Processing-Refunds-Self-Service),
    match one original sale, order, customer, payment and gateway (Adyen or PayPal). Require a
    dated one-time purchase with consistent tax and a supported transaction currency. Compare
    the refund to the exact tax-inclusive charge in minor units. Any stated refund currency
    must agree. Only this match supplies a missing currency for the debit. Never sum partials.
  - An early refund waits for the purchase to bind the payment. The service records the matched
    debit and cancellation or void queue entry in one D1 batch. The operator checks the evidence
    again before sending. Only final Market state revokes access. An existing Stream token can
    remain usable until its own expiry (at most 180 seconds).
  - Legacy, incomplete and conflicting evidence stays subject to manual reconciliation.
    Confirm a full charge with a payment-bound `report:` event. An unmatched report needs
    a distinct confirmation after the sale. A webhook records receipt time. Only consistent
    provider statement times can support a transfer recorded after the reversal.
  - Every other topic is acknowledged and ignored. Chargebacks have no webhook (report import).
- **Configuration.** `CLEENG_ENVIRONMENT` (only `sandbox` is accepted), `CLEENG_PUBLISHER_ID`, and
  the secrets `CLEENG_PUBLISHER_TOKEN` and `CLEENG_WEBHOOK_SECRET`. A Cleeng error body is never
  logged (it may echo customer fields), only the path and status.

An offer stays payable with its order's customer session
after the order is cancelled; such a payment is stored as `order_not_open` with a ledger sale,
`card-orders.mjs reconcile` reports `paid_without_ticket`, and it is refunded by hand in Cleeng.

The V2 testnet workflow resolves `auto` to `sandbox` in `acceptance` and `off` otherwise (docs/v2-testnet-runbook.md,
"Card path on testnet (E8.3)"). The webhook endpoint is registered once from the owner's machine;
the signing secret is written to a new 0600 file and never printed:

```bash
node scripts/cleeng-webhook.mjs register --token-file <publisher token file> --secret-out <new file>
```

```bash
node scripts/card-orders.mjs reconcile               # every order against its ticket on chain
node scripts/card-orders.mjs ledger --month 2026-11  # per creator and currency, no split
```

## Checks

```bash
cd workers/payment-service
npm ci
npm test -- --run
node --test scripts/refunds.test.mjs scripts/card-orders.test.mjs
npm run check
```

The tests reproduce the protocol golden VAT vector byte for byte with the reference test key
(LOCAL_TEST). No RPC or chain call was made.
