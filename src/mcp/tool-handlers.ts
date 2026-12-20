import {
  KommoAPI,
  type EnrichmentContext,
  type KommoCompany,
  type KommoContact,
  type KommoCustomFieldDefinition,
  type KommoEntityType,
  type KommoEvent,
  type KommoEventEntityType,
  type KommoLead,
  type KommoTask,
  type LeadOrderField,
  type SortDirection,
} from '../kommo-api.js';
import { handleAskKommo } from '../ask-kommo.js';
import type { McpToolResult } from './types.js';
import { buildLeadPayload, LeadInputError, resolveUser } from './lead-input.js';
import { compactDefinitions, readableCustomFields } from './custom-fields.js';
import {
  describeField,
  effectiveRules,
  reviewRuleValues,
  missingRequiredFields,
  type RawFieldValues,
  resolveCustomFields,
  visibleDefinitions,
} from './field-schema.js';
import { normalizeResponse, parseHiddenFields, type NormalizeOptions } from './normalize.js';
import {
  hasCustomFieldEvents,
  normalizeEventList,
  normalizeStageChanges,
  visibleEventTypes,
} from './events.js';

const EVENT_FIELD_ENTITIES: Record<string, KommoEntityType> = {
  lead: 'leads',
  contact: 'contacts',
  company: 'companies',
};

/**
 * Custom field definitions by id for the entity types present in the events.
 * A type whose definitions fail to load is simply missing; events.ts then
 * fails closed for hidden fields configured by name.
 */
async function fieldDefinitions(
  kommoAPI: KommoAPI,
  events: KommoEvent[],
  entityTypes?: KommoEntityType[],
): Promise<Map<number, KommoCustomFieldDefinition>> {
  const fields = new Map<number, KommoCustomFieldDefinition>();
  if (typeof kommoAPI.getCustomFields !== 'function') return fields;
  const types = entityTypes ?? [
    ...new Set(
      events
        .map((event) => EVENT_FIELD_ENTITIES[event.entity_type ?? ''])
        .filter((type): type is KommoEntityType => Boolean(type)),
    ),
  ];
  const loaded = await Promise.all(
    types.map((type) => kommoAPI.getCustomFields(type).catch(() => [])),
  );
  for (const list of loaded) for (const field of list) fields.set(field.id, field);
  return fields;
}

function numberList(value: unknown): number[] | undefined {
  if (typeof value === 'number') return [value];
  if (!Array.isArray(value)) return undefined;
  const numbers = value.filter((item): item is number => typeof item === 'number');
  return numbers.length > 0 ? numbers : undefined;
}

function stringList(value: unknown): string[] | undefined {
  const items = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  const strings = items
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  return strings.length > 0 ? strings : undefined;
}

/**
 * (pipeline, status) pairs for a stage filter. A status without pipeline
 * matches it in every pipeline that has it (won=142 and lost=143 exist in all);
 * a pipeline without status means any stage of that pipeline.
 */
function stagePairs(
  context: EnrichmentContext,
  pipelineId: number | undefined,
  statusId: number | undefined,
): Array<{ pipelineId: number; statusId: number }> | string | undefined {
  if (pipelineId === undefined && statusId === undefined) return undefined;
  if (pipelineId !== undefined && statusId !== undefined) return [{ pipelineId, statusId }];
  const pairs: Array<{ pipelineId: number; statusId: number }> = [];
  for (const [id, pipeline] of context.pipelines) {
    if (pipelineId !== undefined && id !== pipelineId) continue;
    for (const status of pipeline.statuses.keys()) {
      if (statusId === undefined || status === statusId)
        pairs.push({ pipelineId: id, statusId: status });
    }
  }
  if (pairs.length === 0) {
    return pipelineId !== undefined
      ? `Pipeline ${pipelineId} desconhecido ou sem etapas visíveis; confira com get_pipelines.`
      : `Etapa ${statusId} não encontrada em nenhum pipeline; informe também o pipeline_id.`;
  }
  return pairs;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isEventEntityType(value: unknown): value is KommoEventEntityType {
  return value === 'tasks' || isEntityType(value);
}

async function normalizeOptions(kommoAPI: KommoAPI): Promise<NormalizeOptions> {
  const context =
    typeof kommoAPI.getEnrichmentContext === 'function'
      ? await kommoAPI.getEnrichmentContext().catch(() => undefined)
      : undefined;
  const valid =
    context &&
    typeof context.timezone === 'string' &&
    context.pipelines instanceof Map &&
    context.users instanceof Map;
  return {
    context: valid ? context : { timezone: 'UTC', pipelines: new Map(), users: new Map() },
    hiddenFields: parseHiddenFields(process.env.KOMMO_HIDDEN_FIELDS),
  };
}

async function entityResult(
  kommoAPI: KommoAPI,
  entityType: KommoEntityType,
  data: unknown,
): Promise<McpToolResult> {
  return textResult(normalizeResponse(entityType, data, await normalizeOptions(kommoAPI)));
}

function textResult(data: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(readableCustomFields(data), null, 2) }],
  };
}

function errorResult(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

/** Input that cannot be resolved without guessing goes back to the model, not to Kommo. */
async function withLeadInput(run: () => Promise<McpToolResult>): Promise<McpToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LeadInputError) return errorResult(error.message);
    throw error;
  }
}

function isEntityType(value: unknown): value is KommoEntityType {
  return value === 'leads' || value === 'contacts' || value === 'companies';
}

/** Contact / company payload: plain fields plus schema-checked custom fields. */
async function contactOrCompanyPayload(
  kommoAPI: KommoAPI,
  entityType: 'contacts' | 'companies',
  args: Record<string, unknown> | undefined,
): Promise<{ data: Record<string, unknown>; resolved?: Record<string, unknown> }> {
  const data: Record<string, unknown> = {};
  if (typeof args?.name === 'string') data.name = args.name;
  if (entityType === 'contacts') {
    if (typeof args?.first_name === 'string') data.first_name = args.first_name;
    if (typeof args?.last_name === 'string') data.last_name = args.last_name;
  }
  const resolved: Record<string, unknown> = {};
  const userRef = args?.responsible_user ?? args?.responsible_user_id;
  if (userRef !== undefined) {
    const user = await resolveUser(kommoAPI, userRef);
    data.responsible_user_id = user.id;
    resolved.responsible_user = user;
  }
  const id = typeof args?.id === 'number' ? args.id : undefined;
  const fields = await resolveCustomFields(kommoAPI, entityType, args?.custom_fields, {
    ...(id !== undefined
      ? {
          loadCurrent: async () => {
            const entity =
              entityType === 'contacts'
                ? await kommoAPI.getContact(id)
                : await kommoAPI.getCompany(id);
            return (entity as { custom_fields_values?: RawFieldValues }).custom_fields_values;
          },
        }
      : {}),
  });
  if (fields) {
    data.custom_fields_values = fields.values;
    resolved.custom_fields = fields.applied;
  }
  return { data, ...(Object.keys(resolved).length > 0 ? { resolved } : {}) };
}

/**
 * Runs before a lead changes stage. Stored rule-checked text values that are
 * valid but not in canonical form ("ES" -> "España", "rm1" -> "RM1") are
 * corrected in the same write (added to `payload`). For a lead with a sale
 * (price > 0 after the write) the move is refused while a field Kommo
 * requires in the target stage is empty (Kommo enforces that only in its web
 * UI) or a rule-checked field holds an invalid value. Sale = 0 moves freely.
 */
async function stageGate(
  kommoAPI: KommoAPI,
  payload: Record<string, unknown>,
  leadId: number | undefined,
): Promise<{ blocked?: McpToolResult; corrected?: Record<string, unknown> }> {
  const statusId = payload.status_id;
  if (typeof statusId !== 'number') return {};
  if (typeof kommoAPI.getCustomFields !== 'function') return {};
  const current = leadId !== undefined ? await kommoAPI.getLead(leadId) : undefined;
  const pipelineId =
    typeof payload.pipeline_id === 'number' ? payload.pipeline_id : current?.pipeline_id;
  // Not a stage change: the lead is already there.
  if (current && current.status_id === statusId && current.pipeline_id === pipelineId) {
    return {};
  }
  const definitions = visibleDefinitions(await kommoAPI.getCustomFields('leads'));
  const currentValues = (current as { custom_fields_values?: RawFieldValues } | undefined)
    ?.custom_fields_values;
  const written = payload.custom_fields_values as
    Array<{ field_id: number; values: unknown }> | undefined;
  const review = reviewRuleValues(
    definitions,
    'leads',
    currentValues ?? undefined,
    written,
    await effectiveRules(),
  );
  const price = typeof payload.price === 'number' ? payload.price : (current?.price ?? 0);
  if (price > 0) {
    const missing = missingRequiredFields(
      definitions,
      { statusId, ...(typeof pipelineId === 'number' ? { pipelineId } : {}) },
      currentValues ?? undefined,
      written,
    );
    if (missing.length > 0 || review.errors.length > 0) {
      return {
        blocked: errorResult(
          [
            `Not moved: this lead has a sale (${price}), so the target stage needs complete, valid data.`,
            ...(missing.length > 0 ? [`Empty required fields: ${missing.join(', ')}.`] : []),
            ...(review.errors.length > 0 ? [`Invalid values: ${review.errors.join(' ')}`] : []),
            'Fix them via custom_fields in the same update_lead call, with real values from the user.',
          ].join(' '),
        ),
      };
    }
  }
  if (review.corrections.length === 0) return {};
  payload.custom_fields_values = [...(written ?? []), ...review.corrections];
  return { corrected: review.corrected };
}

export async function executeTool(
  kommoAPI: KommoAPI,
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<McpToolResult> {
  switch (name) {
    case 'get_custom_fields': {
      const requested = args?.entity_type;
      const types: KommoEntityType[] = isEntityType(requested)
        ? [requested]
        : ['leads', 'contacts', 'companies'];
      if (typeof args?.field === 'string' && args.field.trim()) {
        return withLeadInput(async () =>
          textResult(await describeField(kommoAPI, types[0], args.field as string)),
        );
      }
      const hiddenFields = parseHiddenFields(process.env.KOMMO_HIDDEN_FIELDS);
      const rules = await effectiveRules();
      const entries = await Promise.all(
        types.map(
          async (type) =>
            [
              type,
              compactDefinitions(await kommoAPI.getCustomFields(type), hiddenFields, {
                entityType: type,
                rules,
              }),
            ] as const,
        ),
      );
      return textResult(Object.fromEntries(entries));
    }

    case 'get_account':
      return textResult(await kommoAPI.getAccount());

    case 'get_leads': {
      return entityResult(
        kommoAPI,
        'leads',
        await kommoAPI.listLeads({
          limit: (args?.limit as number) || 250,
          page: (args?.page as number) || 1,
          query: args?.query as string | undefined,
          orderBy: args?.order_by as LeadOrderField | undefined,
          orderDirection: args?.order_dir as SortDirection | undefined,
          createdFrom: args?.created_from as string | undefined,
          createdTo: args?.created_to as string | undefined,
          updatedFrom: args?.updated_from as string | undefined,
          updatedTo: args?.updated_to as string | undefined,
          pipelineId: args?.pipeline_id as number | undefined,
          statusId: args?.status_id as number | undefined,
          responsibleUserId: args?.responsible_user_id as number | undefined,
          withParam: args?.with as string | undefined,
        }),
      );
    }

    case 'get_lead': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return entityResult(kommoAPI, 'leads', await kommoAPI.getLead(id));
    }

    case 'create_lead': {
      const name = args?.name;
      if (typeof name !== 'string') return errorResult('Requer name (texto).');
      return withLeadInput(async () => {
        const input = await buildLeadPayload(kommoAPI, args ?? {}, 'create');
        const gate = await stageGate(kommoAPI, input.payload, undefined);
        if (gate.blocked) return gate.blocked;
        const lead = await kommoAPI.createLead(input.payload as Partial<KommoLead>);
        return textResult({ lead, resolved: input.resolved });
      });
    }

    case 'update_lead': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return withLeadInput(async () => {
        const input = await buildLeadPayload(kommoAPI, args ?? {}, 'update');
        if (Object.keys(input.payload).length === 0 && input.links.length === 0) {
          return errorResult('Nothing to update: give at least one field besides id.');
        }
        const gate = await stageGate(kommoAPI, input.payload, id);
        if (gate.blocked) return gate.blocked;
        const lead =
          Object.keys(input.payload).length > 0
            ? await kommoAPI.updateLead(id, input.payload as Partial<KommoLead>)
            : undefined;
        const linked =
          input.links.length > 0
            ? await kommoAPI.linkEntities('leads', id, input.links)
            : undefined;
        return textResult({
          ...(lead !== undefined ? { lead } : {}),
          ...(linked !== undefined ? { linked } : {}),
          resolved: input.resolved,
          ...(gate.corrected ? { corrected: gate.corrected } : {}),
        });
      });
    }

    case 'move_lead': {
      const leadId = args?.lead_id as number;
      const statusId = args?.status_id as number;
      const pipelineId = args?.pipeline_id as number | undefined;
      if (typeof leadId !== 'number' || typeof statusId !== 'number') {
        return errorResult('Requires lead_id and status_id (numbers).');
      }
      const payload: Record<string, unknown> = {
        status_id: statusId,
        ...(pipelineId ? { pipeline_id: pipelineId } : {}),
      };
      const gate = await stageGate(kommoAPI, payload, leadId);
      if (gate.blocked) return gate.blocked;
      if (gate.corrected) {
        // Move and correct stored values in one write.
        const lead = await kommoAPI.updateLead(leadId, payload as Partial<KommoLead>);
        return textResult({ lead, corrected: gate.corrected });
      }
      if (pipelineId) {
        return textResult(await kommoAPI.moveLeadToPipeline(leadId, pipelineId, statusId));
      }
      return textResult(await kommoAPI.moveLeadToStatus(leadId, statusId));
    }

    case 'get_pipelines': {
      const pipelineId = args?.pipeline_id as number | undefined;
      if (pipelineId) {
        const [pipeline, statuses] = await Promise.all([
          kommoAPI.getPipeline(pipelineId),
          kommoAPI.getLeadStatuses(pipelineId),
        ]);
        return textResult({ pipeline, statuses });
      }
      return textResult(await kommoAPI.getPipelines());
    }

    case 'get_sales_report': {
      const now = new Date();
      const monthAgo = new Date(now);
      monthAgo.setMonth(monthAgo.getMonth() - 1);
      const dateFrom = (args?.dateFrom as string) || monthAgo.toISOString().slice(0, 10);
      const dateTo = (args?.dateTo as string) || now.toISOString().slice(0, 10);
      return textResult(await kommoAPI.getSalesReport(dateFrom, dateTo));
    }

    case 'get_dashboard':
      return textResult(await kommoAPI.getDashboardData());

    case 'get_contacts': {
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return entityResult(
        kommoAPI,
        'contacts',
        await kommoAPI.getContacts({
          limit,
          page,
          ...(typeof args?.query === 'string' ? { query: args.query } : {}),
        }),
      );
    }

    case 'get_contact': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return entityResult(kommoAPI, 'contacts', await kommoAPI.getContact(id));
    }

    case 'create_contact': {
      const name = args?.name;
      if (typeof name !== 'string') return errorResult('Requires name (text).');
      return withLeadInput(async () => {
        const { data, resolved } = await contactOrCompanyPayload(kommoAPI, 'contacts', args);
        const contact = await kommoAPI.createContact(data as Partial<KommoContact>);
        return textResult({ contact, ...(resolved ? { resolved } : {}) });
      });
    }

    case 'update_contact': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requires id (number).');
      return withLeadInput(async () => {
        const { data, resolved } = await contactOrCompanyPayload(kommoAPI, 'contacts', args);
        if (Object.keys(data).length === 0) {
          return errorResult('Nothing to update: give at least one field besides id.');
        }
        const contact = await kommoAPI.updateContact(id, data as Partial<KommoContact>);
        return textResult({ contact, ...(resolved ? { resolved } : {}) });
      });
    }

    case 'get_companies': {
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return entityResult(
        kommoAPI,
        'companies',
        await kommoAPI.getCompanies({
          limit,
          page,
          ...(typeof args?.query === 'string' ? { query: args.query } : {}),
        }),
      );
    }

    case 'get_company': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return entityResult(kommoAPI, 'companies', await kommoAPI.getCompany(id));
    }

    case 'create_company': {
      const name = args?.name;
      if (typeof name !== 'string') return errorResult('Requires name (text).');
      return withLeadInput(async () => {
        const { data, resolved } = await contactOrCompanyPayload(kommoAPI, 'companies', args);
        const company = await kommoAPI.createCompany(data as Partial<KommoCompany>);
        return textResult({ company, ...(resolved ? { resolved } : {}) });
      });
    }

    case 'update_company': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requires id (number).');
      return withLeadInput(async () => {
        const { data, resolved } = await contactOrCompanyPayload(kommoAPI, 'companies', args);
        if (Object.keys(data).length === 0) {
          return errorResult('Nothing to update: give at least one field besides id.');
        }
        const company = await kommoAPI.updateCompany(id, data as Partial<KommoCompany>);
        return textResult({ company, ...(resolved ? { resolved } : {}) });
      });
    }

    case 'get_tasks': {
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return textResult(await kommoAPI.getTasks({ limit, page }));
    }

    case 'get_task': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return textResult(await kommoAPI.getTask(id));
    }

    case 'create_task': {
      const text = args?.text as string;
      const entityId = args?.entity_id as number;
      const entityType = args?.entity_type;
      const completeTill = args?.complete_till as number;
      if (
        !text ||
        typeof entityId !== 'number' ||
        !isEntityType(entityType) ||
        typeof completeTill !== 'number'
      ) {
        return errorResult(
          'Requer text, entity_id, entity_type (leads|contacts|companies) e complete_till.',
        );
      }
      return textResult(
        await kommoAPI.createTask({
          text,
          entity_id: entityId,
          entity_type: entityType,
          complete_till: completeTill,
          ...(typeof args?.responsible_user_id === 'number'
            ? { responsible_user_id: args.responsible_user_id }
            : {}),
        }),
      );
    }

    case 'update_task': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      const updateData: Partial<KommoTask> = {};
      if (typeof args?.text === 'string') updateData.text = args.text;
      if (typeof args?.complete_till === 'number') updateData.complete_till = args.complete_till;
      if (typeof args?.is_completed === 'boolean') updateData.is_completed = args.is_completed;
      if (typeof args?.responsible_user_id === 'number') {
        updateData.responsible_user_id = args.responsible_user_id;
      }
      return textResult(await kommoAPI.updateTask(id, updateData));
    }

    case 'search_entities': {
      const query = args?.query;
      if (typeof query !== 'string' || !query.trim()) {
        return errorResult('Requer query (texto).');
      }
      const entityTypes = Array.isArray(args?.entity_types)
        ? (args.entity_types.filter(
            (value): value is 'leads' | 'contacts' | 'companies' =>
              value === 'leads' || value === 'contacts' || value === 'companies',
          ) as Array<'leads' | 'contacts' | 'companies'>)
        : (['leads', 'contacts', 'companies'] as const);
      if (entityTypes.length === 0) {
        return errorResult('entity_types deve incluir leads, contacts e/ou companies.');
      }
      const limit = typeof args?.limit === 'number' ? args.limit : 25;
      const found = await kommoAPI.searchEntities(query.trim(), [...entityTypes], limit);
      const options = await normalizeOptions(kommoAPI);
      const results: Record<string, unknown> = {};
      for (const [type, items] of Object.entries(found?.results ?? {})) {
        results[type] = (items ?? []).map((item) =>
          normalizeResponse(type as KommoEntityType, item, options),
        );
      }
      return textResult({ query: found?.query ?? query, results });
    }

    case 'link_entities': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      const toEntityType = args?.to_entity_type;
      const toEntityId = args?.to_entity_id as number;
      if (
        !isEntityType(entityType) ||
        typeof entityId !== 'number' ||
        (toEntityType !== 'leads' && toEntityType !== 'contacts' && toEntityType !== 'companies') ||
        typeof toEntityId !== 'number'
      ) {
        return errorResult(
          'Requer entity_type, entity_id, to_entity_type (leads|contacts|companies) e to_entity_id.',
        );
      }
      return textResult(
        await kommoAPI.linkEntities(entityType, entityId, [
          {
            to_entity_id: toEntityId,
            to_entity_type: toEntityType,
            ...(typeof args?.is_main === 'boolean' ? { metadata: { is_main: args.is_main } } : {}),
          },
        ]),
      );
    }

    case 'get_users':
      return textResult(await kommoAPI.getUsers());

    case 'get_loss_reasons':
      return textResult(await kommoAPI.getLossReasons());

    case 'get_loss_reason': {
      const id = args?.id as number;
      if (typeof id !== 'number') return errorResult('Requer id (número).');
      return textResult(await kommoAPI.getLossReason(id));
    }

    case 'get_notes': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      if (!isEntityType(entityType) || typeof entityId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e entity_id (número).');
      }
      const limit = (args?.limit as number) || 250;
      const page = (args?.page as number) || 1;
      return textResult(await kommoAPI.getNotes(entityType, entityId, { limit, page }));
    }

    case 'add_note': {
      const entityType = args?.entity_type;
      const entityId = args?.entity_id as number;
      const text = args?.text as string;
      if (!isEntityType(entityType) || typeof entityId !== 'number' || !text) {
        return errorResult('Requer entity_type, entity_id e text.');
      }
      const noteType = (args?.note_type as string) || 'common';
      return textResult(
        await kommoAPI.createNote(entityType, entityId, {
          note_type: noteType,
          params: { text },
        }),
      );
    }

    case 'pin_note': {
      const entityType = args?.entity_type;
      const noteId = args?.note_id as number;
      if (!isEntityType(entityType) || typeof noteId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e note_id (número).');
      }
      return textResult(await kommoAPI.pinNote(entityType, noteId));
    }

    case 'unpin_note': {
      const entityType = args?.entity_type;
      const noteId = args?.note_id as number;
      if (!isEntityType(entityType) || typeof noteId !== 'number') {
        return errorResult('Requer entity_type (leads|contacts|companies) e note_id (número).');
      }
      return textResult(await kommoAPI.unpinNote(entityType, noteId));
    }

    case 'run_salesbot': {
      const botId = args?.bot_id as number;
      const entityId = args?.entity_id as number;
      const entityType = args?.entity_type;
      if (typeof botId !== 'number' || typeof entityId !== 'number' || entityType !== 'leads') {
        return errorResult('Requer bot_id, entity_id (números) e entity_type="leads".');
      }
      return textResult(await kommoAPI.runSalesbot(botId, entityId, entityType));
    }

    case 'stop_salesbot': {
      const botId = args?.bot_id as number;
      const entityId = args?.entity_id as number;
      const entityType = args?.entity_type;
      if (typeof botId !== 'number' || typeof entityId !== 'number' || entityType !== 'leads') {
        return errorResult('Requer bot_id, entity_id (números) e entity_type="leads".');
      }
      return textResult(await kommoAPI.stopSalesbot(botId, entityId, entityType));
    }

    case 'get_events': {
      const entityType = args?.entity_type;
      if (entityType !== undefined && !isEventEntityType(entityType)) {
        return errorResult('entity_type deve ser leads, contacts, companies ou tasks.');
      }
      let data;
      try {
        data = await kommoAPI.listEvents({
          entityType,
          entityIds: numberList(args?.entity_ids ?? args?.entity_id),
          types: stringList(args?.types),
          createdBy: numberList(args?.created_by),
          createdFrom: args?.created_from as string | undefined,
          createdTo: args?.created_to as string | undefined,
          limit: typeof args?.limit === 'number' ? args.limit : undefined,
          page: typeof args?.page === 'number' ? args.page : undefined,
        });
      } catch (error) {
        // Validation errors raised before any request reach the model verbatim.
        if (error instanceof Error && !('isAxiosError' in error)) return errorResult(error.message);
        throw error;
      }
      const options = await normalizeOptions(kommoAPI);
      const events = data?._embedded?.events ?? [];
      const fields = hasCustomFieldEvents(events)
        ? await fieldDefinitions(kommoAPI, events)
        : undefined;
      return textResult(
        normalizeEventList(data, {
          context: options.context,
          hiddenFields: options.hiddenFields ?? new Set(),
          fields,
        }),
      );
    }

    case 'get_lead_stage_changes': {
      const options = await normalizeOptions(kommoAPI);
      const pipelineId = optionalNumber(args?.pipeline_id);
      const after = stagePairs(
        options.context,
        optionalNumber(args?.to_pipeline_id) ?? pipelineId,
        optionalNumber(args?.to_status_id),
      );
      if (typeof after === 'string') return errorResult(after);
      const before = stagePairs(
        options.context,
        optionalNumber(args?.from_pipeline_id) ??
          (optionalNumber(args?.from_status_id) !== undefined ? pipelineId : undefined),
        optionalNumber(args?.from_status_id),
      );
      if (typeof before === 'string') return errorResult(before);
      let data;
      try {
        data = await kommoAPI.listEvents({
          entityType: 'leads',
          entityIds: numberList(args?.lead_ids ?? args?.lead_id),
          types: ['lead_status_changed'],
          createdBy: numberList(args?.created_by),
          statusAfter: after,
          statusBefore: before,
          createdFrom: args?.created_from as string | undefined,
          createdTo: args?.created_to as string | undefined,
          limit: optionalNumber(args?.limit),
          page: optionalNumber(args?.page),
        });
      } catch (error) {
        if (error instanceof Error && !('isAxiosError' in error)) return errorResult(error.message);
        throw error;
      }
      return textResult(normalizeStageChanges(data, options.context));
    }

    case 'get_event_types': {
      const language = args?.language_code;
      if (
        language !== undefined &&
        (typeof language !== 'string' || !/^[a-z]{2}$/.test(language))
      ) {
        return errorResult('language_code deve ser um código de 2 letras (ex.: en, es, pt).');
      }
      const hiddenFields = parseHiddenFields(process.env.KOMMO_HIDDEN_FIELDS);
      const types = await kommoAPI.getEventTypes(language);
      const fields =
        hiddenFields.size > 0
          ? await fieldDefinitions(kommoAPI, [], ['leads', 'contacts', 'companies'])
          : undefined;
      return textResult({ event_types: visibleEventTypes(types, { hiddenFields, fields }) });
    }

    case 'ask_kommo':
      return handleAskKommo(kommoAPI, (args?.question as string) || '');

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
