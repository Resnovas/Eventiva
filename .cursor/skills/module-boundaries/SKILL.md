---
name: module-boundaries
description: Apply and check Eventiva's Nx module boundaries. Use when creating a package or project, adding a workspace or external dependency, or fixing an @nx/enforce-module-boundaries error.
---

# Module boundaries

`eslint.config.mjs` is the source of truth. The exact type, layer and capability tables, and the external-import limits, are in [docs/foundation.md](../../../docs/foundation.md#boundaries). `tests/boundaries/src/boundary-docs.spec.ts` fails when those tables drift from the resolved lint rule, so read them there rather than copying them.

## Tags

Every `project.json` carries one `type:*`, one `layer:*` and one `capability:*` tag, all with colons:

- Types: `type:core`, `type:shared`, `type:runtime`, `type:integration`, `type:extension`, `type:platform`, `type:test`.
- Layers: `layer:shared`, `layer:frontend`, `layer:backend`, `layer:test`.
- Capabilities: pick the existing tag for what the project provides. A new capability tag needs a matching edit to the foundation guide.

An import must satisfy every matching constraint at once. `type:test` may target any type but stays bound by its layer. There is no `type:database` tier, and neither `import type` nor a `devDependency` is an exemption. SQL adapters, drivers and vendor SDKs are integrations that apps compose. Under Decision INT-1 (see `AGENTS.md`) those adapters are first-party integrations and never use a restricted library such as Zod or the AI SDK, directly or indirectly; only an interop integration, a `packages/integrations/` project that also carries `capability:interop`, may.

## Fixing a violation

1. Read which constraint failed in the lint message.
2. Move the dependency to the project that owns it, or extract a shared contract both sides depend on. Never loosen a tag, add an exception or hide the edge behind a dynamic import.
3. Run `pnpm nx test @eventiva/boundaries-tests` from the root so Nx supplies its project graph, then `node --run verify:static`, which also runs the resolved source and declaration graph checks in `tools/resources/boundaries.mjs`.
