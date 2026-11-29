---
name: creating-pull-requests
description: Commit and push task-owned work with Git from an isolated worktree, then open a pull request with an explicit head and base branch.
compatibility: Requires Git and authenticated GitHub access
---
# Finishing work

Use the `git-worktrees` skill. Finish authorized repository changes by committing, pushing the task branch and opening a reviewable pull request. Preserve the user's personal GitButler checkout.

## Create the pull request

Read the full diff and commits against the intended base using `git diff <base>...HEAD` and `git log <base>..HEAD`. Stage only task-owned changes and sign off commits with `git commit -s`. Push with `git push -u origin <task-branch>`.

Use the repository's PR template. With GitHub CLI, write the description to a file and run `gh pr create --draft --head <task-branch> --base <base-branch> --title "Title" --body-file <description-file>`. For dependent branches, explicitly use the parent as the base. Follow the house one-PR-per-batch policy when collecting related issues.

Follow applicable disclosure and signing requirements. Use the host's PR-linking tool when provided and return the PR URL.

## Write the description for a one-second review

The maintainer opens the PR and decides at a glance to merge or look deeper; most PRs should merge straight away. Fill the template in its order and delete every guidance comment and unused optional section:

1. **Summary**: two or three lines saying exactly what changed. Never blockers or process notes.
2. **Visuals**, UI work only: capture before and after screenshots of any look change, and before and after GIFs (not video) of any behaviour change, with the host's browser or preview tools. Upload them to the PR; never describe a picture you did not take.
3. **Flow**, only when a code path changed: a high-level Mermaid `flowchart` of the changed paths ("A now goes via B"), not line-level.
4. **Risks**: short; likely breakage, ongoing effects, what could get worse.
5. **Links**: one line. `Closes: <PREFIX-n>` for the task-manager item, using its project's own prefix, and `Closes #n` for the GitHub issue, or `Refs` for partial delivery; then related PRs in other repositories.
6. **Needs from maintainer**, only when genuinely blocked.

Everything else goes in the collapsed `<details>` sections: decisions, alternatives and onward projection; security context; evidence with exact commands, full output and CI links; the change list and how to test locally; and the AI disclosure fields. Link to policy (AI-03, AI-21, merge authorisation, rulings) instead of restating or arguing it.

## Safety

Do not change Git configuration, skip hooks, overwrite other work, force-push shared history or merge without authorization. Resolve missing authentication through the configured secret tooling. GitButler commands are not required for agent commits, pushes or PRs.
