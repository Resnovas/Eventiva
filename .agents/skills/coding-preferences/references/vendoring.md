# Vendoring and patterns

---

## Reference source as pinned, sparse submodules

**Preference:** Mount each external repository under `externals/<name>` as a Git submodule of the upstream's own repository, pinned to the exact commit of the version you depend on, with only the paths agents read checked out. Every checkout runs `node --run setup`, which fetches them.

**Rationale:** The source stays in the repository that owns it, so the host repository carries one commit pointer per upstream instead of a copy of its files. Its clone stays small, and CI checkouts and scanners, which leave submodules out, never extract or analyse code that is not ours. A copied subtree made every clone heavier and let GitHub's managed Code Quality scan, which has no path filter, extract the whole upstream on every pull request. Agents lose nothing: setup puts the real upstream at the pinned commit on disk, and `check` fails while it is missing.

### How to add one

1. Add the submodule entry to `.gitmodules` with `update = none` and one `sparse` line per path agents need:

   ```ini
   [submodule "typescript"]
   	path = externals/typescript
   	url = https://github.com/microsoft/TypeScript
   	update = none
   	sparse = /src/
   ```

2. Record the pin as a gitlink: `git update-index --add --cacheinfo 160000,<commit>,externals/typescript`. Use the peeled release tag or the npm `gitHead` of the version in the lockfile, never a branch.
3. Run `node --run setup`, then `node --run check`.

`update = none` is required: it stops `git clone --recurse-submodules` and `git submodule update` from pulling the whole upstream. `node tools/dev/externals.mjs sync`, which setup runs, fetches only the pinned commit, without history (depth 1) and without file contents outside the `sparse` paths, so a large monorepo costs only the directories listed. Leave `sparse` out to check out the whole repository.

### How to update one

Move the gitlink to the new commit (step 2) and adjust `sparse` if the layout changed. Review the upstream diff between the two commits in the upstream repository; the host repository's diff is the pointer and `.gitmodules`.

### CI and scanners

Checkouts in CI leave submodules out by default; keep it that way. `check` notes that `externals/` is not checked out on CI and passes. A job that does read reference source runs `node tools/dev/externals.mjs sync` itself. Bots and scanners still skip `externals/`, so a job that fetched it does not analyse it.

### When this applies

- Adding external source for agents to read
- Updating the version agents read
- Configuring editors and bots to ignore reference source

### When it does not apply

- The upstream has no stable public Git URL: record the exception next to the dependency instead of copying a package archive
- You need to change the upstream's code: contribute through its own repository or a fork, and pin the fork

---

## Source code available

**Preference:** Make the source of the dependencies a project leans on available under `externals/`, as pinned sparse submodules.

**Rationale:** Coding agents are better at reading code than documentation. Having the source available locally lets an agent explore the actual implementation rather than isolated snippets.

### Why not `node_modules`

- The code is often compiled or flattened, which removes the structure that makes it readable
- Most coding agents are deoptimized from exploring `node_modules` and other gitignored directories
- Documentation explains what an API does, but not how it is actually used

### When this applies

- Starting a new project with external dependencies
- Adding a major library to a project
- Configuring agent access to external code
- Creating pattern files for frequent dependencies

### When it does not apply

- The paths agents need are still too large after `sparse`
- The repo does not have a stable public URL

---

## Pattern files

**Preference:** Create pattern files for frequently used modules from vendored codebases.

**Rationale:** Gives agents a project-local reference to return to, instead of rediscovering the same patterns repeatedly.

### When to create one

- After first substantial work with a new external library
- After a major refactor that changes usage patterns
- When agents repeatedly rediscover the same patterns
- When establishing a team practice

### When not to

- The module is simple
- You are using a single, simple API
- The module has excellent official documentation
- The pattern will be short-lived, as in a prototype

### Updating one

When you learn something better, update the pattern file, note what changed and why, and keep the most recent version current. A stale pattern file is worse than none, because it is trusted.