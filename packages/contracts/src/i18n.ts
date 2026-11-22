/**
 * @file packages/contracts/src/i18n.ts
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

import { Context, Schema } from 'effect';

/**
 * Localisation contracts. Messages are ICU MessageFormat strings addressed by
 * namespaced keys with an en-GB default message. Catalogues and formatting
 * live in `@eventiva/integrations.formatjs`; code only names keys.
 */

/**
 * Canonical BCP 47 locale (`en-GB`) in which every default message is authored.
 *
 * @since 0.0.1
 * @example
 * import { canonicalLocale } from '@eventiva/contracts/i18n';
 * const fallback = canonicalLocale;
 */
export const canonicalLocale = 'en-GB';

/**
 * Schema for a namespaced ICU message key, such as `client.shell.title`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { MessageKey } from '@eventiva/contracts/i18n';
 * const key = Schema.decodeUnknownSync(MessageKey)('client.shell.title');
 */
export const MessageKey = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/));
/**
 * Validated dot-delimited message key string.
 *
 * @since 0.0.1
 * @example
 * import type { MessageKey } from '@eventiva/contracts/i18n';
 * const formatKey = (key: MessageKey) => key;
 */
export type MessageKey = typeof MessageKey.Type;

/**
 * Schema for a BCP 47 language tag, such as `en-GB`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { LocaleTag } from '@eventiva/contracts/i18n';
 * const locale = Schema.decodeUnknownSync(LocaleTag)('en-GB');
 */
export const LocaleTag = Schema.String.pipe(Schema.pattern(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/));
/**
 * Validated BCP 47 locale tag string.
 *
 * @since 0.0.1
 * @example
 * import type { LocaleTag } from '@eventiva/contracts/i18n';
 * const activeLocale: LocaleTag = 'en-GB';
 */
export type LocaleTag = typeof LocaleTag.Type;

/**
 * Descriptor for one localizable message: its stable key, its `en-GB` default ICU string, and an optional translator note.
 *
 * @since 0.0.1
 * @example
 * import type { MessageDescriptor } from '@eventiva/contracts/i18n';
 * const title: MessageDescriptor = { id: 'client.shell.title', defaultMessage: 'Eventiva' };
 */
export interface MessageDescriptor {
    readonly id: string;
    readonly defaultMessage: string;
    readonly description?: string;
}

/**
 * Named placeholder values interpolated into an ICU MessageFormat string.
 *
 * @since 0.0.1
 * @example
 * import type { MessageValues } from '@eventiva/contracts/i18n';
 * const values: MessageValues = { count: 3 };
 */
export type MessageValues = Readonly<Record<string, string | number | boolean | Date | null | undefined>>;

/**
 * Service formatting ICU messages in the active locale, falling back to each descriptor's canonical default message when a translation is absent.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { I18n } from '@eventiva/contracts/i18n';
 * const text = Effect.map(I18n, (i18n) => i18n.format({ id: 'client.shell.title', defaultMessage: 'Eventiva' }));
 */
export class I18n extends Context.Tag('@eventiva/contracts/I18n')<
    I18n,
    {
        readonly locale: LocaleTag;
        /** Interpolate ICU values in the active locale, falling back to the descriptor's canonical message. */
        readonly format: (message: MessageDescriptor, values?: MessageValues) => string;
    }
>() {}

/**
 * Schema for a terminology pack: a tenant-selected overlay replacing message texts for a domain vocabulary or operational profile without changing keys.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TerminologyPack } from '@eventiva/contracts/i18n';
 * const decodePack = Schema.decodeUnknownSync(TerminologyPack);
 */
export const TerminologyPack = Schema.Struct({
    id: Schema.NonEmptyTrimmedString,
    version: Schema.Int.pipe(Schema.positive()),
    locale: LocaleTag,
    // A key that is not a message key is an error, never silently dropped.
    messages: Schema.Record({ key: MessageKey, value: Schema.String }).annotations({
        parseOptions: { onExcessProperty: 'error' },
    }),
});
/**
 * Decoded terminology overlay pack mapping validated message keys to replacement ICU strings.
 *
 * @since 0.0.1
 * @example
 * import type { TerminologyPack } from '@eventiva/contracts/i18n';
 * const packId = (pack: TerminologyPack) => pack.id;
 */
export type TerminologyPack = typeof TerminologyPack.Type;

const ProfileVersion = Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER));

/** A calendar date, not an activation timestamp or proof that a source is current. */
const EffectiveDate = Schema.String.pipe(
    Schema.pattern(/^\d{4}-\d{2}-\d{2}$/),
    Schema.filter(
        /**
         * Reject impossible Gregorian dates without treating the calendar date as a time-zone instant.
         *
         * @param value - `YYYY-MM-DD` calendar date string already matched by the ISO date pattern.
         * @returns `true` when the year is positive and the day is valid for that Gregorian month and leap-year status.
         */
        (value) => {
            // Calendar arithmetic avoids Date normalization accepting overflow days or remapping years below 100.
            const year = Number(value.slice(0, 4));
            const month = Number(value.slice(5, 7));
            const day = Number(value.slice(8, 10));
            const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
            const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
            return year >= 1 && day >= 1 && day <= (days[month - 1] ?? 0);
        }
    )
);

/**
 * Schema for a governed terminology pack with descriptive provenance metadata.
 *
 * Decoding validates metadata syntax only, not authority, licensing, mapping quality, permission to select, or activation. Only tenant administrators select governed profiles; locale preference is separate.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { GovernedTerminologyPack } from '@eventiva/contracts/i18n';
 * const decodeGoverned = Schema.decodeUnknownSync(GovernedTerminologyPack);
 */
export const GovernedTerminologyPack = Schema.Struct({
    ...TerminologyPack.fields,
    version: ProfileVersion,
    authority: Schema.NonEmptyTrimmedString,
    source: Schema.NonEmptyTrimmedString,
    sourceVersion: Schema.NonEmptyTrimmedString,
    jurisdiction: Schema.NonEmptyTrimmedString,
    effectiveDate: EffectiveDate,
    licenceOrReuseBasis: Schema.NonEmptyTrimmedString,
    intendedContext: Schema.NonEmptyTrimmedString,
    // Descriptive assessment, not an invented official scale or verification claim.
    mappingConfidence: Schema.NonEmptyTrimmedString,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded governed terminology pack carrying provenance, jurisdiction, and effective date alongside message overrides.
 *
 * @since 0.0.1
 * @example
 * import type { GovernedTerminologyPack } from '@eventiva/contracts/i18n';
 * const authorityOf = (pack: GovernedTerminologyPack) => pack.authority;
 */
export type GovernedTerminologyPack = typeof GovernedTerminologyPack.Type;

/**
 * Schema for an exact, immutable terminology profile identity stored on historical records.
 *
 * Retain this pinned version when tenant selection changes and never reinterpret it as a moving "latest" alias; storage must preserve the referenced revision.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TerminologyProfileReference } from '@eventiva/contracts/i18n';
 * const ref = Schema.decodeUnknownSync(TerminologyProfileReference)({ id: 'uk-events', version: 1 });
 */
export const TerminologyProfileReference = Schema.Struct({
    id: Schema.NonEmptyTrimmedString,
    version: ProfileVersion,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Pinned terminology profile identifier and positive integer revision for historical records.
 *
 * @since 0.0.1
 * @example
 * import type { TerminologyProfileReference } from '@eventiva/contracts/i18n';
 * const ref: TerminologyProfileReference = { id: 'uk-events', version: 1 };
 */
export type TerminologyProfileReference = typeof TerminologyProfileReference.Type;
