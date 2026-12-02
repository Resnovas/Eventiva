/**
 * @file tests/contracts/src/module-policy.spec.ts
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

import { describe, expect, expectTypeOf, it } from '@effect/vitest';
import { KernelError } from '@eventiva/contracts/module-policy';
import { Equal } from 'effect';

describe(
    'kernel failure contract',
    /** Cover the closed KernelError fields and its one operator message. */ () => {
        it(
            'names the missing capability and tells the operator to list and bind a provider',
            /** Build the provider failure expansion raises for an unprovided requirement. */ () => {
                const failure = new KernelError({
                    module: 'ecommerce',
                    reason: 'provider-unavailable',
                    capability: 'records',
                });
                expectTypeOf(failure.capability).toEqualTypeOf<string | undefined>();
                expect(failure.capability).toBe('records');
                expect(failure.message).toBe(
                    'Module ecommerce requires capability records, but it is not bound to a provider in the module list. List a provider module for records and bind it explicitly.'
                );
                expect(Object.keys(failure).sort()).toEqual(['_tag', 'capability', 'module', 'reason']);
                expect(JSON.parse(JSON.stringify(failure))).toEqual({
                    _tag: 'KernelError',
                    module: 'ecommerce',
                    reason: 'provider-unavailable',
                    capability: 'records',
                });
                expect(
                    Equal.equals(
                        failure,
                        new KernelError({ module: 'ecommerce', reason: 'provider-unavailable', capability: 'records' })
                    )
                ).toBe(true);
            }
        );

        it(
            'keeps every other failure message empty and capability absent',
            /** Compare failures that do not name a capability. */ () => {
                const unbound = new KernelError({ module: 'ecommerce', reason: 'provider-unavailable' });
                const missing = new KernelError({ module: 'partner', reason: 'dependency-missing' });
                const unrelated = new KernelError({
                    module: 'partner',
                    reason: 'dependency-missing',
                    capability: 'records',
                });
                expect(unbound.message).toBe('');
                expect(missing.message).toBe('');
                expect(unrelated.message).toBe('');
                expect('capability' in unbound).toBe(false);
                expect(Object.keys(missing).sort()).toEqual(['_tag', 'module', 'reason']);
            }
        );
    }
);
