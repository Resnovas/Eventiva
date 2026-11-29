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
 * The canonical locale every default message is written in, and the locale a formatter falls back to.
 *
 * @since 0.0.1
 * @example
 * const catalogues = { [canonicalLocale]: enGB };
 */
export const canonicalLocale = 'en-GB';

/**
 * A namespaced message key such as `client.shell.title`: at least two dot-separated segments of lower-case
 * letters, digits and hyphens, the first starting with a letter. A single segment such as `title` is rejected.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(MessageKey)('client.shell.title');
 */
export const MessageKey = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/));
/**
 * A string already checked against the message-key pattern.
 *
 * @since 0.0.1
 * @example
 * const key: MessageKey = 'client.shell.title';
 */
export type MessageKey = typeof MessageKey.Type;

/**
 * A BCP 47 language tag such as `en-GB`: a two- or three-letter lower-case language subtag, then optional subtags
 * of 2 to 8 letters or digits. The pattern checks shape only, not that a subtag is registered or canonically cased.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(LocaleTag)('en-GB');
 */
export const LocaleTag = Schema.String.pipe(Schema.pattern(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/));
/**
 * A string already checked against the locale-tag pattern.
 *
 * @since 0.0.1
 * @example
 * const locale: LocaleTag = 'en-GB';
 */
export type LocaleTag = typeof LocaleTag.Type;

/**
 * A message to format: its key, its en-GB default and an optional note for translators. The formatter shows
 * `defaultMessage` when no catalogue or terminology overlay has the key.
 *
 * @since 0.0.1
 * @example
 * const title: MessageDescriptor = { id: 'shell.title', defaultMessage: 'Eventiva' };
 */
export interface MessageDescriptor {
    readonly id: string;
    readonly defaultMessage: string;
    readonly description?: string;
}

/**
 * Values for a message's ICU placeholders, keyed by placeholder name, such as `count` in a plural message.
 *
 * @since 0.0.1
 * @example
 * const values: MessageValues = { count: 3 };
 */
export type MessageValues = Readonly<Record<string, string | number | boolean | Date | null | undefined>>;

/**
 * The localisation service for one active locale. `format` interpolates ICU values and falls back to the
 * descriptor's en-GB default when a translation is missing; `@eventiva/integrations.formatjs` implements it.
 *
 * @since 0.0.1
 * @example
 * const title = (yield* I18n).format({ id: 'shell.title', defaultMessage: 'Eventiva' });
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
 * A terminology pack: a tenant-selected overlay that replaces message texts for a domain vocabulary or
 * operational profile, without changing keys. It has a non-empty trimmed id, a positive integer version, a locale
 * and the replacement messages. A `messages` key that is not a `MessageKey` fails decoding instead of being
 * silently dropped; unknown top-level fields are stripped, not rejected.
 *
 * @since 0.0.1
 * @example
 * const pack = Schema.decodeUnknownSync(TerminologyPack)({ id: 'jesip', version: 1, locale: 'en-GB', messages: { 'mdt.incident': 'Incident' } });
 */
export const TerminologyPack = Schema.Struct({
    id: Schema.NonEmptyTrimmedString,
    version: Schema.Int.pipe(Schema.positive()),
    locale: LocaleTag,
    messages: Schema.Record({ key: MessageKey, value: Schema.String }).annotations({
        parseOptions: { onExcessProperty: 'error' },
    }),
});
/**
 * A decoded terminology pack, as passed to a formatter to overlay its locale catalogue key by key.
 *
 * @since 0.0.1
 * @example
 * const overlay: TerminologyPack['messages'] = { 'mdt.incident': 'Incident' };
 */
export type TerminologyPack = typeof TerminologyPack.Type;

const ProfileVersion = Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER));

/** A calendar date, not an activation timestamp or proof that a source is current. */
const EffectiveDate = Schema.String.pipe(
    Schema.pattern(/^\d{4}-\d{2}-\d{2}$/),
    Schema.filter(
        /**
         * Reject impossible Gregorian dates without treating the calendar date as a time-zone instant. Explicit
         * leap-year arithmetic replaces `Date`, whose normalization would accept overflow days such as `2026-02-30`
         * and remap years below 100 into 1900-1999.
         *
         * @param value - A string that already matches `YYYY-MM-DD`.
         * @returns Whether the year is at least 1 and the day exists in that month of that year.
         */
        (value) => {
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
 * Descriptive provenance for a governed terminology profile: a terminology pack plus its authority, source,
 * source version, jurisdiction, effective date, licence or reuse basis, intended context and mapping confidence.
 * The id and every provenance field must be non-empty and already trimmed, the version is a positive safe integer,
 * the effective date is a real Gregorian `YYYY-MM-DD` date from year 1, and unknown fields fail decoding.
 * `mappingConfidence` is a descriptive assessment, not an invented official scale or a verification claim.
 * Decoding validates metadata, not authority, licensing, mapping quality, permission to select or activation.
 * Only tenant administrators select governed profiles; locale preference is separate.
 *
 * @since 0.0.1
 * @example
 * const governed = Schema.decodeUnknownSync(GovernedTerminologyPack)({ ...pack, authority, source, sourceVersion, jurisdiction, effectiveDate: '2026-11-17', licenceOrReuseBasis, intendedContext, mappingConfidence });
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
    mappingConfidence: Schema.NonEmptyTrimmedString,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded governed terminology pack; record a `TerminologyProfileReference` to its exact version wherever a
 * historical record depends on it.
 *
 * @since 0.0.1
 * @example
 * const reference: TerminologyProfileReference = { id: governed.id, version: governed.version };
 */
export type GovernedTerminologyPack = typeof GovernedTerminologyPack.Type;

/**
 * Exact, readonly profile identity for historical records: a non-empty trimmed id and a positive safe integer
 * version, with unknown fields rejected. Retain this version when tenant selection changes; never reinterpret it
 * as a moving "latest" alias. Storage must preserve the referenced revision; this schema does not enforce
 * persistence.
 *
 * @since 0.0.1
 * @example
 * const reference = Schema.decodeUnknownSync(TerminologyProfileReference)({ id: 'eventiva-training', version: 1 });
 */
export const TerminologyProfileReference = Schema.Struct({
    id: Schema.NonEmptyTrimmedString,
    version: ProfileVersion,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded profile reference, stored with a historical record in place of the pack it names.
 *
 * @since 0.0.1
 * @example
 * const historic: TerminologyProfileReference = { id: pack.id, version: pack.version };
 */
export type TerminologyProfileReference = typeof TerminologyProfileReference.Type;
