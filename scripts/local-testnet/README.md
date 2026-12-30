# Local YouTick sandbox

Run from the repository root. Use Node 24 and the existing locked Web, relayer,
payment and Bridge dependencies. Requires FFmpeg with libx264, Rust 1.97.1 with
the WASM target, cached Cargo dependencies and the NEAR Sandbox 2.14.1 binary
from the Market V2 test build in this checkout or the main worktree. No provider
configuration or credentials are needed.

To run in the background with tmux, use one of these commands. Starting an
already active session leaves its data alone. Stopping the session discards
the simulated orders, uploads, local keys and browser identity mappings.

```sh
bash scripts/local-testnet/control.sh start
bash scripts/local-testnet/control.sh status
bash scripts/local-testnet/control.sh stop
```

For a foreground session instead, use

```sh
node scripts/local-testnet/start.mjs
```

Wait for the ready message and open [Studio](http://localhost:3000/studio).
Use a disposable browser profile. The gateway listens on loopback port 3000.
Next runs on 3011, NEAR Sandbox on 3030 and its isolated peer listener on
3031. Miniflare selects private loopback ports. Leave the terminal running.
Stop with Ctrl+C. Every launch creates a fresh chain, role keys, identity
registry, payments, media and catalog under a unique temporary directory.
Stopping normally removes this run's files. Browser data has a separate
lifetime. Do not clear another profile or use real accounts, passkeys, card
numbers, wallets or sensitive media.

## Try the flow

1. Choose the artist test identity in Studio. Select a short MP4 (H.264
   recommended), enter a title and a ticket price of at least USD 5. Confirm
   the simulated card charge and explicitly approve the upload. Wait for
   publication and copy the ticket page link.
2. Enable Google recovery using the same test identity. In a fresh browser
   profile, select the artist again and explicitly confirm the move. The
   original signing key should lose publishing authority.
3. Open the ticket page in a separate profile as the viewer. Confirm the
   simulated purchase. Open [My tickets](http://localhost:3000/tickets).
   A new device needs an explicit link before playback.
4. The [local health page](http://localhost:3000/__local/health) reports the
   chain height, Studio mode, Bridge readiness and catalog progress.

The application uses real local Market V2 WASM, the relayer, private recovery
Worker, payment Worker, Bridge and D1-backed catalog. Only the local test
issuer can produce Google-shaped test responses. The synthetic checkout
produces signed test webhooks. Local FFmpeg generates 240p HLS and a poster
with a 256 MiB input limit and 120-second transcoding timeout. Use trusted
sample clips. The playback service checks the local Bridge signatures. The
catalog follows final direct Market receipts only. All users of this instance
share the same two test identities. Never expose it on a public network.

USDC, banking and reviewer actions are disabled. No public chain, provider
settlement, real Google authorization, remote D1 or external Stream connection
is tested. The browser app runs from an isolated copy. No production runtime
flag or launch configuration is changed.

## Verification

```sh
node --test --test-concurrency=2 scripts/local-testnet/*.test.mjs scripts/local-testnet/web/*.test.mjs
node scripts/local-testnet/start.mjs --smoke
```

The browser check requires an installed Chromium-compatible test browser.
Run it with ports free. It starts its own instance, creates a synthetic clip,
checks creator recovery and ticket playback across browser contexts, then
shuts down. It never attaches to an existing instance.
