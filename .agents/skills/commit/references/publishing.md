# Getting the work onto the target branch

## Open a pull request

A change is finished when it is reviewable. The reviewer does not run git
commands or finish an agent's commit for it.

Open the PR as the repository's agent machine user (`AGENT_IDENTITY`, AI-03) or an app such as the Linear app, never from a human's account, and request the human as reviewer: GitHub does not let a person approve a PR they opened. A platform that cannot use the machine user adds the AI-03 callout to the AI disclosure.

Use ordinary Git in the task worktree: push the task branch, then create the PR with an explicit head and base. For dependent work, use the parent branch as the base: `gh pr create --draft --head <task-branch> --base <parent-branch> --body-file <description-file>`. Follow the repository template, in the shape the `creating-pull-requests` skill describes, and the house batch policy.

Use `--draft` when the work is real but not ready for review, rather than
withholding the pull request entirely. A pull request an agent opens is
always a draft (`AI_POLICY.md` AI-20, AI-31), and its description fills in
the AI disclosure: `AI level: autonomous` and `AI tools:` naming each tool
and model (AI-01, AI-32), leaving `Accountable human` and `Human review` for
the person who marks it ready. On a maintainer's own PR, AI-03 needs only
`Accountable human` (the maintainer's handle) when the maintainer has said
so; `Human review` may stay blank and no self-approval is needed.

## Safety

- Never update git config.
- Never skip hooks (`--no-verify`) unless the user explicitly asks.
- Never force-push to main or master; warn if asked to.
- Never amend unless the usual conditions hold: the user asked, or a hook
  auto-modified files on a commit you just created that has not been pushed.
- Do not commit secrets: `.env`, credentials, private keys.
- If a commit fails on a hook, fix it and create a **new** commit. Do not
  amend a rejected commit.

## When not to commit

- The user said to hold off.
- Only unrelated dirty files remain, for example personal settings.
- The work is clearly incomplete mid-task with no shippable slice.