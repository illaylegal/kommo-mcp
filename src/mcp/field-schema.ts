import fs from 'node:fs';
import type { KommoAPI, KommoCustomFieldDefinition, KommoEntityType } from '../kommo-api.js';
import { parseHiddenFields } from './normalize.js';

/**
 * Schema-aware custom field writes for leads, contacts and companies.
 *
 * Two layers decide what a write may contain:
 *
 * 1. The account's own Kommo schema (GET /api/v4/{entity}/custom_fields):
 *    field type, options, `required_statuses` and read-only system fields
 *    (tracking_data such as UTMs and ad IDs).
 * 2. Optional deployment rules (KOMMO_FIELD_RULES_FILE, JSON) for conventions
 *    Kommo cannot express, e.g. a free-text field that must hold a code from
 *    an internal nomenclature, in upper case. See field-rules.example.json.
 *
 * Every lookup uses the caller's own Kommo client; nothing leaves for any
 * other host. Anything that cannot be resolved without guessing raises a
 * FieldInputError that names the candidates, so the model can retry.
 */

export class FieldInputError extends Error {}

export interface FieldRule {
  /** Applied to text before validation and before it is written. */
  normalize?: 'upper' | 'lower' | 'trim';
  /** Allowed values: a list, or a map from value to a human label. */
  allowed?: string[] | Record<string, string>;
  /** Reject values outside `allowed` (default true when `allowed` is set). */
  strict?: boolean;
  /** Never written through the MCP. */
  read_only?: boolean;
  /** Text field that must hold a number (e.g. a budget kept as text). */
  format?: 'number';
  /** Short guidance shown to the model next to the field. */
  note?: string;
}

export type FieldRules = Partial<Record<KommoEntityType, Record<string, FieldRule>>>;

export const FIELD_RULES_MAX_BYTES = 512 * 1024;

/** Case-, accent- and homoglyph-insensitive key ("СNP" with Cyrillic С = "CNP"). */
const HOMOGLYPHS: Record<string, string> = {
  а: 'a',
  в: 'b',
  е: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  с: 'c',
  т: 't',
  у: 'y',
  х: 'x',
  і: 'i',
  ј: 'j',
  ѕ: 's',
};

export function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[авекмнорстухіјѕ]/g, (char) => HOMOGLYPHS[char] ?? char)
    .replace(/\s+/g, ' ');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates the rules file shape; throws with the offending path. */
export function parseFieldRules(text: string): FieldRules {
  const data: unknown = JSON.parse(text);
  if (!isRecord(data)) throw new Error('field rules must be a JSON object');
  const rules: FieldRules = {};
  for (const [entity, fields] of Object.entries(data)) {
    if (entity.startsWith('$')) continue; // "$comment" and similar
    if (entity !== 'leads' && entity !== 'contacts' && entity !== 'companies') {
      throw new Error(`field rules: unknown entity "${entity}"`);
    }
    if (!isRecord(fields)) throw new Error(`field rules: "${entity}" must be an object`);
    const out: Record<string, FieldRule> = {};
    for (const [name, rule] of Object.entries(fields)) {
      if (!isRecord(rule)) throw new Error(`field rules: ${entity}.${name} must be an object`);
      const { normalize, allowed, strict, read_only, format, note } = rule;
      if (normalize !== undefined && !['upper', 'lower', 'trim'].includes(normalize as string)) {
        throw new Error(`field rules: ${entity}.${name}.normalize must be upper, lower or trim`);
      }
      if (
        allowed !== undefined &&
        !(Array.isArray(allowed) && allowed.every((item) => typeof item === 'string')) &&
        !(isRecord(allowed) && Object.values(allowed).every((item) => typeof item === 'string'))
      ) {
        throw new Error(`field rules: ${entity}.${name}.allowed must be a list or a string map`);
      }
      if (format !== undefined && format !== 'number') {
        throw new Error(`field rules: ${entity}.${name}.format must be "number"`);
      }
      out[name] = {
        ...(normalize ? { normalize: normalize as FieldRule['normalize'] } : {}),
        ...(allowed ? { allowed: allowed as FieldRule['allowed'] } : {}),
        ...(typeof strict === 'boolean' ? { strict } : {}),
        ...(read_only === true ? { read_only: true } : {}),
        ...(format ? { format: 'number' as const } : {}),
        ...(typeof note === 'string' ? { note } : {}),
      };
    }
    rules[entity] = out;
  }
  return rules;
}

/** Rules file re-read when its modification time changes; no restart needed. */
class FieldRulesFile {
  private rules: FieldRules = {};
  private loadedMtimeMs = -1;
  private lastCheckMs = 0;

  constructor(private readonly path: string) {}

  get(): FieldRules {
    const now = Date.now();
    if (now - this.lastCheckMs < 2_000 && this.loadedMtimeMs !== -1) return this.rules;
    this.lastCheckMs = now;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.path);
    } catch {
      if (this.loadedMtimeMs !== -2) console.error(`field rules file ${this.path} not found`);
      this.loadedMtimeMs = -2;
      this.rules = {};
      return this.rules;
    }
    if (stat.mtimeMs === this.loadedMtimeMs) return this.rules;
    this.loadedMtimeMs = stat.mtimeMs;
    try {
      if (stat.size > FIELD_RULES_MAX_BYTES) throw new Error('file too large');
      this.rules = parseFieldRules(fs.readFileSync(this.path, 'utf8'));
    } catch (error) {
      // Fail closed on writes would block all edits; ignore the rules and say so.
      console.error(`field rules file ${this.path} ignored: ${(error as Error).message}`);
      this.rules = {};
    }
    return this.rules;
  }
}

let rulesFile: FieldRulesFile | undefined;
let rulesOverride: FieldRules | undefined;

/** Test hook: fixed rules instead of KOMMO_FIELD_RULES_FILE. */
export function setFieldRulesForTesting(rules: FieldRules | undefined): void {
  rulesOverride = rules;
}

export function currentFieldRules(): FieldRules {
  if (rulesOverride) return rulesOverride;
  const path = process.env.KOMMO_FIELD_RULES_FILE;
  if (!path) return {};
  if (!rulesFile || (rulesFile as unknown as { path: string }).path !== path) {
    rulesFile = new FieldRulesFile(path);
  }
  return rulesFile.get();
}

export function ruleFor(
  rules: FieldRules,
  entityType: KommoEntityType,
  field: KommoCustomFieldDefinition,
): FieldRule | undefined {
  const byEntity = rules[entityType];
  if (!byEntity) return undefined;
  const keys = [String(field.id), fold(field.name), ...(field.code ? [fold(field.code)] : [])];
  for (const [key, rule] of Object.entries(byEntity)) {
    if (keys.includes(key.trim()) || keys.includes(fold(key))) return rule;
  }
  return undefined;
}

/** Kommo system fields that must not be overwritten by a model. */
export function isReadOnly(field: KommoCustomFieldDefinition, rule?: FieldRule): boolean {
  return (
    rule?.read_only === true || field.type === 'tracking_data' || field.group_id === 'statistic'
  );
}

function allowedEntries(rule: FieldRule): Array<[string, string | undefined]> {
  if (!rule.allowed) return [];
  return Array.isArray(rule.allowed)
    ? rule.allowed.map((value) => [value, undefined])
    : Object.entries(rule.allowed);
}

export function visibleDefinitions(
  fields: KommoCustomFieldDefinition[],
  hidden: Set<string> = parseHiddenFields(process.env.KOMMO_HIDDEN_FIELDS),
): KommoCustomFieldDefinition[] {
  return fields.filter(
    (field) =>
      !hidden.has(String(field.id)) &&
      !hidden.has(field.name.toLowerCase()) &&
      !(field.code && hidden.has(field.code.toLowerCase())),
  );
}

export function findField(
  definitions: KommoCustomFieldDefinition[],
  key: string,
  entityType: KommoEntityType,
): KommoCustomFieldDefinition {
  const wanted = fold(key);
  const matches = definitions.filter(
    (field) =>
      String(field.id) === key.trim() ||
      fold(field.name) === wanted ||
      (field.code !== null && field.code !== undefined && fold(field.code) === wanted),
  );
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    const close = definitions
      .filter((field) => fold(field.name).includes(wanted) || wanted.includes(fold(field.name)))
      .slice(0, 5)
      .map((field) => `"${field.name}"`);
    throw new FieldInputError(
      `Custom field "${key}" not found in ${entityType}.` +
        (close.length > 0 ? ` Did you mean ${close.join(', ')}?` : '') +
        ' Use get_custom_fields.',
    );
  }
  throw new FieldInputError(
    `Field "${key}" is ambiguous: ${matches.map((field) => `${field.name} (id ${field.id})`).join('; ')}. Use the ID.`,
  );
}

function enumId(field: KommoCustomFieldDefinition, value: unknown): number {
  const options = field.enums ?? [];
  const match =
    typeof value === 'number'
      ? options.find((option) => option.id === value)
      : options.find((option) => fold(option.value) === fold(String(value)));
  if (!match) {
    throw new FieldInputError(
      `"${field.name}" does not accept "${String(value)}". Options: ${options.map((option) => option.value).join(', ')}.`,
    );
  }
  return match.id;
}

/**
 * Number from a JS number or a string in either notation: "1500", "1500.5",
 * "1.500,50 €", "1,500.50". A lone separator followed by exactly three digits
 * ("1.500", "1,500") is read as a thousands separator, as in es-ES/ca-ES.
 */
export function parseNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  let text = value.replace(/[\s\u00a0€$]/g, '').replace(/eur$/i, '');
  if (!/^[-+]?[\d.,]+$/.test(text)) return undefined;
  const lastDot = text.lastIndexOf('.');
  const lastComma = text.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const decimal = lastDot > lastComma ? '.' : ',';
    const thousands = decimal === '.' ? ',' : '.';
    text = text.split(thousands).join('').replace(decimal, '.');
  } else {
    const sep = lastDot >= 0 ? '.' : lastComma >= 0 ? ',' : '';
    if (sep) {
      const parts = text.split(sep);
      const thousands = parts.length > 2 || parts[parts.length - 1].length === 3;
      text = thousands ? parts.join('') : parts.join('.');
    }
  }
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

async function toUnixSeconds(
  api: KommoAPI,
  value: unknown,
  field: KommoCustomFieldDefinition,
): Promise<number> {
  if (typeof value === 'number') return value > 1e11 ? Math.floor(value / 1000) : value;
  if (typeof value === 'string') {
    const text = value.trim();
    // A bare calendar date is midnight in the account's business timezone.
    if (/^\d{4}-\d{2}-\d{2}$/.test(text) && typeof api.calendarRange === 'function') {
      const range = await api.calendarRange(text);
      if (typeof range.from === 'number') return range.from;
    }
    const european = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
    if (european) {
      const iso = `${european[3]}-${european[2].padStart(2, '0')}-${european[1].padStart(2, '0')}`;
      return toUnixSeconds(api, iso, field);
    }
    const ms = Date.parse(text);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  throw new FieldInputError(
    `"${field.name}" expects a date (YYYY-MM-DD, DD/MM/YYYY, ISO 8601 date-time or Unix time).`,
  );
}

function applyTextRule(
  field: KommoCustomFieldDefinition,
  rule: FieldRule | undefined,
  raw: string,
) {
  let text = raw.trim();
  if (rule?.normalize === 'upper') text = text.toUpperCase();
  if (rule?.normalize === 'lower') text = text.toLowerCase();
  if (rule?.format === 'number' && parseNumber(text) === undefined) {
    throw new FieldInputError(`"${field.name}" expects a number, got "${raw}".`);
  }
  const allowed = rule ? allowedEntries(rule) : [];
  if (allowed.length > 0) {
    const match = allowed.find(([value]) => fold(value) === fold(text));
    if (match) return match[0];
    if (rule?.strict !== false) {
      const wanted = fold(text);
      const close = allowed
        .filter(([value]) => fold(value).startsWith(wanted.slice(0, 3)))
        .slice(0, 8)
        .map(([value, label]) => (label ? `${value} (${label})` : value));
      throw new FieldInputError(
        `"${field.name}" does not accept "${raw}".` +
          (close.length > 0 ? ` Close matches: ${close.join('; ')}.` : '') +
          ` Use get_custom_fields with field "${field.name}" for the full list.`,
      );
    }
  }
  return text;
}

const MULTITEXT_TYPES = ['WORK', 'WORKDD', 'MOB', 'FAX', 'HOME', 'OTHER', 'PRIV'];

async function fieldValues(
  api: KommoAPI,
  field: KommoCustomFieldDefinition,
  rule: FieldRule | undefined,
  value: unknown,
): Promise<unknown> {
  if (value === null) return null; // clears the field
  switch (field.type) {
    case 'select':
    case 'radiobutton':
      return [{ enum_id: enumId(field, value) }];
    case 'multiselect': {
      const list = Array.isArray(value) ? value : [value];
      return list.map((item) => ({ enum_id: enumId(field, item) }));
    }
    case 'checkbox': {
      const truthy = ['true', 'yes', 'si', 'sí', '1', 'x'];
      const falsy = ['false', 'no', '0', ''];
      if (typeof value === 'boolean') return [{ value }];
      if (typeof value === 'string' && truthy.includes(fold(value))) return [{ value: true }];
      if (typeof value === 'string' && falsy.includes(fold(value))) return [{ value: false }];
      throw new FieldInputError(`"${field.name}" expects true or false.`);
    }
    case 'numeric':
    case 'monetary':
    case 'price': {
      const number = parseNumber(value);
      if (number === undefined) throw new FieldInputError(`"${field.name}" expects a number.`);
      return [{ value: number }];
    }
    case 'date':
    case 'date_time':
    case 'birthday':
      return [{ value: await toUnixSeconds(api, value, field) }];
    case 'multitext': {
      // Phone / e-mail: "value" or {value, type: "WORK"|"MOB"|...}; default WORK.
      const list = Array.isArray(value) ? value : [value];
      return list.map((item) => {
        if (isRecord(item) && typeof item.value === 'string') {
          const code = String(item.type ?? item.enum_code ?? 'WORK').toUpperCase();
          if (!MULTITEXT_TYPES.includes(code)) {
            throw new FieldInputError(
              `"${field.name}" type must be one of ${MULTITEXT_TYPES.join(', ')}.`,
            );
          }
          return { value: item.value.trim(), enum_code: code };
        }
        if (typeof item !== 'string' && typeof item !== 'number') {
          throw new FieldInputError(`"${field.name}" expects text or {value, type}.`);
        }
        return { value: String(item).trim(), enum_code: 'WORK' };
      });
    }
    case 'text':
    case 'textarea':
    case 'url':
    case 'streetaddress': {
      if (typeof value !== 'string' && typeof value !== 'number') {
        throw new FieldInputError(`"${field.name}" expects text.`);
      }
      return [{ value: applyTextRule(field, rule, String(value)) }];
    }
    default: {
      // smart_address, legal_entity, chained_list, items, file, ...: pass
      // structured values through unchanged; plain text becomes {value}.
      const list = Array.isArray(value) ? value : [value];
      return list.map((item) => (isRecord(item) ? item : { value: String(item) }));
    }
  }
}

export interface ResolvedCustomFields {
  values: Array<{ field_id: number; values: unknown }>;
  /** Field name -> value as written (option labels, normalized text). */
  applied: Record<string, unknown>;
}

/**
 * Turns {"Field name | code | id": value} into Kommo custom_fields_values for
 * the given entity type, validated against the account's schema and rules.
 */
export async function resolveCustomFields(
  api: KommoAPI,
  entityType: KommoEntityType,
  input: unknown,
): Promise<ResolvedCustomFields | undefined> {
  if (input === undefined) return undefined;
  if (!isRecord(input)) {
    throw new FieldInputError('custom_fields must be an object {"Field name": value}.');
  }
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  const definitions = visibleDefinitions(await api.getCustomFields(entityType));
  const rules = currentFieldRules();
  const values: ResolvedCustomFields['values'] = [];
  const applied: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    const field = findField(definitions, key, entityType);
    const rule = ruleFor(rules, entityType, field);
    if (isReadOnly(field, rule)) {
      throw new FieldInputError(`"${field.name}" is read-only (system or tracking field).`);
    }
    if (values.some((entry) => entry.field_id === field.id)) {
      throw new FieldInputError(`Field "${field.name}" given more than once.`);
    }
    const written = await fieldValues(api, field, rule, value);
    values.push({ field_id: field.id, values: written });
    applied[field.name] = describeWritten(field, written);
  }
  return { values, applied };
}

function describeWritten(field: KommoCustomFieldDefinition, written: unknown): unknown {
  if (written === null) return null;
  const list = (written as Array<Record<string, unknown>>).map((item) => {
    if (typeof item.enum_id === 'number') {
      return field.enums?.find((option) => option.id === item.enum_id)?.value ?? item.enum_id;
    }
    return item.value;
  });
  return list.length === 1 ? list[0] : list;
}

function hasValue(entry: { values?: unknown } | undefined): boolean {
  if (!entry) return false;
  const list = entry.values;
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some((item) => {
    if (!isRecord(item)) return false;
    if (typeof item.enum_id === 'number') return true;
    const value = item.value;
    return value !== undefined && value !== null && value !== '' && value !== false;
  });
}

/**
 * Names of fields that Kommo marks as required for the target stage and that
 * would still be empty after the write. Kommo enforces `required_statuses`
 * only in its web UI; the API accepts the move, so the MCP checks it here.
 * Checkboxes count as filled only when ticked, as in the UI.
 */
export function missingRequiredFields(
  definitions: KommoCustomFieldDefinition[],
  target: { pipelineId?: number; statusId: number },
  current: Array<{ field_id?: number; values?: unknown }> | undefined,
  written: Array<{ field_id: number; values: unknown }> | undefined,
): string[] {
  const missing: string[] = [];
  for (const field of definitions) {
    const required = (field.required_statuses ?? []).some(
      (stage) =>
        stage.status_id === target.statusId &&
        (target.pipelineId === undefined || stage.pipeline_id === target.pipelineId),
    );
    if (!required) continue;
    const update = written?.find((entry) => entry.field_id === field.id);
    const filled = update
      ? hasValue(update)
      : hasValue(current?.find((entry) => entry.field_id === field.id));
    if (!filled) missing.push(field.name);
  }
  return missing;
}

/** Full description of one field for get_custom_fields(field=...). */
export async function describeField(
  api: KommoAPI,
  entityType: KommoEntityType,
  key: string,
): Promise<Record<string, unknown>> {
  const definitions = visibleDefinitions(await api.getCustomFields(entityType));
  const field = findField(definitions, key, entityType);
  const rule = ruleFor(currentFieldRules(), entityType, field);
  let requiredIn: unknown[] | undefined;
  if (field.required_statuses && field.required_statuses.length > 0) {
    const pipelines = await api.getPipelines().catch(() => undefined);
    const list = pipelines?._embedded?.pipelines ?? [];
    requiredIn = field.required_statuses.map((stage) => {
      const pipeline = list.find((item) => item.id === stage.pipeline_id);
      const status = pipeline?._embedded?.statuses?.find((item) => item.id === stage.status_id);
      return {
        pipeline: pipeline?.name ?? stage.pipeline_id,
        stage: status?.name ?? stage.status_id,
        pipeline_id: stage.pipeline_id,
        status_id: stage.status_id,
      };
    });
  }
  const allowed = rule ? allowedEntries(rule) : [];
  return {
    entity_type: entityType,
    id: field.id,
    name: field.name,
    type: field.type,
    ...(field.code ? { code: field.code } : {}),
    writable: !isReadOnly(field, rule),
    ...(field.is_api_only ? { api_only: true } : {}),
    ...(field.enums && field.enums.length > 0
      ? { options: field.enums.map((option) => option.value) }
      : {}),
    ...(rule?.normalize ? { normalize: rule.normalize } : {}),
    ...(rule?.format ? { format: rule.format } : {}),
    ...(allowed.length > 0
      ? {
          allowed_values: Object.fromEntries(allowed.map(([value, label]) => [value, label ?? ''])),
          strict: rule?.strict !== false,
        }
      : {}),
    ...(rule?.note ? { note: rule.note } : {}),
    ...(requiredIn ? { required_in_stages: requiredIn } : {}),
  };
}
