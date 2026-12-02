# Sealed secrets and credential handles

[EVE-41](https://app.plane.so/tgtgamer/browse/EVE-269/) (Plane EVE-269 / [GitHub #808](https://github.com/Resnovas/Eventiva/issues/808)) adds write-only sealed secret storage and opaque endpoint-bound credential handles (`credentials.create`, `credentials.revoke`, `credentials.describe`), backed by existing tenant-scoped Resources and resolved only at outbound HTTP call time.

## Architecture and boundaries

- **Contracts (`@eventiva/contracts/credential`):** defines `CredentialHandle`, `CredentialId`, `CredentialScope` (`user` or `tenant`), `parseCredentialOrigin`, closed typed failures (`CredentialRevoked`, `CredentialExpired`, `CredentialDenied`, `CredentialUnavailable`, `CredentialActionFailure`), the `SecretSealer` port with `SecretSealerFailClosed`, the `CredentialResolver` port, `credentialResource` and the sensitive online-only actions `credentials.create`, `credentials.revoke` and `credentials.describe`.
- **Runtime (`@eventiva/runtime/credential`):** exports `credentialsModule` (a pure Resources consumer, adding no SQL migration or vendor secret manager) and `credentialResolverLive`, which rereads persisted credential records on every call and enforces tenant, binding, owner, endpoint origin, revocation (`CredentialRevoked`) and exclusive expiry (`CredentialExpired`) before unsealing into `Redacted`.
- **HTTP client (`@eventiva/integrations.http-client/credential`):** exports `withCredential(client, { handle, header?, scheme? })`, which resolves the opaque handle per request against the outgoing request's origin and attaches the resolved header without exposing plaintext to agents, outputs, logs or spans.
- **Built-in AES-256-GCM sealer and keyed HMAC (`apps/server/src/credentials-crypto.ts`):** exports `aesGcmSecretSealer`, `aesGcmSecretSealerFromConfig` (reading the 32-byte master KEK from `Config.redacted('EVENTIVA_SECRET_KEK')`, wrapping a fresh per-secret DEK with `node:crypto` AES-256-GCM and binding `{ tenant, id }` as AAD), plus `keyedInputDigest` / `inputDigestFromConfig` (reading a 32-byte HMAC key from `Config.redacted('EVENTIVA_INPUT_DIGEST_KEY')` so `credentials.create` deduplication hashes use keyed HMAC-SHA256 instead of unkeyed SHA-256).
- **Fail-closed default and open KMS port:** `SecretSealerFailClosed` remains the fail-closed default when no sealer is supplied, and the `SecretSealer` port stays open for a future cloud KMS adapter.

## Actions and inventory

All three actions are `sensitive: true`, `offline: 'online-only'` and gated behind `credentials.enabled` (default `false`):

| Action                 | Side effect | Permission             | Summary                                                                                                                                |
| ---------------------- | ----------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `credentials.create`   | `write`     | `credentials.create`   | Seals a write-only secret bound to an HTTPS (or loopback HTTP) origin, scope, owner and future expiry, returning handle metadata only. |
| `credentials.revoke`   | `write`     | `credentials.revoke`   | Permanently revokes a credential so subsequent resolution fails with `CredentialRevoked`.                                              |
| `credentials.describe` | `read`      | `credentials.describe` | Returns non-secret handle metadata and revocation status, never plaintext or ciphertext.                                               |

## Verify

Run the focused suites from the repository root:

```sh
pnpm exec vitest run --config tests/contracts/vitest.config.mts tests/contracts/src/credential.spec.ts --coverage.enabled=false
pnpm exec vitest run --config tests/runtime/vitest.config.mts tests/runtime/src/credential.spec.ts --coverage.enabled=false
pnpm exec vitest run --config tests/integrations/http-client/vitest.config.mts tests/integrations/http-client/src/credential.spec.ts --coverage.enabled=false
pnpm exec vitest run --config apps/server/vitest.config.mts apps/server/tests/credentials-crypto.spec.ts apps/server/tests/credential.spec.ts --coverage.enabled=false
```

## Owner decisions and deferred scope (2026-11-29)

- Built-in AES-256-GCM envelope sealer (`EVENTIVA_SECRET_KEK` via `Config.redacted`, `{ tenant, id }` AAD) and keyed HMAC `InputDigest` for `credentials.create` (`EVENTIVA_INPUT_DIGEST_KEY` via `Config.redacted`) are implemented in `apps/server/src/credentials-crypto.ts`; the `SecretSealer` port stays open for a future cloud KMS adapter.
- App-scope settings are not added now (app-level defaults stay in Effect `Config` until a consumer needs mutable app-scoped settings).
- `telemetry.enabled` is deferred to the telemetry/observability phase; UI credential management and production activation remain separate work outside this core slice.
