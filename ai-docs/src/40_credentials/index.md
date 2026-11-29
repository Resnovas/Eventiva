## Sealed secrets and credential handles (EVE-269 / EVE-41)

Canonical human documentation: `docs/credentials.md`. The compiling example is `ai-docs/src/40_credentials/01_credentials.ts`.

`@eventiva/contracts/credential` defines opaque `CredentialHandle`, `parseCredentialOrigin`, typed failures (`CredentialRevoked`, `CredentialExpired`, `CredentialDenied`, `CredentialUnavailable`, `CredentialActionFailure`), the `SecretSealer` port (`SecretSealerFailClosed` by default), the `CredentialResolver` port, `credentialResource` and the sensitive online-only actions `credentials.create`, `credentials.revoke` and `credentials.describe` (gated by `credentials.enabled`, safe default `false`).

`@eventiva/runtime/credential` exports `credentialsModule` (pure Resources consumer, no new SQL migration) and `credentialResolverLive`, which rereads the persisted record on every call, checks tenant, binding, owner, origin, revocation and exclusive Clock expiry, and returns `Redacted<string>`. `@eventiva/integrations.http-client/credential` exports `withCredential(client, { handle, header?, scheme? })` so outbound HTTP calls resolve handles at send time and fail before network transmission when revoked, expired or mismatched.

Production encryption (KMS vs Config KEK), keyed secret input digests, app-scope settings and UI remain explicit owner decisions outside this core slice.
