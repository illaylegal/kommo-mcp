import type { KommoAPI, KommoUser } from '../kommo-api.js';
import {
  FieldInputError,
  FieldInputError as LeadInputError,
  fold,
  resolveCustomFields,
  type RawFieldValues,
} from './field-schema.js';

/**
 * Turns the model-friendly arguments of create_lead / update_lead into a
 * Kommo API v4 lead payload: responsible user by id, name or e-mail; pipeline
 * and stage by id or name; custom fields keyed by name, code or id with option
 * labels; tags to add/remove; contacts and company to link.
 *
 * Every lookup goes to the caller's own Kommo client (per-user token), so no
 * data leaves for any other host. Anything that cannot be resolved without
 * guessing raises a LeadInputError naming the candidates.
 */

/** Same class as FieldInputError, so one catch handles both. */
export { FieldInputError as LeadInputError };

type Args = Record<string, unknown>;

export interface LeadPayload {
  payload: Record<string, unknown>;
  /** Contacts/company to attach after an update (PATCH cannot link). */
  links: Array<{
    to_entity_id: number;
    to_entity_type: 'contacts' | 'companies';
    metadata?: { is_main: boolean };
  }>;
  /** Names of what was resolved, echoed back so the model can confirm it. */
  resolved: Record<string, unknown>;
}

function isActive(user: KommoUser): boolean {
  const rights = user.rights as { is_active?: unknown } | undefined;
  return rights?.is_active !== false;
}

function describeUser(user: KommoUser): string {
  return `${user.name} (id ${user.id}${user.email ? `, ${user.email}` : ''})`;
}

export async function resolveUser(
  api: KommoAPI,
  ref: unknown,
): Promise<{ id: number; name: string }> {
  const users = (await api.getUsers())?._embedded?.users ?? [];
  let matches: KommoUser[];
  if (typeof ref === 'number' || (typeof ref === 'string' && /^\d+$/.test(ref.trim()))) {
    const id = Number(ref);
    matches = users.filter((user) => user.id === id);
  } else if (typeof ref === 'string' && ref.trim()) {
    const wanted = fold(ref);
    matches = wanted.includes('@')
      ? users.filter((user) => typeof user.email === 'string' && fold(user.email) === wanted)
      : users.filter((user) => fold(user.name) === wanted);
    if (matches.length === 0 && !wanted.includes('@')) {
      matches = users.filter((user) => fold(user.name).includes(wanted));
    }
  } else {
    throw new LeadInputError('responsible_user must be a user ID, name or e-mail.');
  }
  if (matches.length > 1) {
    const active = matches.filter(isActive);
    if (active.length === 1) matches = active;
  }
  if (matches.length === 0) {
    throw new LeadInputError(
      `User "${String(ref)}" not found. Use get_users to list the account's users.`,
    );
  }
  if (matches.length > 1) {
    throw new LeadInputError(
      `"${String(ref)}" is ambiguous: ${matches.map(describeUser).join('; ')}. Give the ID or e-mail.`,
    );
  }
  const [user] = matches;
  if (!isActive(user)) {
    throw new LeadInputError(`User ${describeUser(user)} is inactive in Kommo.`);
  }
  return { id: user.id, name: user.name };
}

interface PipelineRef {
  id: number;
  name: string;
  statuses: Array<{ id: number; name: string }>;
}

async function loadPipelines(api: KommoAPI): Promise<PipelineRef[]> {
  const data = await api.getPipelines();
  return (data?._embedded?.pipelines ?? []).map((pipeline) => ({
    id: pipeline.id,
    name: pipeline.name,
    statuses: pipeline._embedded?.statuses ?? [],
  }));
}

function pickByName<T extends { id: number; name: string }>(
  items: T[],
  ref: string,
  label: string,
): T {
  const wanted = fold(ref);
  const matches = items.filter((item) => fold(item.name) === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    throw new LeadInputError(
      `${label} "${ref}" not found. Options: ${items.map((item) => item.name).join(', ')}.`,
    );
  }
  throw new LeadInputError(
    `${label} "${ref}" is ambiguous: ${matches.map((item) => `${item.name} (id ${item.id})`).join('; ')}.`,
  );
}

async function resolvePipelineAndStatus(api: KommoAPI, args: Args, out: LeadPayload) {
  const pipelineName = typeof args.pipeline === 'string' ? args.pipeline : undefined;
  const statusName = typeof args.status === 'string' ? args.status : undefined;
  let pipelineId = typeof args.pipeline_id === 'number' ? args.pipeline_id : undefined;
  let statusId = typeof args.status_id === 'number' ? args.status_id : undefined;

  if (pipelineName !== undefined || statusName !== undefined) {
    const pipelines = await loadPipelines(api);
    let pipeline: PipelineRef | undefined;
    if (pipelineName !== undefined) {
      pipeline = pickByName(pipelines, pipelineName, 'Pipeline');
      pipelineId = pipeline.id;
    } else if (pipelineId !== undefined) {
      pipeline = pipelines.find((item) => item.id === pipelineId);
    }
    if (statusName !== undefined) {
      if (!pipeline) {
        throw new LeadInputError(
          'To give the stage by name, also give pipeline (name) or pipeline_id.',
        );
      }
      const status = pickByName(pipeline.statuses, statusName, `Stage in "${pipeline.name}"`);
      statusId = status.id;
      out.resolved.status = status.name;
    }
    if (pipeline) out.resolved.pipeline = pipeline.name;
  }
  if (pipelineId !== undefined) out.payload.pipeline_id = pipelineId;
  if (statusId !== undefined) out.payload.status_id = statusId;
}

async function applyCustomFields(
  api: KommoAPI,
  input: unknown,
  out: LeadPayload,
  leadId: number | undefined,
) {
  const resolved = await resolveCustomFields(api, 'leads', input, {
    ...(leadId !== undefined
      ? {
          loadCurrent: async () =>
            ((await api.getLead(leadId)) as { custom_fields_values?: RawFieldValues })
              .custom_fields_values,
        }
      : {}),
  });
  if (!resolved) return;
  out.payload.custom_fields_values = resolved.values;
  out.resolved.custom_fields = resolved.applied;
}

function tagList(value: unknown, argName: string): Array<{ name: string }> | undefined {
  if (value === undefined) return undefined;
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((item) => typeof item === 'string' && item.trim())) {
    throw new LeadInputError(`${argName} must be a list of tag names.`);
  }
  return (list as string[]).map((name) => ({ name: name.trim() }));
}

function idList(value: unknown, argName: string): number[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((item) => Number.isInteger(item))) {
    throw new LeadInputError(`${argName} must be a list of numeric IDs.`);
  }
  return list as number[];
}

/** Builds the lead payload. `mode` decides how contacts/company are linked. */
export async function buildLeadPayload(
  api: KommoAPI,
  args: Args,
  mode: 'create' | 'update',
): Promise<LeadPayload> {
  const out: LeadPayload = { payload: {}, links: [], resolved: {} };
  if (typeof args.name === 'string') out.payload.name = args.name;
  if (typeof args.price === 'number') out.payload.price = args.price;
  if (typeof args.loss_reason_id === 'number') out.payload.loss_reason_id = args.loss_reason_id;

  const userRef = args.responsible_user ?? args.responsible_user_id;
  if (userRef !== undefined) {
    const user = await resolveUser(api, userRef);
    out.payload.responsible_user_id = user.id;
    out.resolved.responsible_user = user;
  }

  await resolvePipelineAndStatus(api, args, out);
  await applyCustomFields(
    api,
    args.custom_fields,
    out,
    mode === 'update' && typeof args.id === 'number' ? args.id : undefined,
  );

  const add = tagList(args.tags_to_add, 'tags_to_add');
  const remove = tagList(args.tags_to_remove, 'tags_to_remove');
  if (add) out.payload.tags_to_add = add;
  if (remove) out.payload.tags_to_delete = remove;

  const contactIds = idList(args.contact_ids, 'contact_ids');
  const mainContact =
    typeof args.main_contact_id === 'number' ? args.main_contact_id : contactIds[0];
  if (mainContact !== undefined && !contactIds.includes(mainContact)) {
    contactIds.unshift(mainContact);
  }
  const companyId = typeof args.company_id === 'number' ? args.company_id : undefined;

  if (mode === 'create') {
    const embedded: Record<string, unknown> = {};
    if (contactIds.length > 0) {
      embedded.contacts = contactIds.map((id) => ({ id, is_main: id === mainContact }));
    }
    if (companyId !== undefined) embedded.companies = [{ id: companyId }];
    if (Object.keys(embedded).length > 0) out.payload._embedded = embedded;
  } else {
    for (const id of contactIds) {
      out.links.push({
        to_entity_id: id,
        to_entity_type: 'contacts',
        ...(typeof args.main_contact_id === 'number'
          ? { metadata: { is_main: id === mainContact } }
          : {}),
      });
    }
    if (companyId !== undefined) {
      out.links.push({ to_entity_id: companyId, to_entity_type: 'companies' });
    }
  }
  return out;
}
