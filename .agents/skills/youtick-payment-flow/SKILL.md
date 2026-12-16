---
name: youtick-payment-flow
description: "Trace YouTick V2 upload fees, USDC checkout, VAT, Cleeng card orders, escrow, refunds and duplicate or uncertain payments."
---

# V2 payments

Follow [project permissions](../../../AGENTS.md). Identify the rail, network, account, ticket or job ID and amount before tracing a payment. Preserve integer units. Reconcile the same operation after a timeout or lost response before considering a new submission.

- **USDC** — trace `apps/web/lib/v2/purchase.ts` and `workers/relayer/src/purchase.ts` for tickets, `apps/web/lib/v2/upload.ts` and `workers/relayer/src/upload.ts` for fees. Verify the approved delegate bytes, token, amount and purpose through `ft_on_transfer` in `contracts/market-v2/src/lib.rs`. Check ticket VAT against the final publication price and signed expiry. Confirm `get_ticket` or `get_media_job` in final state. For interrupted transfers use [Stream recovery](../youtick-stream/SKILL.md).
- **Funding** — [1Click](../near-intents/SKILL.md) tops up the user's balance. Refresh USDC before the separate purchase approval.
- **Cards** — follow `apps/web/lib/v2/card-checkout.ts` and `workers/payment-service/README.md`. Keep Cleeng sandbox-only and off by default. Match verified events or authorized reports to the order, amount and currency. Deduplicate deliveries. Ignore browser redirects as proof. Check `workers/payment-service/src/card-operator.ts` for pending hashes, issuance and voids after refunds or lost chargebacks.
- **USDC refunds** — first watch leaves funds in escrow. Trace `apps/web/lib/v2/refunds.ts` to `workers/payment-service/src/refunds.ts`. Separate signed requests, decisions and confirmed refunds. Retry a failed status read without resubmitting the request. Check recipient, expiry, takedown, release and failed-transfer restoration. Preserve the original D1 records. The operator runs `workers/payment-service/scripts/refunds.mjs`.

Choose affected Web, Relayer, Payment service, Stream Bridge and Market v2 checks from `docs/testing.md`. Test replays, mismatched amounts, expiry and ambiguous outcomes with synthetic data.
