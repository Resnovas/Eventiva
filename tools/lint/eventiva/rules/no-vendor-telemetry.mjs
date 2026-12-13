/**
 * @file tools/lint/eventiva/rules/no-vendor-telemetry.mjs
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

import { literalText } from '../ast.mjs';

/**
 * Telemetry vendor SDKs that core must never import, matched by bare package name (EVE-21): Sentry (including its
 * internal and Expo packages), OpenTelemetry, the Effect OpenTelemetry bridge and PostHog. The portable allowlist sees
 * only packages in the Nx graph, so an absent or transitive SDK would slip past it. Core emits telemetry through Effect
 * alone; exporters live in integrations.
 */
const vendorTelemetry =
    /^(?:@sentry(?:-internal)?\/|sentry-|@opentelemetry\/|@posthog\/|posthog-|@effect\/opentelemetry(?:\/|$))/;

/**
 * Find the specifier of a type-level import. typescript-eslint 8 exposes it as `source`; the deprecated `argument`
 * property emits a runtime warning when read (R10), so it is never consulted.
 *
 * @param {any} node - A `TSImportType` node.
 * @returns {any} The specifier literal, if any.
 */
const typeImportSource = (node) => node.source;

/**
 * Reject telemetry vendor SDK imports in core, in every module-specifier form.
 *
 * @since 0.0.1
 * @example
 * new Linter().verify("import * as Sentry from '@sentry/node';", { plugins: { eventiva: { rules: { 'no-vendor-telemetry': noVendorTelemetry } } } });
 */
export const noVendorTelemetry = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            vendor: "'{{name}}' is a telemetry vendor SDK. Core is vendor-neutral: instrument with Effect logs and spans, and compose exporters from packages/integrations/*.",
        },
    },
    /**
     * Check every module-specifier form, because no-restricted-imports skips dynamic and type-query imports.
     *
     * @param {any} context - ESLint rule context for this source file.
     * @returns {object} Visitors for static, re-export, dynamic, type-query, import-equals and require specifiers.
     */
    create(context) {
        /**
         * Report a literal specifier naming a telemetry vendor package; computed specifiers are left to the graph audits.
         *
         * @param {any} node - Node to report.
         * @param {any} source - Specifier expression, if any.
         */
        const check = (node, source) => {
            const name = literalText(source);
            if (name !== undefined && vendorTelemetry.test(name))
                context.report({ node, messageId: 'vendor', data: { name } });
        };
        /**
         * Check a declaration or expression whose specifier sits on its `source` property.
         *
         * @param {any} node - Import, re-export or dynamic import node.
         */
        const checkSource = (node) => {
            check(node, node.source);
        };
        return {
            ImportDeclaration: checkSource,
            ExportNamedDeclaration: checkSource,
            ExportAllDeclaration: checkSource,
            ImportExpression: checkSource,
            /**
             * Check `typeof import(...)` and `import(...).T` type queries.
             *
             * @param {any} node - Type-level import.
             */
            TSImportType(node) {
                check(node, typeImportSource(node));
            },
            /**
             * Check `import x = require(...)`.
             *
             * @param {any} node - External module reference of an import-equals declaration.
             */
            TSExternalModuleReference(node) {
                check(node, node.expression);
            },
            /**
             * Check a direct `require(...)` call.
             *
             * @param {any} node - Call that may be a CommonJS require.
             */
            CallExpression(node) {
                if (node.callee.type === 'Identifier' && node.callee.name === 'require') check(node, node.arguments[0]);
            },
        };
    },
};
