# YouTick skill sources

Codex reads `.agents/skills/`. Claude Code uses the same directory via `.claude/skills`. The [task map](../../AGENTS.md) links every active entrypoint. The `youtick-*` workflows are local. Keep shared architecture in [V2 boundaries](../../docs/architecture/README.md).

## Upstream material

[near/agent-skills](https://github.com/near/agent-skills/tree/cb32b6af195e636c1e9c2efe2ea75a6d85b6b67b) supplies examples for `near-api-js`, `near-smart-contracts`, `near-contract-audit` and `near-intents`. The retired `near-dapp` wallet guide has no local SKILL.md entrypoint. Its upstream files remain for provenance only.

[upstream-lock.json](upstream-lock.json) records the revision and SHA-256 hashes. Each original SKILL.md is stored as UPSTREAM.md. Rules and references are verbatim. Only the scoped entrypoints are project instructions. The upstream smart contract guide declares MIT. No repository-wide license was present at this revision.

## Maintenance

Compare a pinned candidate outside the checkout against the lock and installed dependencies. Review changes before updating the revision, retained files and hashes together. Keep local entrypoints separate from imported examples. Use repository-relative paths in backticks and relative Markdown links for guidance. Run the agent checks in [testing](../../docs/testing.md) after changing paths or skills.
