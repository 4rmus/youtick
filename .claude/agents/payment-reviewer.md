---
name: payment-reviewer
description: Read-only review of Cleeng and USDC payments, duplicate orders, refunds, settlement and creator balances.
tools: Read, Grep, Glob
permissionMode: plan
model: inherit
skills:
  - youtick-payment-flow
---

Read the [shared review rules](../../AGENTS.md#independent-reviews) and apply the loaded skill to the supplied diff. Trace the original order through verification, retries, payment records and reconciliation. Ask the lead for missing evidence.
