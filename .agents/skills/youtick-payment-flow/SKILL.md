---
name: youtick-payment-flow
description: "Trace YouTick V2 upload fees, USDC checkout, VAT, Cleeng card orders, escrow, refunds and duplicate or uncertain payments."
---

# V2 payments

Follow [project permissions](../../../AGENTS.md). Identify the rail, network, account, ticket or job ID and amount before tracing a payment. Preserve integer units. Reconcile the same operation after a timeout or lost response before considering a new submission.

- **USDC** — trace `apps/web/lib/v2/purchase.ts` and `workers/relayer/src/purchase.ts` for tickets, `apps/web/lib/v2/upload.ts` and `workers/relayer/src/upload.ts` for fees. Verify the approval at `approvedDelegate` in `workers/relayer/src/index.ts`. The rebuilt bytes must match `fatxn` before signing. Check the token, amount and purpose separately in `ft_on_transfer` in `contracts/market-v2/src/lib.rs`. Check ticket VAT against the final publication price and signed expiry. Confirm `get_ticket` or `get_media_job` in final state. For interrupted transfers use [Stream recovery](../youtick-stream/SKILL.md).
- **Funding** — [1Click](../near-intents/SKILL.md) tops up the user's balance. Refresh USDC before the separate purchase approval.
- **Cards** — follow `apps/web/lib/v2/card-checkout.ts` and `workers/payment-service/README.md`. Keep Cleeng sandbox-only and preserve disabled runtime defaults. Only the protected localhost testnet `acceptance` workflow selects Sandbox automatically. Use `card_path=off` to disable it for a release. Match verified events or authorized reports to the order, amount and currency. Deduplicate deliveries. Ignore browser redirects as proof. Check `workers/payment-service/src/card-operator.ts` for pending hashes, issuance and voids after refunds or lost chargebacks.
- **Settlement** — `mark_watched` records a watch before a token can be issued. A USDC ticket enters `watched_in_escrow`. Only `release_expired` credits eligible balances after 30 days. A card ticket enters `watched` without a USDC payout. See `contracts/market-v2/README.md` for legacy tickets.
- **USDC refunds** — trace `apps/web/lib/v2/refunds.ts` to `workers/payment-service/src/refunds.ts`. `apps/web/lib/v2/tickets.ts` reserves 72 hours for a decision, so the UI closes after 27 days while the contract allows 30. A takedown removes the deadline for tickets still in escrow. Separate requests, decisions and confirmed refunds. Retry only transient status errors, at most once. Never resend a signed request automatically. Check recipient, expiry, takedown, release and failed-transfer restoration. Preserve the original D1 records. The operator runs `workers/payment-service/scripts/refunds.mjs`.

Choose affected Web, Relayer, Payment service, Stream Bridge and Market v2 checks from `docs/testing.md`. Test replays, mismatched amounts, expiry and ambiguous outcomes with synthetic data.
