# YouTick V2

Shared by Codex and Claude Code. Keep this as the root instruction file. Do not add a competing `CLAUDE.md`. Reply in Turkish. Keep code, comments, repository docs, commits and PRs in English.

## Start here

- Start each task with `git status --short --branch`, then `git fetch origin main` and `git rev-list --left-right --count HEAD...origin/main` (ahead, behind). If fetching fails, report that freshness is unknown and skip the update.
- Outside read-only tasks, if the current branch is `main` and only behind, check that incoming changes preserve all local work, including untracked and ignored files. If safe, run `git pull --ff-only --no-autostash origin main`, verify both counts are zero and reread this file. If blocked, report why. Never switch branches or update another worktree to sync.
- Follow [V2 architecture](docs/architecture/README.md) for ownership and [testing](docs/testing.md) for commands. Check the affected callers, manifests, locks and installed APIs. Preserve disabled defaults. Source and historical records do not establish live state.
- Market V2 decides payments and access. Cloudflare Stream handles video. Only the catalog D1 is rebuildable from chain events. Preserve payment records and keep relayer, Bridge and payment operator permissions separate.
- Choose a skill in this checkout’s `.agents/skills/` by task. Read additional skills only for affected areas. Claude uses the same files through `.claude/skills`. See [sources](.agents/skills/SOURCES.md) for updates.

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

## Match the process to the risk

- **Small edits** — change only the requested copy or styles, verify the result and report briefly. Reviews stay read-only unless fixes were requested.
- **Features and fixes** — state assumptions and a short plan, reproduce bugs with a test, implement and run focused checks.
- **Money, contracts, security or releases** — define the goal, allowed and excluded paths, acceptance criteria and checks for each gate. Seek independent read-only review when available and permitted. Disclose any review gap.

Proceed through gates unless asked to pause after each one. Stop for missing authorization, a decision affecting the outcome or an unresolved blocker.

## Parallel work

- Use at most five subagents. Give each an explicit scope, limits and expected output. Keep non-writers read-only.
- Default to two writers for independent changes. Allow a third only if all three changes can be tested independently. The three-writer limit includes the lead when editing.
- Use one writer for small edits, dependent changes and critical work on payments, smart contracts or authentication.
- Before parallel edits, agree on shared APIs and data formats. Assign each file, including tests, to one writer. If scopes overlap or a dependency emerges, pause the affected writers and have the lead reassign or sequence the work.
- After writers finish, the lead alone integrates changes, runs final checks, stages files and commits.

## Permissions

- **Routine** — local inspection, synthetic tests, scoped edits and local feature branch commits. Preserve user changes and stage explicit paths only.
- **Local by default** — do not push, open a PR (including a draft), mark it ready, enable auto-merge, merge or deploy unless the user explicitly requests that action for the current work. A request to open a PR includes the push needed to create it. A push request alone never authorizes a PR.
- **Explicit approval** — protected GitHub releases, provider or live data writes, remote D1 access, NEAR transactions or signatures, dependency changes beyond locks, toolchain upgrades and CI reruns. Confirm target, scope and amounts where applicable. Users perform real signatures and owner-only steps.
- **Never** — local deployments, direct writes to main, force pushes, broad reset/restore/clean/stash, global agent changes, reading or writing credentials (`.env*`, `.dev.vars`, `~/.near-credentials`, key files), logging tokens, cookies or private data. Never bypass a tool restriction.

## Delivery

- Collect related changes, tests, acceptance fixes and docs on one local branch. Test and commit each gate locally. Finish with a local report. If further verification requires a remote action, explain the blocker and wait for explicit approval.
- When the user requests a PR, batch the milestone into one push and one PR. Avoid stacked PRs and separate PRs for minor guidance or notes. Apply the same approval rule to follow-up pushes, including CI fixes.
- CI selects checks by path and skips drafts. Respond to failure notifications without polling CI.
- Report changes, checks, gaps, blockers and the next step if needed. Use `PASS`, `COMPLETED_WITH_WARNINGS`, `BLOCKED` or `FAILED`. Distinguish `LOCAL_STATIC`, `LOCAL_TEST`, `CI`, `PROVIDER`, `PREVIEW`, `PRODUCTION`, `EXTERNAL_NOT_RUN` and `UNPROVEN`.
