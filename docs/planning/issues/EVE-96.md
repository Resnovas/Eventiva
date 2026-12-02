<!-- planning:generated:start -->
# EVE-96: F12.7 Build the payments file and the pay run events for accounting

Plane work item: [EVE-224](https://app.plane.so/tgtgamer/browse/EVE-224/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:10.198Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Outstanding, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-61](EVE-61.md) |
| Children | None recorded |
| Blocked by | [EVE-40](EVE-40.md), [EVE-43](EVE-43.md), [EVE-45](EVE-45.md), [EVE-88](EVE-88.md), [EVE-92](EVE-92.md) |
| Blocks | [EVE-104](EVE-104.md) |
| Related to | [EVE-50](EVE-50.md), [EVE-69](EVE-69.md), [EVE-80](EVE-80.md), [EVE-90](EVE-90.md), [EVE-116](EVE-116.md), [EVE-157](EVE-157.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

After a run is submitted, finance downloads one payment file for every net payment, and accounting receives one event per run with every cost on its event, phase and department.

## Context

* Parent: [EVE-61](<https://app.plane.so/tgtgamer/browse/EVE-45/>), sections 4 and 8. Net figures come from F12.5 results; freelancer amounts from F12.6.
* Boundary agreed with F11 ([EVE-69](https://app.plane.so/tgtgamer/browse/EVE-39/)) on 2026-11-01: F12 does not post journals. It emits change-feed events ([EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/)); F11 maps them to accounts ([EVE-90](https://app.plane.so/tgtgamer/browse/EVE-160/)) and reconciles the net wages payment ([EVE-157](https://app.plane.so/tgtgamer/browse/EVE-156/)).

## Scope

1. `PaymentRail` neutral port with a file adapter only in this issue: UK Bacs Standard 18 layout (verify the current specification at build time), plus a generic CSV. No payment provider API.
2. `payroll.payment.prepare` (approval always): build a PaymentBatch from a completed run; bank details are read from F13's encrypted SensitiveProfile ([EVE-116](https://app.plane.so/tgtgamer/browse/EVE-110/)) only at file generation and never stored in F12.
3. Emit `payroll:run_approved` once per run when it reaches completed (net results imported): pay run id, pay date, period, and per cost dimension (F1 Event, Phase, Department where known) gross pay, employer NI, employer pension, employee deductions (PAYE, employee NI, pension, student loan, other) and net pay, plus freelancer self-bill totals separately; integer minor units with currency. Idempotency key = run id.
4. Emit `payroll:run_reversed` with the correcting amounts in the same shape when a run is reversed. Account mapping lives in F11 ([EVE-90](<https://app.plane.so/tgtgamer/browse/EVE-160/>)), not here.
5. Steps added to the pay run stepper with projections and bindings ([EVE-50](<https://app.plane.so/tgtgamer/browse/EVE-260/>)).

## Acceptance criteria

* Payment file for the fixture matches a committed snapshot and totals to net pay.
* The event's per-dimension gross sums to the run gross and its net to the payment file total.
* Replaying the change feed delivers the event for a run once per consumer (same idempotency key), in a test.
* Bank details are absent from storage after the file is generated (test).

## Constraints

Effect-TS v3; no zod; behind the `payroll` flag; no new dependency without approval on this issue; ships to main with `node --run check` results pasted here.

## Done signal

Tests green on main; comment with the event schema, shared with the F11 posting issue ([EVE-90](https://app.plane.so/tgtgamer/browse/EVE-160/)).

## Comments (1)

### Comment 6dcfc1c9-fa41-4618-bcf0-f0a61c1ab6ef

Author: GitHub. Created: 2026-11-01T13:07:18.288Z; updated: 2026-11-01T13:07:18.249Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/863). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
