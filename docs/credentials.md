# Sealed secrets and credential handles

[EVE-41](https://linear.app/resnovas/issue/EVE-41) (Plane EVE-269 / [GitHub #808](https://github.com/Resnovas/Eventiva/issues/808)) adds write-only sealed secret storage and opaque endpoint-bound credential handles (`credentials.create`, `credentials.revoke`, `credentials.describe`), backed by existing tenant-scoped Resources and resolved only at outbound HTTP call time.

## Architecture and boundaries

- **Contracts (`@eventiva/contracts/credential`):** defines `CredentialHandle`, `CredentialId`, `CredentialScope` (`user` or `tenant`), `parseCredentialOrigin`, closed typed failures (`CredentialRevoked`, `CredentialExpired`, `CredentialDenied`, `CredentialUnavailable`, `CredentialActionFailure`), the `SecretSealer` port with `SecretSealerFailClosed`, the `CredentialResolver` port, `credentialResource` and the sensitive online-only actions `credentials.create`, `credentials.revoke` and `credentials.describe`.
- **Runtime (`@eventiva/runtime/credential`):** exports `credentialsModule` (a pure Resources consumer, adding no SQL migration or vendor secret manager) and `credentialResolverLive`, which rereads persisted credential records on every call and enforces tenant, binding, owner, endpoint origin, revocation (`CredentialRevoked`) and exclusive expiry (`CredentialExpired`) before unsealing into `Redacted`.
- **HTTP client (`@eventiva/integrations.http-client/credential`):** exports `withCredential(client, { handle, header?, scheme? })`, which resolves the opaque handle per request against the outgoing request's origin and attaches the resolved header without exposing plaintext to agents, outputs, logs or spans.
- **Fail-closed default:** `SecretSealerFailClosed` refuses all seal/open operations with `sealer-unavailable`. Production encryption (AES-256-GCM over a Config KEK vs KMS non-exportable custody) remains an explicit owner decision outside Gate 1; tests supply a clearly labeled test-only sealer.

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
pnpm exec vitest run --config apps/server/vitest.config.mts apps/server/tests/credential.spec.ts --coverage.enabled=false
```

## Open boundaries

- Production `SecretSealer` adapter (KMS vs Config KEK) requires explicit owner approval.
- Keyed `InputDigest` for secret-bearing action inputs, app-scope settings, UI credential management and production activation remain separate work outside this core slice.
