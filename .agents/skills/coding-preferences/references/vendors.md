# Vendors

Preferences and rationale only. API detail comes from the vendor's own source, vendored as below.

---

## Read the vendor's source, not a copy of its docs

**Preference:** When a project depends on a vendor SDK, vendor that SDK's source under `externals/<name>` as a pinned, sparse submodule (`references/vendoring.md`) and read it there. The rows below name the repository to vendor and the house rules that override the vendor's examples. Use Context7 or the vendor's `llms.txt` only for a vendor with no public source, or before the submodule is added.

**Rationale:** Vendor skills restated documentation that changes on the vendor's schedule, so each one was a snapshot rotting quietly and cost description budget on every turn. The source at the pinned commit is the version the project actually runs.

## House overrides for every vendor

Vendor examples are API-shape reference, not code to paste. Wherever a vendor example disagrees, these win:

1. **Secrets** come from the secret manager at run time, or through Vercel Connect on Vercel. Never write a vendor key or token into `.env`, `.env.local`, a shell rc, backend config or any committed file, even when the vendor CLI does it by default.
2. **PNPM** for Node (`pnpm dlx` for one-off runners), and a managed virtual environment for Python.
3. **TypeScript with Effect** (`references/effect.md`): vendor calls sit behind an Effect service; data crossing a durable or network boundary goes through Effect Schema.
4. **Architecture is ours:** a vendor's recommended services, file layout or "keep it in one file" advice does not override Nx boundaries (`references/architecture.md`) or the data default (`references/data.md`).
5. **New behaviour ships behind a PostHog flag** (`references/feature-flags.md`), and AI calls are traced into PostHog LLM analytics (`references/telemetry.md`).

## Per vendor

| Vendor | Vendor under `externals/` | Rules beyond the overrides |
|---|---|---|
| Vercel AI SDK | `vercel/ai` | `@ai-sdk/devtools` is local development only, never shipped. Provider keys through the secret manager, Vercel Connect or the AI Gateway. See `references/ai.md`. |
| Vercel Workflow | `vercel/workflow` | On Vercel use the Vercel World; elsewhere the Postgres World on Neon, so self-hosted and local-first deployments keep durable state. Effect inside each step. |
| Vercel Chat SDK | `vercel/chat` | State in the Redis adapter on Upstash, or Postgres on Neon when the bot's data lives there; the memory adapter is for tests only. Bot replies follow the AGENTS.md writing rules for customer-facing copy. |
| Vercel Flags SDK | `vercel/flags` | PostHog as the provider through OpenFeature, so call sites never name the provider. `FLAGS_SECRET` from the secret manager. Effect code reads flags through a service that owns the in-code defaults. |
| Neon | `neondatabase/serverless` | Never let `neon env pull` or `neon link` write `DATABASE_URL` to a file; use `neon checkout <branch> --no-env-pull` and inject at run time. Data access is Drizzle with Effect, not raw SQL or the serverless driver directly. |
| Convex | `get-convex/convex-js` | Only for a project that has already chosen Convex; it is not a reason to leave Drizzle on Neon. `withIndex` over `.filter()`, validators on `args` and `returns`, `internal*` functions for private calls, typed env from `convex/convex.config.ts`. |
| Clerk | `clerk/javascript` | Never pick an application for the user: pass `--app` only with their ID. The CLI's development keys in an env file are acceptable only for a throwaway claimable app. |
| Cloudflare Workers | `cloudflare/workers-sdk` | Service choice (KV, Durable Objects, D1, R2, Queues and the rest) is an architecture decision, not a vendor default. Ignore the vendor prompt's single-file, no-diffs and Cloudflare-only instructions. |
| Twilio | `twilio/twilio-node` | Trust every `CANNOT` note: rotating the Auth Token invalidates every API key, and an API Key secret is shown once. A2P 10DLC, TCPA consent, opt-out and quiet hours are designed in before the send path. |
| Apify | `apify/apify-client-js` | Actor behaviour and pricing change on Apify's schedule; read the actor's own page at the time of use. |
| Terraform | `hashicorp/terraform-mcp-server` (sparse `/instructions/`) | Merge HashiCorp's example `AGENTS.md` into an existing one; never replace it. Reject any example that puts cloud credentials in backend config. |
| Graphify | `Graphify-Labs/graphify` | Every command through `tools/graphify/graphify`; local models only (`--backend ollama`). See the `graphify` skill. |

Add a row when a project adopts a new vendor whose examples conflict with the house, and only then. A vendor that needs no override needs no row: vendor its source and read it.
