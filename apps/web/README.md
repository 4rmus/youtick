# YouTick web

The current application uses Market V2 and Cloudflare Stream. Discover links to
`/tickets/buy`. The wallet-only `/watch`, `/upload` and `/profile` routes have been removed.
Creators manage uploads in `/studio` and viewers watch purchases in `/tickets`.

See [testing](../../docs/testing.md) for local commands and
[configuration](../../docs/getting-started/configuration.md) for build variables.

The [direct profile](../../docs/architecture/direct-identity.md) uses Google Identity Services
and WebAuthn, a separate Studio key and optional injected NEAR wallet. It is disabled
by default. The settings below are for the earlier profiles only.

V2 NEAR Auth sign-in (`lib/near-auth/`) stays off unless `NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2=true`
and `NEXT_PUBLIC_NEAR_AUTH_CLIENT_ID` is set; only testnet has a pinned provider. The only
trusted `ckd-gate` is the V2 testnet gate `v2-ckd-gate-261215.youtick-dev-v3.testnet`, pinned in
`CKD_TRUST_ROOTS` in `lib/ticket-keys/ckd.ts`; mainnet has none.
The V2 pages `/tickets` and `/invite` also need `NEXT_PUBLIC_MARKET_V2_CONTRACT_ID`,
`NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID`, `NEXT_PUBLIC_RELAYER_URL` (HTTPS origin) and
`NEXT_PUBLIC_MEDIA_BRIDGE_URL`; otherwise they return 404.
`/tickets/buy?publication=<id>` (crypto checkout through one NEAR Auth approval) also needs
`NEXT_PUBLIC_PAYMENT_SERVICE_URL` (HTTPS origin of the VAT attestation service); without it the
page says sales are not open. The relayer turns the approval into an MPC signature and relays
it; the ticket is confirmed only by `get_ticket`. When the balance is too low and
`NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE` is not `off`, the page offers a 1Click top-up: the
Bridge's `ticket` quote with the user's own account as recipient (a V2 Bridge points
`MARKET_CONTRACT_ID` at Market V2). Only the account's USDC balance counts as funded, never a
1Click `SUCCESS`. The crypto rail is off for browser languages in
`NEXT_PUBLIC_V2_CRYPTO_RAIL_DISABLED_LANGUAGES` (comma-separated, default `tr`), and for every
buyer when `NEXT_PUBLIC_V2_CRYPTO_RAIL=off` (the card-only public launch; unset keeps the rail). The checkout
sends funnel counts (`lib/v2/funnel.ts`) to the payment service's `/v1/funnel`: a fixed step
name, the rail and a failure code only, nothing that identifies the user or the screening; with
Do Not Track or Global Privacy Control set, nothing is sent. The card rail (roadmap E8.2) is off
unless `NEXT_PUBLIC_V2_CARD_RAIL=sandbox`: then the page also offers "Pay $X by card" (also for
languages where the crypto rail is off) when the price is a whole number of cents. The ticket key
is derived in the browser as for crypto; the payment service opens the card order, the ticket key
signs `card_purchase` over the provider reference and the price, and the buyer pays in Cleeng's
hosted checkout widget (`lib/v2/card-checkout.ts`, `components/v2/CardCheckout.tsx`). The page
counts the ticket only when `get_ticket` shows it on chain and signs again when a payment lands
after the signature expired. With the flag, the CSP (`lib/csp.ts`) allows Cleeng's sandbox widget
script and `*.sandbox.cleeng.com` frames; that frame host list is unverified until the sandbox
opens. Nothing of this has run against Cleeng (EXTERNAL_NOT_RUN). The V2 ticket player shows a
moving watermark with the ticket code (the first 8 hex characters of the public ticket id, which
carries no buyer account). It is a visible deterrent only; full screen applies to the player
frame so the watermark stays, and picture-in-picture is off. iOS Safari's own full-screen video
cannot be overlaid.
Every V2 device record lasts 30 days from its link or renewal (Market V2). With
`NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED=true` (default off) `/tickets` offers "Watch on this device"
for a ticket this browser is not linked to, and Watch first renews a device in its last seven
days (`lib/v2/devices.ts`, `components/v2/DeviceLink.tsx`). The ticket key signs `add_device` in
the browser with the device epoch read from final state; the relayer's `POST /v1/devices` submits
it from its own account, so there is no approval window and no fee. A fourth device needs a free
slot. Linked devices groups sessions within the signed-in library and asks once before
removing a browser from all affected tickets. Each ticket signs a separate removal.
With device linking enabled, sign-in requests `prompt=login` and keeps a browser-bound
relayer session in memory. Visible tabs check it every 30 seconds and on resume.
Removal signs that viewer out on the selected browser. Linking again requires a new
sign-in. A temporary read error or a refund does not trigger sign-out.
A stale action requires a fresh click. The link counts only once `get_ticket` lists the device. The flag needs a relayer with `DAILY_DEVICE_LIMIT` and
`TICKET_DAILY_DEVICE_LIMIT` set; without the flag the page shows a neutral notice and renews
nothing, so a device stops playing 30 days after its last link.

Set `NEXT_PUBLIC_V2_MEDIA_PROFILE=stream` and supply `NEXT_PUBLIC_STREAM_CUSTOMER_CODE`
to enable Stream. `NEXT_PUBLIC_MARKET_CONTRACT_ID` must match `NEXT_PUBLIC_MARKET_V2_CONTRACT_ID`.
Studio checks the Bridge before requesting an upload fee. It only accepts an upload
URL on `https://upload.cloudflarestream.com`. Tickets accept only the configured Stream
customer host. Other profiles and old upload sessions cannot start a transfer.
