# Nx Cloud cache and Nx agent setup (Plane EVE-334)

Eventiva connects to Nx Cloud workspace `6b0b555e63e0c9c562b7cc69` through `nxCloudId` in `nx.json` (Resnovas/Eventiva#1171). Plane EVE-333 (Resnovas/Eventiva#1180) turned the shared remote cache on and wired CI ([CI scope](foundation.md#ci-scope-eve-333)); this guide covers every other machine. Machines set up by this guide read task results from the cache; only CI pushes to `main` write new ones. Tokens live in Nx Cloud, GitHub secrets, Amp's Secrets & Env Vars on ampcode.com or the login file `~/.config/nxcloud/nxcloud.ini`, never in the repository, `.amp/settings.json` or `nx-cloud.env`.

## How a machine gets access

Nx Cloud picks the first credential it finds:

1. `NX_CLOUD_ACCESS_TOKEN` in the environment, or in an `nx-cloud.env` file at the workspace root: a CI access token, `read-only` or `read-write`. Nx documents that it takes precedence over the `nx.json` connection; assume it also overrides `nx login`.
2. A login saved by `pnpm nx login` in `nxcloud.ini` (Nx checks `$XDG_CONFIG_HOME/nxcloud/`, `~/.nxcloud.ini`, then `~/.config/nxcloud/`, and creates it in `~/.config/nxcloud/`). For members of the workspace's Nx Cloud organization, **Logged in users** decides its access; anyone else gets the **Default access level**.
3. Nothing: the **Default access level** applies. It starts at `read-write`.

`NX_NO_CLOUD=true` turns Nx Cloud off for a run, and `NX_SKIP_REMOTE_CACHE=true` skips only the remote cache. A remote hit is also stored in the local cache, so use `--skip-nx-cache` when you need a fresh run. `node --run verify:features` always runs with `NX_NO_CLOUD=true` ([ADR 0008](adr/0008-verification-tooling-and-test-isolation.md)).

## Who writes to the shared cache

Only CI writes: the static and test jobs of a push to `main`, with the token in the `nx-cloud-write` environment. Jonathan decided this on 2026-11-29. Machines set up by this guide (workstations, T3 worktrees, agent sandboxes and Amp orbs) only read, and so do pull requests when they are authenticated. Pull requests (Dependabot's included) and the merge queue use `read-only` tokens, and the merge queue also skips the cache. A fork pull request has no token, so CI sets `NX_NO_CLOUD=true` and the run uses no remote cache. A clone with no login or token gets the **Default access level**, `none`. Every machine still keeps its own local cache.

Machines do not write because a cache hit replays a task without running it, and the task hash cannot see every piece of machine state. The clearest case here is the `prepare` script, `effect-language-service patch`, which patches the installed TypeScript. A machine installed with `--ignore-scripts`, as the house check does, typechecks with unpatched TypeScript and misses the Effect diagnostics. That typecheck still has the same hash, so if that machine could write, CI would replay its pass. The package `build` and `typecheck` targets also do not hash the Node version (see [your workstation](#your-workstation)). Keeping writes in CI also keeps the `ci.yml` header's rule that pull-request code never publishes to a cache a trusted run restores.

## One-time Nx Cloud settings

Open the workspace's **Access Control** page: <https://cloud.nx.app/go/workspace/settings/access>.

1. Set **Default access level** to `none`. Eventiva is a public repository, so with the default `read-write` any clone could write to the cache. Jonathan reports this done on 2026-11-29.
2. Set **Logged in users** to `read-only`, so a machine's `nx login` reads but never writes. Jonathan reports this done on 2026-11-29.
3. Check the CI access tokens that Plane EVE-333 uses. Three GitHub secrets are named `NX_CLOUD_ACCESS_TOKEN`. The repository secret and the Dependabot secret should be `read-only` (pull requests, Dependabot's included, and the merge queue). The secret in the `nx-cloud-write` environment should be `read-write`; smartcloud limits that environment to `main` and `v*` tags, and only the static and test jobs of a push to `main` select it. The repository secret was last updated on 2026-11-28, and the environment and Dependabot secrets on 2026-11-29, all after #1171 connected the workspace. Confirm all three tokens come from workspace `6b0b555e63e0c9c562b7cc69`: a token wins over `nxCloudId`, so a token from the pre-reset workspace would send CI there.
4. Create one more CI access token for Amp orbs, `read-only`. A separate token can be revoked without touching CI.

## Per machine

### Your workstation

1. In any Eventiva checkout, run `pnpm nx login` and approve the code in the browser. `pnpm nx login --status` shows the account.
2. Do not export `NX_CLOUD_ACCESS_TOKEN` or `NX_NO_CLOUD` in your shell profiles, and do not create `nx-cloud.env` in a checkout (Git ignores it, but Nx reads a token from it). A stray token would override the login.
3. Run Nx with the pinned Node from `.node-version` (for example `fnm use` in the checkout). Tasks with the `default` or `sharedGlobals` inputs, such as the test projects' tests and typechecks, hash `node --version`, so on another Node, such as this machine's default Node 26, they never match CI's entries. The package `build` and `typecheck` targets that `@nx/js/typescript` infers do not hash it, so they share entries across Node versions.
4. Cursor on this workstation already has Nx Console (`nrwl.angular-console`), which provides the Nx MCP server there; `nx configure-ai-agents` did not detect Cursor, so it neither checked nor installed it. On another machine, or in VS Code, install Nx Console from Extensions.

### T3 worktrees

Worktrees on a machine share its home directory, so the workstation login covers them all; there is nothing to set up per worktree. On another machine, such as a linked environment, run `pnpm nx login` there once. It prints a URL you can approve from any browser.

### Agent sandboxes

- **Claude Code**: on macOS, `.claude/settings.json` lets sandboxed Nx use its sockets under `/tmp/.nx` and `~/.nx` once you turn the sandbox on with `/sandbox`. On Linux and WSL2, including this CachyOS workstation, Claude Code ignores `allowUnixSockets` and its seccomp filter blocks Unix sockets; run Nx outside the sandbox there, or inside it with `NX_DAEMON=false NX_ISOLATE_PLUGINS=false`. Never commit `allowAllUnixSockets: true`: it opens every socket, including the SSH agent and Docker. The sandbox also filters network traffic, so allow `cloud.nx.app` and Nx Cloud's artifact storage host in `sandbox.network.allowedDomains`. The storage host is not documented; if a download fails, rerun with `NX_VERBOSE_LOGGING=true` and look for it in the output.
- **Codex**: the `workspace-write` sandbox blocks network and socket creation. To run Nx inside it, add `network_access = true` and `writable_roots = ["/tmp/.nx", "/home/<you>/.nx"]` under `[sandbox_workspace_write]` in `~/.codex/config.toml`. Codex needs the absolute path. Otherwise run Nx outside the sandbox.
- **Amp (CLI and desktop app)**: Amp documents no command sandbox, and none was found in the installed binary, so commands run as you and use the workstation login.
- **Antigravity (`agy`)**: its terminal sandbox, on by default, has no network and cannot read most of `~/.config`, where `nx login` saves its credential. Add a `command(...)` allow rule for your Nx commands to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` so they run outside the sandbox, or run Nx yourself.

### Amp orbs

Orbs are short-lived and cannot keep a login, so they use a token.

1. Add `NX_CLOUD_ACCESS_TOKEN` as a **Secret**, holding the orb token. Use your personal variables at <https://ampcode.com/settings/environment-variables> (your orbs only), or the Eventiva project (project page, gear icon, **Secrets & Env Vars**) to share it with every member's orbs. Personal values override project values, which override workspace values. A project value also reaches `.agents/setup` and makes Amp rebuild the project snapshot; setup runs no Nx tasks, so it does not need the token.
2. When an orb starts, Amp writes the value to `~/.env`, which shell profiles source, so agent commands, the Terminal and the MCP servers the agent starts all see it. Amp masks it in shell output and keeps it out of project snapshots. In an orb that is already running, `amp orb restart-processes` picks up a changed value.
3. Never run `nx login` in an orb or in `.agents/setup`: it waits for a browser approval, and its credential would stay in that orb or, from `.agents/setup`, in the project snapshot that every member's orbs start from.
4. Orbs build from the Amp project's Base Branch (the repository default, `main`, unless the project sets another), so new orbs get the Nx skills and `.amp/settings.json` only after this change merges.

### CI

Plane EVE-333 wired the workflow ([CI scope](foundation.md#ci-scope-eve-333)): the `read-only` repository token for pull requests, the merge queue and manual runs, the Dependabot secret for Dependabot pull requests, and on a push to `main` the `nx-cloud-write` environment token for the static and test jobs. Its `self-healing` job runs `nx fix-ci` on a failed pull request. This change edits no workflow.

## Show a cache hit

Plane EVE-334 is done when a local machine, a T3 worktree, an Amp orb and CI each show a remote cache hit. After a run with write access has stored a result (a CI run on a push to `main`), run this on each machine:

```sh
pnpm nx reset
pnpm nx run-many -t build -p @eventiva/contracts,@eventiva/runtime
```

Run it on a checkout of the same `main` commit that the CI run built: a different commit changes the hashes, and every task misses. These two `build` targets do not hash `node --version`, but test targets do, so use the pinned Node from `.node-version` anyway. `nx reset` clears the local cache, which Nx shares between every checkout of this workspace on the machine (`~/.nx/<id>/cache`), so a task that prints `[remote cache]` came from Nx Cloud. The workspace's runs page in Nx Cloud lists each run with its machine and branch.

## Nx agent integration

`npx nx configure-ai-agents --agents claude codex cursor copilot --no-interactive` writes:

- the Nx block in `AGENTS.md`, with `CLAUDE.md` delegating to it;
- the Nx skills in `.agents/skills/`, mirrored to `.claude/skills/` by `node tools/dev/surfaces.mjs sync`. Each carries the upstream MIT `LICENSE` and a `NOTICE.md` recording one local change: em and en dashes replaced, which the commit check requires;
- the Nx Claude Code plugin (`nx@nx-claude-plugins`, from the default branch of `nrwl/nx-ai-agents-config`, so unpinned) and sandbox socket grants in `.claude/settings.json`. Claude Code then lists each Nx skill twice, as the plugin's `nx:<name>` and the mirrored `<name>`; prefer `nx:`. The plugin's `nx:monitor-ci` pre-approves unscoped `Bash` for the turn that invokes it;
- the `nx-mcp` server, the `ci-monitor-subagent` agent and `multi_agent` in `.codex/config.toml`, outside the `house:mcp` block.

`nx-mcp` is deliberately not in `.agents/mcp.jsonc`, the usual source for MCP servers: from there `surfaces.mjs` would also write it to `.mcp.json`, where Claude Code already gets it from the Nx plugin and where `nx configure-ai-agents` removes it again. Codex and Amp keep their own entries instead.

`monitor-ci` and the Codex `ci-monitor-subagent` can apply Nx Cloud self-healing fixes, which Nx Cloud commits to the branch outside the repository's sign-off and AI-provenance checks. Plane EVE-333 added the `self-healing` job without recording how those commits meet the DCO and AI-02/AI-03; until that is settled, use these only to read CI status.

Re-running it rewrites `.codex/config.toml` without the `house:mcp` markers and copies the house servers out of the block, so `surfaces.mjs sync` alone would duplicate them. Restore the file with `git checkout -- .codex/config.toml`, carry over any new Nx tables above the block by hand, then run `node tools/dev/surfaces.mjs sync` and `node --run check`. Run it as `NX_SKIP_FORMAT=true npx nx configure-ai-agents ...`: Nx 24.0.6 formats changed files without honouring `.prettierignore`, which rewrites the vendored skills and the house-managed blocks of `AGENTS.md` and `CLAUDE.md` (24.1.0 and later honour it). The command fetches the latest Nx but silently falls back to the installed one if that fails, as it did on 2026-11-28. After a re-run, re-apply the dash replacement each `NOTICE.md` records, or the commit hook rejects the files. Expect `npx nx configure-ai-agents --check=all` to keep reporting Codex as `update available`: Nx compares bytes with its own rewrite, which drops the `house:mcp` comments, reorders tables and respaces arrays, and puts the dashes back.

Hosts the command does not cover are configured by hand:

- **Amp (CLI, desktop app and orbs)** reads `AGENTS.md` and `.agents/skills/` natively. `.amp/settings.json` registers `nx-mcp` as a workspace server, which Amp runs only after approval: run `amp mcp approve nx-mcp` once per machine, and choose **Always Allow for Me** the first time an orb thread asks. Amp asks again whenever the server entry changes.
- **Antigravity** reads `AGENTS.md` and `.agents/skills/` natively. agy documents MCP servers in the user file `~/.gemini/config/mcp_config.json` and in workspace plugins (`.agents/plugins/<name>/mcp_config.json`); neither has been tested here, and the working directory it gives a server is undocumented. Run the checkout's own Nx with absolute paths: `agy mcp add nx-mcp node /home/<you>/Documents/Repositories/Eventiva/node_modules/nx/dist/bin/nx.js mcp /home/<you>/Documents/Repositories/Eventiva`. That pins one checkout.
- **Cursor and Copilot in VS Code** read `AGENTS.md`. Their Nx MCP comes from Nx Console, installed per machine.
- **GitHub Copilot CLI** reads `AGENTS.md`. Add Nx for your user with `copilot mcp add nx-mcp -- npx nx mcp` (it starts in the folder where you run `copilot`). If you turn on its sandbox, add `/tmp/.nx` and `~/.nx` to `sandbox.userPolicy.filesystem.readwritePaths` in `~/.copilot/settings.json`. Nx's Copilot skills and agents, which it writes under `.github/`, are not added here: Nx skipped Copilot, and this change edits nothing under `.github/`.

The pre-reset Nx skill copies in `.cursor/skills/` and `.opencode/skills/` (and `.cursor/agents/ci-monitor-subagent.md`) are older than the `.agents/skills/` ones and are left for a follow-up. Until then, OpenCode prefers its stale `monitor-ci`, `nx-generate` and `nx-workspace`, Cursor lists each shared Nx skill up to three times, and `--check=all` lists OpenCode as `update available`.

`nx mcp` downloads `nx-mcp@latest` each time it starts, so the server version is not pinned by the lockfile.
