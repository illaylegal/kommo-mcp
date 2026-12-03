import type {
  EnrichmentContext,
  KommoCustomFieldDefinition,
  KommoEvent,
  KommoEventType,
} from '../kommo-api.js';
import { isoInZone } from './normalize.js';

/**
 * Normalizes Kommo events (GET /api/v4/events) for the model:
 *
 * - created_at becomes ISO 8601 in the account's business timezone;
 * - created_by, responsible users, pipelines and stages gain their names;
 * - custom-field changes gain the field's name;
 * - events touching a field in KOMMO_HIDDEN_FIELDS are dropped entirely
 *   (their value_before/value_after would otherwise leak the hidden value),
 *   and so is every custom-field change whose field cannot be resolved while
 *   hidden fields are configured by name or code (fail closed).
 */

export interface EventNormalizeOptions {
  context: EnrichmentContext;
  hiddenFields: Set<string>;
  /** Custom field definitions by id, merged over leads/contacts/companies; undefined if unavailable. */
  fields?: Map<number, KommoCustomFieldDefinition>;
}

type Raw = Record<string, unknown>;

const PER_FIELD_TYPE = /^custom_field_(\d+)_value_changed$/;

function userName(id: unknown, context: EnrichmentContext): string | undefined {
  if (typeof id !== 'number') return undefined;
  if (id === 0) return 'robot (automation/integration)';
  return context.users.get(id);
}

/** Field ids a custom-field event refers to (from its type and its values). */
function customFieldIds(event: KommoEvent): number[] | undefined {
  const ids = new Set<number>();
  const match = PER_FIELD_TYPE.exec(event.type ?? '');
  if (match) ids.add(Number(match[1]));
  let isFieldEvent = Boolean(match) || event.type === 'custom_field_value_changed';
  for (const item of [...(event.value_after ?? []), ...(event.value_before ?? [])]) {
    const value = (item as Raw | null)?.custom_field_value as Raw | undefined;
    if (value && typeof value === 'object') {
      isFieldEvent = true;
      if (typeof value.field_id === 'number') ids.add(value.field_id);
    }
  }
  return isFieldEvent ? [...ids] : undefined;
}

function needsDefinitions(hiddenFields: Set<string>): boolean {
  for (const entry of hiddenFields) if (!/^\d+$/.test(entry)) return true;
  return false;
}

export function isHiddenFieldEvent(event: KommoEvent, options: EventNormalizeOptions): boolean {
  const { hiddenFields, fields } = options;
  if (hiddenFields.size === 0) return false;
  const ids = customFieldIds(event);
  if (!ids) return false;
  // A field change we cannot attribute to a field cannot be proven safe.
  if (ids.length === 0) return true;
  for (const id of ids) {
    if (hiddenFields.has(String(id))) return true;
    if (!needsDefinitions(hiddenFields)) continue;
    const definition = fields?.get(id);
    if (!definition) return true;
    if (hiddenFields.has(definition.name.toLowerCase())) return true;
    if (definition.code && hiddenFields.has(definition.code.toLowerCase())) return true;
  }
  return false;
}

function normalizeValue(item: unknown, options: EventNormalizeOptions): unknown {
  if (!item || typeof item !== 'object') return item;
  const raw = item as Raw;
  const { context } = options;

  const status = raw.lead_status as Raw | undefined;
  if (status && typeof status === 'object') {
    const pipeline =
      typeof status.pipeline_id === 'number'
        ? context.pipelines.get(status.pipeline_id)
        : undefined;
    const stage = typeof status.id === 'number' ? pipeline?.statuses.get(status.id) : undefined;
    return {
      lead_status: {
        pipeline_id: status.pipeline_id,
        status_id: status.id,
        ...(pipeline ? { pipeline: pipeline.name } : {}),
        ...(stage ? { status: stage } : {}),
        ...(status.id === 142 ? { outcome: 'won' } : status.id === 143 ? { outcome: 'lost' } : {}),
      },
    };
  }

  const responsible = raw.responsible_user as Raw | undefined;
  if (responsible && typeof responsible === 'object') {
    const name = userName(responsible.id, context);
    return { responsible_user: { id: responsible.id, ...(name ? { name } : {}) } };
  }

  const field = raw.custom_field_value as Raw | undefined;
  if (field && typeof field === 'object') {
    const definition =
      typeof field.field_id === 'number' ? options.fields?.get(field.field_id) : undefined;
    const option =
      typeof field.enum_id === 'number'
        ? definition?.enums?.find((entry) => entry.id === field.enum_id)?.value
        : undefined;
    return {
      custom_field_value: {
        field_id: field.field_id,
        ...(definition ? { field: definition.name } : {}),
        value: field.text ?? option ?? null,
        ...(typeof field.enum_id === 'number' ? { enum_id: field.enum_id } : {}),
        ...(option && option !== field.text ? { option } : {}),
      },
    };
  }

  const deadline = raw.task_deadline as Raw | undefined;
  if (deadline && typeof deadline === 'object' && typeof deadline.timestamp === 'number') {
    return { task_deadline: isoInZone(deadline.timestamp, context.timezone) };
  }

  return raw;
}

function normalizeValues(values: unknown, options: EventNormalizeOptions): unknown[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  return values.map((item) => normalizeValue(item, options));
}

export function normalizeEvent(event: KommoEvent, options: EventNormalizeOptions): Raw {
  const { context } = options;
  const output: Raw = { id: event.id, type: event.type };
  const fieldMatch = PER_FIELD_TYPE.exec(event.type ?? '');
  if (fieldMatch) {
    const definition = options.fields?.get(Number(fieldMatch[1]));
    if (definition) output.field = definition.name;
  }
  if (event.entity_type !== undefined) output.entity_type = event.entity_type;
  if (event.entity_id !== undefined) output.entity_id = event.entity_id;
  const entity = event._embedded?.entity;
  if (entity && typeof entity.name === 'string') output.entity_name = entity.name;
  if (typeof event.created_at === 'number') {
    output.created_at = isoInZone(event.created_at, context.timezone);
  }
  if (event.created_by !== undefined) {
    output.created_by = event.created_by;
    const name = userName(event.created_by, context);
    if (name) output.created_by_user = name;
  }
  const before = normalizeValues(event.value_before, options);
  if (before) output.value_before = before;
  const after = normalizeValues(event.value_after, options);
  if (after) output.value_after = after;
  return output;
}

export function normalizeEventList(
  data: { _page?: number; _links?: { next?: unknown }; _embedded: { events: KommoEvent[] } },
  options: EventNormalizeOptions,
): Raw {
  const events = data?._embedded?.events ?? [];
  const visible = events.filter((event) => !isHiddenFieldEvent(event, options));
  const omitted = events.length - visible.length;
  return {
    ...(typeof data._page === 'number' ? { page: data._page } : {}),
    has_more: Boolean(data?._links?.next),
    count: visible.length,
    ...(omitted > 0 ? { omitted_hidden_field_events: omitted } : {}),
    events: visible.map((event) => normalizeEvent(event, options)),
  };
}

/** Drops per-field event types of hidden fields from the type catalogue. */
export function visibleEventTypes(
  types: KommoEventType[],
  options: Pick<EventNormalizeOptions, 'hiddenFields' | 'fields'>,
): KommoEventType[] {
  if (!Array.isArray(types)) return [];
  if (options.hiddenFields.size === 0) return types;
  return types.filter((entry) => {
    const match = PER_FIELD_TYPE.exec(String(entry.key ?? ''));
    if (!match) return true;
    return !isHiddenFieldEvent(
      { id: '', type: String(entry.key) },
      { ...options, context: { timezone: 'UTC', pipelines: new Map(), users: new Map() } },
    );
  });
}

/** Whether any event in the list is a custom-field change (so field names are worth loading). */
export function hasCustomFieldEvents(events: KommoEvent[]): boolean {
  return events.some((event) => customFieldIds(event) !== undefined);
}

interface StageRef {
  pipeline_id?: number;
  status_id?: number;
  pipeline?: string;
  status?: string;
  outcome?: 'won' | 'lost';
}

function stageOf(values: unknown, context: EnrichmentContext): StageRef | undefined {
  const raw = Array.isArray(values) ? (values[0] as Raw | undefined) : undefined;
  const normalized = normalizeValue(raw, {
    context,
    hiddenFields: new Set(),
  }) as Raw | undefined;
  return normalized?.lead_status as StageRef | undefined;
}

/**
 * Flattens lead_status_changed events into one row per move:
 * {lead_id, lead_name, at, by, from: {pipeline, status}, to: {pipeline, status}}.
 */
export function normalizeStageChanges(
  data: { _page?: number; _links?: { next?: unknown }; _embedded?: { events?: KommoEvent[] } },
  context: EnrichmentContext,
): Raw {
  const events = (data?._embedded?.events ?? []).filter(
    (event) => event.type === 'lead_status_changed',
  );
  return {
    ...(typeof data?._page === 'number' ? { page: data._page } : {}),
    has_more: Boolean(data?._links?.next),
    count: events.length,
    stage_changes: events.map((event) => {
      const name = event._embedded?.entity?.name;
      const by = userName(event.created_by, context);
      return {
        event_id: event.id,
        lead_id: event.entity_id,
        ...(typeof name === 'string' ? { lead_name: name } : {}),
        ...(typeof event.created_at === 'number'
          ? { at: isoInZone(event.created_at, context.timezone) }
          : {}),
        by_user_id: event.created_by,
        ...(by ? { by } : {}),
        from: stageOf(event.value_before, context) ?? null,
        to: stageOf(event.value_after, context) ?? null,
      };
    }),
  };
}
