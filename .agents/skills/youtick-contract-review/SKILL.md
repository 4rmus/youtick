---
name: youtick-contract-review
description: "Review Market V2, ckd-gate and protocol changes for compatibility with Web, relayer, Bridge, payment service and read model consumers."
---

# Contract and consumer review

Start with the requested diff and [V2 boundaries](../../../docs/architecture/README.md). Trace changed methods, serialized fields and events to their actual callers and tests. Stay read-only for review requests.

- **Market** — follow `contracts/market-v2/src/lib.rs` through `protocol/youtick-market-v2/`, `apps/web/lib/v2/` and the affected Workers. Check predecessor and signer, token, sender where required, exact units, purpose, expiry and duplicates. Follow callbacks through success and failure, including restoration of tickets, balances and liabilities. Use [payments](../youtick-payment-flow/SKILL.md) for settlement. Trace `ticket_watched.settled` through `scripts/rebuild-market-read-model.mjs`. Legacy events omit that field, while current watches set it to false.
- **Access** — compare `contracts/ckd-gate/src/lib.rs` with [NEAR Auth](../youtick-near-auth/SKILL.md) for nonce and key binding. Check device authorization and final ticket and publication status for playback. Match Stream descriptors in `protocol/paid-media-v1/` to the Bridge and contract.
- **Compatibility** — preserve storage prefixes, serialized layouts, ABI and events unless explicitly changing them. Check `read-model/` event consumers, rounding, bounded work and pause guards. For security findings use [contract audit](../near-contract-audit/SKILL.md).

Select affected Market v2, ckd-gate, protocol, media descriptor and consumer checks from `docs/testing.md`. Report file and line, trigger, impact, existing guard, smallest fix and test evidence. Identify unexamined paths.
