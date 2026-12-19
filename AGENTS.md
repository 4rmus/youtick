# YouTick V2

Shared by Codex and Claude Code. Keep this as the single source of project instructions. If Claude Code cannot load it directly, use a root `CLAUDE.md` containing only `@AGENTS.md`; do not duplicate rules. Reply in Turkish. Keep code, comments, repository docs, commits and PRs in English.

## Start here

- Check `git status --short --branch` before local work. For read-only reviews, use `git --no-optional-locks status --short --branch` if needed, report the snapshot revision, and do not fetch or pull. If current remote state matters, query it without changing local Git state. For an edit, fetch `origin main` only when freshness matters, then use `git rev-list --left-right --count HEAD...origin/main` (ahead, behind). If fetching fails, report that freshness is unknown and skip syncing.
- Sync only for requested edits, when freshness matters, and only if the current branch is a clean `main` that is strictly behind. Check that incoming paths do not overwrite untracked or ignored files. If safe, run `git pull --ff-only --no-autostash origin main`, verify both counts are zero and reread this file. If blocked, report why. Never switch branches or update another worktree just to sync. Do not create commits directly on `main`.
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

Proceed through gates unless asked to pause after each one. Stop for missing authorization, a decision affecting the outcome or an unresolved blocker. The lead owns integration and verification. Use no subagents for small tasks. Use two or three by default when work can be split independently; use more than three only for clearly separate scopes and state why. Follow the user's instructions and the runtime's limits. Assign each agent an explicit scope, limits and output. Keep one writer per file or tightly coupled change; use separate worktrees for parallel edits.

## Permissions

- **Routine** — local inspection, synthetic tests, local-only dev and test servers (for example `wrangler dev --local` without remote bindings), lockfile-based installs such as `npm ci` that do not change dependency versions, scoped edits and local feature branch commits. Preserve user changes and stage explicit paths only.
- **Local by default** — do not push, open a PR (including a draft), mark it ready, enable auto-merge, merge or deploy unless the user explicitly requests that action for the current work. A request to open a PR includes the push needed to create it. A push request alone never authorizes a PR.
- **Explicit approval** — protected GitHub releases, provider or live data writes, remote D1 access, NEAR transactions or signatures, adding or removing dependencies or changing their resolved versions, toolchain upgrades and CI reruns. Confirm target, scope and amounts where applicable. Users perform real signatures and owner-only steps.
- **Never** — deployments from a local machine (use approved protected workflows), commits directly on `main`, force pushes, broad reset/restore/clean/stash, global agent changes, reading or writing credentials (`.env*`, `.dev.vars`, `~/.near-credentials`, key files), logging tokens, cookies or private data. Never bypass a tool restriction.

## Delivery

- Collect related changes, tests, acceptance fixes and docs on one local branch. Run one focused check for a small edit and make at most one local commit. For larger work, verify each relevant gate and commit at coherent milestones rather than after every check. Finish with a local report. If further verification requires a remote action, explain the blocker and wait for explicit approval.
- When the user requests a PR, batch the milestone into one push and one PR. Avoid stacked PRs and separate PRs for minor guidance or notes. Apply the same approval rule to follow-up pushes, including CI fixes.
- CI selects checks by path and skips drafts. Respond to failure notifications without polling CI.
- Report changes, checks, gaps, blockers and the next step if needed. Use `PASS`, `COMPLETED_WITH_WARNINGS`, `BLOCKED` or `FAILED`. Distinguish `LOCAL_STATIC`, `LOCAL_TEST`, `CI`, `PROVIDER`, `PREVIEW`, `PRODUCTION`, `EXTERNAL_NOT_RUN` and `UNPROVEN`.
