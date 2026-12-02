# Modular kernel contracts

The isolated EVE-257 kernel coordinates admission, exact module/capability pins,
named providers, lifecycle, scoped disposal and process-local workflow leases.
Business execution remains on the authorized ActionHost. EVE-263 tightens the
public contracts without adding a second action path or a global service locator.

## Construct and consume a provider

Use `kernelProvider(schema, value)` inside the provider's scoped Layer. Pass a
decoded value matching the Schema's Type, not its Encoded representation. The
factory returns `Effect<KernelProvider, KernelError>` and validates the producer
Schema before returning the handle. Put handles in `KernelModule.providers`, a
`ReadonlyMap<string, KernelProvider>`, under declared local instance names.
Create these runtime handles in trusted composition; integration implementations
still depend only on neutral contracts, never on runtime.

Resolve a declared requirement through `KernelEnvironment.resolve(name, schema)`.
The consumer Schema validates the retained value and determines the exact result.
No service is converted to JSON, encoded, asserted into another type or exposed
through an erased map. A callable service retains its methods' input, output,
error and environment types; callers still supply those environment services.
Schema validation of a class checks its identity, not arbitrary executable code's
correctness. Only policy-admitted trusted code runs in process.

For transforming Schemas, both provider construction and consumer resolution
validate the decoded Type. For example, `Schema.NumberFromString` accepts the
decoded number `37` here, not the string `"37"`. Decode untrusted wire data at its
transport boundary first. This API does not introduce a generic untrusted ingress
adapter or an exception to EVE-263.

Follow the complete [composition example](../ai-docs/src/21_kernel/01_kernel.ts):

1. Supply an authenticated `CallerIdentity` and a real `KernelAuthority` Layer.
2. Call `runKernelExample(caller, authority, 'local')` inside an Effect program.
3. Repeat with `'regional'`. Only the explicit binding changes; feature code and
   its callable service Schema stay unchanged.
4. Provide each acquired provider's finalizers in its Layer. The example's Scope
   closes all registrations when it returns; a serving application keeps its
   outer Scope open.

The reserved package subpaths are `@eventiva/contracts/module-manifest`,
`@eventiva/contracts/module-policy`, `@eventiva/runtime/kernel-runtime` and
`@eventiva/runtime/module-catalogue`.
Shared export maps are intentionally held for coordinator integration. Isolated
test aliases are not evidence that these subpaths are published or buildable.

## Exact inputs and names

`ModuleDefinition.manifest` is `KernelManifest`; `Kernel.compose` takes
`PlatformComposition`. Both still decode with strict excess-property rejection
before using their inputs. The private decoder accepts the Schema's exact
Encoded type, not an erased input. A typed input does not bypass runtime format,
version, nested-field or topology validation.

| Input                                | Rule / default                                                             |
| ------------------------------------ | -------------------------------------------------------------------------- |
| Module/capability identity           | ModuleId grammar; required, no default                                     |
| Module/capability version            | Exact numeric `x.y.z`; required, no ranges/default                         |
| Provider instance / requirement name | Nonempty local string, case-sensitive; required, no default                |
| Provider binding                     | Explicit consumer/requirement/provider/instance; no automatic selection    |
| `ModuleDefinition.validate`          | Required non-mutating `Effect<void, KernelError>` preflight                |
| `compatibleWith`                     | Optional exact predecessor; absent means restart-required for update       |
| Migration declaration                | Exactly `id`, `kind: additive or staged`, `online`; kernel executes no SQL |

The same local instance name in different modules is valid. Duplicate names
within a module, duplicate requirement bindings and incompatible capability pins
fail admission. Name uniqueness and explicit binding are separate from service
Schema validation.

## Manifest ownership

Treat manifests as admitted wire metadata, not mutable registry handles.
`register` strictly decodes the definition and returns a detached manifest.
Changing that return value, including nested dependency and capability records,
cannot change the registered identity/version, dependency planning, provider
selection, trust/isolation checks or scope cleanup. For example, clearing a
returned consumer's `dependencies` does not repair its missing dependency:
`validate('consumer')` still fails with `dependency-missing`. Supply the actual
dependency rather than rewriting the returned observation.

Each `KernelAuthority.admit` and `authorize` call receives a fresh detached
manifest view. An adapter can inspect or retain its view but cannot rewrite the
registry's admitted metadata or a staged `update` candidate. Caller-owned update
metadata is also decoded before admission; edits while candidate preflight waits
do not change the eventual replacement. Authorization and admission still run
at their existing lifecycle boundaries; no permission decision is cached.

Closing a registration scope removes its original registry key, including after
a compatible replacement, and retains dependent-first resource cleanup. Only
manifest wire metadata is detached: executable Layers, callable provider values
and their Schemas are not cloned or serialized. Public signatures are unchanged.
This in-process ownership guarantee is not distributed fencing, durable registry
recovery or production isolation of arbitrary executable code.

## Cycle diagnostics and lifecycle guarantees

`KernelError` remains a Data.TaggedError with the existing closed reason union.
It adds `readonly cycle?: ReadonlyArray<ModuleId>`, and `readonly capability?:
ModuleId` for a `provider-unavailable` failure that names an unprovided
capability (see the catalogue section). Kernel-produced cycle failures
include the closed dependency path, with the repeated module at both ends, and
keep `module` equal to that module's identity. Other errors omit `cycle` entirely.
The path contains only validated module identifiers, not inputs, service values,
Config, credentials or raw causes. For example:

```text
module: alpha
reason: cycle
cycle: [alpha, beta, gamma, alpha]
```

Both manifest and selected-provider edges participate. Direct/indirect cycles
reject composition before service acquisition; rejection leaves an empty registry.
Shared dependencies and diamonds are valid. Existing lifecycle states, ready
generation invalidation, authorization, conservative busy refusal, candidate
failure recovery, migration preflight and lease-aware shutdown are unchanged.

## Composition preflight

`Kernel.compose` admits the whole requested graph before publishing registrations
or acquiring module Layers. It strictly decodes manifests and exact pins, checks
lifecycle authorization and trust, validates dependencies and provider bindings,
then runs each module's non-mutating `validate` once in dependency order. Staged
or offline migrations also reject before publication. Only after every preflight
succeeds does it publish registered entries, commit their validated transitions,
and install/activate in dependency order without rerunning Config preflight.
Install, activate and ready still recheck their operation's authorization.

Keep `ModuleDefinition.validate` limited to Config, secret-safe admission and
resource compatibility checks. Do not acquire services or mutate storage there.
For example, if valid module A is a dependency of module B and B is missing a
required Config value, neither module's Layer, install hook or activate hook runs.
The registry stays empty, including snapshots requested while validation is in
progress. Empty snapshots do not wait for the lifecycle lock; nonempty snapshots
retain lifecycle serialization.

A preflight failure or defect leaves no registrations or bindings to roll back;
defects become secret-safe `invalid-config` errors. Interruption remains
interruption and runs the validator's finalizers. Retry `compose` after fixing
the configuration or interruption. Successful validation is not repeated during
that composition's startup. This is not a transaction for module install side
effects: failures after publication retain the existing scoped rollback behavior.
Standalone `register` still publishes a registered entry without running Config;
call `validate` explicitly before `install`. Update and recovery validation are
unchanged.

## First-party catalogue expansion

`Kernel.compose` still needs every module named; it never fetches a missing
dependency (decision EVE-356). To list only a leaf module and its providers,
run `expandComposition(catalogue, composition, definitions)` from
`@eventiva/runtime/module-catalogue` first. It returns a fully explicit
`PlatformComposition` with its definitions, which you pass unchanged to
`Kernel.compose`. The kernel and its planner are unchanged and validate the
expanded graph as they validate any other.

The catalogue (`FirstPartyCatalogue`) is the host's list of `ModuleDefinition`s
for modules Eventiva builds and maintains; each manifest fixes the exact
version. Expansion follows manifest dependency pins only. It adds a missing
pinned module when it is a catalogue entry, after `KernelAuthority.admit`
attests a detached copy of its manifest. Caller modules without a caller
definition use the catalogue's definition.

### Providers are always listed explicitly

Expansion never adds a module to satisfy a requirement and never creates a
binding. List every provider of a capability, including the database, in the
composition and bind it yourself. That is how one platform runs on PostgreSQL and another on SQLite:
a provider cannot be guessed or defaulted. This applies to any capability that
can have more than one implementation. For example, `ecommerce` pins `web`,
`web` pins `core`, and `ecommerce` requires the `records` capability:

```ts
const composition = {
    modules: [
        { id: 'ecommerce', version: '1.0.0' },
        { id: 'postgres', version: '1.0.0' },
    ],
    bindings: [{ consumer: 'ecommerce', requirement: 'records', provider: 'postgres', instance: 'primary' }],
};
```

Expansion adds `web` (for `ecommerce`) and `core`; the kernel installs and
activates `core`, `web`, `postgres`, then `ecommerce`. Swap `postgres` for
`sqlite` in both places to change the database. A pin names one exact module,
so a pinned module is added like any other dependency, even when it declares
capabilities; a module that works with several implementations declares a
requirement instead. A module added through someone else's pin never serves a
binding: the bound provider must be in your own module list.

Every requirement of every selected module, including added ones, must be bound
to a module in your list that declares the required capability. Otherwise
expansion fails before composing with `provider-unavailable`, whether the
binding is missing, names an unlisted module or names a module that does not
provide the capability. The error's `module` is the consumer, `capability`
names the capability, and its `message` says: `Module ecommerce requires
capability records, but it is not bound to a provider in the module list. List
a provider module for records and bind it explicitly.` Nothing is added or
defaulted, even when the catalogue holds only one provider.

| Rule                                                   | Result                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------- |
| Catalogue entry not `trust: 'first-party'`             | `assurance-unmet`; vetted and untrusted modules are never added |
| Pinned module not in the catalogue                     | Left out, so the kernel still fails `dependency-missing`        |
| Requirement not bound to a listed provider             | `provider-unavailable` with `capability`; no provider is added  |
| Caller pins a catalogue module at another version      | `incompatible` for that module; no silent override              |
| A module pins a catalogue module at a version not held | `dependency-version` for the dependent module                   |
| Host policy refuses to attest an entry                 | The refusal, before anything is composed                        |

Every failure is a `KernelError` with an existing reason. Expansion decodes the
catalogue, composition and definitions strictly on every call and mutates none
of them. Provider instance and capability-version checks stay with the kernel.

`added` reports each module expansion supplied and the module whose pin needed
it (`requiredBy`). Show it to operators so they can see why a module is
running. Record `expansion.composition`, not the short list, in the run's
`RunSnapshot`; `expandedRunSnapshot(expansion, record)` builds and strictly
decodes it, so recovery reselects exactly the expanded modules.
See the compiling [catalogue example](../ai-docs/src/21_kernel/04_catalogue.ts).

## Lifecycle diagnostics

Read [Kernel telemetry](kernel-telemetry.md) to observe actual lifecycle,
composition, replacement and cleanup spans through the existing central telemetry
layer. Fixed outcome attributes distinguish unchanged readiness and
restart-required updates from new receipts and applied replacements. Optional
diagnostics do not change authority, lifecycle results or scoped ownership and
are not durable transition events.

## Opt into durable lifecycle production

Provide `KernelProducer` when building `KernelLive`, not on individual lifecycle
calls. Its absence preserves local-only behavior (`Kernel.durability.state` is
`local`); it does not silently claim durable readiness. The service contains the
already tenant-bound `HookProducer`, a trusted `HookProducerPolicy`, and an Effect
that supplies a fresh request UUID for each attempted transition. The producer's
logical runtime must equal the `KernelLive` name. A fresh producer build persists
a new incarnation; this adapter does not reconstruct a lost registry.

1. Apply the existing additive producer migrations to a disposable or separately
   authorized database and construct `hookProducer` with its authenticated tenant.
2. Supply a trusted policy that classifies the transition's purpose, profile and
   operation. Read the kernel-provided `KernelMutation.projection` during `bind`;
   never derive generation or state from a later snapshot. The kernel rejects a
   policy projection that contradicts its owned transition.
3. Build the kernel with that captured service and retain its Scope. See the
   complete typed [host wiring example](../ai-docs/src/21_kernel/03_producer.ts).
4. In callbacks with external effects, read `KernelMutation` with
   `Effect.serviceOption`. Use its request UUID plus the callback's stable slot
   (for example, `install`) as an idempotency/status key. The same attempt may
   encompass acquisition, install and health checks, so the UUID alone does not
   distinguish callback slots. Null means no durable admission, never replay
   permission. Do not expose the producer or its policy to plugins.
5. Inspect `Kernel.durability` after failure and disposal. `unconfirmed` retains
   opaque request identifiers for status reconciliation, not callback
   arguments or errors. `recovery-required` blocks ordinary mutations, ready and
   new workflow leases; it does not stop mandatory cleanup.

Intent is persisted before callback execution. Only fresh admission permits the
callback; duplicate requests never replay it. Facts are confirmed where state
actually changes, including dependent failure/removal, readiness invalidation and
the update swap before old-code cleanup. A failed old finalizer can therefore
make `update` fail after the replacement fact has committed. Module-ready facts
precede the platform-ready fact; the latter uses the persisted incarnation UUID
and generation. Repeating ready without a change emits no second fact.

Jonathan chose mandatory-disposal option A on 2026-11-17, recorded on
[EVE-45](https://linear.app/resnovas/issue/EVE-45/p16-build-the-change-flow-domain-events-and-a-durable-resource-change#comment-2ef327d5).
If intent cannot be persisted during mandatory teardown, run resource finalizers,
remove the disposed scopes, expose `recovery-required`, and emit no fabricated
fact for the unadmitted transition. Ordinary requested mutations still fail
closed before callbacks. Confirmation loss leaves the original intent unresolved;
reconciliation queries authoritative status and never invokes callbacks again.
There is no automatic recovery/reset API or blind retry of ambiguous side effects.

These are trusted library composition points, not a production flag activation,
distributed fencing, durable registry recovery, observer release authorization or
native/UI consumer proof. The existing hook-dispatch flag remains default off.
No application bootstrap or production migration is enabled here.

## Troubleshoot and verify

- Fix an `invalid-contract` provider error by checking the producer's decoded
  value and the consumer's precise Schema. Error messages do not echo that value.
- Fix `provider-unavailable` by checking the explicit binding, declaration and
  provider lifecycle. When it names a `capability`, add a provider module for it
  to the module list and bind it. Do not substitute another available instance
  implicitly.
- Fix `cycle` by removing a dependency edge or extracting a shared lower-level
  contract; do not weaken missing-node or admission checks.
- Fix `invalid-config` by supplying the module's required Config values, then
  retry composition. Errors deliberately omit the rejected values and secrets.
- Treat ready receipts and leases as process-local only. They do not prove durable
  publication, cross-runner fencing or persisted crash recovery.

The dedicated tests are `tests/contracts/src/module-manifest.spec.ts`,
`tests/runtime/src/kernel-runtime.spec.ts` and
`tests/runtime/src/module-catalogue.spec.ts`. Durable mutation-owner acceptance is
in `tests/storage/src/hook-producer.spec.ts`, running the real kernel against
SQLite and an approved disposable loopback PostgreSQL fixture. Run the runtime
tests with `pnpm exec vitest run --config tests/runtime/vitest.config.mts
tests/runtime/src/kernel-runtime.spec.ts --coverage.enabled=false`; the complete
repository gate is `node --run verify` with that disposable fixture configured.
Coverage includes provider swaps, independent named instances, exact contracts,
cycles, intent admission, denied/duplicate no-replay, ready deduplication,
dependent-first disposal, interruption, confirmation loss and update cleanup.
These checks do not replace the open distributed/native/security acceptance gates.
