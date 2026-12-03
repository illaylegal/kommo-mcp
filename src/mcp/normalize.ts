import type { EnrichmentContext, KommoEntityType } from '../kommo-api.js';

/**
 * Normalizes Kommo leads, contacts and companies into a flat, typed shape for
 * the model:
 *
 * - timestamps become ISO 8601 in the account's business timezone;
 * - pipeline, stage and user IDs gain their names;
 * - custom fields are keyed by field name and typed by field type (dates,
 *   numbers, booleans, option labels, phones/emails as {value, type});
 * - tracking/UTM fields are grouped under `tracking`;
 * - embedded tags/contacts/companies/leads become short lists; `_links` and
 *   other transport noise are dropped.
 *
 * Fields listed in KOMMO_HIDDEN_FIELDS (IDs or exact names) are removed before
 * anything reaches the model.
 */

export interface NormalizeOptions {
  context: EnrichmentContext;
  hiddenFields?: Set<string>;
}

interface RawValue {
  value?: unknown;
  enum_id?: number;
  enum_code?: string;
}

interface RawField {
  field_id?: number;
  field_name?: string;
  field_code?: string | null;
  field_type?: string;
  values?: RawValue[] | null;
}

type Raw = Record<string, unknown>;

export function parseHiddenFields(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

function zonedParts(epochSeconds: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(epochSeconds * 1000))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  ) as Record<string, string>;
  return parts;
}

export function isoInZone(epochSeconds: number, timeZone: string, dateOnly = false): string {
  const p = zonedParts(epochSeconds, timeZone);
  const date = `${p.year}-${p.month}-${p.day}`;
  if (dateOnly) return date;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const offsetMinutes = Math.round((asUtc - epochSeconds * 1000) / 60_000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `${date}T${p.hour}:${p.minute}:${p.second}${offset}`;
}

function toEpoch(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function typedValue(field: RawField, entry: RawValue, timeZone: string): unknown {
  const value = entry.value;
  switch (field.field_type) {
    case 'numeric':
    case 'price':
    case 'monetary': {
      const number = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(number) ? number : value;
    }
    case 'checkbox':
      return value === true || value === 1 || value === '1' || value === 'true';
    case 'date':
    case 'birthday': {
      const epoch = toEpoch(value);
      return epoch === undefined ? value : isoInZone(epoch, timeZone, true);
    }
    case 'date_time': {
      const epoch = toEpoch(value);
      return epoch === undefined ? value : isoInZone(epoch, timeZone);
    }
    case 'multitext':
      return entry.enum_code ? { value, type: entry.enum_code } : { value };
    default:
      return value;
  }
}

const MULTI_VALUE_TYPES = new Set(['multiselect', 'multitext', 'chained_list', 'category']);

function hidden(field: RawField, hiddenFields?: Set<string>): boolean {
  if (!hiddenFields || hiddenFields.size === 0) return false;
  return (
    (field.field_id !== undefined && hiddenFields.has(String(field.field_id))) ||
    (field.field_name !== undefined && hiddenFields.has(field.field_name.toLowerCase())) ||
    (typeof field.field_code === 'string' && hiddenFields.has(field.field_code.toLowerCase()))
  );
}

export function normalizeCustomFields(
  fields: RawField[] | null | undefined,
  options: NormalizeOptions,
): { custom_fields?: Record<string, unknown>; tracking?: Record<string, unknown> } {
  const custom: Record<string, unknown> = {};
  const tracking: Record<string, unknown> = {};
  for (const field of fields ?? []) {
    if (hidden(field, options.hiddenFields)) continue;
    const values = (field.values ?? []).map((entry) =>
      typedValue(field, entry, options.context.timezone),
    );
    if (values.length === 0) continue;
    const target = field.field_type === 'tracking_data' ? tracking : custom;
    const base = field.field_name ?? `field ${field.field_id ?? '?'}`;
    const key = base in target ? `${base} [${field.field_id}]` : base;
    target[key] =
      values.length === 1 && !MULTI_VALUE_TYPES.has(field.field_type ?? '') ? values[0] : values;
  }
  return {
    ...(Object.keys(custom).length > 0 ? { custom_fields: custom } : {}),
    ...(Object.keys(tracking).length > 0 ? { tracking } : {}),
  };
}

const TIMESTAMP_KEYS = new Set([
  'created_at',
  'updated_at',
  'closed_at',
  'closest_task_at',
  'complete_till',
]);
const USER_KEYS: Record<string, string> = {
  responsible_user_id: 'responsible_user',
  created_by: 'created_by_user',
  updated_by: 'updated_by_user',
};
const DROPPED_KEYS = new Set(['_links', 'account_id', 'custom_fields_values', '_embedded']);

function userName(id: unknown, context: EnrichmentContext): string | undefined {
  if (typeof id !== 'number') return undefined;
  if (id === 0) return 'robot (automation/integration)';
  return context.users.get(id);
}

function embeddedList(value: unknown, pick: (item: Raw) => unknown): unknown[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.map((item) => pick((item ?? {}) as Raw));
}

export function normalizeEntity(
  entityType: KommoEntityType,
  raw: Raw,
  options: NormalizeOptions,
): Raw {
  const { context } = options;
  const output: Raw = { entity_type: entityType.slice(0, -1).replace(/ie$/, 'y') };
  for (const [key, value] of Object.entries(raw)) {
    if (DROPPED_KEYS.has(key)) continue;
    if (TIMESTAMP_KEYS.has(key)) {
      const epoch = toEpoch(value);
      output[key] = epoch === undefined ? null : isoInZone(epoch, context.timezone);
      continue;
    }
    output[key] = value;
    if (key in USER_KEYS) {
      const name = userName(value, context);
      if (name) output[USER_KEYS[key]] = name;
    }
  }
  if (typeof raw.pipeline_id === 'number') {
    const pipeline = context.pipelines.get(raw.pipeline_id);
    if (pipeline) {
      output.pipeline = pipeline.name;
      if (typeof raw.status_id === 'number') {
        const status = pipeline.statuses.get(raw.status_id);
        if (status) output.status = status;
      }
    }
  }
  if (raw.status_id === 142) output.outcome = 'won';
  else if (raw.status_id === 143) output.outcome = 'lost';

  Object.assign(
    output,
    normalizeCustomFields(raw.custom_fields_values as RawField[] | undefined, options),
  );

  const embedded = (raw._embedded ?? {}) as Raw;
  const tags = embeddedList(embedded.tags, (tag) => tag.name);
  if (tags) output.tags = tags;
  const contacts = embeddedList(embedded.contacts, (contact) =>
    contact.is_main ? { id: contact.id, is_main: true } : { id: contact.id },
  );
  if (contacts) output.contacts = contacts;
  const companies = embeddedList(embedded.companies, (company) => ({ id: company.id }));
  if (companies) output.companies = companies;
  const leads = embeddedList(embedded.leads, (lead) => ({ id: lead.id }));
  if (leads) output.leads = leads;
  const lossReason = embeddedList(embedded.loss_reason, (reason) => reason.name);
  if (lossReason) output.loss_reason = lossReason[0];
  return output;
}

/** Normalizes a Kommo list response ({_page, _embedded: {leads: [...]}}) or a single entity. */
export function normalizeResponse(
  entityType: KommoEntityType,
  data: unknown,
  options: NormalizeOptions,
): unknown {
  if (!data || typeof data !== 'object') return data;
  const raw = data as Raw;
  const embedded = raw._embedded as Raw | undefined;
  const list = embedded?.[entityType];
  if (Array.isArray(list)) {
    return {
      ...(typeof raw._page === 'number' ? { page: raw._page } : {}),
      has_more: Boolean((raw._links as Raw | undefined)?.next),
      count: list.length,
      [entityType]: list.map((item) => normalizeEntity(entityType, item as Raw, options)),
    };
  }
  if ('id' in raw) return normalizeEntity(entityType, raw, options);
  return data;
}
