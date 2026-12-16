---
name: youtick-stream
description: "Use for YouTick Cloudflare Stream uploads, interrupted paid jobs, tus, provider webhooks, publication and playback tokens."
---

# Cloudflare Stream

Use [V2 ownership](../../../docs/architecture/README.md). The Bridge directory retains its historical name. Video bytes flow directly between the browser and Stream.

1. **Upload** — compare `apps/web/lib/v2/upload.ts`, `apps/web/lib/media-upload.ts` and `protocol/paid-media-v1/stream-profile.json`. Check Market identity, creator admission, Stream readiness and descriptor hash before a [fee](../youtick-payment-flow/SKILL.md). Keep the configured tus origin and per-job signature.
2. **Resume** — reconcile the original job, account, file size and fingerprint before another transfer. Handle a paid job with no reservation, a lost response and an upload already processing. Replace a missing, mismatched or expired upload key with a new approval. Reuse the same paid job for `provider_recovery_not_ready`. Stop on `provider_create_ambiguous` or an unavailable RPC. Never repeat the fee during recovery.
3. **Publish** — follow `workers/livepeer-bridge/src/provider-webhook.ts` and `workers/livepeer-bridge/src/cloudflare-stream-verification.ts`. Check webhook authenticity, repeated deliveries, asset ownership, readiness and final publication. A ready asset alone cannot authorize playback.
4. **Watch** — trace `workers/livepeer-bridge/src/playback-tickets.ts` for orchestration, `workers/livepeer-bridge/src/playback-v3.ts` for decisions and `apps/web/lib/v2/playback.ts` for the client. Verify origin, device signature and expiry, final ticket, publication and Stream profile. First `mark_watched` precedes token issuance. It proves neither delivery nor settlement. Enforce the configured customer host and exact signed path. Keep signed URLs out of logs.

Use Web player, Stream Bridge mock and media descriptor checks in `docs/testing.md`. Test resumed jobs, duplicate events and denied playback. Live probes and canaries are owner-only.
