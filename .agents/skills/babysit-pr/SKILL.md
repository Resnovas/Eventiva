---
name: babysit-pr
description: Keeps a pull request moving through CI and review. Use when the user asks to monitor, watch or babysit a PR.
license: MIT, adapted from t3dotgg/tstack (see LICENSE.tstack.txt)
compatibility: Requires gh; scripts/pr-wait needs python3 on Linux or macOS
---
# Babysit a pull request

## Waiting

Never write your own polling or `sleep` loop. Use one watcher per pull request:

| Where you run | How to wait |
| --- | --- |
| T3 Code, including a Linear session run through the T3 Code Linear Worker | Handle current checks and comments first, then call `watch_pull_request` and end your turn. Call `unwatch_pull_request` before handing off, blocking or asking a question. Each wake is a run started in T3, which the worker shows in the Linear session as its own turn. |
| Claude Code | Start `scripts/pr-wait <pr>` from this skill's folder under the Monitor tool or as a background command, so each printed line wakes you. |
| Anything else (Codex, Amp, Orca workers, cloud agents) | Run `scripts/pr-wait <pr> [--repo owner/name] [--until ready|green|any-change]` and act on its exit code: 0 ready or merged, 1 needs action, 2 bad input or already watched. |

`pr-wait` keeps its state in `~/.local/state/pr-wait/` and lets only one watcher run per pull request. If a wake needs no action, end the turn without posting "still waiting". When GitHub rate limits stop the watcher, check `gh api rate_limit --jq .resources.graphql` and use the REST endpoints (`gh api repos/<owner>/<repo>/pulls/<n>` and `.../commits/<sha>/check-runs`).

## Reviews and CI

- Act only on checks and comments newer than the latest push. Verify every bot finding against the code before changing anything, and separate real failures from CI flakes.
- Read `.macroscope/check-run-agents/*.md`, when present, before answering Macroscope findings.
- CodeRabbit is advisory: fix real bugs it finds, but never wait for it or hold a merge on it.
- Answer false positives and low-value requests with a written reason, then resolve the thread (`leaving-pr-comments`).
- Keep the pull request small: prove each fix, keep a permanent test only when it clears the repository's testing bar, and prefer deleting or narrowing code. If review fixes start growing the pull request meaningfully, stop and check with the user.
- Commit each fix under your agent identity with the AI-02 trailers (`commits-and-rd-evidence`).

## Base branch and readiness

- `git fetch` and compare with the base branch before calling the pull request ready (`watch_pull_request` alerts on conflicts, not on `BEHIND`). Rebase when it is `BEHIND` or `DIRTY`, or when new base commits touch its files.
- If another pull request makes this one obsolete, unwatch, report it, and ask before closing unless closing was authorized.
- Marking ready and merging follow `AI_POLICY.md` AI-21: only under its named exception, and only when the user asked (for example with `full-send`). Otherwise unwatch and report that the pull request is green, with its draft state.
- In a Linear-linked task, comment the outcome on the issue; leave its status to Linear's automation.
