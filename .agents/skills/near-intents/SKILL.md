---
name: near-intents
description: "Use for the NEAR Intents 1Click funding API, quotes, deposits, status, token IDs, fees and authentication. Use youtick-payment-flow for purchases and refunds."
---

# NEAR Intents funding

Trace `apps/web/lib/v2/funding.ts` through `apps/web/lib/multi-asset-payments.ts` to `workers/livepeer-bridge/src/payments.ts`. The Bridge calls 1Click. Multi-asset mode defaults off. A conversion credits the user's NEAR account. Check its USDC balance before the separate [ticket purchase](../youtick-payment-flow/SKILL.md).

Bind quote, account, refund address, network, token, units, expiry and purpose before deposit. Reconcile pending deposits, timeouts and unknown outcomes before creating another quote. Verify current status and fee rules against [official docs](https://docs.near-intents.org/).

Use mocked Web funding and Stream Bridge checks in `docs/testing.md`. Real quotes, deposits and refunds require explicit authorization.

Read only the reference relevant to the change:

- [Lifecycle, statuses, authentication, fees](references/concepts.md)
- [Quote request and response](rules/api-quote.md) — `dry: true` previews, `dry: false` returns a deposit address valid for a short window
- [Token ids](rules/api-tokens.md) — always use `assetId` from `/v0/tokens`
- [Deposit submit](rules/api-deposit-submit.md) and [status polling](rules/api-status.md)
- [NEAR-side deposit](rules/deposit-near.md) — NEP-141 transfer to the quoted deposit address
- [API key and user auth](rules/api-user-auth.md)
- [Official SDKs](rules/sdk.md), [server example](rules/server-example.md) — illustrations only; the installed worker code is the baseline

[Original examples](UPSTREAM.md) · [Source policy](../SOURCES.md)
