# ADR-0010: Oracle-First Changes and the Adapted Power of Ten Rules

- Status: Accepted
- Date: 2026-12-11
- Owners: Verification & Tooling

## Context

On 2026-12-10 Jonathan Stevens (GitHub TGTGamer) set the standard order for a change: code, then oracle, then CI, then human review. He also asked for Holzmann's "The Power of Ten: Rules for Developing Safety Critical Code" to apply to the whole repository as rules that are enforced and tested, and fully enforced in CI.

The Power of Ten was written for safety-critical C. Eventiva is TypeScript on Effect v3, so each rule is adapted below. **This is an adaptation for this repository. It is not a NASA or JPL compliance claim.**

The first oracle (EVE-378) owns `InvoiceRevision` decoding. Before any oracle ran, read-only probes found two defects in it:

- The 1,000-line limit was checked only after every submitted line was decoded.
- A wrong total and an excess commission failed with the same anonymous error.

Both are now fixed and judged by laws.

## Decision

1. **Order of a change.** Code, then oracle, then CI, then human review.
    - **When code gets an oracle:** when its correctness is a law over many inputs, such as parsers, codecs, money arithmetic and decision functions.
    - **Where the oracle lives:** an `@tanstack/oracles` property in `tests/<suite>/src/*.oracle.spec.ts`. The suite's ordinary `test` target picks it up, so CI runs it on every affected change.
    - **What an oracle carries:**
        - inline `owns` entries naming the production function it owns
        - laws, each with an authority and its limits
        - a model that shares no code with production
        - fixed seeds and constructed edge histories
        - at least one calibration per law
    - **How drivers load production.** Static imports expose dependencies to Nx and fail the baseline if a module cannot load. Invoice drivers use a fixed-specifier `import()` to record initialization failures as throws that the law rejects.
    - **The gate:** `oracle-gaps` exits 0 whenever its run completes, whatever it found. Each suite with an oracle file therefore has an `oracle-gaps` Nx target that runs `tools/verification/oracle-gate.mjs`, which reads the run's `results.json`. The gate fails on any mutant a law did not kill, unowned mutants included, and on a partial, provisional or refused run. CI runs the target in the test job of the suite's group, and `tools/verification/oracle-gate.test.mjs` fails when an oracle file's suite has no such target.
    - **Before review:** the gate passes, and the pull request evidence carries its summary.
2. **The rules.** Each rule is enforced by the check named in the table. A rule is enabled only when its count is zero, and each enabled check has a fixture that it rejects and one that it accepts (owner decision 2026-12-10: fix every site, then enable). Baselines, suppressions and exemptions are not allowed.

    | Rule                            | Adapted meaning                                                                                                                                                                               | Enforced by                                                                                                                       | State                                                                                                            |
    | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
    | R1 Simple control flow          | No labels, no `with`, no recursion; failures travel as values, never as a `throw` inside an Effect callback                                                                                   | `no-labels`, `no-with`, `eventiva/no-throw-in-effect-callback`, `eventiva/no-recursion` (self, mutual, method and value re-entry) | Enabled (EVE-380, EVE-382)                                                                                       |
    | R2 Bounded loops                | No `while (true)`, `for (;;)` or `do-while`; oracle runs and seeds are fixed                                                                                                                  | `no-constant-condition` (loops included), `no-restricted-syntax` for `do-while` and `for (;;)`                                    | Enabled (EVE-381)                                                                                                |
    | R3 Bounded input and allocation | Every contract array, record and string has a maximum; counts are checked before elements are decoded                                                                                         | Local lint rule; oracle laws                                                                                                      | Invoice lines and JSON bounded. Remaining schemas tracked in EVE-385.                                            |
    | R4 Short functions              | Body of at most 60 lines in source, tools and fixtures, and at most 150 in test bodies; complexity at most 10, nesting depth at most 4, at most 4 parameters, callbacks nested at most 4 deep | `max-lines-per-function`, `complexity`, `max-depth`, `max-params`, `max-nested-callbacks`                                         | Enabled (EVE-386)                                                                                                |
    | R5 Assertions                   | Every law has a positive history, a constructed edge history and a calibration the check must reject; refusals name their check in fixed text                                                 | Calibrations and the oracle gate                                                                                                  | Enabled for `invoice.ts`, `machine.ts`, `marketplace-policy.ts` and `canonical-input.ts`. Wider coverage pending |
    | R6 Smallest scope               | No module-level `let`, no shadowing                                                                                                                                                           | `no-restricted-syntax` for module-level `let`, `@typescript-eslint/no-shadow`                                                     | Enabled (EVE-381, EVE-383)                                                                                       |
    | R7 Check every result           | Every returned `Effect` or `Either` is used; inputs are validated by Schema at each boundary                                                                                                  | Type-aware lint for tests and tools; Effect diagnostics as errors                                                                 | Promise checks enabled for tests and tools. Wider diagnostics pending (EVE-384).                                 |
    | R8 No hidden code generation    | No `eval`, `new Function`, implied eval or computed `import()`; `erasableSyntaxOnly`                                                                                                          | `no-eval`, `no-new-func`, `no-implied-eval` (typed on production source), `no-restricted-syntax` for computed `import()`          | Enabled (EVE-380, EVE-381)                                                                                       |
    | R9 Direct calls                 | No dispatch through runtime keys; parameters are not reassigned                                                                                                                               | `no-restricted-syntax` for runtime-key calls, `no-param-reassign`                                                                 | Enabled (EVE-381)                                                                                                |
    | R10 Zero warnings               | Unused disable directives and unused inline configuration fail lint; lint fails on any warning                                                                                                | `linterOptions`, `escalateWarnings`, `max-warnings: 0` on every lint target                                                       | Lint enabled. Node deprecation gate waits for the Cluster fix (EVE-384).                                         |

3. **Where the rules live.** `eslint.config.mjs` only assembles the configuration. The rules and their settings live in `tools/lint/eventiva/`:
    - `plugin.mjs` registers the local `eventiva/*` rules, one file each under `rules/`, with shared AST helpers in `ast.mjs`.
    - `power-of-ten.mjs` holds the adapted Power of Ten blocks and `escalateWarnings`, which wraps the whole exported configuration so that no rule can stay at warning severity.
    - `restrictions.mjs` holds `baseSyntaxRestrictions`. Every `no-restricted-syntax` declaration spreads it, because a later declaration replaces the earlier list. The telemetry test block had dropped the empty-catch ban this way.
    - `module-boundaries.mjs` and `jsdoc-contracts.mjs` hold the Nx dependency constraints and the JSDoc contract settings.
    - The Power of Ten block covers every linted TypeScript and JavaScript extension, including `.cjs` and `.cts`. It declares the `setTimeout` and `setInterval` globals, because core `no-implied-eval` only reports a call to a resolved global. On production source, the type-checked preset replaces core `no-implied-eval` with `@typescript-eslint/no-implied-eval`, which also follows string-typed values.
4. **House-synced files.** Files synced from Resnovas/.github are not edited here. The proven rules, the oracle step in the managed funnel line and oracle evidence fields in the pull request template are proposed upstream (EVE-387).

## Consequences

- A change to oracle-owned code is checked over generated and constructed inputs in CI, not only over hand-picked examples.
- The gap check shows whether each mutant of the owned code is rejected by a law.
- `eventiva/no-throw-in-effect-callback` decides by the nearest enclosing function. A stub or helper defined inside an Effect callback keeps its own error contract.
- The rule does not follow an aliased namespace import such as `import { Effect as E }`.
- R10 covers compiler, lint and Node warnings. Application logs and third-party server logs remain visible and do not fail CI. CI and the repository house check set `NODE_OPTIONS=--throw-deprecation`. Nx includes the flag in its cache key. The [two-runner check](https://github.com/Resnovas/Eventiva/actions/runs/49074990478/job/150956903438) ran without a deprecation after the shared PostgreSQL connection began serializing lock queries. The [strict two-runner check](https://github.com/Resnovas/Eventiva/actions/runs/49075894833/job/150959870793) then passed uncached with deprecations fatal. Removing the temporary override left `@effect/sql-pg` on the same locked `pg` 8.23.1.
- R7 rejects floating promises, misused promises and awaiting non-promises in tests and tools. Await test registrations explicitly. Broader typed JavaScript checks and Effect diagnostics still need independent fixtures and clean runs.

## References

- `eslint.config.mjs` and `tools/lint/eventiva/` (`plugin.mjs`, `power-of-ten.mjs`, `restrictions.mjs`, `rules/`)
- `tests/boundaries/src/boundaries.spec.ts` (rejection and acceptance fixtures)
- `tests/contracts/src/invoice-revision.oracle.spec.ts`
- `tests/contracts/vitest.oracle.config.mts`
- `packages/contracts/src/invoice.ts` (`InvoiceRevision`, `InvoiceLineCount`, `InvoiceTotal`, `InvoiceCommission`)
- Holzmann, G. J., "The Power of Ten: Rules for Developing Safety Critical Code", IEEE Computer, June 2006
