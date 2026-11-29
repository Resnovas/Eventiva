/**
 * @file ai-docs/src/40_credentials/01_credentials.ts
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

import { Effect } from 'effect';
import {
    type CredentialHandle,
    credentialResource,
    credentialsCreate,
    credentialsDescribe,
    credentialsRevoke,
} from '@eventiva/contracts/credential';
import { withCredential } from '@eventiva/integrations.http-client/credential';
import { credentialsModule } from '@eventiva/runtime/credential';
import { ActionHost } from '@eventiva/runtime/host';

/**
 * Prepare the credential resource, registration effect and outbound handle wrapper without activating production
 * encryption or sending network traffic.
 *
 * @since 0.0.0
 * @example
 * const resource = example.pipe(Effect.map((prepared) => prepared.resource));
 */
export const example = Effect.gen(
    /** Return resource, registration and outbound HttpClient composition helpers. */ function* () {
        const resource = yield* credentialResource;
        const register = Effect.gen(
            /** Register credentialsModule once Resources and an approved SecretSealer are composed. */ function* () {
                const host = yield* ActionHost;
                yield* host.register(yield* credentialsModule);
            }
        );
        /**
         * Wrap an HttpClient with an opaque handle so agents never see plaintext credentials.
         *
         * @param client - Underlying outbound HTTP client.
         * @param handle - Opaque credential handle bound to an endpoint origin.
         * @returns Credential-resolving HTTP client.
         */
        const wrapClient = (client: Parameters<typeof withCredential>[0], handle: CredentialHandle) =>
            withCredential(client, { handle });
        return {
            resource,
            register,
            wrapClient,
            actions: [credentialsCreate.name, credentialsRevoke.name, credentialsDescribe.name] as const,
        };
    }
);
