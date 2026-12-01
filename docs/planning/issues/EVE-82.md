<!-- planning:generated:start -->
# EVE-82: F12.1 Build pay rules, rate cards and pay profiles

Plane work item: [EVE-230](https://app.plane.so/tgtgamer/browse/EVE-230/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:21.773Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Outstanding, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-61](EVE-61.md) |
| Children | None recorded |
| Blocked by | [EVE-23](EVE-23.md), [EVE-40](EVE-40.md), [EVE-42](EVE-42.md), [EVE-43](EVE-43.md) |
| Blocks | [EVE-87](EVE-87.md), [EVE-138](EVE-138.md) |
| Related to | [EVE-50](EVE-50.md), [EVE-80](EVE-80.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

A payroll administrator defines how every worker is paid (hourly, day rate, fixed fee, overtime, allowances, holiday accrual) once, versioned by effective date, and the same rules drive every later pay run.

## Context

* Parent: [EVE-61](<https://app.plane.so/tgtgamer/browse/EVE-45/>) (F12 Payroll), sections 4 and 5.
* Workers and their Engagement (type, payBasis, individual rate, contractedHours, offPayrollStatus) are F13's ([EVE-80](https://app.plane.so/tgtgamer/browse/EVE-35/)); an Engagement rate overrides the rate card for that worker. PayProfile holds only pay schedule, rate card and provider worker ref. events and phases are F1's Event and Phase. Do not redefine them; reference by id.
* Actions follow [EVE-40](<https://app.plane.so/tgtgamer/browse/EVE-270/>); storage and tenant guards follow [EVE-42](<https://app.plane.so/tgtgamer/browse/EVE-268/>); roles follow [EVE-43](<https://app.plane.so/tgtgamer/browse/EVE-267/>).

## Scope

1. A `payroll` extension package with Effect Schema definitions through the shared schema package ([EVE-23](https://app.plane.so/tgtgamer/browse/EVE-287/)) for PayRule, RateCard and PayProfile (fields as in [EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/) section 5). Money as integer minor units plus ISO currency.
2. A pure rule evaluator (plain TypeScript, no IO): given a rule, a rate card and a list of worked intervals, return pay lines with quantity, rate and amount. Kinds: hourly, day rate (with a threshold for half day), fixed fee per engagement, overtime (after N hours per day or per week, multiplier), allowance (flat or per unit), deduction (flat), holiday accrual (percentage or hours-based; values supplied as parameters).
3. Versioning: a rule or rate card used by a locked run is never edited in place; an upsert creates a new version with an effective-from date.
4. Actions `payroll.payRule.upsert`, `payroll.rateCard.upsert`, `payroll.rateCard.list`, `payroll.worker.setPayProfile` with permissions and approval policies from [EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/) section 4.
5. Screen "Pay rules and rate cards" from Rambo-UI with its screen-context projection and every control bound to an action ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/) contract; stub the registry if [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/) is not yet merged and note it here).

## Acceptance criteria

* Property tests for the evaluator: overtime never double counts; day-rate threshold boundary cases; zero-length and overnight intervals across a DST change.
* A fixture of 10 rules gives pay lines matching a hand-checked table to the minor unit.
* Editing a rule used by a locked run creates a version and leaves the old one unchanged, in a test.
* Permission tests: a worker cannot read rate cards; a payroll admin can, on HTTP and MCP.

## Constraints

Effect-TS v3 house rules (`Data.TaggedError`, `Context.Tag`, Schema, `@effect/vitest`); no zod; no floats for money; new behaviour behind the `payroll` flag (default off); no new dependency without Jonathan approving it on this issue; ships to main per the AGENTS.md delivery exception with `node --run check` results pasted here.

## Done signal

Package on main, tests green, a comment listing the public actions and the evaluator API.

## Comments (1)

### Comment b82d72b5-6b0b-4fd4-81fb-b4445385cfc8

Author: GitHub. Created: 2026-11-01T13:07:05.394Z; updated: 2026-11-01T13:07:05.366Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/849). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
