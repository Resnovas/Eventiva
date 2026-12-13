/**
 * @file tools/lint/eventiva/rules/no-wall-clock-with-test-clock.mjs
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

import { isGlobalReference, propertyName } from '../ast.mjs';

/**
 * Tell whether one import specifier brings in the runtime `TestClock` value, under any local name.
 *
 * @param {any} specifier - One specifier of an `effect` import declaration.
 * @returns {boolean} Whether it imports the `TestClock` value.
 */
const importsTestClockValue = (specifier) =>
    specifier.type === 'ImportSpecifier' &&
    specifier.importKind !== 'type' &&
    (specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value) === 'TestClock';

/**
 * Decide whether a top-level statement imports the runtime TestClock service from `effect`.
 * Type-only imports cannot move test time, so they do not put a file under the wall-clock rule.
 *
 * @param {any} statement - One top-level statement of the linted program.
 * @returns {boolean} Whether it is a value import of the named `TestClock` export.
 */
const importsTestClock = (statement) =>
    statement.type === 'ImportDeclaration' &&
    statement.source.value === 'effect' &&
    statement.importKind !== 'type' &&
    statement.specifiers.some(importsTestClockValue);

/**
 * Tell whether a `new` expression is an argument-less `new Date()` through the global `Date`.
 *
 * @param {any} context - ESLint rule context for this source file.
 * @param {any} node - The `new` expression under inspection.
 * @returns {boolean} Whether it reads the wall clock.
 */
const isBareNewDate = (context, node) =>
    node.callee.type === 'Identifier' &&
    node.callee.name === 'Date' &&
    node.arguments.length === 0 &&
    isGlobalReference(context, node.callee);

/**
 * Tell whether a call is `Date.now()` through the global `Date`, in dot, literal-bracket or optional form.
 *
 * @param {any} context - ESLint rule context for this source file.
 * @param {any} node - The call under inspection.
 * @returns {boolean} Whether it reads the wall clock.
 */
const isDateNow = (context, node) => {
    const callee = node.callee;
    const onDate =
        callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'Date';
    return onDate && propertyName(callee) === 'now' && isGlobalReference(context, callee.object);
};

/**
 * Name the wall-clock read a call or construction makes through the global `Date`, if any.
 *
 * @param {any} context - ESLint rule context for this source file.
 * @param {any} node - Call or `new` expression under inspection.
 * @returns {string | undefined} `Date.now()` or `new Date()`, or undefined when the node reads no wall clock.
 */
const wallClockRead = (context, node) => {
    if (node.type === 'NewExpression') return isBareNewDate(context, node) ? 'new Date()' : undefined;
    return isDateNow(context, node) ? 'Date.now()' : undefined;
};

/**
 * Reject `Date.now()` and argument-less `new Date()` in files that drive time with TestClock. TestClock.adjust
 * moves only test time while the wall clock keeps moving, so a fixture deadline read from the wall clock drifts
 * away from the time the code under test compares it with. The check is lexical: it follows the global `Date`
 * binding, skips local shadows and explicit instants such as `new Date(0)`, and does not track aliases,
 * `globalThis.Date` or other clock APIs.
 *
 * @since 0.0.1
 * @example
 * new Linter().verify(source, { plugins: { eventiva: { rules: { 'no-wall-clock-with-test-clock': noWallClockWithTestClock } } } });
 */
export const noWallClockWithTestClock = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            sharedTimeline:
                'This file drives time with TestClock, but {{read}} reads the wall clock, which keeps moving while TestClock.adjust moves only test time. Read the time from the clock the code under test reads (yield* Clock.currentTimeMillis for the Effect Clock) so fixture deadlines and the code under test share one timeline.',
        },
    },
    /**
     * Build the per-file visitors; a file without a TestClock value import reports nothing.
     *
     * @param {any} context - ESLint rule context for this source file.
     * @returns {object} Visitors that report wall-clock reads through the global `Date` binding.
     */
    create(context) {
        const state = { drivesTestClock: false };
        /**
         * Report one wall-clock read in a file that drives TestClock.
         *
         * @param {any} node - Call or `new` expression that may read the wall clock.
         */
        const check = (node) => {
            const read = state.drivesTestClock ? wallClockRead(context, node) : undefined;
            if (read) context.report({ node, messageId: 'sharedTimeline', data: { read } });
        };
        return {
            /**
             * Record whether this file drives time with TestClock before any expression is visited.
             *
             * @param {any} program - The root node whose body holds every import declaration.
             */
            Program(program) {
                state.drivesTestClock = program.body.some(importsTestClock);
            },
            CallExpression: check,
            NewExpression: check,
        };
    },
};
