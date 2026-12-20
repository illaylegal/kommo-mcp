import axios, { type AxiosInstance } from 'axios';
import type { KommoAPI, KommoCustomFieldValue } from './kommo-api.js';
import type { McpToolResult } from './mcp/types.js';

/**
 * Illay-specific tools that call the firm's legacy services instead of
 * reimplementing them:
 *
 *  - create_lead_drive_folder: the lead's Google Drive case folder, made by the
 *    legacy backend (illaylegal/backend, engines/drive/shared_folder.py):
 *      POST {ILLAY_FOLDER_URL}/folder/create-shared-folder/<lead_id>
 *    It creates the folder on the shared drive with the standard subfolders,
 *    names it after the Interessat contact and their document, registers it
 *    by lead and by document (a repeat call returns the same folder) and writes
 *    the lead's Documentació field. l'Eina calls the same route (decision 0630).
 *
 *  - create_data_confirmation_links: each contact's personal data
 *    confirmation link, minted by the legacy confirm app (dromoTGN/confirm,
 *    blueprints/customer_conf/client.py):
 *      POST {ILLAY_CONFIRM_URL}/client/<contact_id>/set_confirmation_link
 *    It reuses the contact's existing slug or mints one, shortens it and
 *    writes it to the contact's confirmation-link field.
 *
 * Both legacy routes write to Kommo with their own integration, so those
 * writes are attributed to the legacy integration, not to "agente de <user>".
 * This server checks Kommo first and calls the legacy route only when the
 * value is missing.
 *
 * Network egress added by this module: ILLAY_FOLDER_URL and ILLAY_CONFIRM_URL
 * only. Only the lead or contact id is sent.
 */

export interface IllayLegacyConfig {
  folderUrl?: string;
  /** Kommo lead field that holds the Drive folder link (Documentació). */
  folderLinkFieldId?: number;
  confirmUrl?: string;
  /** Kommo contact field that holds the confirmation link. */
  confirmLinkFieldId?: number;
  apiKey?: string;
  timeoutMs?: number;
}

export class IllayLegacyError extends Error {}

export function parseLegacyUrl(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (url.username || url.password) throw new Error(`${name} must not contain credentials`);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local =
    host === 'localhost' || host === '::1' || /^127\./.test(host) || !host.includes('.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(
      `${name} must use https (plain http only for loopback or a Docker service name)`,
    );
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function fieldValue(fields: KommoCustomFieldValue[] | null | undefined, id: number) {
  const value = fields?.find((field) => field.field_id === id)?.values?.[0]?.value;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function legacyMessage(service: string, error: unknown): string {
  if (!axios.isAxiosError(error)) return `${service} could not be reached.`;
  const status = error.response?.status;
  const body = error.response?.data as { message?: unknown } | string | undefined;
  const detail =
    typeof body === 'object' && body && typeof body.message === 'string'
      ? body.message
      : typeof body === 'string' && body.length <= 300
        ? body
        : '';
  if (status === undefined) return `${service} could not be reached or timed out.`;
  return `${service} answered HTTP ${status}${detail ? `: ${detail}` : ''}.`;
}

export class IllayLegacyClient {
  readonly folderEnabled: boolean;
  readonly confirmEnabled: boolean;
  private readonly confirmLinkFieldId?: number;
  private readonly folderLinkFieldId?: number;
  private folder?: AxiosInstance;
  private confirm?: AxiosInstance;

  constructor(config: IllayLegacyConfig) {
    const timeout = config.timeoutMs ?? 60_000;
    if (!Number.isInteger(timeout) || timeout <= 0) {
      throw new Error('ILLAY_LEGACY_TIMEOUT_MS must be a positive integer');
    }
    // Never follow a redirect: requests must only reach the configured hosts.
    const common = {
      timeout,
      maxRedirects: 0,
      headers: {
        Accept: 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
    };
    if (config.folderUrl) {
      if (!config.folderLinkFieldId || !Number.isInteger(config.folderLinkFieldId)) {
        throw new Error('ILLAY_FOLDER_LINK_FIELD_ID is required with ILLAY_FOLDER_URL');
      }
      this.folderLinkFieldId = config.folderLinkFieldId;
      this.folder = axios.create({
        ...common,
        baseURL: parseLegacyUrl('ILLAY_FOLDER_URL', config.folderUrl),
      });
    }
    if (config.confirmUrl) {
      if (!config.confirmLinkFieldId || !Number.isInteger(config.confirmLinkFieldId)) {
        throw new Error('ILLAY_CONFIRM_LINK_FIELD_ID is required with ILLAY_CONFIRM_URL');
      }
      this.confirmLinkFieldId = config.confirmLinkFieldId;
      this.confirm = axios.create({
        ...common,
        baseURL: parseLegacyUrl('ILLAY_CONFIRM_URL', config.confirmUrl),
      });
    }
    this.folderEnabled = Boolean(this.folder);
    this.confirmEnabled = Boolean(this.confirm);
  }

  get folderFieldId(): number {
    if (!this.folderLinkFieldId) throw new IllayLegacyError('Drive folders are not configured.');
    return this.folderLinkFieldId;
  }

  get linkFieldId(): number {
    if (!this.confirmLinkFieldId)
      throw new IllayLegacyError('Confirmation links are not configured.');
    return this.confirmLinkFieldId;
  }

  async createSharedFolder(
    leadId: number,
  ): Promise<{ folder_id?: string; folder_link?: string; message?: string }> {
    if (!this.folder) throw new IllayLegacyError('Drive folders are not configured.');
    try {
      const response = await this.folder.post(`/folder/create-shared-folder/${leadId}`);
      return (response.data ?? {}) as {
        folder_id?: string;
        folder_link?: string;
        message?: string;
      };
    } catch (error) {
      throw new IllayLegacyError(legacyMessage('The folder service', error));
    }
  }

  async setConfirmationLink(contactId: number): Promise<void> {
    if (!this.confirm) throw new IllayLegacyError('Confirmation links are not configured.');
    try {
      await this.confirm.post(`/client/${contactId}/set_confirmation_link`);
    } catch (error) {
      throw new IllayLegacyError(legacyMessage('The confirmation service', error));
    }
  }
}

export function createIllayLegacyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): IllayLegacyClient | undefined {
  if (!env.ILLAY_FOLDER_URL && !env.ILLAY_CONFIRM_URL) return undefined;
  return new IllayLegacyClient({
    folderUrl: env.ILLAY_FOLDER_URL || undefined,
    folderLinkFieldId: env.ILLAY_FOLDER_LINK_FIELD_ID
      ? Number(env.ILLAY_FOLDER_LINK_FIELD_ID)
      : undefined,
    confirmUrl: env.ILLAY_CONFIRM_URL || undefined,
    confirmLinkFieldId: env.ILLAY_CONFIRM_LINK_FIELD_ID
      ? Number(env.ILLAY_CONFIRM_LINK_FIELD_ID)
      : undefined,
    apiKey: env.ILLAY_LEGACY_API_KEY || undefined,
    timeoutMs: env.ILLAY_LEGACY_TIMEOUT_MS ? Number(env.ILLAY_LEGACY_TIMEOUT_MS) : undefined,
  });
}

// --- Tools ---------------------------------------------------------------------------------------

const FOLDER_TOOL = {
  name: 'create_lead_drive_folder',
  title: "Create the lead's Drive folder",
  description:
    "Ensures the lead has its Google Drive case folder. If the lead's Documentació field already holds a link, returns it and creates nothing. Otherwise asks the firm's folder service to create it on the shared drive (standard subfolders, named after the lead's Interessat contact and their identity document, reused if that document already has a folder) and to write Documentació. Needs one contact marked Interessat (or a main contact) on the lead.",
  inputSchema: {
    type: 'object',
    properties: { lead_id: { type: 'number', description: 'Kommo lead id' } },
    required: ['lead_id'],
    additionalProperties: false,
  },
};

const CONFIRM_TOOL = {
  name: 'create_data_confirmation_links',
  title: 'Create personal data confirmation links',
  description:
    "Ensures each person on a lead (or the given contacts) has a personal data confirmation link, the page where the client checks and confirms their own data. Contacts that already have a link keep it and are not touched; for the others the firm's confirmation service mints the link and writes it to the contact card. Returns every contact's link.",
  inputSchema: {
    type: 'object',
    properties: {
      lead_id: { type: 'number', description: 'Kommo lead id: every contact on the lead' },
      contact_ids: {
        type: 'array',
        items: { type: 'number' },
        description: 'Kommo contact ids, instead of or in addition to lead_id',
      },
    },
    additionalProperties: false,
  },
};

export function illayLegacyTools(client: IllayLegacyClient | undefined) {
  if (!client) return [];
  return [
    ...(client.folderEnabled ? [FOLDER_TOOL] : []),
    ...(client.confirmEnabled ? [CONFIRM_TOOL] : []),
  ];
}

export const ILLAY_LEGACY_TOOL_NAMES = new Set([FOLDER_TOOL.name, CONFIRM_TOOL.name]);

function json(value: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): McpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function positiveId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

async function leadDriveFolder(
  client: IllayLegacyClient,
  kommo: KommoAPI,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const leadId = positiveId(args.lead_id);
  if (!leadId) return fail('lead_id must be a positive integer.');
  const lead = (await kommo.getLead(leadId)) as { custom_fields_values?: KommoCustomFieldValue[] };
  const existing = fieldValue(lead.custom_fields_values, client.folderFieldId);
  if (existing) return json({ lead_id: leadId, created: false, folder_link: existing });

  const result = await client.createSharedFolder(leadId);
  if (!result.folder_link) {
    // The service answers 200 without a link while another request is creating it.
    return fail(
      `The folder service did not return a folder${result.message ? ` (${result.message})` : ''}. Check the lead's notes and try again in a minute.`,
    );
  }
  return json({
    lead_id: leadId,
    created: result.message === 'Folder created successfully',
    folder_id: result.folder_id,
    folder_link: result.folder_link,
    message: result.message,
  });
}

async function confirmationLinks(
  client: IllayLegacyClient,
  kommo: KommoAPI,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const ids = new Set<number>();
  if (args.lead_id !== undefined) {
    const leadId = positiveId(args.lead_id);
    if (!leadId) return fail('lead_id must be a positive integer.');
    const lead = await kommo.getLeadWithContacts(leadId);
    for (const contact of lead._embedded?.contacts ?? []) {
      if (positiveId(contact.id)) ids.add(contact.id);
    }
    if (ids.size === 0 && !Array.isArray(args.contact_ids)) {
      return fail(`Lead ${leadId} has no contacts.`);
    }
  }
  if (args.contact_ids !== undefined) {
    if (!Array.isArray(args.contact_ids)) return fail('contact_ids must be an array of ids.');
    for (const value of args.contact_ids) {
      const id = positiveId(value);
      if (!id) return fail('contact_ids must hold positive integers.');
      ids.add(id);
    }
  }
  if (ids.size === 0) return fail('Give lead_id or contact_ids.');
  if (ids.size > 20) return fail('At most 20 contacts per call.');

  const fieldId = client.linkFieldId;
  const results = [];
  for (const id of ids) {
    const contact = await kommo.getContact(id);
    const existing = fieldValue(contact.custom_fields_values, fieldId);
    if (existing) {
      results.push({ contact_id: id, name: contact.name, created: false, link: existing });
      continue;
    }
    try {
      await client.setConfirmationLink(id);
    } catch (error) {
      results.push({ contact_id: id, name: contact.name, error: (error as Error).message });
      continue;
    }
    const after = await kommo.getContact(id);
    const link = fieldValue(after.custom_fields_values, fieldId);
    results.push(
      link
        ? { contact_id: id, name: contact.name, created: true, link }
        : {
            contact_id: id,
            name: contact.name,
            error: 'The confirmation service answered, but the contact still has no link.',
          },
    );
  }
  const failed = results.some((entry) => 'error' in entry);
  return { ...json({ contacts: results }), ...(failed ? { isError: true } : {}) };
}

export async function executeIllayLegacyTool(
  client: IllayLegacyClient,
  kommo: KommoAPI,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  try {
    if (name === FOLDER_TOOL.name) return await leadDriveFolder(client, kommo, args);
    if (name === CONFIRM_TOOL.name) return await confirmationLinks(client, kommo, args);
    return fail(`Unknown tool ${name}.`);
  } catch (error) {
    if (error instanceof IllayLegacyError) return fail(error.message);
    throw error;
  }
}
