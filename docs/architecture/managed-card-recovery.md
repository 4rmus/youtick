# Managed card recovery

> The fresh [direct identity profile](direct-identity.md) replaces broker login
> for new test users. It reuses the card derivation and custody procedure below.
> For direct card backups add `purpose: 'direct-card-v1'` or
> `purpose: 'direct-card-v2'` to the trusted scope, one per generation.
> Use `https://accounts.google.com` and the exact Google web client ID for
> this testnet deployment, including for passkey accounts. Preserve the
> identity registry and each individual root fingerprint. The optional
> [Studio backup](direct-identity.md#managed-studio-backup-and-recovery-drill)
> needs its own root, purpose and wrapping key. Omit purpose for broker backups.
> The original broker profile is retained for compatibility.

**Broker profile, LOCAL_TEST only.** The supported rehearsal is testnet with
Cleeng Sandbox. Production stays closed. No new contract, user database, recovery
site or OAuth client is needed. The only new runtime boundary is one private
Cloudflare Worker because the existing relayer has a full-access NEAR key.

## Sign-in and devices

1. Use the existing NEAR Auth Google or passkey screen, authorization code,
   PKCE, state and exact popup origin/source. Request only OpenID, with
   `prompt=login` and `max_age=0`. Keep the verifier, proof and derived keys
   in memory. A reload requires sign-in. The device key in IndexedDB remains
   non-extractable. After storage loss, treat the browser as a new device.
2. The relayer forwards only a bounded private-login body through
   `PRIVATE_TICKET_RECOVERY`. The bound Worker checks its own origin list,
   network, client, Market and fingerprint. It verifies the pinned **broker's**
   RS256 signature, issuer, audience, authorized party, timestamps, subject
   and nonce. The nonce binds network, Market, origin, root fingerprint,
   random verifier, optional device digest and credit intent. A transaction
   approval cannot be used here. Signed `auth_time` must be less than five
   minutes old, even for a newly issued token.
3. Google federation remains with NEAR Auth. Google public-key rotation
   upstream is the provider's responsibility. YouTick verifies the actual
   issuer through its JWKS with a ten-minute cache, one in-flight fetch per
   verifier and a rate-limited refresh for unknown key IDs. Direct Google
   tokens are refused. No project-maintained Google key quorum is needed.
   See [OIDC authentication age](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)
   and [Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect).
4. Only a stable verified issuer and subject select the library. Same email,
   different subject means separate accounts. A synced passkey can recover
   the same subject on another supported device. A lost device-bound passkey
   without a surviving provider method cannot be recovered by YouTick.
   Do not join identifiers locally. Provider-side linking would require
   proof of both identities, explicit informed consent, preservation of
   the original subject and conflict checks for both ticket libraries and
   any creator or financial accounts. No linking is enabled in this change.
5. The Worker uses HMAC-SHA-256 over the original scoped identity digest.
   The relayer sees the per-login result. The root stays on the bound Worker.
   The original Durable Object checks the market pin, consumes the nonce
   atomically and issues an optional revocable session bound to the viewer
   and device. Only then is the derived material returned to the browser,
   with no caching. Never attach the service to the payment, Bridge or Studio
   operators. A compromised recovery operator could derive card ticket keys,
   and a compromised relayer could capture individual login responses.
   Neither a ticket key nor a recovery response authorizes a NEAR account
   signature, USDC payment, creator transfer, issuance or refund decision.
6. For card checkout use the existing consent, purchase signature, order
   reconciliation, verified sale and final Market ticket. The browser scans
   all managed generations for ownership and uses only the current one for
   new purchases. It rejects non-card results. Viewer login requires no RPC,
   funding, CKD, MPC or on-chain identity. Studio account lookup, invite
   redemption and transaction-specific approvals remain separate.
7. A user must explicitly choose to watch on an unlinked device. The relayer
   checks both the ticket signature and the matching device session, including
   freshness before signing and on retries. Final Market confirmation is
   mandatory. Three active devices per ticket, 30 days per link, renew only
   an existing device in its last seven days. A fourth requires explicit
   removal. Earlier sessions cannot re-link a removed browser. The app checks
   session state on resume and every 30 seconds while visible. Market verifies
   signatures and epochs. The additional identity check is a relayer policy.
   A previously issued Stream token can survive until expiry (at most 180 s).
   No new token is issued for a voided, refunded or taken-down ticket.
   The first watch still precedes token issuance. An ordinary repeat watch
   needs no new login, proof or blockchain write while authorization is valid.

## Custody and recovery drill

- Use the disabled template `workers/relayer/wrangler.managed.toml`. Provision
  only via a separately authorized protected release. This repository does
  not provision the new Worker's secrets. No public routes, preview URLs,
  signer, RPC, storage binding, container, queue, payload logging or tracing.
  Restrict deployment and backup permissions separately. Treat the relayer
  and its service binding as trusted processors. Do not log requests,
  identity tokens, subjects, key material, signed URLs or session data.
- Preserve each existing generation exactly. For a new installation generate
  an independent random 32-byte root. The Worker secret
  `PRIVATE_TICKET_KEY_V1` is lowercase hex. The public V1 pin is lowercase
  SHA-256 hex of the decoded bytes. Keep a trusted record of network, Market,
  issuer, client ID, individual pins and generation order outside the backup.
  Keep the original relayer account, object namespace and identity mapping.
- Before activation or removal of a legacy binding, test an independent restore.
  The offline module `workers/relayer/scripts/managed-backup.mjs` accepts
  buffers in memory. Use `sealRoot(root, wrappingKey, scope)` with a separate
  random 32-byte wrapping key and `{ network, market, issuer, clientId, fingerprint }`
  for **each** root. Keep two encrypted copies in separate failure domains
  and independent custody for the wrapping keys. Never use a user password,
  a payment secret, command-line arguments, source control or logs for keys.
  AES-256-GCM authenticates the scope and format. For wrapping-key rotation
  use `rewrapRoot(envelope, oldKey, newKey, scope)` and validate the replacement
  with `restoreRoot` before retiring the old copy. Clear owned buffers after use.
- For the supported **V1 to V2** root rotation retain V1 and add an independent
  `PRIVATE_TICKET_KEY_V2`. Pin the lowercase SHA-256 hex of the UTF-8 encoding
  of `JSON.stringify(['youtick.private.roots.v2', pinV1, pinV2])` on Worker,
  relayer and browser. Both keys must be present in that order. The new HMAC
  domain is `youtick.private.ticket.v2`. A rotated response carries both named
  keys instead of the legacy field, so obsolete clients fail closed. After
  the first successful rotation the original object rejects replacement or
  downgrade. This is a bounded two-generation implementation.
- Before switching, close new sales, drain and reconcile old orders including
  created, awaiting-payment, paid, void-pending, late events and unknown
  transactions. Preserve payment D1 and outstanding operations. A pending V1
  order is invisible to the ownership scan until issuance. Never retry it as
  a V2 purchase. Verify updated clients and a rollback build that reads both
  generations. Check a known V1 ticket, a V2 ticket, consent and device removal
  before reopening. Never roll back to a single-key build after the V2 pin.
- On loss or suspected compromise, close checkout and affected login routes,
  isolate access, preserve the object, pending receipts, payment records and
  chain history. Restore from independently authenticated backups, compare
  each pin and the combined pin, verify both existing public ticket IDs,
  check revocations and reconcile before reopening. Missing roots, corrupt
  backups or conflicting pins must stop recovery. Never regenerate a missing
  root, bootstrap Market, clear the pin, or switch to CKD. Losing all copies
  and wrapping keys is irreversible. Rotation protects new tickets only.
  Compromise of V1 still threatens existing V1 tickets. Contain affected
  playback and assess an owner-approved migration or reissue separately.

## Environment boundaries

- **Legacy testnet** keeps its original Market, broker, client and trusted
  current/retired CKD gates on the matching legacy deployment. It retains
  its original public sign-in disclosure. Never route legacy transactions
  to the private-only relayer. Do not decommission access to old tickets
  during a rehearsal. A legacy CKD ticket cannot be reconstructed from a
  managed root. Earlier Studio signing flows may publish provider identifiers.
- **Managed testnet** remains explicitly gated. Follow the
  [acceptance procedure](../v2-testnet-runbook.md#stage-4-4-private-viewer-acceptance-261215).
  Verify the root service and backup before changing a relayer. The release
  receipt records a configured public pin. Only an actual recovery can
  demonstrate custody. Existing production and preview defaults remain closed
  to this flow.
- **Mainnet** has no approved provider in the Web or protocol trust tables.
  Confirm issuer, JWKS, callback origins, subject continuity, signed
  `auth_time` for both methods, lost-phone behavior, storage loss, installed
  PWA, physical iOS/Android and desktop popups before enabling it. Require
  separately verified Market identities and methods, operator separation,
  device quotas, production card-provider support, refund reconciliation,
  Stream policy, backup drill and rollback. Sandbox and local timings cannot
  establish those facts. No production secrets, routes or mainnet roots
  are supplied here.
- **Deferred** experiments remain in [viewer recovery](viewer-recovery.md).
  The application has no entry point to the separate portal. Proof generation,
  Containers, the shared queue, issuer observers, Salt, Viewer Gate and
  recovery-specific MPC are unnecessary for the managed flow. The separate
  Viewer Gate CI artifact requires explicit `VIEWER_GATE_EXPERIMENT=true`.

See [local workload and comparison](../testing.md#managed-login-and-playback).
