# Upstream source references

These are upstream implementation source trees for local coding-agent research. Each one is a Git submodule of the upstream's own repository at `externals/upstream/<id>`, pinned to the immutable release commit in [`tools/references/catalog.json`](../tools/references/catalog.json), with only the catalog's source paths and the upstream's root files checked out. They are not runtime dependencies, workspace projects, npm package archives, declaration-only substitutes or a second application baseline. No upstream installation or build scripts run. Eventiva's approved dependency versions and lockfile remain unchanged.

`node --run setup` fetches every reference at its pin (depth 1, no file contents outside the sparse paths) and `node --run check` fails while one is missing or stale. CI checkouts leave them out. A plain `git clone --recurse-submodules` skips them because every entry sets `update = none`.

## Governing rules and scope

The house rule in [coding-preferences/references/vendoring.md](../.agents/skills/coding-preferences/references/vendoring.md) is to mount each upstream under `externals/` as a pinned, sparse submodule of its own repository, fetched by setup (HOUSERULES-3, decided by Jonathan on 2026-11-29). It replaced the earlier copied-subtree rule, because copied source made every clone carry 362 MiB of upstream files and let GitHub's managed Code Quality scan, which has no path filter, extract them on every pull request. Its stated exceptions are an upstream without a stable public Git URL and paths still too large after `sparse`. [coding-preferences/references/effect.md](../.agents/skills/coding-preferences/references/effect.md) additionally requires: **"Keep two copies available: current stable version plus Effect main branch, clearly separated"**. Root [AGENTS.md](../AGENTS.md#source-availability) says a dependency the project leans on heavily is made available under `externals/<name>` and excludes repositories enormous relative to their value.

The audit on 2026-11-16 found no existing `externals` directory. The inventory covers every directly declared non-workspace implementation dependency and the critical PostgreSQL driver. Declaration packages (`@types/node`, `@types/react`, `@types/pg`) are not substituted for implementations or copied from the enormous DefinitelyTyped repository. Node and the disposable PostgreSQL service are separately pinned execution environments, not reference SDKs. This is not a recursive copy of every transitive npm dependency.

Both Effect references check out complete repository trees, including upstream agent/pattern material, scripts, tests and packages. Stable is matched to Eventiva's installed versions, not automatically upgraded when a later release appears. Main is a dated immutable research snapshot. For oversized UI/tooling monorepos, the catalog selects complete implementation/package subtrees rather than unrelated websites, historical assets or test corpora. Original internal paths are retained, because each reference is the upstream repository itself. In particular, the compiler is the complete TypeScript `src` tree; React is all `packages`; React Native includes the entire native/JS implementation and code generator; PostHog includes each SDK's complete `src` plus shared core implementation. These scoped entries are not complete repository checkouts.

### Exact inventory

[`tools/references/catalog.json`](../tools/references/catalog.json) is the reviewed list of URLs, immutable commits, release tags, versions, licenses and source scopes. [`.gitmodules`](../.gitmodules) carries the same URLs and scopes, generated from it by `tools/references/pin.mjs`, and the gitlink under `externals/upstream/<id>` carries the commit. Look up an entry's `paths` before browsing it; the original repository structure starts below its entry directory.

[`tools/references/catalog.json`](../tools/references/catalog.json) is the reviewed list of URLs, immutable commits, release tags, versions, licenses and source scopes. [`upstream/sources.json`](upstream/sources.json) additionally records every retained notice and the original Git tree/blob identities. Look up an entry's `paths` before browsing it; the original repository structure starts below its entry directory.

Versions below identify published releases through their upstream tags or npm `gitHead`. Upstream source manifests are not rewritten: Nx uses development version `0.0.1`, and the React Hooks plugin's release-tagged source still says `7.0.0`. Their publish tooling stamps the released versions. Main contains `.agents` and `scripts` but no top-level `.patterns` directory at the recorded commit; the complete tree is preserved as published.

- `effect-stable`: Effect 3.22.5; platform 0.97.4, platform-node 0.108.4, sql 0.52.2, sql-sqlite-node 0.54.1, cluster 0.60.5, rpc 0.76.4, experimental 0.61.3, vitest 0.30.1. `effect-main`: commit `3d13d1e84a933bfd4b90952ad9a221728326e923`, captured 2026-11-16. Separate release trees cover sql-pg 0.53.1, workflow 0.19.1 and language-service 0.87.5.
- React and React DOM 19.2.3; React Native 0.85.3 and its code generator; React Native Web 0.21.4; Async Storage 2.2.0.
- Expo 56.0.24; CLI 56.1.27; Metro runtime 56.0.21; Babel preset 56.0.21; localization 56.0.6; splash-screen 56.0.16; status-bar 56.0.4; system-ui 56.0.5. Independently released packages retain their own npm `gitHead` commits, not an approximate shared Expo tag.
- Metro and its 13 companion packages 0.84.5, the exact implementation dependencies of `@expo/metro` 56.0.2. The latter describes itself as a "Generated and versioned meta-package wrapping Metro". Its published `expo/expo-metro` URL returns 404 and its `gitHead` is absent from both public Expo repositories checked. Under the no-stable-public-URL exception, no wrapper source is invented or replaced with npm artifacts; the actual upstream Metro implementation is copied at its matching release.
- FormatJS intl 6.2.0, React Intl 12.2.0, intl-getcanonicallocales 3.4.0, intl-locale 5.5.0, intl-pluralrules 7.1.0, CLI 6.20.0 and ESLint plugin 8.1.4.
- OpenFeature core 1.12.0, server SDK 1.23.0, web SDK 1.10.0 and React SDK 1.4.1.
- PostHog Node 5.63.1, React Native 4.87.1 and OpenFeature provider 0.1.3, each with its same-commit shared core source; node-postgres (`pg`) 8.23.1 including its repository packages.
- TypeScript 6.0.3; Nx and all seven directly used Nx plugins/devkit 24.0.6; Vite 8.3.8; Vitest and coverage-v8 4.1.12; Playwright 1.65.1.
- ESLint 10.15.0; `@eslint/js` 10.0.1; typescript-eslint 8.73.0; React Hooks ESLint plugin 7.1.1 at its own release, not the older copy in the React release; Prettier 3.10.1; eslint-config-prettier 10.1.8; Babel core/runtime 7.29.13 plus upstream helpers.

### EVE-308 full-batch qualification

Jonathan selected full remediation on 2026-11-27: [EVE-308](https://app.plane.so/tgtgamer/browse/EVE-59/) / [Eventiva#1128](https://github.com/Resnovas/Eventiva/issues/1128). The 26 candidate upgrades above also include `oauth4webapi` 3.8.9, `eslint-plugin-jsdoc` 65.5.0 and OpenTelemetry API 1.10.0. The one additional compatible pin is shared Effect 3.22.5, satisfying Platform 0.97.4 and Experimental 0.61.3's `^3.22.5` peers. The main research snapshot and unrelated source pins stay unchanged.

Fifteen release entries are refreshed using peeled immutable tags, with original source paths, bytes, modes and notices. Prettier 3.10.1 uses its peeled release tag `deda65fd47c285b974e2a4397f26a33cfc1746b8`, distinct from npm's pre-publication `gitHead`; this is release-tag provenance, not an assertion those commits are identical. At the time a copied aggregate bundle with a byte-identity check and a 350 MiB limit held these trees; HOUSERULES-3 replaced it with the same 45 commits as pinned submodules, and every recorded tree identity matched.

The telemetry adapter uses the same Effect HTTP JSON body helper as its former fixed serializer layer. Removing `@effect/opentelemetry` removes its unused unconditional SDK peer bridge, rather than forcing SDK 2.x to accept API 1.10.0 or migrating to SDK 3.x. The API pin remains declared without a current direct source consumer. No peer override, security exception, cooldown reduction or runtime export authorization follows from this source refresh. Full qualification and Jonathan's required review are recorded separately in the [task record](../docs/planning/dependency-batch-eve308.md).

## Licenses and security

Each reference is the upstream repository at its release commit, so original root licenses and notices, nested notices, upstream README and package metadata are exactly as published; the sparse checkout always includes the upstream's top-level files. Eventiva's FCL header is not applied to upstream code. Most upstream projects use MIT; OpenFeature, TypeScript and Playwright use Apache-2.0. Per-file and nested third-party notices remain authoritative, including fixture licenses. The catalog's `license` field summarizes upstream metadata; it does not relicense upstream files.

Treat upstream scripts, agent instructions, fixtures and example credentials as untrusted reference data. Do not install dependencies inside these trees or run their scripts. Setup fetches only the pinned public commits and initializes no nested submodules. Git verifies every checked-out file against the pinned commit, so a checkout cannot drift from its upstream source without showing as modified.


## Isolation and verification

- PNPM explicitly excludes `externals/**`; upstream manifests cannot join the workspace. The reference check rejects workspace dependency values pointing into `externals` and checks copied release versions against active manifests.
- Nx, ESLint, Prettier, Docker, Graphify and CodeQL exclude `externals`, and CI checkouts leave its submodules out. Upstream source is not reformatted, relicensed, indexed or security-scanned as Eventiva code, shipped in the Docker context or discovered as Nx projects. `.github/codeql/codeql-config.yml` retains active Eventiva source in scope; the reference check requires its upstream exclusion. Without it, CodeQL extracts upstream implementations and fixtures and can exhaust its job limit.
- TypeScript projects retain explicit active source roots/project references. Tests and builds retain their existing scoped inputs. The compiler-resolved workspace boundary gate rejects direct, transitive, aliased, type-only, dynamic and CommonJS imports into the references, including imports from tests and agent examples. This is a CI boundary, not a sandbox against deliberately executing arbitrary files.
- `node tools/references/check.mjs` checks every catalog entry against its `.gitmodules` section and gitlink (url, commit, `update = none`, sparse paths), rejects uncatalogued submodules and trees under `externals/upstream`, and validates release/workspace pins. `node --run check` runs it, its regression tests and the house externals check, which fails while a checkout is missing or stale. `node --run verify` additionally checks the complete active source/declaration graph and executes the existing application gates.

For example, inspect stable Effect's actual implementation at `upstream/effect-stable/packages/effect/src/internal/core.ts`, then compare the same package in `effect-main` as research only. Import `effect` in application code, never a path below `externals`.

## Update procedure

1. Update Eventiva dependencies only through their own approved change. Identify each exact release's upstream tag or npm `gitHead`; peel annotated tags to immutable commits and review licensing and repository size. Update the entry in `tools/references/catalog.json`. A main-branch refresh records a new dated commit without changing the stable pin.
2. Run `node tools/references/pin.mjs`. It rewrites the `externals/upstream/` sections of `.gitmodules` and their gitlinks from the catalog and leaves other submodules alone.
3. Run `node --run setup` to fetch the new pins, then review the upstream change between the old and new commits in the upstream repository. Eventiva's diff is the catalog, `.gitmodules` and the gitlinks.
4. Run `node --run check`, `node --run verify`, `pnpm nx show projects --json` and `pnpm -r list --depth -1 --json`. Confirm the project/package inventories contain no upstream entries and no runtime import or dependency uses `externals`. Commit with the authorized human identity, DCO sign-off and applicable AI credit.

If a check fails, fix the catalog entry or rerun `pin.mjs` rather than editing upstream files or weakening the check. If a release has no stable public source, record that exception explicitly; never substitute a nearby tag, generated declarations or a compiled npm archive.
