---
name: youtick-web-ux
description: "Design or review YouTick Discover, screening, ticket, player and Studio interfaces for mobile, accessibility and Turkish or English copy."
---

# Viewer and creator experience

Identify the role, route, current state and next action. Inspect `apps/web/app/(site)/(viewer)/`, `apps/web/components/v2/` and the existing `apps/web/components/ui/` primitives. For routing or caching, check the installed Next.js version and its bundled docs.

- **Viewer** — trace Discover → screening → checkout → My Tickets → playback. Check sold/unavailable states, pending approvals and recovery. Keep the price, currency, consent and access conditions consistent across steps.
- **Creator** — trace invite → Studio → upload or resume → publication. Preserve drafts, progress and the distinction between a pending payment and a paid job.
- **Language** — use `apps/web/hooks/useBrowserLanguages.ts` for V2 copy. Check Turkish and English in normal, empty, loading and error states. Payment eligibility in `apps/web/lib/v2/funding.ts` depends on the language list and configuration. Do not infer eligibility from translated text.
- **Interaction** — verify narrow and wide layouts, long labels, focus order, touch targets, keyboard controls and overlays. Provide one clear next action after an error.

Run affected Web checks from `docs/testing.md`. Use synthetic states when testing approval and payment UI. State which routes, viewports, languages and interactions were actually exercised.
