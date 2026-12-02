<!-- planning:generated:start -->
# EVE-32: Port settings, profiles, navigation, command menu and onboarding

Plane work item: [EVE-278](https://app.plane.so/tgtgamer/browse/EVE-278/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T21:55:33.594Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Code, Decision: Audit needed, Delivery: Implementation pending, Enhancement |
| Project | Eventiva platform foundations |
| Archived | No |
| Parent | [EVE-13](EVE-13.md) |
| Children | None recorded |
| Blocked by | None recorded |
| Blocks | [EVE-148](EVE-148.md), [EVE-168](EVE-168.md), [EVE-182](EVE-182.md) |
| Related to | [EVE-14](EVE-14.md), [EVE-15](EVE-15.md), [EVE-23](EVE-23.md), [EVE-50](EVE-50.md), [EVE-80](EVE-80.md), [EVE-111](EVE-111.md), [EVE-133](EVE-133.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Users and organisations configure Eventiva, move around it and get started, with the agent able to read and change every setting the user can and navigate anywhere the user can.

## Upstream reference (pinned tag from [EVE-15](https://app.plane.so/tgtgamer/browse/EVE-295/))

* `settings/` (6 files): user and org settings stores and handlers.
* `user-profile/` (4 files): profile actions and store.
* `navigation/` (2 files): settings routes and `describeSettingsViewForAgent`, so the agent knows the settings page it is on.
* `command-navigation/` (2 files): command-menu navigation actions.
* `onboarding/` (11 files): app profile, default first-run steps, step registry and status.

## Eventiva form

* Navigation and command menu are part of screen awareness, so build them with phase 1: `navigation.open` (any route the user may see) and a command menu listing every inventory action available on the current screen.
* `settings` extension: settings declared per module in Effect Schema with defaults and scope (user, team, organisation); actions `settings.get`, `settings.update`; settings screens generated from the Schema in Rambo-UI so new modules get a settings screen and agent access automatically. This is also the base for in-app customization.
* `profile` actions for name, avatar, locale, time zone, notification preferences.
* `onboarding` extension: modules register steps; progress is per user and organisation; the agent can walk a user through steps by running the same actions.

## Acceptance

The agent changes a setting the user can change and is refused one they cannot; a new module's Schema produces its settings screen with no extra UI code; the command menu lists exactly the actions the user may run on that screen.

## Depends on

[EVE-14](https://app.plane.so/tgtgamer/browse/EVE-296/), [EVE-23](https://app.plane.so/tgtgamer/browse/EVE-287/), Rambo-UI base components.

## Out of scope

Billing settings.

## Comments (1)

### Comment afa83e9d-2570-4800-a5c5-0f5317856f4b

Author: GitHub. Created: 2026-10-31T21:59:14.586Z; updated: 2026-10-31T21:59:14.540Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/799). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
