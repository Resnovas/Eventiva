---
name: leaving-pr-comments
description: Formats comments agents leave for the user. Use when commenting on a GitHub pull request or issue, or a Linear issue.
license: MIT, adapted from t3dotgg/tstack (see LICENSE.tstack.txt)
---
# Leaving comments

Start every comment an agent leaves on the user's behalf with this note callout. GitHub and Linear both render it:

```md
> [!NOTE]
> 🤖 **<model> responding on behalf of <user>**

The comment starts here.
```

- `<model>` is the human-readable name of the model that wrote the comment, as the harness, runtime information or model catalogue reports it, such as `Claude Opus 5.5`. Treat a reported model as public, even if it is newer than your training. Use the harness name alone only when it exposes no model, and never guess another model's name.
- `<user>` is the user's name or login on that platform.
- Keep the attribution inside the note and the reply outside it. The line starts with the robot emoji. Add no rule, heading, signature or second attribution.
- When the comment is posted from the agent machine user (`AI_POLICY.md` AI-03), the callout still names the model and the user it acts for. Never write as if you were the human.

Use it for top-level comments, inline review comments, replies to bots and reviewers, and the written reason before resolving or dismissing feedback. Leave it off pull request descriptions, commit messages and text the user asked to post verbatim.

## The comment itself

- Lead with the conclusion.
- Cite the code, behaviour, check or reproduction it rests on.
- Keep it short: no filler, thanks or status narration.
- Separate verified facts from judgement.
- Use ASCII hyphens, never em or en dashes.

Before posting, check the whole comment, quotes and attachments included, for secrets and private details. Preview the Markdown so quotes and blank lines render as intended. After posting, confirm the platform returned the comment's URL, and resolve a review thread only after its reply posted.
