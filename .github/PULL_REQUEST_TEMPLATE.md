<!-- house:managed:begin - synced from Resnovas/.github templates/.github/PULL_REQUEST_TEMPLATE.md. Edits inside this block are overwritten. -->
<!--
Write for a one-second review: the visible part lets the maintainer decide
"merge" or "look deeper" at a glance. Detail goes in the collapsed sections.
Delete every guidance comment, and every optional section you do not use.
No emoji, no checklists, no conversation history.

Policy lives in the linked documents. Link to it (AI-03, AI-21, merge
authorisation, rulings); never re-argue it here.
Contributing: https://github.com/Resnovas/Eventiva/blob/HEAD/CONTRIBUTING.md#Description
AI policy:    https://github.com/Resnovas/Eventiva/blob/HEAD/AI_POLICY.md
-->

## Summary

<!-- Two or three lines at most: exactly what changed, in plain words. Blockers never go here. -->

## Visuals

<!--
UI work only; otherwise delete this section.
A change in how the UI looks: before and after screenshots.
A change in how the UI behaves: before and after GIFs (small, no click needed; not video).
| Before | After |
| --- | --- |
| ![before](url) | ![after](url) |
-->

## Flow

<!--
Only when a code path changed; otherwise delete this section.
A high-level Mermaid diagram of the changed paths, such as "A now goes via B". Not line-level.
```mermaid
flowchart LR
  A[Caller] --> B[New step] --> C[Existing handler]
```
-->

## Risks

<!-- Short: the likely risks, ongoing effects, and anything that could get worse. -->

## Links

<!--
One line. The task-manager item with its project's own prefix and the GitHub issue,
each with "Closes", or "Refs" for partial delivery; then related PRs in other repositories.
-->

Closes: <task-manager-ref> · Closes #<issue> · Related: <owner/repo#number>

## Needs from maintainer

<!-- Only when genuinely blocked on a maintainer decision or action; otherwise delete this section. -->

<details>
<summary>Decisions and reasoning</summary>

<!-- Why this approach, the alternatives and why not, and what this sets up next. -->

</details>

<details>
<summary>Security</summary>

<!-- The trust boundaries, inputs, permissions and secrets this touches, or why it touches none. -->

</details>

<details>
<summary>Evidence</summary>

<!-- The exact commands and their output, and CI run links. Full dumps are fine here. "Tests pass" is not evidence. -->

</details>

<details>
<summary>Changes and how to test</summary>

<!-- The change list by file or area, then how to run and test it locally. -->

</details>

<details>
<summary>AI disclosure</summary>

<!--
AI level: unassisted, autocomplete, chat, agent or autonomous. If unsure, pick the higher.
AI tools: every tool and model, e.g. Claude Code (claude-opus-5-5), or none.
Accountable human: the GitHub handle accountable for this PR.
Human review: what that person read, ran and checked; required for outside contributions.
Certification and commit trailers: AI_POLICY.md AI-02 and AI-03.

Platform identity callout (AI-03): only when your platform cannot commit or sign as the
repository's agent identity, so the commits carry a human's name; otherwise delete this.
Put it directly above "AI level:", filled in, with all three statements.
> [!IMPORTANT]
> **Platform:** the agent platform and model that made this change.
> **Identity:** committed as <human handle> only because this platform cannot use the agent identity.
> **Authorship:** the work is agent-written, not authored by <human handle>.
> **Limitation:** GitHub treats this PR as <human handle>'s own, so they cannot formally approve it. This callout makes the authorship clear but does not fix that.
-->

AI level:
AI tools:
Accountable human:
Human review:

</details>
<!-- house:managed:end -->
<!-- house:local - add this repository's own sections below this line. -->
