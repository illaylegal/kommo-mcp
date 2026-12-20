import fs from 'node:fs';
import type { KommoAPI, KommoCustomFieldDefinition, KommoEntityType } from '../kommo-api.js';
import { parseHiddenFields } from './normalize.js';
import { einaProcessTypes } from '../eina.js';
import {
  runValidator,
  VALIDATOR_KINDS,
  ValidationError,
  type ValidationContext,
  type ValidatorKind,
} from './field-validators.js';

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
  /** Real-value check, see field-validators.ts. */
  validate?: ValidatorKind;
  /** Related fields (ID, name or code) of the same entity used by `validate`. */
  context?: { country?: string; legal_form?: string; province?: string };
  /** Numeric bounds (number fields or text with format "number"). */
  min?: number;
  min_exclusive?: number;
  /** Value must not exceed this other numeric field of the same entity. */
  max_field?: string;
  /** Live source of `allowed` (static `allowed` is the fallback). */
  allowed_from?: 'eina_process_types';
  /** Set at run time when the live source failed and there is no fallback. */
  unavailable?: string;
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
      const { validate, context, min, min_exclusive, max_field } = rule;
      if (validate !== undefined && !VALIDATOR_KINDS.includes(validate as ValidatorKind)) {
        throw new Error(
          `field rules: ${entity}.${name}.validate must be one of ${VALIDATOR_KINDS.join(', ')}`,
        );
      }
      if (
        context !== undefined &&
        (!isRecord(context) ||
          !Object.entries(context).every(
            ([key, value]) =>
              ['country', 'legal_form', 'province'].includes(key) && typeof value === 'string',
          ))
      ) {
        throw new Error(
          `field rules: ${entity}.${name}.context takes country, legal_form, province (field names)`,
        );
      }
      for (const [key, value] of Object.entries({ min, min_exclusive })) {
        if (value !== undefined && typeof value !== 'number') {
          throw new Error(`field rules: ${entity}.${name}.${key} must be a number`);
        }
      }
      if (rule.allowed_from !== undefined && rule.allowed_from !== 'eina_process_types') {
        throw new Error(`field rules: ${entity}.${name}.allowed_from must be "eina_process_types"`);
      }
      if (max_field !== undefined && typeof max_field !== 'string') {
        throw new Error(`field rules: ${entity}.${name}.max_field must be a field name`);
      }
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
        ...(validate ? { validate: validate as ValidatorKind } : {}),
        ...(context ? { context: context as FieldRule['context'] } : {}),
        ...(typeof min === 'number' ? { min } : {}),
        ...(typeof min_exclusive === 'number' ? { min_exclusive } : {}),
        ...(typeof max_field === 'string' ? { max_field } : {}),
        ...(rule.allowed_from ? { allowed_from: 'eina_process_types' as const } : {}),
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

/**
 * Rules with live sources resolved: `allowed_from` replaces `allowed` with
 * l'Eina's catalogue; when l'Eina cannot be read, the static `allowed` stays,
 * and without one the field is marked unavailable (writes refused).
 */
export async function effectiveRules(rules: FieldRules = currentFieldRules()): Promise<FieldRules> {
  const live = Object.values(rules).some((fields) =>
    Object.values(fields ?? {}).some((rule) => rule.allowed_from),
  );
  if (!live) return rules;
  let skus: Record<string, string> | undefined;
  let failure: string | undefined;
  try {
    skus = await einaProcessTypes();
  } catch (error) {
    failure = (error as Error).message;
  }
  const out: FieldRules = {};
  for (const [entity, fields] of Object.entries(rules) as Array<
    [KommoEntityType, Record<string, FieldRule>]
  >) {
    out[entity] = Object.fromEntries(
      Object.entries(fields).map(([key, rule]) => {
        if (!rule.allowed_from) return [key, rule];
        if (skus) return [key, { ...rule, allowed: skus }];
        if (rule.allowed) return [key, rule];
        return [key, { ...rule, unavailable: failure ?? 'live source unavailable' }];
      }),
    );
  }
  return out;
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
  if (rule?.unavailable) {
    throw new FieldInputError(
      `"${field.name}" cannot be verified right now (${rule.unavailable}); not written.`,
    );
  }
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
  options: { loadCurrent?: () => Promise<RawFieldValues | undefined> } = {},
): Promise<ResolvedCustomFields | undefined> {
  if (input === undefined) return undefined;
  if (!isRecord(input)) {
    throw new FieldInputError('custom_fields must be an object {"Field name": value}.');
  }
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  const definitions = visibleDefinitions(await api.getCustomFields(entityType));
  const rules = await effectiveRules();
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

  // Real-value checks that may need related fields (country, legal form, ...).
  const checks = fieldsToCheck(definitions, rules, entityType, values);
  if (checks.length > 0) {
    const needsCurrent = checks.some(
      ({ field, rule }) =>
        rule.context || rule.max_field || !values.some((entry) => entry.field_id === field.id),
    );
    const current = needsCurrent && options.loadCurrent ? await options.loadCurrent() : undefined;
    const view = valueView(definitions, current, values);
    const errors: string[] = [];
    for (const { field, rule } of checks) {
      const written = values.find((entry) => entry.field_id === field.id);
      const result = checkFieldValue(definitions, entityType, field, rule, view);
      if (typeof result === 'object') {
        errors.push(written ? result.error : `${result.error} (current value)`);
        continue;
      }
      // Store the canonical form (e.g. tax ID without spaces).
      if (written && typeof result === 'string' && Array.isArray(written.values)) {
        const [first] = written.values as Array<Record<string, unknown>>;
        if (first && typeof first.value === 'string' && first.value !== result) {
          first.value = result;
          applied[field.name] = result;
        }
      }
    }
    if (errors.length > 0) throw new FieldInputError(errors.join(' '));
  }
  return { values, applied };
}

export type RawFieldValues = Array<{ field_id?: number; values?: unknown }>;

interface RuleCheck {
  field: KommoCustomFieldDefinition;
  rule: FieldRule;
}

function hasChecks(rule: FieldRule | undefined): rule is FieldRule {
  return Boolean(
    rule &&
    (rule.validate ||
      (rule.allowed && rule.strict !== false) ||
      rule.unavailable ||
      rule.format === 'number' ||
      rule.min !== undefined ||
      rule.min_exclusive !== undefined ||
      rule.max_field !== undefined),
  );
}

function referencedKeys(rule: FieldRule): string[] {
  return [
    ...(rule.context ? Object.values(rule.context) : []),
    ...(rule.max_field ? [rule.max_field] : []),
  ].filter((key): key is string => typeof key === 'string');
}

/** Written fields with checks, plus fields whose checks depend on a written field. */
function fieldsToCheck(
  definitions: KommoCustomFieldDefinition[],
  rules: FieldRules,
  entityType: KommoEntityType,
  written: Array<{ field_id: number }> | undefined,
): RuleCheck[] {
  const writtenIds = new Set((written ?? []).map((entry) => entry.field_id));
  const checks: RuleCheck[] = [];
  for (const field of definitions) {
    const rule = ruleFor(rules, entityType, field);
    if (!hasChecks(rule)) continue;
    if (written === undefined || writtenIds.has(field.id)) {
      checks.push({ field, rule });
      continue;
    }
    const dependsOnWrite = referencedKeys(rule).some((key) => {
      try {
        return writtenIds.has(findField(definitions, key, entityType).id);
      } catch {
        return false;
      }
    });
    if (dependsOnWrite) checks.push({ field, rule });
  }
  return checks;
}

/** Text of each field after the write: written value, else current value. */
function valueView(
  definitions: KommoCustomFieldDefinition[],
  current: RawFieldValues | undefined,
  written: Array<{ field_id: number; values: unknown }> | undefined,
): Map<number, string | undefined> {
  const view = new Map<number, string | undefined>();
  const first = (values: unknown, field: KommoCustomFieldDefinition | undefined) => {
    if (!Array.isArray(values) || values.length === 0) return undefined;
    const item = values[0] as Record<string, unknown>;
    if (typeof item.enum_id === 'number' && item.value === undefined) {
      return field?.enums?.find((option) => option.id === item.enum_id)?.value;
    }
    const value = item.value;
    return value === undefined || value === null || value === '' ? undefined : String(value);
  };
  for (const entry of current ?? []) {
    if (typeof entry.field_id !== 'number') continue;
    const field = definitions.find((item) => item.id === entry.field_id);
    view.set(entry.field_id, first(entry.values, field));
  }
  for (const entry of written ?? []) {
    const field = definitions.find((item) => item.id === entry.field_id);
    view.set(entry.field_id, entry.values === null ? undefined : first(entry.values, field));
  }
  return view;
}

/** Canonical text when valid (undefined when empty), or {error}. */
function checkFieldValue(
  definitions: KommoCustomFieldDefinition[],
  entityType: KommoEntityType,
  field: KommoCustomFieldDefinition,
  rule: FieldRule,
  view: Map<number, string | undefined>,
): string | undefined | { error: string } {
  const text = view.get(field.id);
  if (text === undefined) return undefined; // empty: presence is the stage check's job
  const related = (key: string | undefined) =>
    key === undefined ? undefined : view.get(findField(definitions, key, entityType).id);
  let canonical: string = text.trim().replace(/\s+/g, ' ');
  if (rule.normalize === 'upper') canonical = canonical.toUpperCase();
  if (rule.normalize === 'lower') canonical = canonical.toLowerCase();
  try {
    if (rule.unavailable) {
      throw new ValidationError(`cannot be verified right now (${rule.unavailable}).`);
    }
    if (rule.allowed && rule.strict !== false) {
      const wanted = fold(text);
      const match = allowedEntries(rule).find(([value]) => fold(value) === wanted);
      if (!match) throw new ValidationError(`"${text}" is not an allowed value.`);
      canonical = match[0];
    }
    if (rule.format === 'number' && parseNumber(text) === undefined) {
      throw new ValidationError(`"${text}" is not a number.`);
    }
    if (rule.validate) {
      const context: ValidationContext = {
        country: related(rule.context?.country),
        legalForm: related(rule.context?.legal_form),
        province: related(rule.context?.province),
      };
      canonical = runValidator(rule.validate, canonical, context);
    }
    if (rule.min !== undefined || rule.min_exclusive !== undefined || rule.max_field) {
      const number = parseNumber(text);
      if (number === undefined) throw new ValidationError(`"${text}" is not a number.`);
      if (rule.min !== undefined && number < rule.min) {
        throw new ValidationError(`${number} is below the minimum ${rule.min}.`);
      }
      if (rule.min_exclusive !== undefined && number <= rule.min_exclusive) {
        throw new ValidationError(`must be greater than ${rule.min_exclusive}.`);
      }
      if (rule.max_field) {
        const other = findField(definitions, rule.max_field, entityType);
        const limit = parseNumber(view.get(other.id));
        if (limit !== undefined && number > limit) {
          throw new ValidationError(`${number} exceeds ${other.name} (${limit}).`);
        }
      }
    }
  } catch (error) {
    if (error instanceof ValidationError) return { error: `"${field.name}": ${error.message}` };
    throw error;
  }
  return canonical;
}

const TEXT_TYPES = new Set(['text', 'textarea', 'url', 'streetaddress']);

/**
 * Review of every rule-checked field of an entity as it will be after the
 * write (e.g. before a lead moves stage): the invalid ones, and stored text
 * values whose canonical form differs ("ES" -> "España", "rm1" -> "RM1"),
 * ready to be written back as corrections.
 */
export function reviewRuleValues(
  definitions: KommoCustomFieldDefinition[],
  entityType: KommoEntityType,
  current: RawFieldValues | undefined,
  written: Array<{ field_id: number; values: unknown }> | undefined,
  rules: FieldRules = currentFieldRules(),
): {
  errors: string[];
  corrections: Array<{ field_id: number; values: Array<{ value: string }> }>;
  corrected: Record<string, { from: string; to: string }>;
} {
  const view = valueView(definitions, current, written);
  const writtenIds = new Set((written ?? []).map((entry) => entry.field_id));
  const errors: string[] = [];
  const corrections: Array<{ field_id: number; values: Array<{ value: string }> }> = [];
  const corrected: Record<string, { from: string; to: string }> = {};
  for (const { field, rule } of fieldsToCheck(definitions, rules, entityType, undefined)) {
    const result = checkFieldValue(definitions, entityType, field, rule, view);
    if (typeof result === 'object') {
      errors.push(result.error);
      continue;
    }
    const stored = view.get(field.id);
    if (
      typeof result === 'string' &&
      stored !== undefined &&
      result !== stored &&
      !writtenIds.has(field.id) &&
      TEXT_TYPES.has(field.type)
    ) {
      corrections.push({ field_id: field.id, values: [{ value: result }] });
      corrected[field.name] = { from: stored, to: result };
    }
  }
  return { errors, corrections, corrected };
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
  const rule = ruleFor(await effectiveRules(), entityType, field);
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
    ...(rule?.allowed_from ? { allowed_from: rule.allowed_from } : {}),
    ...(rule?.unavailable ? { unavailable: rule.unavailable } : {}),
    ...(requiredIn ? { required_in_stages: requiredIn } : {}),
  };
}
