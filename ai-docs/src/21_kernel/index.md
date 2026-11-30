# Exact modular kernel

Read `docs/kernel.md` before changing EVE-257/EVE-263 kernel contracts. The kernel
owns lifecycle/admission/composition only, never business action execution or SQL.
Keep contracts below runtime and all provider implementations outside the kernel.

`ModuleDefinition.manifest: KernelManifest` and
`Kernel.compose(composition: PlatformComposition, definitions)` are concrete
Schema-backed wire types, still strictly decoded at runtime. The private decoder
accepts `NoInfer<I>` for `Schema<A, I>`. Decode untrusted transport inputs before
calling these APIs; do not reintroduce erased inputs, assertions or suppressions.

Keep the decoded registry manifest private. `register` returns detached wire
metadata, and every authority `admit`/`authorize` invocation receives its own
deeply detached view, including nested declarations. Neither immediate adapter
writes nor retained views may change subsequent planning, provider selection,
identity/version, trust/isolation or disposal. Recheck live authority at each
existing boundary; do not cache authorization decisions to avoid aliasing.
For example, deleting returned dependencies must leave an absent dependency
rejected with `dependency-missing`, and renaming the returned ID must leave
scope removal complete under the original key.

Update candidates retain their privately decoded manifest through suspended
preflight and publication. Caller edits and retained authority views cannot
rewrite the replacement, its binding pins or the registration finalizer's owned
key. Detach only schema-validated manifest wire data, never executable Layers,
provider services or Schema ASTs. Preserve the public signatures and typed
provider contracts. These regressions establish in-process ownership, not
distributed fencing, durable registry reconstruction or whole-issue acceptance.

`kernelProvider<A, I>(schema, value: NoInfer<A>)` returns
`Effect<KernelProvider, KernelError>`. It validates the Type-side service before
creating the handle. `KernelModule.providers` holds
`ReadonlyMap<string, KernelProvider>`, not raw heterogeneous values.
`KernelEnvironment.resolve<A, I>(requirement, schema)` validates the retained
service's Type and returns `Effect<A, KernelError>`. Callable service methods keep
their own exact inputs/outputs/errors/requirements; never encode or serialize
them, replace them with Json or validate a transformed value twice as wire input.

`KernelError` is still Data.TaggedError, with an exact constructor annotation to
avoid the vendor factory's open generic leaking into emitted declarations. The
reason union is unchanged. `readonly cycle?: ReadonlyArray<ModuleId>` is populated
only for cycle failures, e.g. `[alpha, beta, gamma, alpha]`; `module` remains
`alpha`. `readonly capability?: ModuleId` is populated only on the
`provider-unavailable` failure for a capability not bound to a listed provider;
only then is
`message` non-empty, built from the module and capability ids alone. Never emit
Config, raw causes, protected payloads or service values.

Provider instance/requirement names are nonempty local strings, not ModuleIds.
Module/capability IDs and exact versions retain their original grammar. Both
manifest and provider cycles reject before acquisition; diamonds remain valid.
Preserve authorization, state transitions, generation invalidation, leases,
candidate cleanup/recovery and additive migration preflight while changing types.

Composition uses a private candidate registry and explicit candidate bindings for
topology planning. Decode and pin every manifest, authorize the lifecycle, admit
trust, plan the full graph and run all non-mutating Config preflights before
publishing entries, bindings or Layers. Run preflights once in dependency order;
publish registered entries then record validated transitions without calling the
public `validate` again. Reject staged/offline migrations before publication too.
Install/activate/ready retain their normal authorization checks during startup.

During preflight, `snapshot` returns an empty registry without waiting on the
lifecycle mutex; nonempty snapshots retain serialization. Failed Config or
defective validation publishes nothing; preserve secret-safe `invalid-config`
mapping and interruption, including validator finalizers. Retry must succeed on
the same Kernel after failure, defect or interruption. After publication, keep
the existing reverse scoped cleanup and binding restoration on startup failure.
This does not roll back arbitrary install side effects. Standalone register and
validate, update and recovery retain their original behavior. The dependent-module
regressions verify no acquisition/install/activate before all preflights, empty
snapshots during validation, single successful validation and cleanup on retry.

`01_kernel.ts` is a complete typed composition example. Its authority and caller
are supplied by trusted composition, not a permissive policy default. The same
feature is used with two explicit provider choices. Tests also keep two named
instances per provider live simultaneously and verify each finalizer once.

Read [lifecycle telemetry](02_telemetry.md) before instrumenting kernel work.
The real private boundaries emit fixed operation spans through central telemetry,
with finite `eventiva.kernel.outcome` values and no identifiers or configuration.
Readiness receipts and restart-required updates retain distinct outcomes; these
diagnostics are not durable lifecycle facts or distributed fencing.

## First-party catalogue expansion

`Kernel.compose` still requires every module to be named and never fetches a
missing one (decision EVE-356). To start from a short list, call
`expandComposition(catalogue, composition, definitions)` from
`@eventiva/runtime/module-catalogue` before compose, then pass its explicit
`composition` and `definitions` to `Kernel.compose` unchanged. Keep expansion
outside the kernel: do not teach the planner to add modules or infer bindings.
Expansion follows dependency pins only and adds only catalogue entries, which
must be `first-party` and pass `KernelAuthority.admit`; other missing pins stay
missing for the kernel to reject with `dependency-missing`.

Expansion never adds a module to satisfy a requirement or creates a binding;
a pinned module is added even if it declares capabilities. The caller lists
every provider module, including the database (`postgres`, `sqlite` and so on),
and binds it. Every requirement of every selected module must be bound to a
caller-listed module declaring that capability, else expansion fails with
`provider-unavailable` carrying `capability` and an operator message saying to
list and bind a provider. A caller pin at another
catalogue version fails `incompatible`; a dependency pin at another catalogue
version fails `dependency-version`. Report `added` to operators and record
`expansion.composition` in `RunSnapshot`, using `expandedRunSnapshot`, never
the short list. `04_catalogue.ts` is the compiling example; `docs/kernel.md`
has the full rule table.

## Trusted durable mutation owner

Build `KernelLive` with optional captured `KernelProducer` for durable lifecycle
facts. Without it, behavior stays local and `Kernel.durability` reports `local`.
The logical runtime must match the producer; platform-ready facts use the fresh
persisted incarnation UUID, not the local receipt's logical name. The complete
`03_producer.ts` example takes trusted services and authenticated caller inputs;
it does not create a permissive production policy or driver inside runtime.

Kernel-owned `KernelMutation` binds the exact projection and stable request UUID
before callbacks. Trusted policy supplies tenant/purpose/profile classification
and cannot contradict transition/version/generation. Callbacks may inspect this
optional context for status/idempotency, namespace the key per callback slot and
never infer replay authority from its presence. A null key is local-only or
mandatory cleanup without durable admission. Producer/policy remain host-private.

Only fresh durable admission permits first execution. Confirm at actual state
writes, not successful public returns: the replacement is committed before old
cleanup and may remain installed when `update` returns an error. Failure/removal
cascades and ready invalidation produce their actual intermediate transitions.
Ready deduplicates by incarnation/generation; module facts precede platform-ready.
An ambiguous callback or lost confirmation sets sticky `recovery-required`, blocks
ordinary mutations/new ready/workflow leases, and retains request IDs for status
reconciliation without callback replay. No automatic reset/recovery is supplied.

Jonathan's 2026-11-17 mandatory-disposal option A is recorded on EVE-45 comment
`2ef327d5-35a0-4a74-a70f-2e8ef126222e`: failed intent cannot prevent finalizers or
scope removal. Report recovery-required and never fabricate an unadmitted fact.
The existing journal reconciles retained status; it does not reconstruct a lost
kernel registry or prove cross-runner fencing. EVE-45/EVE-261 remain open for
broader composed consumers, security, native and production acceptance.

The source and declaration boundary gates, strict typecheck, lifecycle tests and
two-dialect producer acceptance run in the combined workspace. Shared LLMS/Graphify
generation and final delivery remain coordinator-owned. Local ReadyReceipt and
workflow lease evidence is process-local; durable journal confirmation does not
turn it into distributed fencing or complete EVE-261/EVE-263 acceptance.
