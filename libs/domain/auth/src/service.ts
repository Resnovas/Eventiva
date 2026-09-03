import { Context, Effect, Layer } from 'effect';
import * as Schema from 'effect/Schema';
import { AuthRepository, AuthRepositoryError } from './repository.js';
import { RegisterInput, LoginInput, AuthResult, PublicUser, AuthTokens, User } from './schema.js';

export class AuthService extends Context.Tag('@eventiva/domain-auth/AuthService')<
  AuthService,
  {
    readonly register: (
      input: RegisterInput
    ) => Effect.Effect<AuthResult, AuthRepositoryError, AuthRepository>;
    readonly login: (
      input: LoginInput
    ) => Effect.Effect<AuthResult, AuthRepositoryError, AuthRepository>;
    readonly refresh: (
      refreshToken: string
    ) => Effect.Effect<AuthTokens, AuthRepositoryError, AuthRepository>;
    readonly me: (
      userId: string
    ) => Effect.Effect<PublicUser, AuthRepositoryError, AuthRepository>;
  }
>() {}

export const makeAuthService = Effect.gen(function* () {
  const repo = yield* AuthRepository;

  return AuthService.of({
    register: (input: RegisterInput) =>
      Effect.gen(function* () {
        const validated = yield* Schema.decodeUnknown(RegisterInput)(input).pipe(
          Effect.mapError(() => new AuthRepositoryError({ message: 'Invalid registration input' }))
        );

        const passwordHash = yield* Effect.tryPromise({
          try: () => Promise.resolve(`hashed:${validated.password}`),
          catch: () => new AuthRepositoryError({ message: 'Failed to hash password' }),
        });

        const existing = yield* repo.findByEmail(validated.email);
        if (existing) {
          return yield* Effect.fail(
            new AuthRepositoryError({ message: `User with email ${validated.email} already exists` })
          );
        }

        const user = yield* repo.create({ ...validated, passwordHash });

        return {
          user: {
            id: user.id,
            email: user.email,
            role: user.role,
            isVerified: user.isVerified,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
          },
          tokens: {
            accessToken: `access:${user.id}:${Date.now()}`,
            refreshToken: `refresh:${user.id}:${Date.now()}`,
          },
        };
      }),

    login: (input: LoginInput) =>
      Effect.gen(function* () {
        const validated = yield* Schema.decodeUnknown(LoginInput)(input).pipe(
          Effect.mapError(() => new AuthRepositoryError({ message: 'Invalid login input' }))
        );

        const user = yield* repo.findByEmail(validated.email);
        if (!user) {
          return yield* Effect.fail(
            new AuthRepositoryError({ message: 'Invalid email or password' })
          );
        }

        const passwordValid = yield* Effect.tryPromise({
          try: () => Promise.resolve(user.passwordHash === `hashed:${validated.password}`),
          catch: () => new AuthRepositoryError({ message: 'Password verification failed' }),
        });

        if (!passwordValid) {
          return yield* Effect.fail(
            new AuthRepositoryError({ message: 'Invalid email or password' })
          );
        }

        return {
          user: {
            id: user.id,
            email: user.email,
            role: user.role,
            isVerified: user.isVerified,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
          },
          tokens: {
            accessToken: `access:${user.id}:${Date.now()}`,
            refreshToken: `refresh:${user.id}:${Date.now()}`,
          },
        };
      }),

    refresh: (_refreshToken: string) =>
      Effect.gen(function* () {
        return {
          accessToken: `access:refreshed:${Date.now()}`,
          refreshToken: `refresh:refreshed:${Date.now()}`,
        };
      }),

    me: (userId: string) =>
      Effect.gen(function* () {
        const user = yield* repo.findById(userId);
        if (!user) {
          return yield* Effect.fail(
            new AuthRepositoryError({ message: `User ${userId} not found` })
          );
        }

        return {
          id: user.id,
          email: user.email,
          role: user.role,
          isVerified: user.isVerified,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        };
      }),
  });
});

export const AuthServiceLive = Layer.effect(AuthService, makeAuthService);
