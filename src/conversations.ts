import axios, { type AxiosInstance } from 'axios';
import type {
  EnrichmentContext,
  KommoAPI,
  KommoEntityType,
  KommoQueryParams,
} from './kommo-api.js';
import { isoInZone } from './mcp/normalize.js';
import type { McpToolResult } from './mcp/types.js';

/**
 * Search over the Kommo chat archive kept by convosaver (Kommo Mirror).
 *
 * Kommo's REST API does not return chat text, so convosaver scrapes it from the
 * lead feeds and receives it by webhook, and stores it in its own Postgres
 * database. This module reads it through the mirror's read-only HTTP API
 * (GET /api/mirror/entities/chat_messages) with a read-scoped mirror API key.
 *
 * Visibility: by decision of the account owner, every authenticated staff
 * member may search every archived message (client and internal). Access to
 * the MCP server itself is what restricts it (staff-only OAuth).
 *
 * Network egress added by this module: the configured CONVOSAVER_URL only.
 */

export interface ConvosaverConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

export class ConvosaverError extends Error {}

type Raw = Record<string, unknown>;

interface MirrorItem {
  id: string;
  deleted_at?: string | null;
  data: Raw;
}

interface MirrorPage {
  page?: number;
  has_more?: boolean;
  total?: number;
  items?: MirrorItem[];
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  // Loopback, or a single-label name such as a Docker Compose service.
  return host === 'localhost' || host === '::1' || /^127\./.test(host) || !host.includes('.');
}

/** Validates the archive URL: HTTPS, or plain HTTP only to loopback or a private service name. */
export function parseConvosaverUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('CONVOSAVER_URL must be an absolute URL');
  }
  if (url.username || url.password) throw new Error('CONVOSAVER_URL must not contain credentials');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new Error(
      'CONVOSAVER_URL must use https (plain http is allowed only for loopback or a Docker service name)',
    );
  }
  return url.href.replace(/\/+$/, '');
}

export class ConvosaverClient {
  private client: AxiosInstance;

  constructor(config: ConvosaverConfig) {
    if (!config.apiKey) throw new Error('CONVOSAVER_API_KEY is required with CONVOSAVER_URL');
    const timeoutMs = config.timeoutMs ?? 15_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('CONVOSAVER_TIMEOUT_MS must be a positive integer');
    }
    this.client = axios.create({
      baseURL: parseConvosaverUrl(config.baseUrl),
      timeout: timeoutMs,
      // Never follow a redirect: the key must only ever reach the configured host.
      maxRedirects: 0,
      headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    });
  }

  async listMessages(params: KommoQueryParams): Promise<MirrorPage> {
    try {
      const response = await this.client.get('/api/mirror/entities/chat_messages', {
        params: { scope: '', ...params },
      });
      return response.data && typeof response.data === 'object' ? response.data : { items: [] };
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      throw new ConvosaverError(
        status === 401 || status === 403
          ? 'The chat archive rejected the server key (CONVOSAVER_API_KEY must be a valid read key).'
          : status === 429
            ? 'The chat archive is rate limiting this server; try again later.'
            : 'The chat archive could not be reached or did not answer.',
      );
    }
  }
}

export function createConvosaverFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ConvosaverClient | undefined {
  if (!env.CONVOSAVER_URL) return undefined;
  return new ConvosaverClient({
    baseUrl: env.CONVOSAVER_URL,
    apiKey: env.CONVOSAVER_API_KEY ?? '',
    timeoutMs: env.CONVOSAVER_TIMEOUT_MS ? Number(env.CONVOSAVER_TIMEOUT_MS) : undefined,
  });
}

// --- Normalization -------------------------------------------------------------------------------

const ELEMENT_TYPES: Record<string, KommoEntityType | 'customers'> = {
  '1': 'contacts',
  '2': 'leads',
  '3': 'companies',
  '12': 'customers',
};
const PLURAL: Record<string, KommoEntityType | 'customers'> = {
  lead: 'leads',
  leads: 'leads',
  contact: 'contacts',
  contacts: 'contacts',
  company: 'companies',
  companies: 'companies',
  customer: 'customers',
  customers: 'customers',
};

/** The Kommo entity a message belongs to, from scraper or webhook data. */
export function messageParent(
  data: Raw,
): { type: KommoEntityType | 'customers'; id: number } | undefined {
  const rawType = data.entity_type ?? data.element_type;
  const type =
    typeof rawType === 'string' || typeof rawType === 'number'
      ? (PLURAL[String(rawType)] ?? ELEMENT_TYPES[String(rawType)])
      : undefined;
  const id = Number(data.entity_id ?? data.element_id);
  if (!type || !Number.isSafeInteger(id) || id <= 0) return undefined;
  return { type, id };
}

function personName(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const person = value as Raw;
  for (const key of ['name', 'title']) {
    if (typeof person[key] === 'string' && person[key]) return person[key] as string;
  }
  return undefined;
}

function messageKind(data: Raw): 'internal' | 'external' {
  if (data.kind === 'internal' || data.type === 'internal') return 'internal';
  return 'external';
}

export function normalizeMessage(item: MirrorItem, context: EnrichmentContext): Raw {
  const data = item.data ?? {};
  const parent = messageParent(data);
  const createdAt = Number(data.created_at);
  const attachments = Array.isArray(data.attachments)
    ? (data.attachments as Raw[])
        .filter((entry) => entry && typeof entry === 'object')
        .map((entry) => ({
          ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
          ...(typeof entry.kind === 'string' ? { kind: entry.kind } : {}),
        }))
    : [];
  const author = personName(data.author);
  const recipient = personName(data.recipient);
  return {
    id: item.id,
    ...(Number.isFinite(createdAt) && createdAt > 0
      ? { at: isoInZone(createdAt, context.timezone) }
      : {}),
    kind: messageKind(data),
    ...(typeof data.type === 'string' ? { direction: data.type } : {}),
    ...(author ? { author } : {}),
    ...(recipient ? { recipient } : {}),
    ...(typeof data.origin === 'string' ? { channel: data.origin } : {}),
    text: typeof data.text === 'string' ? data.text : null,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(parent ? { entity_type: parent.type, entity_id: parent.id } : {}),
    ...(data.talk_id !== undefined && data.talk_id !== null ? { talk_id: data.talk_id } : {}),
    ...(item.deleted_at ? { deleted_at: item.deleted_at } : {}),
  };
}

// --- Tools ---------------------------------------------------------------------------------------

const KIND = {
  type: 'string',
  enum: ['all', 'internal', 'external'],
  description:
    'external = client chats (WhatsApp, Instagram, etc.); internal = messages between employees inside the card. Default all.',
};
const DATE_FROM = {
  type: 'string',
  description: 'From date YYYY-MM-DD, inclusive (account timezone)',
};
const DATE_TO = { type: 'string', description: 'To date YYYY-MM-DD, inclusive (account timezone)' };

export const CONVERSATION_TOOLS = [
  {
    name: 'search_conversations',
    title: 'Search chat conversations',
    description:
      "Full-text search over archived Kommo chat messages: client chats (external) and employees' internal messages inside lead/contact/company cards. Kommo's Team chat (direct messages between employees outside cards) is not archived. Newest first. Returns each message with time (ISO, account timezone), kind, direction, author, channel, text and the lead/contact/company it belongs to; open the full thread with get_conversation.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Words or phrase to find (also matches author names and phone numbers)',
        },
        kind: KIND,
        entity_type: {
          type: 'string',
          enum: ['leads', 'contacts', 'companies'],
          description: 'Restrict to one card type; needs entity_id',
        },
        entity_id: { type: 'number', description: 'Restrict to this card' },
        created_from: DATE_FROM,
        created_to: DATE_TO,
        limit: { type: 'number', description: 'Messages per page, 1-100 (default 20)' },
        page: { type: 'number', description: 'Page number (default 1); follow has_more' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_conversation',
    title: 'Read a card conversation',
    description:
      'All archived chat messages of one lead, contact or company, oldest first: client chats (external) and internal employee messages. Filter by kind and date.',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: {
          type: 'string',
          enum: ['leads', 'contacts', 'companies'],
          description: 'Card type (default leads)',
        },
        entity_id: { type: 'number', description: 'Card id' },
        kind: KIND,
        created_from: DATE_FROM,
        created_to: DATE_TO,
        limit: { type: 'number', description: 'Messages per page, 1-250 (default 100)' },
        page: { type: 'number', description: 'Page number (default 1); follow has_more' },
      },
      required: ['entity_id'],
      additionalProperties: false,
    },
  },
] as const;

export const CONVERSATION_TOOL_NAMES = new Set<string>(CONVERSATION_TOOLS.map((tool) => tool.name));

function errorResult(message: string): McpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function textResult(data: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function intIn(value: unknown, min: number, max: number, fallback: number): number | string {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return `must be an integer between ${min} and ${max}`;
  }
  return value;
}

const CARD_TYPES: ReadonlySet<string> = new Set(['leads', 'contacts', 'companies']);

async function context(kommoAPI: KommoAPI): Promise<EnrichmentContext> {
  const fallback = { timezone: 'UTC', pipelines: new Map(), users: new Map() };
  if (typeof kommoAPI.getEnrichmentContext !== 'function') return fallback;
  const value = await kommoAPI.getEnrichmentContext().catch(() => undefined);
  return value && typeof value.timezone === 'string' ? value : fallback;
}

export async function executeConversationTool(
  archive: ConvosaverClient,
  kommoAPI: KommoAPI,
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<McpToolResult> {
  const input = args ?? {};
  const conversation = name === 'get_conversation';
  const limit = intIn(input.limit, 1, conversation ? 250 : 100, conversation ? 100 : 20);
  if (typeof limit === 'string') return errorResult(`limit ${limit}.`);
  const page = intIn(input.page, 1, 10_000, 1);
  if (typeof page === 'string') return errorResult(`page ${page}.`);
  const kind = input.kind ?? 'all';
  if (kind !== 'all' && kind !== 'internal' && kind !== 'external') {
    return errorResult('kind must be all, internal or external.');
  }
  const entityType = input.entity_type ?? (conversation ? 'leads' : undefined);
  if (entityType !== undefined && !CARD_TYPES.has(String(entityType))) {
    return errorResult('entity_type must be leads, contacts or companies.');
  }
  const entityId = input.entity_id;
  if (entityId !== undefined && (typeof entityId !== 'number' || !Number.isSafeInteger(entityId))) {
    return errorResult('entity_id must be a number.');
  }
  if (conversation && entityId === undefined) return errorResult('entity_id is required.');
  if (!conversation && entityType !== undefined && entityId === undefined) {
    return errorResult('entity_type needs entity_id.');
  }
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!conversation && !query && entityId === undefined) {
    return errorResult('Give a query, an entity_id, or both.');
  }

  let range: { from?: number; to?: number };
  try {
    range = await kommoAPI.calendarRange(
      input.created_from as string | undefined,
      input.created_to as string | undefined,
    );
  } catch (error) {
    if (error instanceof Error && !('isAxiosError' in error)) return errorResult(error.message);
    throw error;
  }

  const params: KommoQueryParams = {
    limit,
    page,
    'order[created_at]': conversation ? 'asc' : 'desc',
  };
  if (query) params.query = query;
  if (entityId !== undefined) params['filter[entity_id]'] = entityId;
  if (kind === 'internal') params['filter[type]'] = 'internal';
  if (kind === 'external') {
    params['filter[type][0]'] = 'incoming';
    params['filter[type][1]'] = 'outgoing';
  }
  if (range.from !== undefined) params['filter[created_at][from]'] = range.from;
  if (range.to !== undefined) params['filter[created_at][to]'] = range.to;

  let data: MirrorPage;
  try {
    data = await archive.listMessages(params);
  } catch (error) {
    if (error instanceof ConvosaverError) return errorResult(error.message);
    throw error;
  }
  let items = Array.isArray(data.items) ? data.items : [];
  // The archive filters by card id only; ids of different card types can coincide.
  if (entityId !== undefined) {
    items = items.filter((item) => {
      const parent = messageParent(item.data ?? {});
      return parent?.type === entityType && parent?.id === entityId;
    });
  }
  const ctx = await context(kommoAPI);
  return textResult({
    page,
    has_more: Boolean(data.has_more),
    ...(typeof data.total === 'number' && entityId === undefined ? { total: data.total } : {}),
    count: items.length,
    messages: items.map((item) => normalizeMessage(item, ctx)),
  });
}
