/**
 * @file tests/runtime/src/action-types.spec.ts
 *
 * Copyright 2026 Jonathan Stevens trading as Resnovas. All rights reserved.
 * Licensed under the Fair Core License, Version 1.0, MIT Future License
 * (FCL-1.0-MIT); see LICENSE. You may not move, change, disable or circumvent
 * the licence key functionality, or modify any part of the software that the
 * licence key protects.
 *
 * Contributions are made under the Developer Certificate of Origin (DCO.md) and
 * the Contributing Guidelines (CONTRIBUTING.md), subject to the Code of Conduct
 * (CODE_OF_CONDUCT.md) and the Cooperation Commitment (COOPERATION_COMMITMENT.md).
 *
 * DELETING THIS NOTICE AUTOMATICALLY VOIDS YOUR LICENSE.
 */

import { fileURLToPath } from 'node:url';
import { expect, it } from '@effect/vitest';
import ts from 'typescript';

/** Compile-checked positive contract examples; negative expressions are appended after its final line. */
const positive = `
import { define, RateLimits, type Input, type Output, type Failure } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { implement } from '@eventiva/runtime/action';
import { ActionHost, ActionHostLive, type RegistrationError, type InvocationError } from '@eventiva/runtime/host';
import type { ModuleManifest } from '@eventiva/schema/manifest';
import {
    Approvals,
    Audit,
    AuditUnavailable,
    ExecutionPolicy,
    IdentityResolver,
    InputDigest,
    Integrity,
    type InvocationResult,
} from '@eventiva/runtime/invocation';
import type { ApprovalFailure, ApprovalPreparation, ApprovalRecord } from '@eventiva/contracts/approval';
import type { Flags } from '@eventiva/contracts/flags';
import type { ActionInventory } from '@eventiva/contracts/inventory';
import type { JsonValue } from '@eventiva/contracts/storage';
import { expectTypeOf } from '@effect/vitest';
import { Context, Effect, Layer, Schema, type Scope } from 'effect';
class Store extends Context.Tag('fixture/Store')<Store, { readonly value: number }>() {}
class Other extends Context.Tag('fixture/Other')<Other, { readonly text: string }>() {}
const spec = define('fixture.exact', {
    version: 1, description: 'Exact schema proof.',
    input: Schema.Struct({ value: Schema.NumberFromString }),
    output: Schema.Struct({ doubled: Schema.NumberFromString }),
    error: Schema.TaggedStruct('Rejected', { code: Schema.Number }),
    permission: 'fixture.exact', sideEffect: 'read', offline: 'local', rateLimit: RateLimits.read,
});
const binding = implement(spec, ({ value }) => Effect.map(Store, (store) => ({ doubled: value * store.value })));
const retainedSchema: typeof spec.input = binding.spec.input;
expectTypeOf<Parameters<typeof binding.handler>[0]>().toEqualTypeOf<{ readonly value: number }>();
expectTypeOf<Effect.Effect.Success<ReturnType<typeof binding.handler>>>().toEqualTypeOf<{ readonly doubled: number }>();
expectTypeOf<Effect.Effect.Error<ReturnType<typeof binding.handler>>>().toEqualTypeOf<{ readonly _tag: 'Rejected'; readonly code: number }>();
expectTypeOf<Effect.Effect.Context<ReturnType<typeof binding.handler>>>().toEqualTypeOf<Store>();
expectTypeOf<Schema.Schema.Encoded<typeof binding.spec.input>>().toEqualTypeOf<{ readonly value: string }>();
expectTypeOf<Schema.Schema.Encoded<typeof binding.spec.output>>().toEqualTypeOf<{ readonly doubled: string }>();
declare const contextualSchema: Schema.Schema<string, string, Store>;
declare const astOnly: { readonly ast: typeof Schema.String.ast; readonly Context: never };
const portableOptions = {
    version: 1, description: 'Service-free schemas.', input: Schema.String, output: Schema.String, error: Schema.String,
    permission: spec.permission, sideEffect: spec.sideEffect, offline: spec.offline, rateLimit: spec.rateLimit,
};
const portableControl = define('fixture.portable', portableOptions);
const identifier = Schema.String.pipe(Schema.brand('ActionIdentifier'));
const branded = define('fixture.branded', {
    version: 1, description: 'Branded schema proof.', input: identifier, output: identifier,
    permission: 'fixture.branded', sideEffect: 'read', offline: 'local', rateLimit: RateLimits.read,
});
const brandedBinding = implement(branded, (value) => Effect.succeed(value));
const retainedBrand: Effect.Effect<typeof identifier.Type> = brandedBinding.handler(identifier.make('id'));
const retainedConstructor: typeof identifier.make = brandedBinding.spec.input.make;
const exact: (input: { readonly value: number }) => Effect.Effect<{ readonly doubled: number },
    { readonly _tag: 'Rejected'; readonly code: number }, Store> = binding.handler;
const needsStore: Effect.Effect<{ readonly doubled: number }, Failure<typeof spec>, Store> = exact({ value: 3 });
const input: Input<typeof spec> = { value: 2 };
const output: Output<typeof spec> = { doubled: 4 };
const failure: Failure<typeof spec> = { _tag: 'Rejected', code: 7 };
const noError = define('fixture.pure', {
    version: 1, description: 'No failure schema.', input: Schema.String, output: Schema.Number,
    permission: 'fixture.pure', sideEffect: 'read', offline: 'local', rateLimit: RateLimits.read,
});
declare const caller: CallerIdentity;
declare const auth: typeof Authorizer.Service;
declare const policy: typeof ExecutionPolicy.Service;
declare const host: typeof ActionHost.Service;
const manifest = { format: 1, id: 'fixture', version: '1.0.0', description: 'Fixture.', actions: [spec.name], flags: [] };
const provided = host.register({ manifest, actions: [binding], layer: Layer.succeed(Store, { value: 3 }) });
const swapped = host.register({ manifest, actions: [binding], layer: Layer.succeed(Store, { value: 9 }) });
const empty = host.register({ manifest: { ...manifest, actions: [] }, actions: [] });
const checked = auth.check(caller, spec, input);
const inspected = policy.inspect(caller, spec, input, {});
const invoked = host.invoke(spec.name, { value: '2' });
const executed = host.execute(spec.name, { value: '2' });
const prepared = host.prepareApproval(spec.name, { value: '2' }, 'key-1');
expectTypeOf<Effect.Effect.Success<typeof provided>>().toEqualTypeOf<ModuleManifest>();
expectTypeOf<Effect.Effect.Error<typeof provided>>().toEqualTypeOf<RegistrationError>();
expectTypeOf<Effect.Effect.Context<typeof provided>>().toEqualTypeOf<Scope.Scope>();
expectTypeOf<Effect.Effect.Success<typeof invoked>>().toEqualTypeOf<JsonValue>();
expectTypeOf<Effect.Effect.Error<typeof invoked>>().toEqualTypeOf<InvocationError>();
expectTypeOf<Effect.Effect.Context<typeof invoked>>().toEqualTypeOf<Caller>();
expectTypeOf<Effect.Effect.Success<typeof executed>>().toEqualTypeOf<InvocationResult<InvocationError>>();
expectTypeOf<Effect.Effect.Error<typeof executed>>().toEqualTypeOf<AuditUnavailable>();
expectTypeOf<Effect.Effect.Context<typeof executed>>().toEqualTypeOf<Caller>();
expectTypeOf<Effect.Effect.Success<typeof prepared>>().toEqualTypeOf<ApprovalPreparation>();
expectTypeOf<Effect.Effect.Error<typeof prepared>>().toEqualTypeOf<ApprovalFailure | InvocationError>();
expectTypeOf<Effect.Effect.Context<typeof prepared>>().toEqualTypeOf<Caller>();
expectTypeOf<Effect.Effect.Success<ReturnType<typeof host.completeApproval>>>().toEqualTypeOf<ApprovalRecord>();
expectTypeOf<Effect.Effect.Error<ReturnType<typeof host.completeApproval>>>().toEqualTypeOf<
    ApprovalFailure | InvocationError
>();
expectTypeOf<Effect.Effect.Context<ReturnType<typeof host.completeApproval>>>().toEqualTypeOf<Caller>();
expectTypeOf<Layer.Layer.Success<typeof ActionHostLive>>().toEqualTypeOf<ActionHost | ActionInventory>();
expectTypeOf<Layer.Layer.Error<typeof ActionHostLive>>().toEqualTypeOf<never>();
expectTypeOf<Layer.Layer.Context<typeof ActionHostLive>>().toEqualTypeOf<
    Flags | Authorizer | IdentityResolver | InputDigest | ExecutionPolicy | Approvals | Audit | Integrity
>();
void [provided, swapped, empty, needsStore, output, failure, Other, noError, checked, inspected,
    invoked, executed, prepared, retainedSchema, retainedBrand, retainedConstructor];
`;

it(
    'preserves schema and service inference and rejects incompatible action implementations without suppressions',
    /**
     * Compile positive and negative action bindings together so each rejected contract has a real diagnostic.
     *
     * Keep fixture text unchanged: line offsets below attribute one diagnostic to each negative case.
     * The patched compiler additionally diagnoses missing Effect errors/environments.
     */ () => {
        const root = fileURLToPath(new URL('../../../', import.meta.url));
        const filename = `${root}tests/runtime/src/action-type-fixture.ts`;
        const negatives = [
            `implement(spec, (input: { readonly value: string }) => Effect.succeed({ doubled: input.value }));`,
            `implement(spec, () => Effect.succeed({ doubled: 'wrong decoded output' }));`,
            `implement(spec, () => Effect.fail({ _tag: 'Wrong', code: 7 }));`,
            `implement(noError, () => Effect.fail('undeclared'));`,
            `host.register({ manifest, actions: [binding] });`,
            `host.register({ manifest, actions: [binding], layer: Layer.succeed(Other, { text: 'wrong provider' }) });`,
            `const missing: Effect.Effect<{ readonly doubled: number }, Failure<typeof spec>> = binding.handler(input);`,
            `auth.check(caller, spec, { value: 'wire is not decoded' });`,
            `policy.inspect(caller, spec, { value: 'wire is not decoded' }, {});`,
            `const wrongInput: Input<typeof spec> = { value: 'wrong' };`,
            `const wrongOutput: Output<typeof spec> = { doubled: 'wrong' };`,
            `const wrongFailure: Failure<typeof spec> = { _tag: 'Rejected', code: 'wrong' };`,
            `const impossible: Failure<typeof noError> = 'undeclared';`,
            `brandedBinding.handler('unbranded');`,
            `implement(branded, () => Effect.succeed('unbranded'));`,
            `define('fixture.context-input', { ...portableOptions, input: contextualSchema });`,
            `define('fixture.context-output', { ...portableOptions, output: contextualSchema });`,
            `define('fixture.context-error', { ...portableOptions, error: contextualSchema });`,
            `define('fixture.ast-only', { ...portableOptions, input: astOnly });`,
            `host.invoke('fixture.double', new Date());`,
            `host.execute('fixture.double', new Date());`,
            `host.prepareApproval('fixture.double', new Date(), 'key-1');`,
        ];
        const source =
            positive +
            negatives
                .map(
                    /** Preserve declarations while making rejected expression fixtures valid statements. */ (
                        expression
                    ) => (expression.startsWith('const ') ? expression : `void ${expression}`)
                )
                .join('\n');
        const parsed = ts.parseJsonSourceFileConfigFileContent(
            ts.readJsonConfigFile(`${root}tsconfig.base.json`, ts.sys.readFile),
            ts.sys,
            root
        );
        const options: ts.CompilerOptions = {
            ...parsed.options,
            composite: false,
            noEmit: true,
            declaration: false,
            declarationMap: false,
            emitDeclarationOnly: false,
            noUnusedLocals: false,
            noUnusedParameters: false,
        };
        const compiler = ts.createCompilerHost(options);
        const read = compiler.readFile;
        const exists = compiler.fileExists;
        compiler.readFile =
            /** Overlay only the virtual fixture; dependencies still resolve through the real compiler host. */ (
                path
            ) => (path === filename ? source : read(path));
        compiler.fileExists = /** Advertise the virtual fixture without masking real dependency existence checks. */ (
            path
        ) => path === filename || exists(path);
        const program = ts.createProgram([filename], options, compiler);
        const diagnostics = ts.getPreEmitDiagnostics(program);
        const observed = diagnostics.map(
            /** Retain line attribution, code and readable compiler text for fixture assertions. */ (diagnostic) => ({
                line: diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line,
                code: diagnostic.code,
                text: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
            })
        );
        const firstNegative = positive.split('\n').length - 1;
        expect(
            observed.filter(
                /** Catch configuration errors and regressions in the positive contract examples. */ (diagnostic) =>
                    diagnostic.line === undefined || diagnostic.line < firstNegative
            )
        ).toEqual([]);
        const standard = observed.filter(
            /** Separate TypeScript diagnostics from the patched Effect compiler's low-numbered checks. */ (
                diagnostic
            ) => diagnostic.code >= 1000
        );
        expect(
            standard.map(
                /** Compare compiler codes in source order without coupling to message wording. */ (diagnostic) =>
                    diagnostic.code
            )
        ).toEqual([
            2345, 2375, 2375, 2375, 2345, 2322, 2375, 2322, 2322, 2322, 2322, 2322, 2322, 2345, 2375, 2322, 2322, 2322,
            2322, 2345, 2345, 2345,
        ]);
        expect(
            observed
                .filter(
                    /** Select Effect-specific missing error/environment diagnostics. */ (diagnostic) =>
                        diagnostic.code < 1000
                )
                .map(/** Preserve the patched compiler's diagnostic ordering. */ (diagnostic) => diagnostic.code)
        ).toEqual([1, 1, 1]);
        for (const [index, expression] of negatives.entries()) {
            const errors = standard.filter(
                /** Bind this negative source line to its diagnostic rather than relying only on totals. */ (
                    diagnostic
                ) => diagnostic.line === firstNegative + index
            );
            expect(errors, expression).toHaveLength(1);
        }
        expect(standard).toHaveLength(negatives.length);
    },
    30_000
);
