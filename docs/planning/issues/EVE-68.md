<!-- planning:generated:start -->
# EVE-68: F4.1 Build people, organisations and contact points as CRM actions

Plane work item: [EVE-198](https://app.plane.so/tgtgamer/browse/EVE-198/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:34.047Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Outstanding, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-65](EVE-65.md) |
| Children | None recorded |
| Blocked by | [EVE-23](EVE-23.md), [EVE-40](EVE-40.md), [EVE-42](EVE-42.md), [EVE-43](EVE-43.md) |
| Blocks | [EVE-91](EVE-91.md), [EVE-95](EVE-95.md), [EVE-99](EVE-99.md), [EVE-102](EVE-102.md), [EVE-105](EVE-105.md) |
| Related to | [EVE-46](EVE-46.md), [EVE-48](EVE-48.md), [EVE-50](EVE-50.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

People and organisations can be created, edited, archived, found and opened by a person or the agent through one set of actions, on web and Android, online and offline.

## Context

* Parent [EVE-65](https://app.plane.so/tgtgamer/browse/EVE-42/) sections 4 (actions), 5 (Party, Person, Organisation, ContactPoint, Affiliation) and 9 (permissions). Decision D1 (Person separate from User) is assumed; if Jonathan picks B, merge Person into the identity profile from [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/) instead.
* Historical intent only: `Examples/packages-old/extensions/contact` (one `contact` table with firstname, lastname, date of birth, email, phone, used as the `created_by` table). Do not copy it: contact is no longer the creator table, `created_by` points to the member identity ([EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/)), and the env-var seed config is replaced by a dev fixture.
* New extension package `extensions/crm` (Nx tags `type:extension`, `scope:crm`), tables through the shared schema helpers from [EVE-23](https://app.plane.so/tgtgamer/browse/EVE-287/).

## Scope

1. Tables `party`, `person`, `organisation`, `contact_point`, `affiliation` on Postgres and SQLite ([EVE-42](https://app.plane.so/tgtgamer/browse/EVE-268/)), tenant guarded, with typeids `party`, `cp`, `aff`.
2. Actions: `crm.person.*`, `crm.organisation.*` (create, update, archive, restore, get, list), `crm.contactPoint.add` / `update` / `remove` / `setPrimary`, `crm.affiliation.add` / `end`, with change records and undo.
3. Field sensitivity: date of birth and personal contact points (label `personal`) are marked sensitive in the schema; read projections mask them without `crm:sensitive`.
4. Record visibility (`tenant`, `team`, `private`) enforced in the authorization policy for every CRM action.
5. Screens: Contacts list, Person detail (overview tab only), Organisation detail, each with its screen-context projection and every control bound ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/)). `nav.crm.*` actions.
6. Feature flag `crm`, default off.

## Acceptance criteria

* `@effect/vitest` tests: create, update, archive, restore and undo for each entity; cross-tenant read denied; private record hidden from a non-owner member; masked date of birth for a member without `crm:sensitive`, visible with it.
* Same create through UI, HTTP ([EVE-46](https://app.plane.so/tgtgamer/browse/EVE-264/)) and MCP ([EVE-48](https://app.plane.so/tgtgamer/browse/EVE-262/)) gives identical rows and audit entries.
* The agent, on the Person detail screen, answers "what is this person's work email" from the projection and adds a phone number by action.
* Parity gate and unbound-control check pass; `node --run check` green.

## Constraints

Effect-TS v3 house rules (Schema input, `Data.TaggedError`, services as `Context.Tag`); no zod; no `any`; WCAG 2.2 AA; customer copy whitelabel and ASCII; no new dependency without Jonathan approving it here; ship to main per the AGENTS.md delivery exception with `node --run check` results pasted here.

## Done signal

Merged to main with the test matrix green, the three screens working on web and Android (device check recorded), and a comment listing the actions added.

## Blockers

[EVE-40](https://app.plane.so/tgtgamer/browse/EVE-270/), [EVE-42](https://app.plane.so/tgtgamer/browse/EVE-268/), [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/), [EVE-23](https://app.plane.so/tgtgamer/browse/EVE-287/); [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/) for the screens (actions can land first).

## Comments (1)

### Comment 523582cc-4811-4f72-95a0-454fde731feb

Author: GitHub. Created: 2026-11-01T13:06:16.488Z; updated: 2026-11-01T13:06:16.466Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/835). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
