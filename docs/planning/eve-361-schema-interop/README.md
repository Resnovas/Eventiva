# EVE-361 schema interop spike

How Eventiva's canonical Effect Schema converts to and from Zod, Valibot, ArkType, TypeBox, JSON Schema and Standard Schema, and what each path loses. This record answers Plane EVE-361 (GitHub mirror [Resnovas/Eventiva#1201](https://github.com/Resnovas/Eventiva/issues/1201)) under the schema interop epic EVE-359. It feeds the converter foundation (EVE-362), the optional Zod converter (EVE-353) and the optional-integration rule (EVE-357).

- Status: spike outcome. One owner decision is recorded: the strict lossy-conversion policy of 2026-12-10 (section 4.1). Everything else is a proposal or a measured reading until the owner accepts it on Plane.
- Date: 2026-12-10. Experiments ran 2026-11-30 to 2026-12-01; verification and this write-up finished 2026-12-10.
- Owner direction (Jonathan, 2026-11-30, recorded on EVE-359): every schema language is an optional integration, a simple conversion module from our Effect Schema to the other library and back. Core modules and first-party code stay on Effect Schema only.
- Governing decision: INT-1, "First-party code stays Effect-native; other ecosystems only through optional interop integrations" (Plane page, accepted 2026-11-30; repository record proposed as ADR-0009 in draft PR [#1205](https://github.com/Resnovas/Eventiva/pull/1205)). This record follows INT-1 and names its open cases instead of settling them.
- Provenance: Claude Code (`claude-opus-5-5`) in T3 Code, with one sub-agent per library and an adversarial verifier per report. Restricted libraries ran only in scratch directories outside the repository (INT-1 section 7). This directory holds spike output only: this record and [`fixtures.ts`](fixtures.ts), which imports only `effect`, belongs to no workspace project and adds no dependency.

## Outcome

1. **What Effect 3.22.5 already gives us.** `Schema.standardSchemaV1` validates exactly like Effect (38 of 38 cases), so every consumer that only needs Standard Schema validation needs no converter. `JSONSchema.make` is silently lossy: at best 24 of 38 cases exact, 12 silent losses, 2 throws. Effect 3.22.5 has no Standard JSON Schema extension, and that is now the main tool-schema contract (MCP SDK v2, AI SDK 7, OpenAI Agents, Mastra, CopilotKit v2, LangChain, TanStack AI).
2. **How each converter should be built: a direct, fail-closed walk of the definitions, never a JSON Schema hop.** No maintained package converts Effect Schema to or from any of the four libraries. Every JSON-Schema route inherits `JSONSchema.make`'s drops and adds bridge bugs (17 to 23 exact, 13 to 19 silent). Direct walkers reached 24 to 30 exact with loud failures for the rest (table in section 2). The verifiers showed that "0 silent" holds only on the original corpus, so the fixtures now carry the nine edge cases that broke them.
3. **Reverse direction: practical for the declarative subset only.** Refinement predicates, transforms, codecs and overwrites are closures and cannot be converted. Zod 4, ArkType and TypeBox brands leave no runtime trace, so their loss cannot even be detected. Opaque wrapping of the foreign validator is excluded by INT-1 section 4.4.
4. **Decided 2026-12-10: strict by default** (section 4). A conversion that cannot preserve a validation rule is refused, a rule that is specified must be followed correctly, and nothing widens or narrows silently. Strict is absolute for every inbound conversion. For exports, an explicit per-export exception for named, reviewed constraints is designed (section 4.2) but not enabled; enabling it needs a further owner decision.
5. **Build order** (section 5): the contract and a fail-closed, dialect-aware JSON Schema export; a Standard JSON Schema bridge; a fail-closed JSON Schema importer; Zod 4 only when an MCP SDK v1 or similar Zod-only consumer is chosen. Valibot, ArkType and Zod 3 are not worth building now; TypeBox is ergonomics only. Beyond the four libraries, the JSON Schema importer is the one extra module worth building: it covers AG-UI client tools, remote MCP servers, Pydantic-shaped schemas and every library that exports Standard JSON Schema.
6. **Contract** (section 6): `toTarget` and `fromTarget`, a fidelity report, and a `ConversionError` that names each unsupported rule by code, rule identifier and `$`-rooted path without disclosing input values, all independent of the Effect major version.
7. **Effect 4** (section 9): the version-neutral contract survives. Every AST walker, including `packages/contracts/src/json-schema.ts`, must be rewritten, and Effect 4's native JSON Schema is still not a safe interchange.
8. **Pre-existing defects found** (section 10): an empty `Schema.Struct({})` action input accepts any non-null value while Eventiva advertises a closed object, and Effect's `startsWith`, `endsWith`, `includes` and `Lowercased` annotations produce wrong patterns that `json-schema.ts` passes on to providers.
9. **Still needs the owner** (section 11): how inbound objects that strip extra keys are handled under the strict rule, whether a converter may expose the foreign library's schema type to other interop integrations (INT-1 section 4.7), where the fail-closed JSON Schema export and importer live (first-party code cannot depend on an interop integration), and, before any export exception is enabled, who reviews one and where the approved list is kept.

## Method

- Pinned `effect` is 3.22.5 (the pnpm catalog). npm now tags 3.22.5 as `prev` and 4.1.7 as `latest`.
- The measured corpus is 38 Effect Schemas with 137 wire samples: primitives, structs, collections, unions, recursion, brands, declarative and opaque refinements, transformations, optional keys, decoding and constructor defaults, annotations and non-JSON values. Verification then added nine edge cases and unsafe-integer samples to `int` (section 7). `fixtures.ts` now holds 47 cases and 175 samples: every valid sample decodes and every invalid sample fails, re-checked on 2026-12-10 with 0 mismatches.
- Reference semantics: Effect decoding with `{ onExcessProperty: 'error' }`, the options `ActionHost` decodes action input with (`packages/runtime/src/action.ts`).
- Agreement means the target accepts exactly what the reference accepts over a case's samples. JSON-Schema routes ignore samples that JSON cannot carry (bigint, symbol, NaN, keys set to `undefined`).
- Status words: exact; lossy-detectable (the converter can see the loss statically and fail or report it); lossy-silent (the library or bridge accepts more or less, or drops information, with no signal); unsupported (conversion throws).
- Versions: zod 4.6.7 and 3.25.76, valibot 1.5.0 with `@valibot/to-json-schema` 1.8.0, arktype 2.2.10 with `@ark/json-schema` 0.0.14, `typebox` 1.4.7 and `@sinclair/typebox` 0.34.52, effect 4.1.7 for the upgrade check. Registry facts are as of 2026-11-30.

## 1. What Effect 3.22.5 already exports

| Export                                                    | API                                                                                      | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JSON Schema                                               | `JSONSchema.make(schema, { target })`: draft-07 (default), 2019-09, 2020-12, OpenAPI 3.1 | At best 24 exact, 12 silent, 2 throws (bigint, symbol). Silent: opaque `Schema.filter` predicates (base type only), brands, decoding defaults (no `default` keyword), every check after a transformation (`NumberFromString` becomes `{ type: 'string' }` and accepts `'abc'`; `Schema.Date` accepts any string), `null` to missing and `Option` fields. Recursion works through `$defs` when the suspended schema has an `identifier`. The draft-07 output still writes `$defs`, which draft-07 importers such as `z.fromJSONSchema` cannot resolve. |
| Standard Schema v1                                        | `Schema.standardSchemaV1(schema, parseOptions)`                                          | Validates with Effect's own decoder: 38 of 38 agree, synchronously, with decoded output. It accepts `{ onExcessProperty: 'error' }` and returns a class, not a plain object.                                                                                                                                                                                                                                                                                                                                                                          |
| Standard JSON Schema (`~standard.jsonSchema`, spec 1.1.0) | Not implemented                                                                          | Consumers fail late: MCP TypeScript SDK v2 `tools/list` errors for the whole server when one tool lacks it, and AI SDK 7 throws when it reads the tool's JSON Schema. Both were executed.                                                                                                                                                                                                                                                                                                                                                             |
| JSON Schema to Effect Schema                              | Not available                                                                            | Needs an Eventiva importer on v3; Effect 4 ships one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`packages/contracts/src/json-schema.ts` is already stricter than `JSONSchema.make`: it fails closed (`UnsupportedSchema` with provider, path and a fixed reason) on transformations, unannotated filters, recursion, records, tuples, general unions and declarations, adds safe-integer bounds to `Int` and rejects regex flags. It never uses `Schema.encodedSchema`; neither should a converter, and the same holds for `Schema.encodedBoundSchema`, which also erases post-transform checks.

Consumers that need no converter:

- **Raw JSON Schema** (from the fail-closed compiler): AG-UI 1.0 `Tool.parameters` (carried opaquely), AI SDK 7 `jsonSchema(schema, { validate })`, Anthropic `betaTool`, OpenAI Agents `JsonObjectSchema`, LangChain JSON tools, Mastra `JSONSchema7`, TanStack AI, Fastify routes, Gemini `parametersJsonSchema`, and MCP SDK v2 `fromJsonSchema()`.
- **Standard Schema v1 alone**: tRPC 11 (executed), oRPC 1.17, Hono `@hono/standard-validator`, Elysia 1.4, TanStack Form and the React Hook Form standard-schema resolver.
- **With a Standard JSON Schema bridge** (build order rank 2): MCP SDK v2 `registerTool` (executed), mcp-use, Cloudflare `agents`, Mastra, OpenAI Agents tool parameters, AI SDK 7 `tool({ inputSchema })` (executed), TanStack AI, CopilotKit v2 frontend tools, LangChain `withStructuredOutput`, and fastmcp (where it also replaces xsschema's lossy conversion and fail-open fallback).

Under INT-1, every one of these consumers is a restricted library or depends on one (the MCP SDKs, `ai`, LangChain, Mastra and CopilotKit all pull in zod), so they can be used only inside interop integrations. First-party code uses the open formats directly.

## 2. Fidelity matrix

Counts are over the original 38 cases. Exact / lossy-detectable / lossy-silent / unsupported. "Verified" notes what the adversarial re-run changed.

| Library         | Direction  | Approach                                                       | Exact    | Det.  | Silent   | Unsup. | Notes and verification                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ---------- | -------------------------------------------------------------- | -------- | ----- | -------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JSON Schema     | to         | `JSONSchema.make`                                              | 24       | 0     | 12       | 2      | Baseline; caps every JSON route.                                                                                                                                                                                                                                                                                                                                                        |
| Standard Schema | to         | `standardSchemaV1`                                             | 38       | 0     | 0        | 0      | Validation only; no `jsonSchema`.                                                                                                                                                                                                                                                                                                                                                       |
| Zod 4           | to         | direct walk, fail-closed                                       | 29       | 0     | 0        | 9      | 110/110 samples. Verified: silent outside the corpus for empty structs (narrows) and NaN/Infinity (narrows, in process only). Needs `z.strictObject`, `z.guid` for `UUID`, zod >= 4.3.0.                                                                                                                                                                                                |
| Zod 4           | to         | direct walk, embed Effect decode in `z.codec`                  | 34       | 4     | 0        | 0      | 141/141 at runtime, but its advertised JSON Schema equals `JSONSchema.make`, so it inherits the 12 silent drops.                                                                                                                                                                                                                                                                        |
| Zod 4           | to         | `JSONSchema.make` then `zod-from-json-schema` 0.5.6            | 21       | 0     | 15       | 2      | Best JSON route. `z.fromJSONSchema` (2020-12): 20/0/16/2, and it ignores keywords next to `$ref`; on draft-07 input 14 throw.                                                                                                                                                                                                                                                           |
| Zod 4           | from       | direct walk of `_zod.def`, fail-closed                         | 28       | 0     | 2        | 8      | Silent: brands (`.brand()` leaves no trace). Throws on `.refine`, `.transform`, `z.codec`, `.overwrite`.                                                                                                                                                                                                                                                                                |
| Zod 4           | from       | `z.toJSONSchema({ io: 'input' })` then importer                | 26       | 0     | 10       | 2      | `.refine` dropped without a signal. Default `io: 'output'` advertises the decoded side.                                                                                                                                                                                                                                                                                                 |
| Zod 4           | round trip | direct, fail-closed both ways                                  | 29       | 0     | 0        | 9      | JSON Schema identical after normalisation 29/29.                                                                                                                                                                                                                                                                                                                                        |
| Zod 3           | to / from  | direct walk                                                    | 24 / 27  | 5 / 4 | 0 / 0    | 9 / 7  | Loses brand names, identifiers, titles, exact optional and encode. No consumer requires Zod 3.                                                                                                                                                                                                                                                                                          |
| Valibot 1.5     | to         | direct walk, native or fail                                    | 30       | 1     | 0        | 7      | Verified: silent outside the corpus for built-in filters whose annotation is wrong (`startsWith`, `includes`, `endsWith`, `Lowercased`), decimal `multipleOf` and reused `/g` regexes. "Exact" for an author-annotated predicate refuted.                                                                                                                                               |
| Valibot 1.5     | to         | `JSONSchema.make` then `json-schema-to-valibot` 0.3.1          | 17       | 0     | 19       | 2      | Code generator; tuple, record and `$ref`-sibling bugs.                                                                                                                                                                                                                                                                                                                                  |
| Valibot 1.5     | from       | direct walk, fail-closed                                       | 34       | 1     | 0        | 3      | `v.record` accepts arrays; decimal `multipleOf` diverges.                                                                                                                                                                                                                                                                                                                               |
| Valibot 1.5     | from       | `@valibot/to-json-schema` (`errorMode: 'throw'`) then importer | 25       | 0     | 1        | 12     | With `errorMode: 'ignore'`: 25/0/12/1. `typeMode: 'input'` skips transforms silently even in throw mode.                                                                                                                                                                                                                                                                                |
| Valibot 1.5     | round trip | embed forward, walk back                                       | 31       | 7     | 0        | 0      | Decode 38/38; encode identical only 32/38 (Valibot has no encoder).                                                                                                                                                                                                                                                                                                                     |
| ArkType 2.2     | to         | direct walk, strict                                            | 26       | 2     | 0        | 10     | 107/107 samples. Verified: `Schema.Finite` and `JsonNumber` convert to a type rejecting all numbers; regex flags dropped. On arktype 3.0.0-rc.12 the same walker silently accepts invalid nested recursive data.                                                                                                                                                                        |
| ArkType 2.2     | to         | `JSONSchema.make` then `@ark/json-schema`                      | 18 to 22 | 1     | 13 to 15 | 2 to 4 | 0.0.14 needs a `$ref` inliner and cannot import recursion; 0.0.15-beta.1 is tied to an arktype 3 beta.                                                                                                                                                                                                                                                                                  |
| ArkType 2.2     | from       | node-graph walk                                                | 26       | 10    | 2        | 0      | Silent: brands (type-only). Object types accept arrays at runtime but export `type: object` (upstream issue 1780).                                                                                                                                                                                                                                                                      |
| ArkType 2.2     | from       | `toJsonSchema` (fail-closed default) then importer             | 24       | 0     | 3        | 11     | `~standard.jsonSchema` swaps in a permissive fallback: 23 exact, 15 silent.                                                                                                                                                                                                                                                                                                             |
| TypeBox 1.4     | to         | direct walk, strict                                            | 24       | 14    | 0        | 0      | This report counted its 9 fail-closed cases as detectable. Verified: `Int` is silent (TypeBox `Integer` and JSON `integer` accept 2^53; add safe bounds as `json-schema.ts` does), and string length and pattern are silent on astral characters (code points versus UTF-16 units; the `u` flag can make patterns throw). `@sinclair/typebox` 0.34: 25/13, without the string problems. |
| TypeBox 1.4     | to         | raw `JSONSchema.make` output validated by TypeBox              | 23       | 0     | 13       | 2      | No converter needed; inherits the baseline drops. 0.34 cannot validate raw JSON Schema.                                                                                                                                                                                                                                                                                                 |
| TypeBox 1.4     | from       | walk of live objects, strict                                   | 26       | 12    | 0        | 0      | From `JSON.stringify` export instead: 23/4/11/0 (codecs, refines, brand markers vanish).                                                                                                                                                                                                                                                                                                |
| TypeBox 1.4     | round trip | via JSON Schema                                                | 23       | 3     | 10       | 2      | Dangerous: 10 cases the compiler rejected beforehand compile afterwards with changed meaning.                                                                                                                                                                                                                                                                                           |

Opaque wrapping (an Effect `Schema.declare` around a foreign `~standard.validate`, or the reverse) agreed on every sample for every library but cannot be advertised: `JSONSchema.make` throws and `json-schema.ts` rejects the declaration for all cases. It runs foreign code on untrusted input, collapses error paths to the root and makes encode one-way. INT-1 section 4.4 forbids using a restricted library to validate untrusted input, so it is not offered.

## 3. Bridge options

No maintained package converts Effect Schema directly to or from Zod, Valibot, ArkType or TypeBox. Every Effect JSON Schema adapter found wraps `JSONSchema.make` and inherits its drops.

| Package                                                                                       | Licence, version, last publish           | Weekly downloads  | Verdict                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@standard-schema/spec`                                                                       | MIT, 1.1.0, 2025-12-15 (types only)      | 190M              | Adopt as the type-level contract; shared by Effect 3 and 4.                                                                                                   |
| zod native `z.toJSONSchema` / `~standard.jsonSchema`                                          | MIT, 4.6.7, 2026-10-12                   | 432M (all majors) | Use for Zod-side output only with `io: 'input'`; needs zod >= 4.2.0. Not a reverse route (drops `.refine`).                                                   |
| zod native `z.fromJSONSchema`                                                                 | in zod >= 4.2.0, "semi-experimental"     | as above          | Reference only: ignores `$ref` siblings, fails on Effect's draft-07 `$defs`.                                                                                  |
| `zod-from-json-schema`                                                                        | MIT, 0.5.6, 2026-07-16                   | 4.0M              | Reference only; hard zod dependency. Its Zod 3 line ends at 0.4.2.                                                                                            |
| `zod-to-json-schema`, `json-schema-to-zod`                                                    | ISC, archived                            | 91M, 3.7M         | Avoid.                                                                                                                                                        |
| `@composio/json-schema-to-zod`, `@n8n/json-schema-to-zod`                                     | ISC; Sustainable Use License             | 1.7M; 91k         | Avoid (silent widening; non-OSI licence).                                                                                                                     |
| `@valibot/to-json-schema`                                                                     | MIT, 1.8.0, 2026-09-11                   | 8.9M              | Adopt for the Valibot side only with `errorMode: 'throw'` and an explicit `typeMode`; implements Standard JSON Schema through `toStandardJsonSchema`.         |
| `json-schema-to-valibot`                                                                      | MIT, 0.3.1, pins valibot 1.1.0           | 351               | Avoid.                                                                                                                                                        |
| arktype `toJsonSchema` (built in)                                                             | MIT, 2.2.10, 2026-11-18                  | 3.0M              | Reverse export only, with an Eventiva fail-closed fallback and pre-checks for regex flags and arrays. Avoid its `~standard.jsonSchema` defaults (permissive). |
| `@ark/json-schema`                                                                            | MIT, 0.0.14 (pre-1.0, exact-pinned deps) | 7k                | Reference only; 0.0.15-beta.1 waits for a stable arktype 3.                                                                                                   |
| `typebox`                                                                                     | MIT, 1.4.7, 2026-11-12                   | 16.8M             | Preferred target if a TypeBox module is built; validates raw JSON Schema; no native `~standard`.                                                              |
| `@sinclair/typebox`                                                                           | MIT, 0.34.52                             | 157.7M            | Legacy line; Elysia still requires it below 1.0. Choose the line per consumer.                                                                                |
| `typebox-standard-schema`, `@sinclair/typebox-codegen`, `schema2typebox`, `@sinclair/typemap` | MIT                                      | 49 to 69k         | Avoid (coercion, broken code generation, deprecated).                                                                                                         |
| `@standard-community/standard-json`                                                           | MIT, 0.4.1                               | 3.3M              | Do not use on the Effect side: for vendor `effect` it ignores a supplied `~standard.jsonSchema` and regenerates from Effect's exporter.                       |
| `xsschema`, `effect-json-schema`, `@tmcp/adapter-effect`, `@trigger.dev/schema-to-json`       | MIT or Apache-2.0                        | various           | Avoid: beta or thin `JSONSchema.make` wrappers, some with a hard `effect` 3 dependency.                                                                       |

Adding any of these to an Eventiva package needs owner approval under AI-12, inside a `capability:interop` project only.

## 4. Lossy-conversion policy (owner decision, 2026-12-10)

What the reverse direction loses, by construct:

| Construct                              | Zod 4                                            | Valibot                                      | ArkType                 | TypeBox                | Detectable?                 |
| -------------------------------------- | ------------------------------------------------ | -------------------------------------------- | ----------------------- | ---------------------- | --------------------------- |
| Refinement predicate                   | `.refine` / `.check` closure                     | `v.check`, `v.custom`                        | predicate node          | `Refine`               | Yes: fail                   |
| Transform or codec                     | `.transform`, `z.codec`, `.overwrite` (`.trim`)  | `v.transform`, `rawTransform`                | morph                   | `Codec`                | Yes: fail                   |
| Brand                                  | no trace                                         | `v.brand` (visible)                          | type-only               | static only            | Zod 4, ArkType, TypeBox: no |
| Recursion                              | `z.lazy` with `.meta({ id })`                    | `v.lazy` (input-dependent getter detectable) | alias                   | `Cyclic`               | Yes                         |
| Defaults                               | `.default` maps; `.catch` and `.prefault` do not | `v.optional(x, default)`                     | missing keys only       | `Value.Default`        | Yes                         |
| Optional versus undefined              | `z.exactOptional` maps                           | `v.exactOptional` maps                       | maps                    | process-global setting | Yes                         |
| Objects accepting arrays or extra keys | strip by default                                 | `v.record` accepts arrays                    | objects accept arrays   | open unless set        | Yes                         |
| Error messages and paths               | Effect's own after conversion                    | static messages map                          | echoes raw input values | Ajv-style              | Partly                      |

### 4.1 Decision

INT-1 listed "converting a foreign schema in a way that drops or widens a constraint" as an open case. The owner answered it on 2026-12-10:

- **Live voice answer** (Jonathan, relayed to this session through T3 Code; an agent's relay, not text the owner wrote): "we should refuse it by default, and make sure that ... if a rule is specified, that it's followed correctly." He was offered a choice between refusing any conversion that cannot preserve a validation rule and exporting a weakened schema with a warning because Eventiva validates again downstream. He chose refusal.
- **Follow-up selection the same day**: in a picker contrasting "reject any lossy conversion" with "let exports omit named constraints only if Eventiva validates the result again", he selected "Design explicit export exceptions".
- **Reconciled reading** (this record's, for the owner to confirm): strict is the default and applies to every inbound conversion without exception. An explicit per-export exception is to be designed (section 4.2), not enabled. No exception implementation is approved.

Rules in force:

1. **Refuse by default, both directions.** A rule the target cannot preserve exactly raises `ConversionError` when the inventory is built. Nothing degrades silently.
2. **A specified rule is followed correctly.** A conversion that succeeds accepts exactly what the reference accepts on every sample, edge cases included, and yields the same decoded value. Using Effect's built-in annotation verbatim where it is wrong (section 10) fails this rule.
3. **No silent widening or narrowing**, in either direction.
4. **Inbound (`fromTarget`) is strict without exception.** Its result is the schema that decodes untrusted input before `ActionHost` authorizes it.
5. **Diagnostics name the unsupported rule without disclosing values.** Each refusal carries the converter, direction, loss code, a rule identifier from a fixed vocabulary and the `$`-rooted path. It never contains an input value or a schema-supplied literal such as a pattern source, enum member or default value.
6. **No blanket lossy mode, no embedding of Effect code inside foreign schemas, no opaque wrapping** (INT-1 section 4.4), no route through `JSONSchema.make`, and no trust in a built-in annotation without the compiler's checks: escape or refuse metacharacter patterns, refuse regex flags and clone `RegExp` objects, add safe-integer bounds, refuse decimal `multipleOf` where the target uses a floating-point remainder, refuse or match astral-character length semantics, and special-case the empty struct.

Reading, for confirmation: brands and annotations carry no validation rule (the runtime check is the base schema), so their loss is reported in the fidelity report, never silently, but does not by itself force refusal.

### 4.2 Export exception (designed, not enabled)

An exception exists only toward a foreign consumer (`toTarget`) and only when every condition below holds; otherwise the conversion is refused. Until the owner enables exceptions, a converter refuses any supplied exception with rule `exception.disabled`.

1. **Explicit and per export.** One exception record per exported schema and consumer. There is no global, per-integration or blanket lossy switch.
2. **Named, reviewed constraints only.** The record lists each omitted constraint by rule identifier and path, and cites its review. Any loss not listed is refused.
3. **Capability-bound.** The record names the consumer and the version range that cannot express the constraint. A different consumer or version is refused.
4. **Widening omissions only.** An exception may omit a constraint the consumer cannot express, so the export accepts more. Narrowing or reshaping is never excepted.
5. **The original schema is retained and enforced before any action.** The export is bound to the action's own `spec.input`. The integration passes the raw wire input to `ActionHost`, which decodes it with that original schema before authorization and before the handler runs. If that binding or route cannot be established when the integration is composed, conversion fails closed with rule `revalidation.missing`.
6. **Structured warning and report.** The fidelity report lists every omission (code, rule, path, impact `widens`, exception id, consumer, version range), and a structured warning without payload values is emitted when the export is built.
7. **Never claims equivalence.** `exact` is false whenever an exception applies, and no API, document, report or log describes the export as equivalent or exact.
8. **Never part of security or permission logic.** Authorization, approval, masking and permission code never read exception records, and an exception cannot relax any check that those depend on.

### 4.3 Acceptance cases for strict rejection

Each converter runs these through the conformance suite (section 7) in default mode. "Refuse" means a `ConversionError` that names the listed code and path and satisfies D1 to D3.

Toward the foreign library (`toTarget`), over `fixtures.ts`:

| ID  | Cases                                                                                                                                                                                                            | Acceptance                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | `refine-opaque-predicate`                                                                                                                                                                                        | Always refuse: `refinement.opaque` at `$`. No converter can know the predicate, and embedding is not approved.                                                                           |
| A2  | `transform-number-from-string`, `transform-date`, `transform-trim`, `transform-custom`, `transform-in-struct` (`$.startsAt`, `$.price`), `optional-to-option` (`$.note`), `bigint-from-string`                   | Refuse with `transformation`, unless the target has a built-in proven equal on every sample, decoded value included (for example Valibot `v.trim` for `Schema.Trim`).                    |
| A3  | `bigint-from-self`, `symbol`, `number-non-finite`                                                                                                                                                                | JSON-based targets refuse with `non-json`. In-process targets accept exactly (NaN and the infinities included) or refuse.                                                                |
| A4  | `default-decoding` (`$.visibility`), `optional-fields`                                                                                                                                                           | Preserve the decoded default and the optional-versus-undefined distinction exactly, or refuse with `default.decoding` or `optional.undefined`.                                           |
| A5  | `struct-excess-property`, `struct-empty`                                                                                                                                                                         | Reject the extra key exactly as `ActionHost` does; accept every non-nullish value for the empty struct. A closed empty object narrows, so refuse instead.                                |
| A6  | `int`, `refine-starts-with-metachar`, `refine-ends-with-metachar`, `refine-includes-metachar`, `refine-lowercased-non-ascii`, `refine-decimal-multiple-of`, `refine-length-astral`, `refine-pattern-global-flag` | Follow the rule exactly (safe-integer bounds, escaped literals, full lower-case semantics, decimal-aware divisor, UTF-16 lengths, no stateful regex) or refuse. Every sample must agree. |
| A7  | every other case                                                                                                                                                                                                 | Exact on every sample, or refuse with `target.unsupported`.                                                                                                                              |
| A8  | `brand-string`, `brand-refined`, `annotations`, `default-constructor`                                                                                                                                            | Acceptance must be exact; any brand, annotation or constructor-default loss is listed as `metadata` in the report, never dropped silently.                                               |

Toward Eventiva (`fromTarget`), over native fixtures written in each integration's own test project (restricted libraries never enter first-party code):

| ID  | Foreign construct                                                                                                                                                              | Acceptance                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| B1  | Predicate refinements: Zod `.refine`, `.superRefine`, custom `.check`; Valibot `v.check`, `v.custom`, `rawCheck`; ArkType predicates; TypeBox `Refine`                         | Refuse: `refinement.opaque`.                                                                                                               |
| B2  | Transforms and codecs: Zod `.transform`, `z.codec`, `.overwrite`, `.preprocess`, `.catch`, `.prefault`; Valibot `v.transform`, `rawTransform`; ArkType morphs; TypeBox `Codec` | Refuse: `transformation`.                                                                                                                  |
| B3  | Async validation, input-dependent `v.lazy` getters, unknown kinds, checks or formats, regex flags                                                                              | Refuse: `target.unsupported`.                                                                                                              |
| B4  | Number and integer semantics: Zod `z.number` (rejects NaN), Valibot `v.integer` and TypeBox `Integer` without safe bounds, decimal `multipleOf`                                | Map to an Effect schema that accepts exactly the same values, or refuse. Mapping `z.number` to `Schema.Number` widens and fails this case. |
| B5  | Objects and records that accept arrays (Valibot `v.record`, ArkType objects)                                                                                                   | Match exactly or refuse.                                                                                                                   |
| B6  | Objects that strip or keep extra keys (Zod `z.object`, Pydantic without `additionalProperties: false`)                                                                         | Strict reading: refuse, because `ActionHost` rejects keys the foreign schema accepts (narrowing). See section 11, decision 2.              |
| B7  | Every supported construct (for example `z.guid` to `Schema.UUID`, Valibot `safeInteger` to `Schema.Int`)                                                                       | Agrees with the real foreign library on every sample, tested in the integration's test project.                                            |
| B8  | Any exception supplied to `fromTarget`                                                                                                                                         | Refuse: `exception.disabled` now, and always refused inbound.                                                                              |

Diagnostics, for every refusal in both tables:

| ID  | Acceptance                                                                                                                                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | `ConversionError.losses` is non-empty; each entry has converter, direction, code, rule and `$`-rooted path.                                                                               |
| D2  | No sample value and no schema-supplied literal appears anywhere in the error. The fixtures' samples, plus canary strings placed in patterns, enum members and defaults, are searched for. |
| D3  | Loss order is deterministic and independent of property order.                                                                                                                            |

Export-exception design, checked once exceptions are enabled (until then only E0 applies):

| ID  | Acceptance                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------- |
| E0  | Any supplied exception is refused with `exception.disabled`.                                                                    |
| E1  | An exception for a constraint it does not name, or without a review reference, is refused.                                      |
| E2  | A consumer or version outside the record's range is refused.                                                                    |
| E3  | An exception that would narrow or reshape is refused.                                                                           |
| E4  | Without a proven binding to the action's `spec.input` and the `ActionHost` route, conversion fails with `revalidation.missing`. |
| E5  | With an exception, `exact` is false, every omission is reported, and one structured warning without payload values is emitted.  |
| E6  | Authorization, approval, masking and permission code has no dependency on exception data (a static boundary check).             |

## 5. Build order

1. **Contract and fail-closed, dialect-aware JSON Schema export** (foundation item): draft-2020-12 and draft-07, with `definitions` for draft-07 and `$defs` for 2020-12, built on the `json-schema.ts` rules rather than `JSONSchema.make`. Adding recursion support is a policy change, because the compiler rejects recursion today.
2. **Standard Schema and Standard JSON Schema bridge** (foundation item): `validate` is Effect decoding with `onExcessProperty: 'error'`, `jsonSchema.input` and `output` come from rank 1, and unknown targets fail. Give it its own vendor string (for example `eventiva`), because some consumers ignore a supplied `jsonSchema` when the vendor is `effect`. Keep it after an Effect 4 upgrade as a thin wrapper: Effect 4's native version is silently lossy and advertises open objects.
3. **Fail-closed JSON Schema importer** (JSON Schema to Effect Schema): the inbound path for AG-UI client tools, remote MCP servers, Pydantic-shaped schemas (which omit `additionalProperties: false`, as do Zod 4 and ArkType object exports) and every library that exports Standard JSON Schema. Calling a foreign object's export happens only inside an interop integration (INT-1 consequence 2); the importer sees plain JSON. It needs an explicit excess-property decision.
4. **Zod 4 converter** (EVE-353): only when the owner picks a Zod-only consumer. MCP SDK v1 `McpServer.registerTool` throws for any non-Zod schema, even with a Standard JSON Schema bridge (verified). Zod 4 only; pin zod >= 4.3.0.
5. **TypeBox**: ergonomics for Fastify (`typebox` 1.x) or Elysia (`@sinclair/typebox` 0.34) only; defer.
6. **Valibot and ArkType**: do not build now. No consumer needs an outbound instance, and inbound schemas arrive through rank 3. ArkType 3 is at release-candidate stage, so any walker over its internals would need a port.

Not worth a module: OpenAPI 3.0 objects (Gemini accepts `parametersJsonSchema`), zod-mini (same Zod 4 core), Joi (exports Standard JSON Schema, draft-2020-12 only), yup, superstruct, io-ts and typia.

## 6. Converter contract for EVE-362 (proposal)

Owned by Eventiva and independent of the Effect major. Only one adapter per Effect major reads `SchemaAST`; a converter imports the contract and its own target library.

```ts
import { Data, type Effect, type Schema } from 'effect';

export type LossCode =
    | 'refinement.opaque'
    | 'transformation'
    | 'brand'
    | 'default.decoding'
    | 'default.constructor'
    | 'recursion'
    | 'non-json'
    | 'excess-properties'
    | 'optional.undefined'
    | 'annotation'
    | 'target.unsupported';

export interface Loss {
    readonly code: LossCode;
    readonly path: string;
    readonly rule: string;
    readonly impact: 'widens' | 'narrows' | 'reshapes' | 'metadata';
    readonly reason: string;
}

export interface FidelityReport {
    readonly converter: string;
    readonly direction: 'toTarget' | 'fromTarget';
    readonly exact: boolean;
    readonly losses: ReadonlyArray<Loss>;
}

export class ConversionError extends Data.TaggedError('ConversionError')<{
    readonly converter: string;
    readonly direction: 'toTarget' | 'fromTarget';
    readonly losses: ReadonlyArray<Loss>;
}> {}

export interface ExportException {
    readonly id: string;
    readonly consumer: { readonly id: string; readonly versions: string };
    readonly omits: ReadonlyArray<{ readonly rule: string; readonly path: string }>;
    readonly review: string;
}

export interface ConvertOptions {
    readonly dialect?: 'draft-2020-12' | 'draft-07';
    readonly exception?: ExportException;
}

export interface Converted<T> {
    readonly value: T;
    readonly report: FidelityReport;
}

export interface Converter<Target> {
    readonly id: string;
    readonly toTarget: <A, I>(
        schema: Schema.Schema<A, I>,
        options?: ConvertOptions
    ) => Effect.Effect<Converted<Target>, ConversionError>;
    readonly fromTarget: (
        target: Target,
        options?: ConvertOptions
    ) => Effect.Effect<Converted<Schema.Schema<unknown, unknown>>, ConversionError>;
}
```

Rules:

- `path` is rooted at `$` (`$.venue.city`, `$.tags[]`); `rule` is an identifier from the converter's fixed vocabulary (for example `filter`, `transformation`, `pattern-flags`, `decimal-multiple-of`, `zod.refine`, `exception.disabled`, `revalidation.missing`); `reason` is fixed text, as in `UnsupportedSchema`. None of them contains an input value or a schema-supplied literal (section 4.1, rule 5).
- Default behaviour is strict (section 4.1): there is no option that accepts a loss. `exact` is true only when `losses` is empty. A success may carry only `metadata` losses (brands, annotations, constructor defaults); every other loss refuses, and `ConversionError.losses` is never empty.
- `exception` is the designed export exception (section 4.2). It is not enabled: until the owner enables it, `toTarget` refuses any supplied exception with rule `exception.disabled`, and `fromTarget` always refuses one.
- Impact: `widens` accepts input the reference rejects, `narrows` rejects input it accepts, `reshapes` changes the decoded value, and `metadata` loses only annotations, brands or messages.
- The interchange between the Effect adapter and a converter is an Eventiva-owned JSON Schema profile plus its loss list, and a Standard Schema v1 handle, never Effect's native JSON Schema.
- The Effect adapter checks `Schema.isSchema` against its own `effect` copy before converting, and never dispatches on `~standard.vendor === 'effect'`, which both Effect majors report.
- Conversion runs when the action inventory is built, never per request.
- INT-1 section 4.7 bars restricted-library types from an interop integration's public exports, so `Target` for `schema-zod` cannot be a Zod type unless the owner allows it (section 11).

## 7. Conformance suite layout for EVE-362 (proposal)

Following INT-1 section 1 (`packages/integrations/<name>`, tags `type:integration` and `capability:interop`, tests in `tests/integrations/<name>`):

```
packages/integrations/schema-core/src/
  contract.ts             LossCode, Loss, FidelityReport, ConversionError, ConvertOptions, Converter
  conformance/cases.ts    the corpus, rewritten from this spike's fixtures.ts
  conformance/run.ts      runConformance(converter, cases, expected) returning per-case verdicts
tests/integrations/schema-core/src/
  contract.spec.ts
  expected/<converter>.json   golden status per case: exact or its loss codes
tests/integrations/schema-<library>/src/<library>.spec.ts   one per later converter
```

INT-1 section 7 and its consequence 12 keep spike output out of first-party code, so the corpus is written fresh in the integration from this record, not copied into a first-party project. For each converter and fixture, `runConformance` checks:

1. `toTarget` succeeds or fails with `ConversionError`; a failure names only the case's declared loss codes, plus `target.unsupported`. The strict-rejection cases A1 to A8, B1 to B8, D1 to D3 and E0 (section 4.3) are part of the suite.
2. A success agrees with the reference on every applicable sample and may report only `metadata` losses. There is no accepted-loss mode.
3. `fromTarget(toTarget(schema))` agrees with the original on every sample and yields the same JSON Schema profile, apart from reported `metadata` losses.
4. **No silent loss:** a disagreement without a matching reported loss fails the suite. This is the rule that catches every lossy-silent row in section 2.
5. No sample value appears in any `reason`; the samples act as canaries.
6. Output is deterministic and independent of property order.
7. The golden file records each case's status, so a library upgrade that changes fidelity shows as a reviewed diff.

The nine cases added by verification (`struct-empty`, `refine-starts-with-metachar`, `refine-ends-with-metachar`, `refine-includes-metachar`, `refine-lowercased-non-ascii`, `refine-decimal-multiple-of`, `refine-length-astral`, `refine-pattern-global-flag`, `number-non-finite`), plus the unsafe-integer samples added to `int`, each record something the spike's own walkers or Effect's annotations got silently wrong.

## 8. Security

- **Authority stays with Effect at the `ActionHost` boundary.** `implement(...).prepare` decodes wire input with `spec.input` and `onExcessProperty: 'error'`, authorizes on the decoded value, and only then runs the handler. No converter sits between wire input and `prepare`, and `ActionHost` authorization does not change.
- **Outbound schemas are advisory.** A schema converted for a foreign tool describes the encoded wire contract. Integrations pass the raw wire input to Eventiva, never the foreign library's parsed or transformed output (INT-1 section 4.4: a converted schema is never the security boundary).
- **Inbound schemas are converted to Effect Schema before they validate anything** (INT-1 section 2.4), and inbound conversion is strict without exception (section 4.1). How a Zod-defined community tool joins the inventory, and which schema decodes its input, remain INT-1 open cases for the owner.
- **Admission stays code-free.** Converters read schema definitions, never input values, at registration. The result is a structural Effect Schema, so the inventory still compiles provider schemas without executing predicates (ADR-0003).
- **Foreign schema documents are untrusted data.** Importers define properties with `Object.defineProperty` (no `__proto__` pollution), bound `$ref` depth and reject non-local or cyclic references they cannot represent, refuse regex flags and invalid patterns, cap enum and document size, and never echo schema-supplied strings. ArkType error messages echo raw input values (`(was "...")`), which an integration must not forward.

## 9. What an Effect 4 upgrade would mean

Not proposed; Eventiva stays on 3.22.5. Findings from 4.1.7 in scratch, with the verifier's corrections:

- All 38 original fixtures port, but the Schema API changes throughout (`Schema.Literals([...])`, `Union([...])`, `Record(key, value)`, `.annotate`, `Schema.Date` now means a `Date` instance, `optionalWith` removed, filters become `check(makeFilter(...))`). Every first-party schema and every v3-era `@effect/*` package must move together.
- Every `SchemaAST` walker must be rewritten, including `json-schema.ts`. `Refinement` and `Transformation` nodes are gone: checks live on the base node with stable `representation` ids, and transformations are `encoding` chains on the decoded node. A naive port reads `NumberFromString` as a plain `Number` and advertises the wrong wire type.
- Effect 4 ships `toStandardSchemaV1`, `toStandardJSONSchemaV1`, `toJsonSchemaDocument` and a JSON Schema importer (`SchemaRepresentation.fromJsonSchemaDocument`). Rank 3 could become a thin adapter, but rank 2 stays: the native Standard JSON Schema drops opaque checks silently and advertises open objects.
- Effect 4's JSON Schema describes `Schema.toCodecJson`, not the schema's own decoder, and adds new silent drops (`isPattern` without the `u` flag, any check on plain `Schema.Number`). Decoding through `toCodecJson` does not close the gap, so the fail-closed adapter stays mandatory.
- Brands are absent from the v4 AST but recoverable by walking schema objects, so brand loss can still be reported. The contract does not promise brand preservation.
- v3 and v4 load side by side but do not recognise each other's schemas, and v4's `toJsonSchemaDocument` on a v3 schema silently returns `{}`. Only Standard Schema validators and JSON Schema documents may cross, which is why the contract is version-neutral.
- Ecosystem pressure: the React Hook Form effect resolver (since 6.0.0), `@orpc/effect` 2.0 and drizzle-orm 1.0's Effect output already require Effect 4.

## 10. Pre-existing defects found (not fixed here)

Reproduced on 2026-12-10 against Effect 3.22.5 and an unmodified copy of `packages/contracts/src/json-schema.ts`, run in scratch:

1. **Empty struct.** `Schema.Struct({})` decoded with `onExcessProperty: 'error'` accepts `"x"`, `1`, `true`, `[]` and `{ a: 1 }`, and rejects only `null` and `undefined`. `json-schema.ts` advertises `{ type: 'object', properties: {}, required: [], additionalProperties: false }`; `JSONSchema.make` advertises `anyOf: [object, array]`. Real actions use this input (`packages/contracts/src/identity.ts`, `apps/server/src/status.ts`), so `ActionHost`'s runtime contract is wider than the one Eventiva advertises.
2. **Wrong built-in annotations.** `Schema.startsWith('a.b')` is advertised as `^a.b` (accepts `axbc`), `endsWith('.x')` as `^.*.x$` (accepts `abx`), `includes('+')` as `.*+.*` (an invalid regular expression), and `Lowercased` as the ASCII-only `^[^A-Z]*$` (accepts an upper-case E-acute). `json-schema.ts` trusts these annotations and passes them to AI providers. Advertised schemas are advisory, so this is a correctness defect, not an authorization bypass.

Both should be filed on Plane by the owner or with the owner's go-ahead; this spike made no tracker writes for them.

## 11. Decisions needed from the owner

1. **Lossy-conversion policy: decided 2026-12-10** (section 4.1). Strict by default and for every inbound conversion; export exceptions designed (section 4.2), not enabled. Still open within it:
    - **Enabling export exceptions**: who reviews an exception, where the approved list is kept, and which consumer and version comes first. Nothing is enabled until the owner decides this.
    - **Confirm the reconciled reading**: brands, annotations and constructor defaults count as metadata (reported, not refused), as section 4.1 states.
2. **Inbound objects that strip or keep extra keys** (acceptance case B6). Under the strict reading, most Zod `z.object` tools and Pydantic-shaped schemas would be refused, because `ActionHost` rejects keys the foreign schema accepts. That blocks the Zod item's acceptance test unless the community tool uses `z.strictObject`. Options: (a) refuse, the strict reading; (b) convert to `ActionHost`'s reject-extra-keys contract and report it as a named narrowing. Recommendation: (b), because the difference only rejects input before any foreign code sees it. It needs the owner's word because rule 3 forbids silent narrowing, and (b) is the one place where a reported narrowing would be allowed.
3. **Foreign types in a converter's API** (INT-1 section 4.7). May `schema-zod` and its siblings return and accept the foreign library's schema object, for use only by other `capability:interop` integrations that list them? Recommendation: yes, for `schema-*` converters only, with plain JSON and canonical types everywhere else. Otherwise a Zod converter can emit only JSON Schema, which MCP SDK v1 rejects.
4. **Where the JSON Schema export and importer live.** EVE-362 puts the JSON Schema and Standard Schema bridges in `schema-core`, but INT-1 section 2.2 forbids first-party code from depending on an interop integration. First-party code needs both: a first-party MCP server (INT-1 section 6), provider tool schemas, and foreign JSON Schema converted before it validates (section 2.4). Recommendation: generalise `packages/contracts/src/json-schema.ts` in place (an open format with no new dependency) for the dialect-aware export and build the importer beside it; `schema-core` keeps only the converter contract and the conformance driver. Whether the compiler should accept recursion belongs in the same decision.
5. **How this record lands.** Following the EVE-358 precedent (its record lives on Plane; PR #1207 closed unmerged), attach this directory to EVE-361 and fill the Outcome field, with no pull request.

## Evidence and limits

- Scratch experiments live outside the repository under `~/.cache/eve361-scratch/eve361/` (`base`, `zod`, `valibot`, `arktype`, `typebox`, `effect4`, `bridges`, `survey` and a `verify2-*` directory per verifier). They moved there from `/tmp` on 2026-12-01 when the shared tmpfs filled up.
- Each research report was re-run by an independent adversarial verifier on 2026-12-01. Zod: every tally reproduced, and "0 silent" was overstated (empty struct, non-finite numbers). Valibot: 3 claims confirmed, 5 partly, 1 refuted (annotated predicate "exact"). ArkType: every figure reproduced, and the converter is brittle on arktype 3. TypeBox: tallies reproduced, `Int` and string-length labels refuted. Survey: 7 of 10 claims hold; "delete the bridge at Effect 4" refuted. Effect 4: mostly sound, 3 claims overstated (brands, `toCodecJson`, standard-json). This record uses the corrected readings.
- The completeness critic did not finish (session interruption on 2026-12-01). Its role was done by hand for this record: the contradictions above were reconciled, and the verifiers' gaps became the nine edge-case fixtures.
- The tallies cover the original 38 cases; the nine edge cases were added afterwards and have not been run through every converter.
- The throwaway converters cover only the node kinds in the corpus. Class schemas, template literals, numeric enums, `Map`/`Set`, async refinements, `z.catch`/`prefault`/`preprocess`, `z.custom`/`instanceof` and zod-mini were not exercised.
- Consumer facts come from published tarballs; only MCP SDK v2, MCP SDK v1 registration, AI SDK 7, tRPC 11 and Pydantic were executed. Registry versions move quickly: as of 2026-12-01, `ai` latest was 7.0.187 and arktype 3 was at 3.0.0-rc.12.
- Converter typechecks used TypeScript 5.9.3, not the repository's 6.0.3. `fixtures.ts` was typechecked against the repository's `tsconfig.base.json` and linted with its ESLint config on 2026-12-10.
