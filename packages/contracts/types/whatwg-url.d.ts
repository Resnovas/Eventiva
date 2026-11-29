/**
 * @file packages/contracts/types/whatwg-url.d.ts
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

/**
 * Minimal portable WHATWG URL shape for ES-only packages (`lib: ["es2023"]`, `types: []`) that decode `Schema.URL`
 * without pulling in DOM or Node host globals. Property signatures match both `lib.dom.d.ts` and `@types/node`.
 */
interface URL {
    hash: string;
    host: string;
    hostname: string;
    href: string;
    readonly origin: string;
    password: string;
    pathname: string;
    port: string;
    protocol: string;
    search: string;
    username: string;
    /**
     * Serialize this URL to its canonical href string for JSON encoding.
     *
     * @returns The serialized URL string.
     */
    toJSON(): string;
    /**
     * Return the canonical serialized href representation of this URL.
     *
     * @returns The serialized URL string.
     */
    toString(): string;
}
