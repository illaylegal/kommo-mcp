import type { KommoCustomFieldDefinition, KommoEntityType } from '../kommo-api.js';
import { isReadOnly, ruleFor, type FieldRules } from './field-schema.js';

/**
 * Compact definition list for the model: name, type, code, allowed values,
 * whether it can be written, in how many stages Kommo requires it, and the
 * deployment's rule note. get_custom_fields(field=...) gives full detail.
 */
export function compactDefinitions(
  fields: KommoCustomFieldDefinition[],
  hiddenFields: Set<string> = new Set(),
  options: { entityType?: KommoEntityType; rules?: FieldRules } = {},
) {
  return fields
    .filter(
      (field) =>
        !hiddenFields.has(String(field.id)) &&
        !hiddenFields.has(field.name.toLowerCase()) &&
        !(field.code && hiddenFields.has(field.code.toLowerCase())),
    )
    .map((field) => {
      const rule =
        options.entityType && options.rules
          ? ruleFor(options.rules, options.entityType, field)
          : undefined;
      const allowed = rule?.allowed
        ? Array.isArray(rule.allowed)
          ? rule.allowed.length
          : Object.keys(rule.allowed).length
        : 0;
      const requiredIn = field.required_statuses?.length ?? 0;
      return {
        id: field.id,
        name: field.name,
        type: field.type,
        ...(field.code ? { code: field.code } : {}),
        ...(field.enums && field.enums.length > 0
          ? { options: field.enums.map((option) => ({ id: option.id, value: option.value })) }
          : {}),
        ...(isReadOnly(field, rule) ? { read_only: true } : {}),
        ...(requiredIn > 0 ? { required_in_stages: requiredIn } : {}),
        ...(rule?.normalize ? { normalize: rule.normalize } : {}),
        ...(rule?.format ? { format: rule.format } : {}),
        ...(allowed > 0 ? { allowed_values: allowed } : {}),
        ...(rule?.note ? { note: rule.note } : {}),
      };
    });
}

interface RawCustomFieldValue {
  field_id?: number;
  field_name?: string;
  field_type?: string;
  values?: Array<Record<string, unknown>>;
}

function readableValue(entry: Record<string, unknown>, fieldType: string | undefined): unknown {
  const value = entry.value;
  // Phones/emails carry a type such as WORK or MOB; keep it next to the value.
  if (fieldType === 'multitext' && typeof entry.enum_code === 'string' && value !== undefined) {
    return `${String(value)} (${entry.enum_code})`;
  }
  return value;
}

function flatten(values: RawCustomFieldValue[]): Record<string, unknown> {
  const readable: Record<string, unknown> = {};
  for (const field of values) {
    const base = field.field_name ?? `field ${field.field_id ?? '?'}`;
    const key = base in readable ? `${base} [${field.field_id}]` : base;
    const items = (field.values ?? []).map((entry) => readableValue(entry, field.field_type));
    readable[key] = items.length === 1 ? items[0] : items;
  }
  return readable;
}

/**
 * Replaces every Kommo `custom_fields_values` array in a tool result with a
 * `custom_fields` object keyed by the field's name in this account, so the
 * model reads e.g. {"NIF": "X1234", "Phone": ["+34 600 (WORK)"]} directly.
 */
export function readableCustomFields(data: unknown, depth = 0): unknown {
  if (depth > 8 || data === null || typeof data !== 'object') return data;
  if (Array.isArray(data)) return data.map((item) => readableCustomFields(item, depth + 1));
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (key === 'custom_fields_values') {
      if (Array.isArray(value) && value.length > 0) {
        output.custom_fields = flatten(value as RawCustomFieldValue[]);
      }
      continue;
    }
    output[key] = readableCustomFields(value, depth + 1);
  }
  return output;
}
