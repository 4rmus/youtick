# Viewer gate testnet installation

**Disabled.** The manual Viewer gate testnet bootstrap workflow applies only
to `yt-viewer-v3.testnet`. It does not create or fund accounts, migrate
tickets, change Market V2, provision Cloudflare, or enable Google sign-in.
Never run the Market bootstrap to install this gate.

## Before a release

- The account owner reserves the exact name separately. Both final RPC
  reads must show an empty account with no existing code, global contract,
  application storage or stake and only the reviewed Ed25519 full-access key.
  Both reads use FastNEAR. They share an operator and cannot prove history.
- Review the account creation receipt, funding, all previous keys and
  actions. Preserve any previous installation attempt record outside
  Actions. Reconcile an uncertain receipt before considering any further
  operation. No field in the workflow funds the account.
- Complete the [issuer and verifier review](architecture/viewer-recovery.md#automatic-google-signing-key-updates).
  Use a real reviewed public setup for the intended Google client and
  layout. Never use local rehearsal parameters. Confirm that three distinct
  operators control the voter keys.
- Resolve recovery key loss, finite allowance exhaustion and loss of a
  voting quorum before signing. The current Google rotation operation only
  changes the issuer set. It does not replace lost operator keys. Removing
  the final full-access key while these issues remain could permanently
  strand users.
- Provide public, independently reviewed records in `contracts/viewer-gate/`
  named `account-history-review.md`, `setup-review.md` and
  `recovery-lifecycle-review.md`. Pin the SHA-256 of each in
  `bootstrap-policy.json`. Reviewers must check their contents. Digest
  checks only establish that the reviewed bytes have not changed.
- In a separate reviewed change, pin the exact WASM SHA-256, the 2,025-byte
  verifier as lowercase hex and its SHA-256, three ordered 32-byte Ed25519
  voter keys as lowercase hex, the two distinct NEAR public keys and the
  positive recovery allowance in decimal yoctoNEAR. All five public keys
  must be distinct. Leave the policy disabled until every prerequisite
  above has been met. Keep the application and Workers closed during setup.
- Require successful main push CI, CodeQL and a GitHub attestation for the
  exact viewer artifact, commit, repository, workflow and attempt.
  Protect the `v2-testnet` environment with required reviewers and prevent
  self-review. Do not store an account private key in Actions.

## Owner approval and one-shot execution

The workflow uses the current main SHA, the successful push CI run ID
and the SHA-256 of the committed policy file. Every dispatch starts a
new run. Re-running a job is prohibited. Source or account drift stops
the operation.

1. Use `PLAN_ONLY` to inspect a proposed deployment. It produces an
   unsigned plan. The existing account must hold at least the calculated
   reserve and at most 10 test NEAR, inclusive. The recovery key allowance
   remains capped at one test NEAR and must fit the available balance
   after storage and initialization. The reserve calculation has its own
   one-test-NEAR ceiling. It includes 64,000 bytes of storage, 350 Tgas
   and two yoctoNEAR for planning. It is neither a fee quote nor a
   protocol spending cap. The deployment attaches zero deposit and
   makes no transfer. Storage and gas are charged to the gate.
2. Only after explicit approval of the target, amount, key removal and
   exact revision, use `INSTALL_AND_REMOVE_OWNER_KEY`. This generates a
   **fresh** unsigned plan before the protected job. Download that run's
   `viewer-unsigned-<run ID>` artifact. Check the SHA-256, both NEAR
   account IDs, nonce, block hash and action bytes independently. Confirm
   the four actions in order. Deploy the attested WASM, call `init` with
   50 Tgas and exactly the verifier followed by three voter keys, add a
   restricted key for `recover` on this gate only, then permanently remove
   the sole full-access key. No other action is allowed.
3. The owner independently verifies the unsigned bytes and signs the
   32-byte SHA-256 digest of the Borsh transaction using the account key
   offline. The plan's base58 `hash` must decode to this digest. Do not
   sign text or a message-login envelope. Before approving the installation
   job, provide the detached 64-byte signature as 128 lowercase hex
   characters in the protected environment secret
   `VIEWER_GATE_OWNER_SIGNATURE`. Do not put signatures in dispatch inputs,
   issues, logs or artifacts. No service receives a private key.
4. The job rechecks approval policy, CI, account state and the complete
   signed plan. The plan expires 30 minutes after its reference block.
   It records the public transaction hash in `viewer-v3-install-attempt`
   before a single broadcast. Save that public record with the deployment
   evidence. The artifact expires after 90 days. Remove the temporary
   environment signature after the attempt.
5. Require a final successful self-call and matching code, verifier, voters,
   empty initial registry and nonce table, and exactly the expected restricted
   key at the installation receipt block on both endpoints. A successful
   installation leaves recovery unavailable until the signed Google
   registry has been published separately.

## Ambiguous results

After any possible send, stop. Preserve the public attempt hash even if
the job was interrupted. Use `VERIFY_ONLY` with that transaction hash and
the original pins on reviewed main. This mode reads the finalized receipt
and its historical block without signing, broadcasting or relying on a
retained CI artifact. A missing receipt, unavailable historical state, or
conflicting answer leaves the result unverified. Never delete a marker to
retry. Retain the review records and policy pins when disabling installation.

## Local verification

Run with Node 24, the locked Relayer dependencies, Bash, Python 3 and jq.

```bash
npm --prefix workers/relayer ci --ignore-scripts --no-audit --no-fund
node --test workers/relayer/recovery/bootstrap*.test.mjs scripts/ci-security.test.mjs
```

The tests use generated fixture keys, mock RPCs and a local GitHub CLI
fixture. They cannot establish the state of the live account or prove a
deployment. The [separate VM rehearsal](testing.md#new-viewer-tickets-and-automatic-issuer-rotation)
checks the real gate binary and synthetic proof rotation.
