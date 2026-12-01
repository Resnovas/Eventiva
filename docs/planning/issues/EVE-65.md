<!-- planning:generated:start -->
# EVE-65: F4 Contacts and CRM: people, organisations, relationships and history

Plane work item: [EVE-42](https://app.plane.so/tgtgamer/browse/EVE-42/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:44.637Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Outstanding, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | None recorded |
| Children | [EVE-68](EVE-68.md), [EVE-91](EVE-91.md), [EVE-95](EVE-95.md), [EVE-99](EVE-99.md), [EVE-102](EVE-102.md), [EVE-105](EVE-105.md), [EVE-137](EVE-137.md), [EVE-139](EVE-139.md), [EVE-141](EVE-141.md), [EVE-144](EVE-144.md) |
| Blocked by | None recorded |
| Blocks | None recorded |
| Related to | [EVE-13](EVE-13.md), [EVE-17](EVE-17.md), [EVE-24](EVE-24.md), [EVE-25](EVE-25.md), [EVE-26](EVE-26.md), [EVE-27](EVE-27.md), [EVE-28](EVE-28.md), [EVE-30](EVE-30.md), [EVE-31](EVE-31.md), [EVE-40](EVE-40.md), [EVE-41](EVE-41.md), [EVE-42](EVE-42.md), [EVE-43](EVE-43.md), [EVE-44](EVE-44.md), [EVE-45](EVE-45.md), [EVE-46](EVE-46.md), [EVE-48](EVE-48.md), [EVE-50](EVE-50.md), [EVE-51](EVE-51.md), [EVE-52](EVE-52.md), [EVE-54](EVE-54.md), [EVE-66](EVE-66.md), [EVE-69](EVE-69.md), [EVE-73](EVE-73.md), [EVE-80](EVE-80.md), [EVE-98](EVE-98.md), [EVE-107](EVE-107.md), [EVE-126](EVE-126.md), [EVE-127](EVE-127.md), [EVE-222](EVE-222.md), [EVE-225](EVE-225.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Proposed (2026-11-01). Follows the [feature set spec template](<https://app.plane.so/tgtgamer/projects/967ce136-ec75-4efb-a687-7ad3f577c95a/pages/54001612-e8c8-4ffc-8ff0-47df0e391971/>). Planning only: no code, no new dependency and no vendor sign-up until Jonathan approves the decisions in section 15.

## 1. Goal

Every person and organisation an event business deals with (clients, vendors, venues, artists, crew, attendees, suppliers) lives once in Eventiva, with their relationships, their role on each event and their full history, so a person or the agent can answer "who is this, what have we done with them and what is next" from one record.

## 2. Users and jobs

| User | Jobs |
| -- | -- |
| Organiser or account manager | Capture an enquiry, track it to a booked event, see a client's history, plan follow-ups, find the right venue contact |
| Production manager | Find the vendor, venue and artist contacts attached to an event and their roles; share a contact sheet with crew |
| Crew member | See the contacts on today's event (venue manager, site security) on mobile, offline |
| Vendor or client (external) | Keep their own details and preferences current; see the events they are on |
| Attendee (external) | Manage their consent and contact preferences; request a copy or deletion of their data |
| Finance | Use the organisation record as the billing party (F11) without retyping details |
| Admin | Control who sees which contacts, run imports, merges and privacy requests |
| Agent | Log interactions, dedupe, summarise a relationship, draft follow-ups, move an opportunity, all through the same actions and approvals as a person |

## 3. Market check

Checked 2026-11-01 from public product pages and docs; names stay out of customer-facing copy.

* **Generic CRM (HubSpot style):** standard objects (contacts, companies, deals) plus custom objects, joined by typed associations with labels; a timeline of activities per record; pipelines with stages; consent and GDPR tooling (lawful basis, delete). Eventiva matches the object and association model and the per-record timeline. Differs: associations reach event records (F1) natively, and custom objects come from F14 rather than a CRM-only builder.
* **Modern relationship CRM (Attio style):** flexible records and lists, automatic enrichment of people and companies from email domains, mailbox and calendar sync that builds the relationship graph and "last interaction" automatically, and a strong API that agents drive. Eventiva matches mailbox-derived history and lists, and is agent-first by architecture rather than through an API add-on. Differs: no third-party enrichment by default (privacy and cost; decision D4).
* **Event and venue sales tools (Tripleseat style):** lead capture forms, leads converted to bookings with proposals, contracts and payments, accounts and contacts tied to each event, and reporting on lead sources and conversion. Eventiva matches enquiry to event conversion and per-event contact roles. Differs: proposals, contracts and payments live in F9 and F11, not in the CRM, and crew and vendor contacts share the same model as clients.

Gap none of them close and Eventiva targets: one identity per human across sales, production, crew, ticketing and HR, usable offline on a phone at the venue.

## 4. Capabilities as actions

Every operation is an inventory action ([EVE-40](https://app.plane.so/tgtgamer/browse/EVE-270/)): Effect Schema input and output, typed errors, one authorization check, a receipt, audit, and a change record with undo where it mutates. Names use `crm.<entity>.<verb>`. Permissions: `crm:read`, `crm:write`, `crm:admin`, `crm:sensitive` (sensitive fields), `crm:privacy` (privacy requests). Approval: none unless stated.

| Action | Input | Output | Permission | Approval | Offline |
| -- | -- | -- | -- | -- | -- |
| `crm.person.create` / `update` / `archive` / `restore` | person fields, contact points | Person | crm:write | none | yes |
| `crm.person.get` / `list` / `search` | id or filter, page | Person or page | crm:read | none | yes (local data) |
| `crm.organisation.create` / `update` / `archive` / `restore` / `get` / `list` | org fields | Organisation | crm:write or read | none | yes |
| `crm.affiliation.add` / `end` | person, org, title, dates | Affiliation | crm:write | none | yes |
| `crm.relationship.add` / `remove` | from, to, type | Relationship | crm:write | none | yes |
| `crm.eventRole.assign` / `unassign` | Event (F1) id, party, role | EventRole | crm:write plus event write | none | yes |
| `crm.interaction.log` / `update` / `delete` | party, kind, time, summary, links | Interaction | crm:write | none | yes |
| `crm.note.create` / `update` | party, document | Note (Yjs doc) | crm:write | none | yes |
| `crm.timeline.get` | party, filter, page | timeline entries | crm:read | none | yes (synced part) |
| `crm.tag.apply` / `remove`, `crm.list.create` / `update` / `addMembers` / `removeMembers` | tags, list def | Tag or List | crm:write | none | yes |
| `crm.smartList.evaluate` | saved filter | members page | crm:read | none | yes (local data) |
| `crm.duplicate.find` | party or all | candidate pairs with score | crm:read | none | yes |
| `crm.party.merge` / `unmerge` | survivor, merged ids, field choices | merged Party, merge record | crm:admin | confirm | no |
| `crm.import.start` / `crm.import.commit` | file ref ([EVE-25](<https://app.plane.so/tgtgamer/browse/EVE-285/>)), mapping | import report | crm:admin | confirm on commit | no |
| `crm.export.run` | filter, format | file ref | crm:admin | confirm | no |
| `crm.enquiry.capture` / `resolve` | form payload, source; or outcome won or lost | Enquiry | public form token, crm:write, or the F5 directory system principal for that tenant (audited) | none | yes (internal) |
| `crm.opportunity.create` / `update` / `moveStage` / `markWon` / `markLost` | opportunity fields, stage | Opportunity | crm:write | none | yes |
| `crm.opportunity.convertToEvent` | opportunity id, event template | Event (F1) id | crm:write plus event create | confirm | no |
| `crm.pipeline.define` / `update` | stages | Pipeline | crm:admin | none | no |
| `crm.mailbox.connect` / `disconnect` / `sync` | provider, scopes | MailboxConnection | own user | confirm on connect | no |
| `crm.consent.record` / `withdraw` / `get` | party, purpose, channel, basis, source | ConsentRecord | crm:write; party self | none | yes (queued) |
| `crm.privacy.requestExport` / `requestErasure` / `fulfil` | party, request | PrivacyRequest | crm:privacy; party self | always on fulfil erasure | no |
| `crm.followUp.schedule` | party, due, note | Task (F3) id | crm:write plus task write | none | yes |
| `crm.portal.invite` / `revoke` | party, scope | external principal ([EVE-43](<https://app.plane.so/tgtgamer/browse/EVE-267/>)) | crm:admin | confirm | no |
| `crm.relationship.summarise` | party | summary text and sources | crm:read | none | no (needs model) |

Navigation actions ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/)): `nav.crm.open`, `nav.crm.person.open`, `nav.crm.organisation.open`, `nav.crm.pipeline.open`.

## 5. Data model

All tables are tenant scoped ([EVE-42](https://app.plane.so/tgtgamer/browse/EVE-268/) tenant guard) and carry the standard created and updated columns. IDs are typeids.

* **Party**: the supertype for Person and Organisation, so every relation, tag, timeline entry and event role points to one `party_id`. Fields: kind, display name, owner (member), visibility (`tenant`, `team`, `private`), archived at, merged into.
* **Person**: given name, family name, preferred name, pronouns (optional, free text), date of birth (sensitive), language, time zone, photo ([EVE-25](<https://app.plane.so/tgtgamer/browse/EVE-285/>) file), optional `user_id` link to an identity ([EVE-43](<https://app.plane.so/tgtgamer/browse/EVE-267/>)). A Person is not a login; a User is not a Person (decision D1).
* **Organisation**: legal name, trading name, kind (client, vendor, venue, agency, supplier, other; multi-select), registration and tax numbers (finance reads these in F11), website, domain list.
* **ContactPoint**: party, kind (email, phone, address, social, website), value, label, primary flag, verified at. Addresses use a structured schema with country, localised by [EVE-28](<https://app.plane.so/tgtgamer/browse/EVE-282/>).
* **Affiliation**: person, organisation, title, department, start, end, primary flag.
* **Relationship**: from party, to party, type (reports to, assistant of, agent for, partner of, refers, other with label).
* **EventRole**: Event (F1), party, role (booker, venue contact, vendor, artist, artist management, promoter, sponsor, security, other), notes, on-site flag. The primary client is F1's `Event.client_ref` (a Party id), shown first in the event contacts tab and not duplicated as an EventRole. F1's TeamMember (`contact_ref` to a Person) is the internal event team and Rider performer `contact_ref` the artist; F4 keeps those Party ids stable (merge rewrites them through the reference owner contract). EventRole covers the other external business contacts. Crew shifts stay in F2.
* **Interaction**: party links (many), kind (call, meeting, email, message, visit, note), direction, occurred at, duration, summary, source (manual, mailbox, agent, system), external message id, links to Event (F1), Opportunity, Task (F3).
* **Note**: a Yjs document embedded in a Party record ([EVE-51](<https://app.plane.so/tgtgamer/browse/EVE-259/>)), with its own version history.
* **Tag**, **List** (static members) and **SmartList** (saved filter, evaluated on read). Named SmartList, not Segment, because Segment is an F1 run of show entity.
* **Enquiry**: source, raw payload, matched party, status (new, qualified, discarded, converted, won, lost), external ref (for example the F5 directory thread id).
* **Pipeline** and **Stage**; **Opportunity**: party, organisation, title, stage, value and currency, expected date, probability, owner, lost reason, converted Event (F1) id.
* **MailboxConnection**: member, provider, scopes, credential ref ([EVE-41](<https://app.plane.so/tgtgamer/browse/EVE-269/>), never in the record), sync cursor, status.
* **ConsentRecord**: party, purpose (marketing email, SMS, photos, data sharing with vendors), channel, lawful basis, state, source, captured at, evidence. Append only.
* **PrivacyRequest**: party, kind (export, erasure, rectification), status, due at, fulfilled by, result file.
* **MergeRecord**: survivor, merged ids, field choices, reference rewrites, undo payload.

Timeline is a projection, not a table: it reads Interactions, Notes, ConsentRecords, Opportunities, EventRoles and domain events from other sets on the change feed ([EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/)) that name a party (an order in F9, a ticket in F8, an invoice in F11).

**Offline and conflicts (**[EVE-17](https://app.plane.so/tgtgamer/browse/EVE-293/)**,** [EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/)**):**

| Data | Syncs offline | Conflict rule |
| -- | -- | -- |
| Person and Organisation scalar fields | yes, per field | last writer wins per field, with both values kept in the change record so undo can restore either |
| ContactPoints, Affiliations, Relationships, EventRoles | yes, per row | row level add wins; concurrent edits of one row resolve per field as above |
| Tags and List members | yes | set merge, add wins, remove of an unseen add does not remove it |
| Notes | yes | Yjs merge |
| Interactions | yes, append mostly | per field last writer wins; delete wins over edit |
| Opportunity stage | yes | server orders stage moves by server receive time; a move to won or lost from a stale stage is rejected and returned to the user |
| ConsentRecord | queued only | append only; the latest captured at wins; withdrawal received offline is applied the moment it syncs and before any send |
| Merge, import, export, privacy fulfilment, mailbox sync, convert to event | no | online only; shown disabled offline with the reason |
| Sensitive fields | synced only to devices of members with `crm:sensitive` |  |

Local sync scope per device: contacts linked to the member's events in the next 30 days plus their owned and recently opened records, so a crew phone has the venue contacts without holding the whole CRM.

## 6. Screens

UI comes from Rambo-UI (no components exist yet at b47a58c; the components named below are the list F4 needs from it). Every control binds to an action; every screen declares a screen-context projection ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/)).

| Screen | Rambo-UI components | Projection | Controls and actions |
| -- | -- | -- | -- |
| Contacts list | DataTable, FilterBar, SearchField, Tabs (people, organisations), BulkActionBar | visible rows (id, name, kind, tags, owner), filter, selection | new (`crm.person.create`), search (`crm.person.search`), tag (`crm.tag.apply`), add to list, archive, export, open (`nav.crm.person.open`) |
| Person detail | Header with Avatar, Card, FieldList, Timeline, Tabs (overview, events, opportunities, consent), RichTextEditor | person fields minus masked ones, active tab, timeline page | edit field (`crm.person.update`), add contact point, add affiliation, log interaction, add note, schedule follow-up, merge, invite to portal |
| Organisation detail | as Person plus PeopleList | org fields, people list, events | same pattern with organisation actions |
| Event contacts tab (inside F1 event) | RoleList, PartyPicker | event id, roles and parties | assign and unassign role, call, email, open party |
| Pipeline board | KanbanBoard, Card, StageColumn, SummaryBar | pipeline, stage counts and values, visible cards | create, move stage, mark won or lost, convert to event |
| Enquiry inbox | List, Detail pane, MatchSuggestion | enquiries, suggested matches | qualify, match to party, discard, convert to opportunity |
| Duplicates review | ComparePane, FieldChooser | candidate pair, chosen fields | merge (confirm), dismiss |
| Import wizard | FileDrop, ColumnMapper, Preview, ProgressBar | mapping, preview counts, errors | start, map, commit (confirm) |
| Consent and privacy (admin) | DataTable, Badge, Dialog | requests, due dates | record consent, fulfil request (approval) |
| Portal profile (external) | Form, ConsentToggles | own record only | update own details, change consent, request export or erasure |
| Mobile event contact sheet | List, CallButton, OfflineBadge | today's event roles | call, message, open on map (F10) |

## 7. Agent behaviour

* **When asked:** find people and organisations, summarise a relationship with cited sources, log a call from dictation ([EVE-31](https://app.plane.so/tgtgamer/browse/EVE-279/)), draft a follow-up email (sent through [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/) only with the user's confirm), build a list from a description, move an opportunity, attach the right contacts to an event.
* **Proactive (suggest, never act silently):** propose duplicates after an import or a create; suggest a follow-up Task (F3) when an opportunity has had no interaction for a configurable number of days (default 14); flag an event in the next 7 days with no venue contact; flag a privacy request approaching its due date.
* **Approvals:** merge, import commit, export, convert to event and portal invite need confirm; erasure fulfilment always needs a human approval, even when the agent prepared it; any send to an external person needs confirm.
* **Limits:** the agent only reads fields the user it acts for can read; sensitive fields are masked in its context unless the user has `crm:sensitive` and the action needs them. No agent SQL; only actions.

## 8. Integrations

Each behind a neutral Effect port in its own integration package; switching vendor changes composition only.

| Port | Purpose | Candidate adapters (need approval on the child issue) |
| -- | -- | -- |
| `MailboxSync` | read message headers and bodies for linked parties, send through the user's mailbox | Google (Gmail API), Microsoft (Graph); IMAP later |
| `CalendarSync` | meetings with known parties become Interactions | Google Calendar, Microsoft Graph |
| `ContactExchange` | import and export | CSV and vCard in-house (no vendor) |
| `AddressLookup` | address autocomplete and validation | none in phase 1; reuse the F10 maps vendor if chosen there |
| `Enrichment` | company and person data from a domain | none (decision D4) |
| Messaging and email send | follow-ups and consent confirmations | [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/) port |

## 9. Permissions and roles

* Tenant roles map to permissions: Viewer (`crm:read`), Member (`crm:read`, `crm:write`), CRM admin (adds `crm:admin`, `crm:privacy`), Owner (all). `crm:sensitive` is granted separately.
* Record visibility: `tenant` (default), `team`, `private` (owner and admins). Visibility is enforced in the authorization service ([EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/)) and at sync ([EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/)), not only in the UI.
* Event scoped access: a member who can read an Event (F1) can read the business contact details of parties with an EventRole on it (name, role, work phone and email), even without `crm:read`, so crew get the venue contacts. Personal contact points stay hidden.
* External principals ([EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/)): a portal user is linked to one Person and can read and edit only that Person, its consent, and the names of events they hold a role on. A vendor organisation admin can manage the people affiliated with their organisation.
* Agents act with the permissions of the user they act for, never more.

## 10. Telemetry and flags

* Feature flags (PostHog, safe in-code default off): `crm` for the set, plus `crm-pipeline`, `crm-mailbox-sync`, `crm-portal`, one per slice that adds user-visible behaviour.
* Events (no personal data in properties; party ids are pseudonymous): `crm_party_created` (kind, source), `crm_party_merged` (count, source), `crm_interaction_logged` (kind, source), `crm_opportunity_stage_changed` (from, to), `crm_opportunity_converted`, `crm_import_committed` (rows, errors), `crm_privacy_request_fulfilled` (kind, days taken), `crm_agent_suggestion_accepted` (suggestion kind).
* Spans on every action come from [EVE-44](https://app.plane.so/tgtgamer/browse/EVE-266/); mailbox sync jobs add `crm.mailbox.sync` spans with counts only.
* Success metrics: share of upcoming events with a client and a venue contact attached (target 90 percent); duplicate rate after import (under 2 percent); median days from enquiry to converted event; privacy requests fulfilled inside the legal deadline (100 percent).

## 11. Compliance

* UK GDPR and EU GDPR: lawful basis recorded per purpose; data subject rights (access, rectification, erasure, portability, objection) fulfilled within one month; records of processing; data minimisation (date of birth optional and sensitive); retention policy per tenant (default: archived parties purged after 7 years for finance links, 2 years otherwise, configurable).
* PECR (UK) and the ePrivacy rules: marketing email and SMS need recorded consent or soft opt-in; every marketing send checks ConsentRecord at send time. CAN-SPAM and CCPA/CPRA honoured where the tenant operates in the US (opt-out, do-not-sell flag).
* Special category data (health, for example access needs or dietary needs) is out of F4 (section 13); it belongs to the set that needs it, with explicit consent.
* Erasure keeps finance and legal records required by law (F11 invoices) by replacing the party with a tombstone that holds only what the law requires.
* Mailbox sync: users connect their own mailbox with least scopes; message bodies are stored only for messages with a known party; the provider's terms for API use are recorded on the child issue.
* Telemetry and logs never carry names, emails, phones or note text ([EVE-44](https://app.plane.so/tgtgamer/browse/EVE-266/) redaction).

## 12. Acceptance

* Every action in section 4 is in the inventory, passes the parity gate ([EVE-40](https://app.plane.so/tgtgamer/browse/EVE-270/)) and is callable from UI, HTTP, MCP and the agent with identical results and permissions.
* A person created offline on Android and edited on web while offline converges after reconnect under the rules in section 5, with undo available for both edits.
* A crew member with no `crm:read` sees the venue contact for their event, offline, and cannot see that contact's personal phone.
* Merging two people moves every reference (event roles, interactions, opportunities, tasks, orders, invoices) to the survivor, and unmerge restores them.
* A consent withdrawal recorded on the portal blocks a marketing send queued before it.
* An erasure request removes personal data everywhere except legally retained finance records, and the audit log shows who approved it.
* The agent answers "who is the venue contact for Saturday and when did we last speak" from the screen projection and the timeline, citing sources.
* A deliberately unbound control on any F4 screen fails the [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/) check.

## 13. Out of scope

* Marketing campaigns, newsletters and automation journeys (a later set; F4 only records consent and lists).
* Quotes, proposals, contracts and payments (F9, F11).
* Crew employment records, qualifications and payroll identity (F13 Worker, F12); they reference the Person.
* Public directory listings and reviews (F5); they reference the Organisation.
* Third-party enrichment, social scraping and lead databases.
* Special category data.
* A telephony dialler or call recording.
* Custom fields and custom objects (F14 provides them for every set; F4 ships the fixed schema above).

## 14. Dependencies

* **Phase 1:** [EVE-40](<https://app.plane.so/tgtgamer/browse/EVE-270/>) actions; [EVE-41](<https://app.plane.so/tgtgamer/browse/EVE-269/>) secrets and credentials (mailbox tokens); [EVE-42](<https://app.plane.so/tgtgamer/browse/EVE-268/>) storage and tenant guards; [EVE-43](<https://app.plane.so/tgtgamer/browse/EVE-267/>) identity, authorization, approvals, audit and external principals; [EVE-44](<https://app.plane.so/tgtgamer/browse/EVE-266/>) telemetry; [EVE-45](<https://app.plane.so/tgtgamer/browse/EVE-265/>) change feed (timeline); [EVE-46](<https://app.plane.so/tgtgamer/browse/EVE-264/>) HTTP API; [EVE-48](<https://app.plane.so/tgtgamer/browse/EVE-262/>) MCP; [EVE-50](<https://app.plane.so/tgtgamer/browse/EVE-260/>) screen awareness; [EVE-51](<https://app.plane.so/tgtgamer/browse/EVE-259/>) record sync and Yjs notes; [EVE-52](<https://app.plane.so/tgtgamer/browse/EVE-313/>) agent loop; [EVE-54](<https://app.plane.so/tgtgamer/browse/EVE-311/>) durable runs (mailbox sync, import, erasure jobs). Sync engine choice [EVE-17](<https://app.plane.so/tgtgamer/browse/EVE-293/>).
* **Port later:** [EVE-24](<https://app.plane.so/tgtgamer/browse/EVE-286/>) notifications and email; [EVE-25](<https://app.plane.so/tgtgamer/browse/EVE-285/>) files and import; [EVE-26](<https://app.plane.so/tgtgamer/browse/EVE-284/>) search; [EVE-27](<https://app.plane.so/tgtgamer/browse/EVE-283/>) comments and mentions; [EVE-28](<https://app.plane.so/tgtgamer/browse/EVE-282/>) localisation of names and addresses; [EVE-30](<https://app.plane.so/tgtgamer/browse/EVE-280/>) dashboards; [EVE-31](<https://app.plane.so/tgtgamer/browse/EVE-279/>) voice capture.
* **Other sets:** F1 (names fixed in [EVE-73](<https://app.plane.so/tgtgamer/browse/EVE-37/>) section 5: Event with `client_ref`, TeamMember `contact_ref`, Rider performer `contact_ref`; EventRole and convert to event build on them); F2 rosters (crew link by Person); F3 Task (follow-ups); F5 directory (Organisation); F8 and F9 (attendees and buyers become Persons); F10 maps (address on map); F11 (billing party is an Organisation or Person); F13 ([EVE-80](https://app.plane.so/tgtgamer/browse/EVE-35/): Worker references Person by party id, agency crew via Worker.supplierOrgId to an Organisation, special category data in F13 SensitiveProfile; F13 registers as a reference owner in [EVE-98](https://app.plane.so/tgtgamer/browse/EVE-111/)); F5 ([EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/): Listing.organisationRef, crmEnquiryRef via crm.enquiry.capture and resolve); F14 (custom fields).

## 15. Decisions for Jonathan

* **D1 Person and user.** A. Person (CRM record) and User (login, [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/)) are separate, with an optional link; every human Eventiva knows about is one Person, and other sets reference Person. B. One table for both. **Recommended: A**, because most contacts never log in and the old `contact` extension, which made contact the creator table, mixed the two.
* **D2 Sales pipeline home.** A. Enquiries and opportunities live in F4 and convert into an Event (F1). B. Leave pipeline to F9. **Recommended: A**, as in event sales tools, where the lead belongs with the contact.
* **D3 Mailbox and calendar sync.** A. Build the ports and Google and Microsoft adapters in F4.7, each dependency approved on that issue. B. Manual logging plus a per-tenant forwarding address only. C. Defer sync entirely. **Recommended: A**, because automatic history is the main thing modern CRMs do better than manual entry; B ships first inside F4.7 as the no-vendor fallback.
* **D4 Enrichment.** A. No third-party enrichment; the agent can look up a public website on request with the user's approval. B. A paid enrichment vendor. **Recommended: A** (privacy, cost, no vendor sign-up).
* **D5 Duplicates.** A. Always suggest, merge on confirm, with unmerge. B. Auto-merge exact email matches. **Recommended: A**; auto-merge loses data silently when two people share an inbox.

## 16. Child issues (build order)

 1. [EVE-68](https://app.plane.so/tgtgamer/browse/EVE-198/) F4.1 People, organisations and contact points
 2. [EVE-91](https://app.plane.so/tgtgamer/browse/EVE-197/) F4.2 Event roles and relationships
 3. [EVE-95](https://app.plane.so/tgtgamer/browse/EVE-196/) F4.3 Activity timeline, interactions and notes
 4. [EVE-99](https://app.plane.so/tgtgamer/browse/EVE-195/) F4.4 Duplicates, merge, import and export
 5. [EVE-105](https://app.plane.so/tgtgamer/browse/EVE-193/) F4.8 Consent and privacy requests (built fifth: F4.5, F4.7 and F4.9 need its consent check)
 6. [EVE-102](https://app.plane.so/tgtgamer/browse/EVE-194/) F4.5 Tags, lists and smart lists
 7. [EVE-137](https://app.plane.so/tgtgamer/browse/EVE-192/) F4.6 Enquiries, pipeline and convert to event
 8. [EVE-139](https://app.plane.so/tgtgamer/browse/EVE-191/) F4.7 Mailbox and calendar sync
 9. [EVE-141](https://app.plane.so/tgtgamer/browse/EVE-190/) F4.9 External contact portal
10. [EVE-144](https://app.plane.so/tgtgamer/browse/EVE-189/) F4.10 Agent CRM skills and suggestions

## Comments (1)

### Comment 2a3a4f19-c2a5-4913-83a0-94a957e2e5fd

Author: GitHub. Created: 2026-11-01T13:05:54.805Z; updated: 2026-11-01T13:05:54.756Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/832). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
