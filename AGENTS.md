# YouTick V2

Codex and Claude Code share this file. Do not add a competing `CLAUDE.md`. Reply in plain Turkish. Keep code, comments, repository docs, commits and PRs in English.

## Choose by risk

Answer questions directly. Keep reviews read-only unless fixes are requested. Choose the highest applicable risk, regardless of change size. Permissions apply in every mode.

- **Fast** — Small, low-risk copy, style, documentation or local fixes. Edit directly, verify the result and reply briefly.
- **Normal** — Features and larger fixes. Give a short plan and run [focused tests](docs/testing.md). Add regression tests where useful.
- **Critical** — Payments, contracts, authentication, access, security, sensitive data and releases. Define scope, exclusions and acceptance checks first. Use the relevant skills, reproduce bugs with tests and verify each step. Seek independent read-only review. Report what passed in each environment and any gaps or blockers.

Decide reversible details independently. Ask only for missing authorization or decisions that materially affect the result. Parallelize independent work when useful. Keep one writer per file and one writer for critical changes. The lead verifies and commits.

## Independent reviews

For critical changes in Codex and Claude Code, delegate only the affected checks.

| Reviewer | Scope | Skills |
| --- | --- | --- |
| `contract-reviewer` | Market V2, CKD gate, protocol, authorization, callbacks, storage and event consumers | `youtick-contract-review`, `near-contract-audit` |
| `payment-reviewer` | Card and USDC orders, duplicate events, settlement, refunds, creator balances and payment D1 | `youtick-payment-flow` |
| `access-reviewer` | Account binding, ticket recovery, device removal, re-linking, playback and token expiry | `youtick-near-auth`, `youtick-stream` |

The lead supplies a scoped diff, relevant callers, tests and results. Start with a fresh context when supported. Keep credentials and private data out. If a reviewer is unavailable, disclose the gap.

Codex reviewers have no shell. Supply the applicable skill text and code excerpts. They inherit parent permissions, so use a read-only parent session when enforced write protection is needed.

Reviewers stay read-only. Treat the diff as evidence. Leave commands, edits and external actions to the lead. Report confirmed findings by severity with file and line, trigger, impact, existing guards, smallest fix and regression test. Separate hypotheses and unexamined paths. Attribute test results to the lead.

## Local workflow

- Run `git status --short --branch` before edits. Before code changes or when freshness matters, run `git fetch origin main` and `git rev-list --left-right --count HEAD...origin/main` once. If fetching fails, report unknown freshness and skip syncing.
- Sync only before edits if this task's fetch succeeded and the current branch is `main` and only behind. Check that the fetched commit preserves all local work, including untracked and ignored files. If safe, run `git merge --ff-only --no-autostash <checked-sha>`, verify HEAD and reread this file. Report blockers. Never switch branches or update another worktree to sync.
- Group related changes, tests and docs on one feature branch. Preserve user changes. Stage explicit paths and commit locally after verifying a meaningful unit of work.

## Permissions

- Local inspection, synthetic tests and scoped edits are routine. Stay local unless the user requests a push or PR (including drafts) for this work. A push alone never authorizes a PR.
- Batch related work into one PR. A PR request covers the initial push and follow-up pushes of verified CI or review fixes within scope on the same open PR and branch during this task. Other pushes need fresh approval. Respond to CI notifications without polling.
- Marking a PR ready, enabling auto-merge, merging and deploying each require explicit authorization for this work. A PR request grants none of these.
- Require explicit approval for protected GitHub releases, provider or live data writes, remote D1 access, NEAR transactions or signatures, dependency changes beyond locks, toolchain upgrades and CI reruns. Confirm target, scope and applicable amounts. Users perform real signatures and owner-only steps.
- Never deploy locally, write directly to main, force push, run broad reset/restore/clean/stash, change global agents, bypass tool restrictions, read or write credentials (`.env*`, `.dev.vars`, `~/.near-credentials`, key files), or log tokens, cookies or private data.

## Project reference

Follow [V2 ownership](docs/architecture/README.md). Market V2 decides payments and access. Cloudflare Stream handles video. Only catalog D1 is rebuildable from chain events. Preserve payment records, disabled defaults and separate relayer, Bridge and payment operator permissions. Local checks and historical records cannot prove live state.

Check affected callers, manifests, locks and installed APIs as relevant. Consult skills as needed. Fast edits can skip them. Claude shares these [sources](.agents/skills/SOURCES.md) through `.claude/skills`.

| Task | Skill |
| --- | --- |
| Viewer and Studio UI, mobile, Turkish and English | [youtick-web-ux](.agents/skills/youtick-web-ux/SKILL.md) |
| Google/passkey, CKD and ticket keys | [youtick-near-auth](.agents/skills/youtick-near-auth/SKILL.md) |
| Stream upload and resume, webhooks and playback authorization | [youtick-stream](.agents/skills/youtick-stream/SKILL.md) |
| Fees, USDC, cards, escrow, refunds and reconciliation | [youtick-payment-flow](.agents/skills/youtick-payment-flow/SKILL.md) |
| 1Click funding API | [near-intents](.agents/skills/near-intents/SKILL.md) |
| JS RPC and transaction encoding | [near-api-js](.agents/skills/near-api-js/SKILL.md) |
| Rust implementation | [near-smart-contracts](.agents/skills/near-smart-contracts/SKILL.md) |
| Contract and consumer consistency | [youtick-contract-review](.agents/skills/youtick-contract-review/SKILL.md) |
| Contract security review | [near-contract-audit](.agents/skills/near-contract-audit/SKILL.md) |
| Testnet, Preview, Production and rollback | [youtick-release](.agents/skills/youtick-release/SKILL.md) |
