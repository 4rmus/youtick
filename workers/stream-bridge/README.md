# Stream Bridge Worker

This Worker handles upload control, signed Stream webhooks and Market V2 ticket playback.
The browser sends source bytes directly to Stream. The testnet transfer preserves
object storage and wire labels. Only `MARKET_PROTOCOL=v2`
serves application requests. All other configurations report the retired status at
`/__health` and return 404 on application routes.

For [direct Studio](../../docs/architecture/direct-identity.md), opt into
`DIRECT_LOGIN_ENABLED` on a dedicated testnet instance. Reports require
a scoped Studio signature and one-use salt. Upload and playback keep
the existing signed job and device checks.

## Deployment identities

The protected [testnet workflow](../../docs/v2-testnet-runbook.md#stream-bridge-migration)
bundles `src/index.ts` for `youtick-stream-bridge-v2-testnet`. Only the closed
transfer moves the predecessor's SQLite namespace to `StreamControl`. The
retired Worker returns HTTP 410 and defers pending alarms until the transfer.
The public site keeps its historical class alias in `src/preview/index.ts`.
`src/storage-compatibility.ts` and `protocol/paid-media-v1/compatibility.ts`
pin stored, hashed and signed bytes for existing jobs and clients.

## Media provider boundary

The sole adapter is `CloudflareStreamProvider`. No Studio credentials are needed.
The former wallet playback, sponsor quote, sponsor relay and Studio webhook routes
are unavailable. `/v1/upload-*`, `/v1/publication-covers/*` and `/v1/payments/*` are
versioned endpoints used by the V2 application.

### Cloudflare Stream adapter (M2, flag off)

`src/cloudflare-stream-provider.ts` and `src/cloudflare-stream-verification.ts`
implement `MediaProvider` for Cloudflare Stream behind
`MEDIA_PROVIDER_STREAM_ENABLED` (default `"false"`). A new intent selects Stream
only with the flag on and the `paid-media-v1` descriptor hash from
`protocol/paid-media-v1/stream-profile.json`; the job record stores
`provider: 'stream'` at creation. Turning off the flag closes Stream and never selects
a different provider.

- Upload: `POST /accounts/{STREAM_ACCOUNT_ID}/stream?direct_user=true` (tus,
  `Upload-Length` = expected bytes, `maxDurationSeconds` = cap, bare
  `requiresignedurls`, `expiry` = min(creation + 6 h, the job's absolute
  deadline) (`STREAM_UPLOAD_EXPIRY_MS`; never the 30-minute admission lease,
  which heartbeats renew but Stream does not),
  `filename`/`filetype`, routing as plain `jobid`/`generation` and a JSON
  `meta` value). The 201 `Location` must be on `upload.cloudflarestream.com`
  without a port and `stream-media-id` 32 lowercase hex; asset id = playback id
  = UID, project id = account id. A post-create HEAD (length = expected,
  offset 0) and GET (echoed cap, signed URLs, meta route) gate the job; a
  refused or unverifiable creation (including a 201 with an unusable
  `Location`) is deleted. Storage exhaustion (413) is
  `provider_admission_closed`; every 429 and 5xx is `provider_unavailable`
  (transient, never an admission latch).
- Byte proof (option A): at readiness one tus HEAD must show
  `Upload-Offset == Upload-Length == expected_source_bytes`; overflow or any
  mismatch is `provider_tus_state_invalid` (job `PROVIDER_FAILED`, UID deleted,
  never finalized); a URL past creation + 24 h or answering 404/410 is
  `provider_tus_url_expired` (`UPLOAD_EXPIRED`, UID deleted). The evidence and
  the publication's `ready_at_ms` are stored on the job; published-mode
  re-verification never sends a HEAD and reproduces the stored publication.
- Verification: identity is UID = asset = playback, the account and the meta
  route; the video must be `ready`, `readyToStream` and `requireSignedURLs`.
  Manifests: alternate media allowed (not required), `p`/`s` query keys,
  `EXT-X-MAP` and `EXT-X-ENDLIST` required (every recorded playlist has both).
  Expected renditions are the descriptor heights capped by the source. Per
  asset the Bridge reads the master and each required rendition with the
  viewer token and sends anonymous requests (the UID as credential) that must
  be refused with 401 (403 also counts) to the HLS master, DASH and the MP4
  download; one query-stripped segment answering 401, 403 or 404 counts as
  denied. Variant and alternate URLs in the master and every reference in a
  playlist that is read are still validated (host, query keys) without a
  request; playlists that are not read (unrequired renditions, audio) are not
  checked for content. While the ladder is pending, a master listing more than
  16 playlists is handed to the full check instead of being read. A listed `p`/`s` segment URL is never fetched
  anonymously and no authorized segment is ever fetched. Forged, expired and
  wrong-subject tokens, thumbnails, watch and iframe test Cloudflare's token
  check rather than the asset; `canary:stream:playback` keeps that matrix
  (docs report §9.3). One verification run, metadata reads and pending ladder
  reads included, makes at most 30 requests (12 for the recorded 5-rendition
  ladder at readiness, 11 when published) so an alarm fits the Workers Free
  limit of 50 subrequests; a run that would pass the cap stops with
  `provider_verification_budget_exceeded`, handled as drift, not as
  `provider_unavailable`.
  A ready webhook that precedes the full ladder (`pctComplete < 100`) is
  pending (look again after 15 s, bounded by max(`STREAM_STUCK_TIMEOUT_MS`,
  60 minutes)), never a drift code.
- Webhooks: `POST /v1/stream-webhooks`, `Webhook-Signature: time=<s>,sig1=<hex>`
  HMAC-SHA256 over `time.body` with `STREAM_WEBHOOK_SECRET`, then
  `STREAM_WEBHOOK_SECRET_PREVIOUS` (rotation is PUT-then-deploy; whether
  Stream keeps the old secret alive is unproven), five-minute tolerance. Every
  delivery whose signature verifies advances `stream.lastWebhookAtMs`, before
  routing and before the body is parsed; an unroutable or unparsable one gets
  `202 {accepted, ignored}`, a forged one 403. With the Queue on, a Stream
  message carries optional `provider` and `signed_time_ms` fields (Studio
  messages are unchanged). `ready` is readiness, `error` is
  `PROVIDER_FAILED` with the reason code and an immediate DELETE (even while GET
  still says `inprogress`), `queued`/`inprogress` is processing. Stream has no
  delete event: loss shows as `provider_asset_missing` in reconciliation.
- Admission: before the fee, Stream preflight reads `GET /stream/storage-usage`
  and requires a reported storage limit. This reserves no space. The paid intent
  reads usage again and checks it alongside the budget. A new reservation over
  `STREAM_RESERVATION_SECONDS_BUDGET` is denied with reason
  `reservation_budget` (also on the Stream-only preflight), and one where used
  minutes + our open reservations + the cap exceed
  min(`STREAM_STORAGE_MINUTES_CAPACITY`, Stream's reported limit) is refused
  with `provider_admission_closed`. The admission record's optional `stream`
  block keeps the open reservations (`openReservedSeconds`, each held at most
  24 h). A reservation is released at `READY_VERIFIED` and at every terminal
  state. `verifiedStorageSeconds` (durations at `READY_VERIFIED`) is
  informational only, never closes admission, and restarts from the last
  reported usage on an operator reopen. Studio jobs on the same admission
  object are not counted.
- Lifecycle and poll: `UPLOAD_EXPIRED` (including a job-deadline expiry) and
  `PROVIDER_FAILED` delete the UID exactly once (gated by
  `MEDIA_PROVIDER_MUTATIONS_ENABLED`; a 429/5xx/network DELETE is retried
  once, then an ambiguous delete closes admission). The job alarm polls
  `GET /stream/{uid}` every 5 minutes while uploading and every minute while
  processing: `error` fails and deletes; a job whose `status.state` and
  `pctComplete` (from webhooks or polls, `streamProgress` on the job) have not
  changed for `STREAM_STUCK_TIMEOUT_MS` fails and deletes
  (`provider_job_stuck`) only after one more confirming GET; `ready` runs
  readiness (a lost webhook cannot strand a paid job); `pendingupload` with a
  lapsed lease expires and deletes; any pre-ready job ends at creation + 24 h.
- Playback: `/v3/playback-tokens` picks the adapter from the publication's
  `profile_config_sha256` and signs RS256 itself (no Workers binding): header
  `{alg: 'RS256', kid}`, claims exactly `{sub, kid, exp, nbf: iat - 60}`, never
  `downloadable`, lifetime `min(180 s, device remaining)` and at most 24 h. The
  token replaces the UID in `https://customer-<code>.cloudflarestream.com/<token>/manifest/video.m3u8`;
  the response keeps schema `youtick.livepeer-playback-token.v3`, adds
  `provider: 'cloudflare-stream'` and has no `preview_vtt_url`. The provider
  policy check is the same GET (`requireSignedURLs && readyToStream`), cached
  30 s like `/v2`. `/v1`
  and `/v2` tokens fail closed for a Stream publication. Covers use a 120 s
  token on `/<token>/thumbnails/thumbnail.jpg` with no request header.
- Cron: every run with the flag on logs `stream_storage_headroom`.
  `/__health` gains `streamConfigured` (never true with the flag off) and, only
  with the flag on, a `stream` block `{openReservedSeconds,
  reservationBudgetSeconds, storageMinutesUsed, storageMinutesCapacity,
  lastWebhookAtMs, stuckProcessingJobs, lastStuckAtMs}` (stuck jobs = stuck
  terminations in the last 24 h) and nothing else about quotas.
- `/__health` is CORS-readable by the `ALLOWED_ORIGINS` web origins (GET and its OPTIONS
  preflight, no credentials), because the V2 web checks `streamConfigured` before taking an
  upload fee; other origins still get the body without a CORS header.

Configuration (vars in `wrangler.toml` as placeholders, filled by the release
tooling): `MEDIA_PROVIDER_STREAM_ENABLED`, `STREAM_ACCOUNT_ID` (32 hex),
`STREAM_CUSTOMER_CODE`, `STREAM_SIGNING_KEY_ID` (32 hex),
`STREAM_SIGNING_PUBLIC_KEY` (base64 of the SPKI PEM, checked for shape only;
never used to sign), `STREAM_MAX_DURATION_SECONDS` (1..36000 and at most the
descriptor cap 7200), `STREAM_STORAGE_MINUTES_CAPACITY` (at least one cap),
`STREAM_RESERVATION_SECONDS_BUDGET` (at least one cap; the release tooling
refuses the same with `stream_limits_inconsistent`), `STREAM_STUCK_TIMEOUT_MS`. Secrets:
`STREAM_API_TOKEN` (`Stream:Edit`), `STREAM_WEBHOOK_SECRET` (at least 16
characters), optional `STREAM_WEBHOOK_SECRET_PREVIOUS`, `STREAM_SIGNING_KEY_PEM`
(a PKCS8 or PKCS1 PEM, a JWK JSON, or base64 of either; detected by prefix).
With the flag off, empty Stream values mean "not configured", never an error.

## V2 Market ticket playback (`/v3/playback-tokens`)

Off unless `MARKET_PROTOCOL=v2` and `MEDIA_PLAYBACK_V3_ENABLED=true` (with the usual
`MEDIA_BRIDGE_ENABLED` and `MEDIA_PLAYBACK_ISSUANCE_ENABLED`). A V2 deployment points
`MARKET_CONTRACT_ID` at `contracts/market-v2`. The V1 routes are retired.

- **Request.** The body is `{ request, signature }`.
  - `request` is the protocol's "Playback request" (`protocol/youtick-market-v2`).
  - The device session key signs it.
  - The network, contract and origin must match the deployment, and the request must expire
    within 5 minutes.
- **Authorization.** It comes from the final `get_ticket` view, with `get_publication` read at
  the same block.
  - The ticket must be `purchased`, `watched`, `watched_in_escrow` or `released`.
  - The publication must be `ACTIVE` or `SALES_SUSPENDED`.
  - The session key must be listed on the ticket and unexpired.
- **First play.** A `purchased` ticket is marked watched through the operator outbox first
  (`/internal/mark-watched`). The watch moves no money; the gross amount stays in escrow.
  - The outbox signs `mark_watched` with 100 TGas.
  - It confirms from the final ticket status (`watched`, `watched_in_escrow` or `released`).
  - It stores the send attempt before dispatch. If the final read lags, the operator alarm
    checks up to six matching tickets per run without another send. It makes up to five
    checks per ticket and leaves unresolved records for review. Closed gates defer checks.
    Upload alarms from another network or Market never act on the current Market.
  - A direct HTTP 429 from the first watch broadcast records a cooldown against its hash.
    During the first two minutes of the record, a different valid device-signed playback
    request may transport the identical signed transaction once. It must pass the current
    playback checks, the cooldown, an explicit unknown-transaction response, an unused
    final nonce and a fresh ticket epoch and publication check. The operator consumes this
    allowance before dispatch. A timeout, a lost response, a second throttle, an old record
    without the marker or an alarm cannot grant another attempt. A 429 alone does not
    prove the original transaction failed. Only final Market state can authorize playback.
  - Playback snapshots still have a four-read limit and pin the publication to the ticket
    block. The watch operator and creator report each share two transient read retries
    across their own request. Creator identity settings are read in sequence. Failed
    verification never substitutes zero sales or triggers another payment.
  - A pending outcome returns `503 playback_pending`. A contract refusal (refunded or voided
    ticket, takedown) returns `403 playback_denied`. No token is issued in either case.
- **Operator keys.** In V2 the primary on-chain operator function-call key must allow exactly
  `finalize_publication`, `suspend_sales`, `mark_watched` and `release_expired` (the
  provider-neutral names). A partial, mixed or legacy method set is refused.
  `NEAR_OPERATOR_PRIVATE_KEY` still accepts a single key. An optional comma-separated
  suffix of up to three distinct keys on the same Bridge account enables parallel
  first plays. Each extra key must target the same Market with exactly `mark_watched`
  and a positive allowance. Only the primary can sign other operations.
  - The primary key and epoch still identify the sole Durable Object. It routes each
    validated ticket ID by its last eight hex digits modulo the number of signers.
    Each signer runs serially. Other operator actions and reconciliation alarms wait
    for all queues. The existing 256-record limit is shared by all signers.
  - The operator checks the signed request's expiry and device epoch again on dequeue.
    The Bridge still checks final ticket and publication state after the watch.
  - The primary keeps its existing nonce slot. Each additional signer has a durable
    nonce slot by public key. Reservations and broadcasts stay in the same per-ticket
    outbox and cannot move to a different key. Existing primary records need no migration.
- Before `mark_watched` the service checks the publication against the Stream descriptor.
  A retired job can neither trigger settlement nor receive a token.

## Commands

See [testing](../../docs/testing.md) and the [V2 release runbook](../../docs/v2-testnet-runbook.md).
Use mocked canaries for local work. Provider writes and deployments require separate approval.
