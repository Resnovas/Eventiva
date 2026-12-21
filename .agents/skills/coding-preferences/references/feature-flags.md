# Feature flags

**Posture: standards.** Every application and every Odoo module has PostHog feature flags set up. This includes web apps, React Native apps, backends, CLIs with remote behaviour, and Odoo modules. Flags are managed only in PostHog.

This page is a thin index. Details live in the files beside it.

## The three rules that bite hardest

1. **No substitute toggles.** Do not use environment variables, config files, Odoo system parameters or another flag service in place of a PostHog flag. A toggle outside PostHog cannot be targeted, rolled out gradually or audited.
2. **Every flag has a safe default in code.** The default applies when PostHog is unreachable or the flag is missing. Offline-first apps are not exempt: they cache the last evaluated values on the device.
3. **Stale flags are a defect.** Once a rollout is complete, remove the flag and its dead branch, then archive the flag in PostHog.

## Files

Load only the one you need.

| File | Read it when |
|------|--------------|
| `references/feature-flags-standard.md` | Setting flags up in any app, or adding a feature. Provider, OpenFeature, which SDK per runtime, what goes behind a flag, naming, ownership, clean-up. |
| `references/feature-flags-odoo.md` | Working in an Odoo module. Where the client lives, server-side evaluation, the company group. |
| `references/feature-flags-offline-and-federation.md` | Building an offline-first app, a React Native app, or module-federated components. Cached values, cold starts, flags on independently deployed components. |

For SDK calls and options, read the vendored `vercel/flags` source (`references/vendors.md`), or Context7 (`/vercel/flags`, `/websites/openfeature_dev`, `posthog-js`, `posthog-react-native`, `posthog-node`, `posthog-python`). These pages record decisions, not API usage.

## Companions

- `references/telemetry.md` lists feature flags among the PostHog must-haves and points here.
- `instrument-feature-flags` and `cleaning-up-stale-feature-flags` ship with the PostHog MCP: SDK wiring, and finding flags ready to remove.
