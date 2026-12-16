---
name: youtick-release
description: "Plan or verify YouTick protected V2 testnet, Preview and Production releases, bootstrap, shutdown and rollback. Use for release tooling and deployment evidence."
---

# Protected releases

Start with [permissions](../../../AGENTS.md) and [release prerequisites](../../../docs/release-runbook.md). Preparation and inspection grant no authority to dispatch. Require approval for the exact environment, reviewed main SHA, mode and operations. Verify successful push CI and matching artifacts. Use only protected GitHub workflows.

- **Testnet** — follow the [V2 runbook](../../../docs/v2-testnet-runbook.md) and current policy. Distinguish one-time `.github/workflows/bootstrap-v2-testnet.yml` from `.github/workflows/deploy-v2-testnet.yml` for Workers and `.github/workflows/deploy-v2-testnet-bridge.yml` for Stream. Never replay a partial bootstrap. Check the Market, CKD trust root, operator methods, customer code, descriptor and origins together. Start closed and keep card activation separate.
- **Preview** — use `.github/workflows/deploy-preview.yml` and the [Cloudflare runbook](../../../docs/cloudflare-release.md). Testnet access requires explicit opt-in. Verify routes and actual sign-in separately.
- **Production** — `.github/workflows/promote-production.yml` promotes the matching closed production artifact. A Preview testnet session does not authorize production activation.
- **Rollback** — stop on a mismatched identity, failed check or unknown result. Inspect receipts before any retry. With approval, close affected gates, verify access denial and restore reviewed web or Worker versions. Preserve chain state, payment records and pending operations.

For tooling changes use Protected release tooling checks in `docs/testing.md`. Report the target, SHA, run, mode, verified effects and unresolved checks. Keep local, testnet provider, Preview and Production evidence separate.
