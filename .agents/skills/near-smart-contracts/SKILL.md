---
name: near-smart-contracts
description: "Implement and test Rust state, storage, methods and callbacks in YouTick Market V2 and ckd-gate."
---

# NEAR contracts

Check the affected manifest and adjacent Cargo.lock before editing. Use Rust 1.97.1 and cargo-near 0.22.0. Both contracts pin near-sdk `=5.33.0` with legacy collections and default features disabled. Use `--locked` for builds, tests and clippy. Never run `cargo update`.

Trace callers and callbacks, including failed promises. Preserve storage prefixes, layouts, ABI and events outside the requested change. Keep existing tools and collections. Never infer a migration or deployment from an example.

Use the matching contract section of `docs/testing.md` and protocol checks for wire changes. Follow [consumer review](../youtick-contract-review/SKILL.md) for shared interfaces and [audit](../near-contract-audit/SKILL.md) for security analysis.

Load only relevant upstream references and verify their APIs against the pinned SDK:

- [Storage and deposits](rules/security-storage-checks.md), [collections](rules/state-collections.md)
- [Contract macros](rules/structure-near-bindgen.md)
- [Promises and callbacks](rules/xcc-promise-chaining.md)
- [Migration](rules/upgrade-migration.md) — only for an authorized state change
- [Integration testing](rules/testing-integration-tests.md) — retain the repository's existing test runner
- [Events and contract tools](rules/best-contract-tools.md) — no new crate merely for an example
- [Chain signatures](rules/chain-signatures.md), [yield/resume](rules/yield-resume.md) — only when the task uses them
- [Upstream documentation](UPSTREAM.md) for additional security topics. Project manifests govern SDK compatibility.

[Source policy](../SOURCES.md)
