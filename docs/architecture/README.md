# Architecture

YouTick uses Market V2 and Cloudflare Stream. The fresh testnet profile uses
[direct Google and passkey sign-in](direct-identity.md) and optional NEAR wallet payments.
The wallet-only V1 pilot has been retired. The Stream Bridge retains existing
storage identities and signed message formats during the source migration.

> `current-state.md` and `transformation-progress.md` are the V1 pilot's dated
> snapshot and append-only checkpoint journal. They are history, not the active
> next-gate source. V2 operational records are in the
> [V2 testnet runbook](../v2-testnet-runbook.md).

## V2

The fresh profile uses [managed card recovery](managed-card-recovery.md) with
a direct identity registry and independent Studio approval. The flows below
describe the earlier NEAR Auth profiles and operations shared with the fresh one.
The [Google proof experiment](viewer-recovery.md) is retained offline.
All activation remains gated. Mainnet has no pinned NEAR Auth provider.

### Private ticket login (opt-in, card-only testnet checkout)

The existing Google or passkey provider verifies the viewer. A private Worker
verifies its OIDC token and derives the same scoped input for the browser ticket
KDF. The relayer owns the one-use nonce and revocable session. It forwards
per-viewer keys but has no root. The recovery Worker has no financial signers.
No viewer account lookup, on-chain login, separate site or proof queue is required.
The service can reproduce managed card keys. Never use them for USDC.

Device addition requires recent authentication and the viewer's explicit action.
The browser scans managed card keys only. Keep old CKD clients and their relayers
available separately for existing tickets. Creator account resolution, credit
invitations and Studio approvals retain their original boundaries.

### Original CKD flow and shared operations

```text
Browser -- Google or passkey sign-in --> NEAR Auth
Browser -- sign-in token --> Relayer -- request_key (public token) --> ckd-gate --> NEAR MPC key derivation
Browser -- derives ticket keys from the returned secret (never stored)

Card viewer -- no account funding or USDC registration
Card creator -- separate setup confirmation if needed --> Relayer -- account funding only --> NEAR
USDC user -- separate setup confirmation if needed --> Relayer -- account funding and USDC registration --> NEAR
Invite sign-in -- before request_key --> Relayer -- account funding, USDC registration and credit redemption --> NEAR

Creator browser -- approved USDC upload fee --> Relayer -- ft_transfer_call --> Market V2
Creator browser -- upload order --> Payment service -- checkout --> Cleeng sandbox
Cleeng -- verified sale --> Payment operator -- issue_card_upload --> Market V2
Creator browser -- approved first upload key --> Relayer -- replace_upload_key --> Market V2
Creator browser -- signed intent --> Bridge
Creator browser -- TUS video bytes --> Cloudflare Stream
Cloudflare Stream -- signed webhook --> Bridge
Bridge -- finalize_publication / suspend_sales --> Market V2

Viewer browser -- ticket and publication --> Payment service -- VAT attestation
Viewer browser -- approved purchase --> Relayer -- ft_transfer_call --> Market V2
Market V2 -- gross amount stays in escrow, ticket keyed by sha256(ticket public key)

Viewer browser -- playback request signed by the device session key --> Bridge
Bridge -- final get_ticket + get_publication --> Market V2
Bridge -- mark_watched before the first token --> Market V2
Bridge -- short-lived signed token --> Viewer browser
Viewer browser -- token in the URL path --> Cloudflare Stream

Viewer browser -- YouTick session + ticket-signed device action --> Relayer
Relayer -- add_device or revoke_device with the ticket signature --> Market V2
Viewer browser -- refund request signed by the ticket key --> Payment service
Payment operator -- refund_ticket after youtick approves --> Market V2
Bridge (scheduled) -- release_expired for tickets older than 30 days --> Market V2

Market V2 final events --> Read model Worker --> D1 (discover, profile)
```

### V2 boundaries

- Market V2 owns jobs, publications, tickets, escrow, refunds, releases and the
  device list. Ticket playback requires `get_ticket` in final state.
  [Direct artist playback](direct-identity.md#watching-your-own-work) checks
  the active Studio signer and the artist's own publication in final state.
  Catalog events cannot authorize either path.
- A ticket is bound to a per-purchase key derived in the browser from the
  managed card input or the original CKD secret. The ticket never records the buyer account.
  Keys are not stored; each device derives them again.
- The relayer pays gas for NEAR Auth users and sponsors only the transactions
  it rebuilds itself, including purchases, upload fees, upload-key replacements
  and `add_device`. It also funds accounts and pays single-use invite credits.
  Keep its account separate from the Bridge and payment operators. Only the
  classic CKD response is encrypted directly to the browser.
- The payment service issues VAT attestations and keeps refund requests. It
  never moves money. The price is read from the publication in final state,
  never from the request.
- For USDC tickets the gross amount stays in escrow at purchase. Watching moves no money.
  A ticket still in escrow 30 days after purchase is released: VAT to the tax
  balance, 5% of net to the platform, the rest to the creator.
- Refunds are decided by youtick, for technical failure, content not as
  described or takedown. The ticket key signs where the refund goes; the
  payment operator cannot change the recipient.
- A ticket holds at most three devices, each valid for 30 days. A fourth
  requires a free slot. The viewer chooses a browser in My tickets and confirms
  its removal across the recovered library. Each ticket signs a separate
  `revoke_device` call. The app checks final state and reports incomplete removal.
  The relayer invalidates existing YouTick sessions for the selected browser and
  viewer after confirmed removal. The app closes playback and requires another
  sign-in before linking. The external identity provider keeps its own session.
  This is an app and relayer policy. Market still uses ticket signatures and the
  device epoch directly, with no new identity fields on chain.
- Cloudflare Stream receives plaintext video and owns processing, storage and
  delivery. Every upload requires signed URLs. The Bridge reaches it only
  through the `MediaProvider` boundary; source video and HLS bytes never pass
  through the Bridge.
- Playback tokens live at most 180 seconds and never longer than the device's
  remaining validity.
- The primary Bridge operator key is a function-call key limited to
  `finalize_publication`, `suspend_sales`, `mark_watched` and
  `release_expired`. Up to three additional keys on that account can call
  only `mark_watched`. All use the same operator object and ticket outbox.
- Card checkout uses Cleeng Sandbox by default for localhost testnet acceptance only. The payment
  operator uses a separate restricted key for `issue_card_ticket` and
  `void_card_ticket` after verified provider events or imported reports.
  A key that also includes both `issue_card_upload` and `void_card_upload`
  enables card uploads after the Market upgrade. No tokens move on chain for
  a card payment. Upload fees accrue to the platform outside ticket sales.
- `ckd-gate` holds no access key. It has not been audited.
- The catalog D1 in `read-model/` can be rebuilt from final events. The payment
  service's `REFUNDS` D1 holds original refund requests, decisions, card orders,
  events, ledger entries, provider settlements and creator payment receipts.
  Chain replay cannot reconstruct these records. See the local recovery procedure
  in `workers/payment-service/README.md` and the schema in `workers/payment-service/migrations/`.

### V2 activation

Every V2 gate defaults to off in source:

- Relayer: `RELAYER_ENABLED`, and `RELAYER_MUTATIONS_ENABLED` before anything
  is signed. Device linking additionally needs `DAILY_DEVICE_LIMIT` and
  `TICKET_DAILY_DEVICE_LIMIT`.
- Payment service: `PAYMENT_SERVICE_ENABLED`; the card path needs
  `CARD_PATH_ENABLED`.
- The Bridge requires `MARKET_PROTOCOL=v2` and `MEDIA_BRIDGE_ENABLED`.
  Stream uses `MEDIA_PROVIDER_STREAM_ENABLED`. Ticket playback also requires
  `MEDIA_PLAYBACK_ISSUANCE_ENABLED` and `MEDIA_PLAYBACK_V3_ENABLED`.
  Check the separate provider, operator and scheduled release flags in
  `scripts/v2-testnet-bridge-release.mjs` for the selected mode.

Details: [Configuration](../getting-started/configuration.md),
`contracts/market-v2/README.md`, `protocol/youtick-market-v2/README.md`,
`workers/relayer/README.md`, `workers/payment-service/README.md` and
`workers/stream-bridge/README.md`.

## V1 pilot

The V1 wallet client, Market and Access contracts, operator workflows and media adapter
were retired. Earlier records under this directory describe past tests. See the
[V2 runbook](../v2-testnet-runbook.md) for current operations.
