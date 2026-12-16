---
name: near-api-js
description: "Use for near-api-js v7 RPC, reads, delegate actions, signatures, transaction encoding and relaying in YouTick Web and Workers."
---

# near-api-js

Check the calling package's manifest, lockfile and installed exports. Web and Workers can resolve different versions. Follow `apps/web/lib/near.ts` for reads and compare `apps/web/lib/v2/purchase.ts` with `workers/relayer/src/purchase.ts` for delegated actions. Follow `approvedDelegate` in `workers/relayer/src/index.ts` and the tampered approval case in `workers/relayer/src/relayer.test.ts`.

Distinguish [sign-in](../youtick-near-auth/SKILL.md), message proof, approval of exact bytes, broadcast and final receipts. Check signer, network, nonce, expiry, replay protection and integer precision. Reconcile uncertain submissions before retrying.

Choose affected Web or Worker checks in `docs/testing.md`. Use synthetic keys. Examples do not authorize network changes, real signatures or dependency upgrades.

Read only the reference relevant to the change:

- [Account, RPC and transaction APIs](references/api_patterns.md)
- [Contract APIs](references/contracts.md)
- [FT/NFT units and storage](references/tokens_guide.md)
- [Signer and access-key types](references/key_management.md)
- [Meta-transactions and relayers](references/meta_transactions.md)
- [NEP-413](references/nep413.md)

[Original examples](UPSTREAM.md) · [Source policy](../SOURCES.md)
