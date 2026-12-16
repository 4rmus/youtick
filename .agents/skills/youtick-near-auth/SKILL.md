---
name: youtick-near-auth
description: "Use for YouTick Google or passkey sign-in, relayer identity checks, CKD, ticket-key derivation and recovery across gates."
---

# NEAR Auth and ticket keys

Trace `apps/web/components/v2/NearAuthV2Provider.tsx` through `apps/web/lib/near-auth/`, `workers/relayer/` and `contracts/ckd-gate/src/lib.rs`. Inspect `apps/web/lib/v2/config.ts` before changing availability.

- Keep the session in memory. Check issuer, audience, expiry and nonce before submission. Bind each CKD request to a fresh ephemeral key using `b64url(sha256("ckd-gate|<gate>|<pk1>|<pk2>"))`. Never log or persist ID tokens, subjects, ephemeral secrets, CKD keys or ticket seeds.
- Change `NEAR_AUTH_PROVIDERS` and `CKD_TRUST_ROOTS` only by reviewed changes against verified provider and chain values. Never trust runtime URLs or RPC responses as new roots. Load BLS code only for CKD.
- Follow `apps/web/lib/ticket-keys/` and `protocol/youtick-market-v2/` for key derivation, signatures and recovery. In `apps/web/lib/v2/gates.ts` an extra sign-in for a retired gate must match the current account. A session alone cannot authorize a payment.

Use Web and Relayer checks in `docs/testing.md`, especially `apps/web/__tests__/unit/near-auth-v2.test.ts` and `apps/web/__tests__/unit/ticket-keys.test.ts`. Check nonce reuse, token rejection, logout, reload and account changes. Simulated MPC is LOCAL_TEST. Follow [project permissions](../../../AGENTS.md) for real sign-ins and submissions.
