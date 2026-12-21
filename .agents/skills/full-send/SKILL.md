---
name: full-send
description: Takes a task to a ready or merged pull request unattended. Trigger this if the user says 'full send' or 'full stop'.
license: MIT, adapted from t3dotgg/tstack (see LICENSE.tstack.txt)
compatibility: Requires Git and authenticated GitHub access
---
# Full send and full stop

Finish the task end to end without the user watching. Assume this autonomy only when the user says "full send" or "full stop" (even a closing "Full stop." that reads like emphasis).

| Phrase | Ends at |
| --- | --- |
| full send | Merged, where `AI_POLICY.md` AI-21's named exception lets agents merge (`Resnovas/.github` and `Resnovas/Eventiva` today). Elsewhere it ends as full stop does, because policy wins over the phrase. |
| full stop | A green, reviewable pull request. Never merge, enable auto-merge, enter a merge queue or push to the default branch. |

## What the phrase grants

- Commit, push, rebase and `--force-with-lease` on this task's own branch.
- Run any direct proof the change needs (tests, browser, device, dev server) without asking first. This overrides ask-first test rules, not the repository's rules on how to test.
- It grants nothing `AGENTS.md` and `AI_POLICY.md` forbid: no admin merge, bypass, self-approval, production action, new dependency or secret disclosure.

## Steps

1. **Start.** Read the owning issue. Work in an isolated task worktree (`coding-preferences` `references/agent-git.md`), committing under your own agent identity with the AI-02 trailers (`commits-and-rd-evidence`). In a Linear-linked task, comment on the issue that the work started; leave its status to Linear's automation.
2. **Finish the change.** Make the smallest change that solves the goal.
3. **Prove it.** Verify every change directly: a before and after reproduction, the repository's checks, or running the app for UI and runtime work. Delete temporary repro tests unless they clear the repository's testing bar.
4. **Review it.** Run one review pass over the diff with the host's code-review tool before opening the pull request; in T3 Code, a `delegate_task` review on another provider's model is a stronger second opinion. Up to three rounds; stop early when only nits remain, and stop and ask if review fixes grow the diff meaningfully.
5. **Open the pull request** as `references/agent-git.md` (in `coding-preferences`) describes: rebase onto the latest default branch, open it as a disclosed draft (AI-20) with `Closes: <issue key>` (`Refs` only when the human split the issue), and say in the evidence that it ran under "full send" or "full stop".
6. **Babysit to green** with `babysit-pr`. Prove each fix before pushing.
7. **Gate.** Check the gate below on live GitHub. Under AI-21's exception, mark the pull request ready and record that authorization with your evidence. Elsewhere it stays a green draft for the maintainer.
8. **Merge** (full send under the exception only): use the repository's normal method, never `--admin`. With a merge queue or auto-merge, wait until GitHub shows it merged.
9. **Report** the pull request link, head or merge commit, proof, decisions you made, and whether it is merged, ready or a draft waiting for the maintainer. Update the Linear issue with the same, and end with T3's `unwatch_pull_request` if you were watching.

## Gate

All true on the latest commit:

- Proof covers every change in the diff.
- Required checks are green and review bots finished, with each finding fixed or answered with a reason (`leaving-pr-comments`).
- No human review still requests changes.
- The branch is up to date with the default branch and mergeable. `BEHIND` or `DIRTY` means rebase and prove again.

## Pushback during full stop

When the user pushes back on an open pull request (disagrees, asks for changes, questions the diff), first convert it to draft (`gh pr ready --undo`), prefix the title with `WIP:` and confirm auto-merge is off. Remove `WIP:` once the change is resolved and pushed, then return to the gate.

## Asking the user

Stop and ask only when blocked: the change cannot be proved, the gate cannot pass, the goal is ambiguous, the pull request is obsolete, or the next action is out of scope (production, data deletion, access). Stop watching first, then ask with the harness question tool: the pull request link, the blocker and the options, recommendation first. In a Linear session run through T3 Code, that question shows in Linear as a form. Decide everything else yourself and list those calls in the report.
