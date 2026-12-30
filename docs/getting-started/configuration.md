# Configuration

## Web

For the new testnet-only profile use [direct sign-in and Studio](../architecture/direct-identity.md#local-configuration-boundaries).
Do not mix the settings below with the direct profile.

### Legacy profiles

The default web build requires `NEXT_PUBLIC_MARKET_CONTRACT_ID`. For the ticket application,
set `NEXT_PUBLIC_NEAR_NETWORK=testnet`, supply the same account for
`NEXT_PUBLIC_MARKET_V2_CONTRACT_ID` and set `NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2=true`.
The V2 configuration requires a NEAR Auth client ID, a relayer origin and
`NEXT_PUBLIC_MEDIA_BRIDGE_URL`. Use a trusted CKD gate only for the original
client. For [managed cards](../architecture/managed-card-recovery.md), set
`NEXT_PUBLIC_V2_PRIVATE_LOGIN=true`, `NEXT_PUBLIC_V2_CRYPTO_RAIL=off`,
`NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED=true` and the public
`NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT`. Supply `NEXT_PUBLIC_PAYMENT_SERVICE_URL`
for checkout. See [local testing](../testing.md#local-run-against-the-v2-testnet)
for the exact environment names.

Media is off by default. Use `NEXT_PUBLIC_V2_MEDIA_PROFILE=stream` with
`NEXT_PUBLIC_STREAM_CUSTOMER_CODE`. The old V1 gate does not activate Studio.
`NEXT_PUBLIC_USDC_CONTRACT_ID` may override the network's known USDC contract.

The derived read path has a separate closed gate. When explicitly enabled,
`NEXT_PUBLIC_MARKET_READ_MODEL_URL` must be an exact HTTPS origin. The D1 Worker
must independently have `READ_MODEL_ENABLED=true`, its D1 binding, exact
network/contract values and `READ_MODEL_WEB_ORIGIN` equal to the Web origin.
The tracked Preview release permits the web gate only with
`NEXT_PUBLIC_MARKET_READ_MODEL_URL=https://read-preview.youtick.net`. Production
forces the web gate to `false` and carries no read-model URL.

The source-only D1 Worker ingestion contract remains undeployed:

```text
READ_MODEL_INGESTION_ENABLED=false
READ_MODEL_NETWORK=testnet
READ_MODEL_CONTRACT_ID=<fresh-market-account>
READ_MODEL_START_BLOCK_HEIGHT=263118001
READ_MODEL_MAX_BLOCKS_PER_RUN=180
READ_MODEL_NEAR_RPC_URL=https://<dedicated-testnet-rpc>/
```

Pilot activation requires Workers Paid and a one-minute cron. One final-height
RPC read bounds each run; then at most 180 complete blocks are applied in order.
No tracked Wrangler file currently creates the Worker, cron or D1 binding.

Terminal UploadJob archive is another independent Bridge gate:

```text
UPLOAD_JOB_ARCHIVE_ENABLED=false
OPERATOR_OUTBOX_ARCHIVE_ENABLED=false
MARKET_READ_MODEL=<unbound D1 binding>
```

It is testnet-only and may be enabled only after `0003_upload_job_archives.sql`
is applied to the exact pilot D1. Archive success never enables 14-day
`deleteAll()`.

Operator outbox archive uses the independent
`OPERATOR_OUTBOX_ARCHIVE_ENABLED=false` gate and requires
`0004_operator_outbox_archives.sql` on the same exact testnet D1. It archives a
bounded confirmed summary and records the accepted 90-day eligibility time.
It never deletes the outbox record; real commit, elapsed retention and audit
hold evidence remain external prerequisites.

Optional server-only web RPC values:

```text
NEAR_RPC_PRIMARY_URL=https://<dedicated-near-rpc-host>/
NEAR_RPC_PRIMARY_AUTHORIZATION=Bearer <provider-token>
```

Both values must be present for the dedicated primary to be used. They must
never use a `NEXT_PUBLIC_` name. The read route and broadcast route are
separate; broadcast uses one upstream without replay. The local pilot guards
requests at 64 KiB, responses at 2 MiB, each upstream at 2.5 seconds and a read
request at six seconds. Per-instance rate limits are 60 read requests per
IP/account per minute and 10 broadcasts per IP per minute. A distributed edge
rate-limit binding remains required before general access.

Multi-asset checkout accepts `off`, `preview` or `live`. `preview` shows only a
dry quote; `live` can create a deposit address. The shared payment gas reserve
is mandatory before either mode can start a conversion. Web and Bridge modes
must match. A stored conversion continues status polling when the mode returns
to `off`, but no new quote is created.

## Media Bridge

The public site release keeps media operations closed. The protected V2 workflow
configures the Stream Bridge through `scripts/v2-testnet-bridge-release.mjs`.
The mode flags use `MEDIA_*`. The `STREAM_CONTROL` binding points to the existing
Durable Object class. The operator token comes from the same GitHub secret in
the deployment, queue check and reconciliation jobs.

### V2 Bridge on Cloudflare Stream

Only the Stream adapter can handle media. The release omits retired provider
settings, credentials and queue bindings.

Non-secret values, written into `[vars]` by the release:

- `MEDIA_PROVIDER_STREAM_ENABLED`: `false` by default; set per release with the
  workflow input `stream_enabled` (never a mode flag). `acceptance` requires
  `true`.
- `STREAM_ACCOUNT_ID`: the media Cloudflare account id (the Worker's own
  account, 32 hex).
- `STREAM_CUSTOMER_CODE`: the `<code>` of
  `customer-<code>.cloudflarestream.com`, read from the first upload's playback
  URL. Until it is committed the release writes it empty with the flag off and
  refuses the flag on (`stream_customer_code_unconfigured`).
- `STREAM_SIGNING_KEY_ID`, `STREAM_SIGNING_PUBLIC_KEY`: the `id` of
  `POST /accounts/{id}/stream/keys` and base64 of the SPKI PEM public half
  (RSA, at least 2048 bits). Sentinels until the owner creates the key
  (`stream_signing_key_unconfigured`).
- `STREAM_MAX_DURATION_SECONDS` (`7200`), `STREAM_STORAGE_MINUTES_CAPACITY`
  (`1000`), `STREAM_RESERVATION_SECONDS_BUDGET` (`7200`): owner decision OD3.
  The duration must be 1..7200, the descriptor cap the Bridge enforces
  (`stream_max_duration_invalid` otherwise).
  The release refuses a budget below the cap or a capacity below one upload at
  the cap (`stream_limits_inconsistent`); the smoke test requires the Bridge's
  `/__health` `stream` block to echo the budget and the capacity.
- `STREAM_STUCK_TIMEOUT_MS` (`900000`): a job still at 0 % after 15 minutes is
  failed and its video deleted; not measured yet (M0-P7).

Worker secrets, deployed only when the release turns Stream on (GitHub
`v2-testnet` secrets in brackets):

- `STREAM_API_TOKEN` (`V2_STREAM_API_TOKEN`): `Stream:Edit` on the media
  account only.
- `STREAM_WEBHOOK_SECRET` (`V2_STREAM_WEBHOOK_SECRET`): the `secret` returned
  by `PUT /accounts/{id}/stream/webhook`; optional
  `STREAM_WEBHOOK_SECRET_PREVIOUS` (`V2_STREAM_WEBHOOK_SECRET_PREVIOUS`). The
  secret is issued by the PUT, so a rotation is PUT then deploy, with a gap.
- `STREAM_SIGNING_KEY_PEM` (`V2_STREAM_SIGNING_KEY_PEM`): the private half,
  PKCS8 PEM (as text or base64) or, if the returned `pem` is PKCS1, the
  returned JWK. PKCS1 itself is refused (`stream_signing_key_pkcs1`); which
  form Stream returns is unproven until M0-P8. The release checks that it
  derives `STREAM_SIGNING_PUBLIC_KEY`.

The release requires the media account's Stream webhook to name the exact
Bridge URL. Only the closed [transfer](../v2-testnet-runbook.md#stream-bridge-migration)
can move it. With `stream_webhook_secret_preflight=provider`, the protected job
uses the signing secret from the authenticated [Stream webhook response](https://developers.cloudflare.com/api/stream/webhooks/methods/get/).
With `compare`, the value must match the GitHub environment secret.
Use `provider` after the move because the old GitHub value predates the rotation.

The relayer accepts the hash in `protocol/paid-media-v1/stream-profile.json` only.
`UPLOAD_PROFILE_HASH_ALLOWLIST` can narrow this restriction. Empty or absent values
still require the Stream hash. A malformed list closes uploads with
`uploads_misconfigured` and leaves other routes available.
