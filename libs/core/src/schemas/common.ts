/**
 * Common Effect Schema validators for domain values.
 * Re-exports branded types + provides composite schemas for shared fields.
 */
import * as Schema from 'effect/Schema';

// ─── Branded types (single source of truth) ───
export {
  TenantId,
  EntityId,
  TypeIdString,
  IsoDateTime,
  EmailAddress,
  PhoneNumber,
  CurrencyAmount,
  CurrencyCode,
  DateTime,
} from '../types/branded.js';

// ─── Enums ───
export {
  EventStatusSchema,
  VenueStatusSchema,
  VendorCategorySchema,
} from '../types/enums.js';

// ─── Composite schemas for common patterns ───

/**
 * Base entity record schema — the wire format every entity shares.
 */
export const BaseEntityRecord = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  deletedAt: Schema.optional(Schema.String),
});

/**
 * Contact info schema — reusable for vendor contacts, venue managers, etc.
 */
export const ContactInfo = Schema.Struct({
  email: Schema.String,
  phone: Schema.optional(Schema.String),
  name: Schema.String,
});

/**
 * Address schema — for venue locations, vendor offices, etc.
 */
export const Address = Schema.Struct({
  line1: Schema.String,
  line2: Schema.optional(Schema.String),
  city: Schema.String,
  state: Schema.optional(Schema.String),
  postalCode: Schema.String,
  country: Schema.String,
});

/**
 * Money schema — amount + currency pair.
 */
export const Money = Schema.Struct({
  amount: Schema.Number,
  currency: Schema.String,
});

/**
 * Date range schema — for scheduling, availability, etc.
 */
export const DateRange = Schema.Struct({
  start: Schema.String,
  end: Schema.String,
});
