import axios, { AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

export interface KommoConfig {
  baseUrl: string;
  accessToken: string;
  timeoutMs?: number;
  maxRetries?: number;
  timezone?: string;
  requestsPerSecond?: number;
}

interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

function assertTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
  } catch {
    throw new Error(`Fuso horário inválido: ${timezone}`);
  }
}

function parseCalendarDate(value: string): CalendarDate {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error('Período inválido. Use datas no formato YYYY-MM-DD.');
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const normalized = new Date(Date.UTC(year, month - 1, day));
  if (
    normalized.getUTCFullYear() !== year ||
    normalized.getUTCMonth() !== month - 1 ||
    normalized.getUTCDate() !== day
  ) {
    throw new Error('Período inválido. Use datas reais no formato YYYY-MM-DD.');
  }
  return { year, month, day };
}

function addCalendarDays(date: CalendarDate, days: number): CalendarDate {
  const result = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate(),
  };
}

function zonedStartOfDay(date: CalendarDate, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const desired = Date.UTC(date.year, date.month - 1, date.day);
  let instant = desired;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(instant)
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)]),
    );
    const represented = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const adjustment = desired - represented;
    instant += adjustment;
    if (adjustment === 0) break;
  }
  return Math.floor(instant / 1000);
}

function zonedCalendarDate(instant: Date, timezone: string): CalendarDate {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(instant)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  );
  return { year: parts.year, month: parts.month, day: parts.day };
}

interface RetryableRequestConfig extends InternalAxiosRequestConfig {
  retryCount?: number;
}

interface RateLimitState {
  queue: Promise<void>;
  nextRequestAt: number;
  cooldownUntil: number;
  minimumIntervalMs: number;
}

const rateLimitStates = new Map<string, RateLimitState>();

export function parseRetryAfter(value: unknown, now = Date.now()): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(String(value));
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - now);
}

export type KommoQueryParams = Record<string, string | number | boolean | undefined>;

export type LeadOrderField = 'created_at' | 'updated_at' | 'id';
export type SortDirection = 'asc' | 'desc';

export interface LeadListOptions {
  limit?: number;
  page?: number;
  query?: string;
  orderBy?: LeadOrderField;
  orderDirection?: SortDirection;
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  pipelineId?: number;
  statusId?: number;
  responsibleUserId?: number;
  withParam?: string;
}

export interface KommoCustomFieldValue {
  field_id?: number;
  field_name?: string;
  field_code?: string;
  values?: Array<Record<string, unknown>>;
}

export interface KommoCustomFieldDefinition {
  id: number;
  name: string;
  code: string | null;
  type: string;
  is_api_only?: boolean;
  enums?: Array<{ id: number; value: string }> | null;
  group_id?: string | null;
  /** Stages in which the Kommo UI requires this field (not enforced by the API). */
  required_statuses?: Array<{ pipeline_id: number; status_id: number }>;
}

export interface KommoAccount {
  id: number;
  name: string;
  subdomain: string;
  country?: string;
  currency?: string;
  timezone?: string;
  [key: string]: unknown;
}

export interface KommoUser {
  id: number;
  name: string;
  email?: string;
  language?: string;
  rights?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface KommoLead {
  id: number;
  name: string;
  price: number;
  status_id: number;
  pipeline_id: number;
  created_at: number;
  updated_at: number;
  responsible_user_id: number;
  created_by: number;
  closed_at?: number;
  loss_reason_id?: number;
  source_id?: number;
  status?: string | number;
  tags?: string[];
  contacts?: KommoContact[];
  companies?: KommoCompany[];
}

export interface KommoContact {
  id: number;
  name: string;
  first_name: string;
  last_name: string;
  responsible_user_id: number;
  created_by: number;
  created_at: number;
  updated_at: number;
  custom_fields_values?: KommoCustomFieldValue[];
  tags?: string[];
  leads?: KommoLead[];
  companies?: KommoCompany[];
}

export interface KommoCompany {
  id: number;
  name: string;
  responsible_user_id: number;
  created_by: number;
  created_at: number;
  updated_at: number;
  custom_fields_values?: KommoCustomFieldValue[];
  tags?: string[];
  leads?: KommoLead[];
  contacts?: KommoContact[];
}

export interface KommoPipeline {
  id: number;
  name: string;
  sort: number;
  is_main: boolean;
  is_unsorted_on: boolean;
  is_archive: boolean;
  account_id: number;
  _links: {
    self: {
      href: string;
    };
  };
  _embedded?: { statuses?: Array<{ id: number; name: string }> };
}

export interface EnrichmentContext {
  timezone: string;
  pipelines: Map<number, { name: string; statuses: Map<number, string> }>;
  users: Map<number, string>;
}

export interface KommoTask {
  id: number;
  text: string;
  entity_id: number;
  entity_type: string;
  responsible_user_id: number;
  created_by: number;
  created_at: number;
  updated_at: number;
  complete_till: number;
  is_completed?: boolean;
  result?: {
    text: string;
  };
}

// Novas interfaces para Status
export interface KommoStatus {
  id: number;
  name: string;
  sort: number;
  color: string;
  pipeline_id: number;
  type: number;
  account_id: number;
}

// Motivos da perda de leads (API 2026)
export interface KommoLossReason {
  id: number;
  name: string;
  sort: number;
  is_editable?: boolean;
}

export type KommoEntityType = 'leads' | 'contacts' | 'companies';

/** Entities whose history GET /api/v4/events can filter on (plural, as in the rest of the API). */
export type KommoEventEntityType = 'leads' | 'contacts' | 'companies' | 'tasks';

export const EVENT_ENTITY_CODES: Record<KommoEventEntityType, string> = {
  leads: 'lead',
  contacts: 'contact',
  companies: 'company',
  tasks: 'task',
};

export interface EventListOptions {
  entityType?: KommoEventEntityType;
  entityIds?: number[];
  types?: string[];
  createdBy?: number[];
  /** lead_status_changed only: stage the lead moved into / out of (any pair matches). */
  statusAfter?: Array<{ pipelineId: number; statusId: number }>;
  statusBefore?: Array<{ pipelineId: number; statusId: number }>;
  /** YYYY-MM-DD, inclusive, in the account's business timezone. */
  createdFrom?: string;
  createdTo?: string;
  limit?: number;
  page?: number;
}

export interface KommoEvent {
  id: string;
  type: string;
  entity_id?: number;
  entity_type?: string;
  created_by?: number;
  created_at?: number;
  value_after?: unknown[];
  value_before?: unknown[];
  account_id?: number;
  _embedded?: { entity?: Record<string, unknown> };
}

export interface KommoEventType {
  key?: string;
  type?: number | string;
  lang?: string;
  color?: string | null;
  [key: string]: unknown;
}

export interface KommoNote {
  id?: number;
  entity_id?: number;
  note_type?: string;
  params?: {
    text?: string;
    [key: string]: unknown;
  };
  created_at?: number;
  updated_at?: number;
  is_pinned?: boolean;
}

// Novas interfaces para Relatórios
export interface KommoSalesReport {
  period: {
    from: string;
    to: string;
  };
  leads: {
    total: number;
    new: number;
    won: number;
    lost: number;
  };
  revenue: {
    total: number;
    average: number;
    conversion_rate: number;
  };
  performance: {
    by_user: Array<{
      user_id: number;
      user_name: string;
      leads_count: number;
      revenue: number;
    }>;
    by_pipeline: Array<{
      pipeline_id: number;
      pipeline_name: string;
      leads_count: number;
      revenue: number;
    }>;
  };
}

export interface KommoDashboardData {
  leads: {
    total: number;
    new_today: number;
    won_today: number;
    lost_today: number;
  };
  tasks: {
    total: number;
    completed_today: number;
    overdue: number;
  };
  revenue: {
    this_month: number;
    last_month: number;
    growth_percentage: number;
  };
  top_pipelines: Array<{
    id: number;
    name: string;
    leads_count: number;
    revenue: number;
  }>;
}

export class KommoAPI {
  private client: AxiosInstance;
  private configuredTimezone?: string;
  private rateLimitState: RateLimitState;

  constructor(config: KommoConfig) {
    if (config.timezone) assertTimezone(config.timezone);
    this.configuredTimezone = config.timezone;
    const maxRetries = config.maxRetries ?? 3;
    const timeoutMs = config.timeoutMs ?? 15_000;
    const requestsPerSecond = config.requestsPerSecond ?? 6;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('timeoutMs must be a positive integer');
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw new Error('maxRetries must be an integer between 0 and 10');
    }
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0 || requestsPerSecond > 6) {
      throw new Error('requestsPerSecond must be greater than 0 and at most 6');
    }
    const minimumIntervalMs = Math.ceil(1_000 / requestsPerSecond);
    const existingRateLimitState = rateLimitStates.get(config.baseUrl);
    this.rateLimitState = existingRateLimitState ?? {
      queue: Promise.resolve(),
      nextRequestAt: 0,
      cooldownUntil: 0,
      minimumIntervalMs,
    };
    this.rateLimitState.minimumIntervalMs = Math.max(
      this.rateLimitState.minimumIntervalMs,
      minimumIntervalMs,
    );
    rateLimitStates.set(config.baseUrl, this.rateLimitState);
    this.client = axios.create({
      baseURL: config.baseUrl,
      timeout: timeoutMs,
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        'Content-Type': 'application/json',
      },
    });
    this.client.interceptors.request.use(async (request) => {
      const scheduled = this.rateLimitState.queue.then(async () => {
        const waitMs =
          Math.max(0, this.rateLimitState.nextRequestAt, this.rateLimitState.cooldownUntil) -
          Date.now();
        if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
        this.rateLimitState.nextRequestAt = Date.now() + this.rateLimitState.minimumIntervalMs;
      });
      this.rateLimitState.queue = scheduled.catch(() => undefined);
      await scheduled;
      return request;
    });
    this.client.interceptors.response.use(undefined, async (error: unknown) => {
      if (!axios.isAxiosError(error) || !error.config) throw error;
      const request = error.config as RetryableRequestConfig;
      const method = request.method?.toUpperCase() ?? 'GET';
      const status = error.response?.status;
      const retryableMethod = ['GET', 'HEAD', 'OPTIONS'].includes(method);
      const retryableFailure =
        status === 429 || status === 502 || status === 503 || status === 504 || !error.response;
      const retryAfter = error.response?.headers['retry-after'];
      const retryAfterMs = parseRetryAfter(retryAfter);
      if (status === 429 && retryAfterMs !== undefined) {
        this.rateLimitState.cooldownUntil = Math.max(
          this.rateLimitState.cooldownUntil,
          Date.now() + retryAfterMs,
        );
      }
      request.retryCount = request.retryCount ?? 0;
      if (!retryableMethod || !retryableFailure || request.retryCount >= maxRetries) throw error;

      request.retryCount += 1;
      const backoffMs = Math.min(250 * 2 ** (request.retryCount - 1), 4_000);
      const jitterMs = Math.floor(Math.random() * 100);
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs ?? backoffMs + jitterMs));
      return this.client.request(request);
    });
  }

  private enrichmentCache?: { expiresAt: number; value: Promise<EnrichmentContext> };

  /**
   * Names and timezone used to normalize entities for the model: pipeline and
   * stage names, user names, and the account's business timezone. Cached
   * 10 minutes per client; failures degrade to IDs only.
   */
  getEnrichmentContext(): Promise<EnrichmentContext> {
    if (this.enrichmentCache && this.enrichmentCache.expiresAt > Date.now()) {
      return this.enrichmentCache.value;
    }
    const value = (async (): Promise<EnrichmentContext> => {
      const [account, pipelines, users] = await Promise.all([
        this.getAccount().catch(() => undefined),
        this.getPipelines().catch(() => undefined),
        this.client
          .get('/api/v4/users', { params: { limit: 250 } })
          .then((response) => response.data as { _embedded?: { users?: KommoUser[] } })
          .catch(() => undefined),
      ]);
      let timezone = this.configuredTimezone ?? account?.timezone ?? 'UTC';
      try {
        assertTimezone(timezone);
      } catch {
        timezone = 'UTC';
      }
      const pipelineMap = new Map<number, { name: string; statuses: Map<number, string> }>();
      for (const pipeline of pipelines?._embedded?.pipelines ?? []) {
        const statuses = new Map<number, string>();
        for (const status of pipeline._embedded?.statuses ?? [])
          statuses.set(status.id, status.name);
        pipelineMap.set(pipeline.id, { name: pipeline.name, statuses });
      }
      const userMap = new Map<number, string>();
      for (const user of users?._embedded?.users ?? []) userMap.set(user.id, user.name);
      return { timezone, pipelines: pipelineMap, users: userMap };
    })();
    this.enrichmentCache = { expiresAt: Date.now() + 10 * 60_000, value };
    value.catch(() => {
      this.enrichmentCache = undefined;
    });
    return value;
  }

  private customFieldsCache = new Map<
    KommoEntityType,
    { expiresAt: number; fields: KommoCustomFieldDefinition[] }
  >();

  /** Custom field definitions of this account (cached 10 min per client). */
  async getCustomFields(entityType: KommoEntityType): Promise<KommoCustomFieldDefinition[]> {
    const cached = this.customFieldsCache.get(entityType);
    if (cached && cached.expiresAt > Date.now()) return cached.fields;
    const fields: KommoCustomFieldDefinition[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const response = await this.client.get(`/api/v4/${entityType}/custom_fields`, {
        params: { limit: 250, page },
      });
      const data = response.data as
        | {
            _embedded?: { custom_fields?: KommoCustomFieldDefinition[] };
            _links?: { next?: unknown };
          }
        | undefined;
      fields.push(...(data?._embedded?.custom_fields ?? []));
      if (!data?._links?.next) break;
    }
    this.customFieldsCache.set(entityType, { expiresAt: Date.now() + 10 * 60_000, fields });
    return fields;
  }

  // Account methods
  async getAccount(): Promise<KommoAccount> {
    const response = await this.client.get('/api/v4/account');
    return response.data;
  }

  private getBusinessTimezone(account: KommoAccount): string {
    const timezone = this.configuredTimezone ?? account.timezone ?? 'UTC';
    assertTimezone(timezone);
    return timezone;
  }

  /**
   * Unix bounds of calendar dates (YYYY-MM-DD, inclusive) in the account's
   * business timezone, as used by the Kommo date filters.
   */
  async calendarRange(from?: string, to?: string): Promise<{ from?: number; to?: number }> {
    if (!from && !to) return {};
    const timezone = this.getBusinessTimezone(await this.getAccount());
    return {
      ...(from ? { from: zonedStartOfDay(parseCalendarDate(from), timezone) } : {}),
      ...(to
        ? { to: zonedStartOfDay(addCalendarDays(parseCalendarDate(to), 1), timezone) - 1 }
        : {}),
    };
  }

  // Leads methods
  async getLeads(params?: KommoQueryParams): Promise<{ _embedded: { leads: KommoLead[] } }> {
    const response = await this.client.get('/api/v4/leads', { params });
    return response.data;
  }

  private async buildLeadListParams(options: LeadListOptions): Promise<KommoQueryParams> {
    const params: KommoQueryParams = {
      limit: options.limit ?? 250,
      page: options.page ?? 1,
    };
    if (options.query) params.query = options.query;
    if (options.withParam) params.with = options.withParam;

    const orderBy = options.orderBy ?? 'created_at';
    const orderDirection = options.orderDirection ?? 'desc';
    params[`order[${orderBy}]`] = orderDirection;

    if (options.createdFrom || options.createdTo || options.updatedFrom || options.updatedTo) {
      const timezone = this.getBusinessTimezone(await this.getAccount());
      const startOf = (value: string) => zonedStartOfDay(parseCalendarDate(value), timezone);
      const endOf = (value: string) =>
        zonedStartOfDay(addCalendarDays(parseCalendarDate(value), 1), timezone) - 1;
      if (options.createdFrom) params['filter[created_at][from]'] = startOf(options.createdFrom);
      if (options.createdTo) params['filter[created_at][to]'] = endOf(options.createdTo);
      if (options.updatedFrom) params['filter[updated_at][from]'] = startOf(options.updatedFrom);
      if (options.updatedTo) params['filter[updated_at][to]'] = endOf(options.updatedTo);
    }

    if (options.responsibleUserId !== undefined) {
      params['filter[responsible_user_id][]'] = options.responsibleUserId;
    }
    // A API exige pipeline_id junto do status_id; sozinho, o status é ignorado em silêncio.
    if (options.statusId !== undefined) {
      if (options.pipelineId === undefined) {
        throw new Error('status_id exige pipeline_id: a API do Kommo ignora o status sozinho.');
      }
      params['filter[statuses][0][pipeline_id]'] = options.pipelineId;
      params['filter[statuses][0][status_id]'] = options.statusId;
    } else if (options.pipelineId !== undefined) {
      params['filter[pipeline_id][]'] = options.pipelineId;
    }

    return params;
  }

  async listLeads(options: LeadListOptions = {}): Promise<{ _embedded: { leads: KommoLead[] } }> {
    const params = await this.buildLeadListParams(options);
    const response = await this.client.get('/api/v4/leads', { params });
    // O Kommo responde 204 sem corpo quando nenhum lead casa com o filtro.
    return response.data && typeof response.data === 'object'
      ? response.data
      : { _embedded: { leads: [] } };
  }

  async getAllLeads(params?: KommoQueryParams): Promise<KommoLead[]> {
    const allLeads: KommoLead[] = [];
    let page = 1;
    let hasMore = true;
    const limit = 250; // API limit per page

    while (hasMore) {
      const response = await this.client.get('/api/v4/leads', {
        params: { ...params, limit, page },
      });
      const data = response.data;
      allLeads.push(...(data._embedded?.leads ?? []));
      hasMore = Boolean(data._links?.next);
      page += 1;
    }

    return allLeads;
  }

  async getAllLeadsMatching(
    options: Omit<LeadListOptions, 'limit' | 'page'> = {},
  ): Promise<KommoLead[]> {
    const allLeads: KommoLead[] = [];
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const data = await this.listLeads({ ...options, page, limit: 250 });
      const leads = data._embedded?.leads ?? [];
      allLeads.push(...leads);
      hasMore = leads.length === 250;
      page += 1;
    }

    return allLeads;
  }

  async getAllTasks(params?: KommoQueryParams): Promise<KommoTask[]> {
    const allTasks: KommoTask[] = [];
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const response = await this.client.get('/api/v4/tasks', {
        params: { ...params, limit: 250, page },
      });
      const data = response.data;
      allTasks.push(...(data._embedded?.tasks ?? []));
      hasMore = Boolean(data._links?.next);
      page += 1;
    }
    return allTasks;
  }

  async getLead(id: number): Promise<KommoLead> {
    const response = await this.client.get(`/api/v4/leads/${id}`);
    return response.data;
  }

  /** The lead with its linked contact ids (`_embedded.contacts`). */
  async getLeadWithContacts(
    id: number,
  ): Promise<KommoLead & { _embedded?: { contacts?: Array<{ id: number }> } }> {
    const response = await this.client.get(`/api/v4/leads/${id}`, { params: { with: 'contacts' } });
    return response.data;
  }

  async createLead(lead: Partial<KommoLead>): Promise<KommoLead> {
    const response = await this.client.post('/api/v4/leads', [lead]);
    return response.data._embedded.leads[0];
  }

  async updateLead(id: number, lead: Partial<KommoLead>): Promise<KommoLead> {
    const response = await this.client.patch(`/api/v4/leads/${id}`, lead);
    return response.data;
  }

  // Motivos da perda de leads (API 2026)
  async getLossReasons(): Promise<{ _embedded: { loss_reasons: KommoLossReason[] } }> {
    const response = await this.client.get('/api/v4/leads/loss_reasons');
    return response.data;
  }

  async getLossReason(id: number): Promise<KommoLossReason> {
    const response = await this.client.get(`/api/v4/leads/loss_reasons/${id}`);
    return response.data;
  }

  // Contacts methods
  async getContacts(
    params?: KommoQueryParams,
  ): Promise<{ _embedded: { contacts: KommoContact[] } }> {
    const response = await this.client.get('/api/v4/contacts', { params });
    return response.data;
  }

  async getContact(id: number): Promise<KommoContact> {
    const response = await this.client.get(`/api/v4/contacts/${id}`);
    return response.data;
  }

  async createContact(contact: Partial<KommoContact>): Promise<KommoContact> {
    const response = await this.client.post('/api/v4/contacts', [contact]);
    return response.data._embedded.contacts[0];
  }

  async updateContact(id: number, contact: Partial<KommoContact>): Promise<KommoContact> {
    const response = await this.client.patch(`/api/v4/contacts/${id}`, contact);
    return response.data;
  }

  // Companies methods
  async getCompanies(
    params?: KommoQueryParams,
  ): Promise<{ _embedded: { companies: KommoCompany[] } }> {
    const response = await this.client.get('/api/v4/companies', { params });
    return response.data;
  }

  async getCompany(id: number): Promise<KommoCompany> {
    const response = await this.client.get(`/api/v4/companies/${id}`);
    return response.data;
  }

  async createCompany(company: Partial<KommoCompany>): Promise<KommoCompany> {
    const response = await this.client.post('/api/v4/companies', [company]);
    return response.data._embedded.companies[0];
  }

  async updateCompany(id: number, company: Partial<KommoCompany>): Promise<KommoCompany> {
    const response = await this.client.patch(`/api/v4/companies/${id}`, company);
    return response.data;
  }

  // Pipelines methods
  async getPipelines(): Promise<{ _embedded: { pipelines: KommoPipeline[] } }> {
    const response = await this.client.get('/api/v4/leads/pipelines');
    return response.data;
  }

  async getPipeline(id: number): Promise<KommoPipeline> {
    const response = await this.client.get(`/api/v4/leads/pipelines/${id}`);
    return response.data;
  }

  // Tasks methods
  async getTasks(params?: KommoQueryParams): Promise<{ _embedded: { tasks: KommoTask[] } }> {
    const response = await this.client.get('/api/v4/tasks', { params });
    return response.data;
  }

  async getTask(id: number): Promise<KommoTask> {
    const response = await this.client.get(`/api/v4/tasks/${id}`);
    return response.data;
  }

  async createTask(task: Partial<KommoTask>): Promise<KommoTask> {
    const response = await this.client.post('/api/v4/tasks', [task]);
    return response.data._embedded.tasks[0];
  }

  async updateTask(id: number, task: Partial<KommoTask>): Promise<KommoTask> {
    const response = await this.client.patch(`/api/v4/tasks/${id}`, task);
    return response.data;
  }

  // Users methods
  async getUsers(): Promise<{ _embedded: { users: KommoUser[] } }> {
    const response = await this.client.get('/api/v4/users', { params: { limit: 250 } });
    return response.data;
  }

  async getUser(id: number): Promise<KommoUser> {
    const response = await this.client.get(`/api/v4/users/${id}`);
    return response.data;
  }

  // ===== NOVOS MÉTODOS: GESTÃO DE STATUS E PIPELINES =====

  // Status de leads
  async getLeadStatuses(pipelineId: number): Promise<{ _embedded: { statuses: KommoStatus[] } }> {
    const response = await this.client.get(`/api/v4/leads/pipelines/${pipelineId}/statuses`);
    return response.data;
  }

  async createLeadStatus(
    pipelineId: number,
    statusData: Partial<KommoStatus>,
  ): Promise<KommoStatus> {
    const response = await this.client.post(`/api/v4/leads/pipelines/${pipelineId}/statuses`, [
      statusData,
    ]);
    return response.data._embedded.statuses[0];
  }

  async updateLeadStatus(statusId: number, statusData: Partial<KommoStatus>): Promise<KommoStatus> {
    const response = await this.client.patch(
      `/api/v4/leads/pipelines/statuses/${statusId}`,
      statusData,
    );
    return response.data;
  }

  // Movimentação de leads
  async moveLeadToStatus(leadId: number, statusId: number): Promise<KommoLead> {
    const response = await this.client.patch(`/api/v4/leads/${leadId}`, { status_id: statusId });
    return response.data;
  }

  async moveLeadToPipeline(
    leadId: number,
    pipelineId: number,
    statusId?: number,
  ): Promise<KommoLead> {
    const updateData: Pick<KommoLead, 'pipeline_id'> & Partial<Pick<KommoLead, 'status_id'>> = {
      pipeline_id: pipelineId,
    };
    if (statusId) {
      updateData.status_id = statusId;
    }
    const response = await this.client.patch(`/api/v4/leads/${leadId}`, updateData);
    return response.data;
  }

  // ===== RELATÓRIOS CALCULADOS COM ENDPOINTS PÚBLICOS =====

  async getSalesReport(dateFrom: string, dateTo: string): Promise<KommoSalesReport> {
    const fromDate = parseCalendarDate(dateFrom);
    const toDate = parseCalendarDate(dateTo);
    const [account, leads, pipelinesResponse, usersResponse] = await Promise.all([
      this.getAccount(),
      this.getAllLeads(),
      this.getPipelines(),
      this.getUsers(),
    ]);
    const timezone = this.getBusinessTimezone(account);
    const from = zonedStartOfDay(fromDate, timezone);
    const toExclusive = zonedStartOfDay(addCalendarDays(toDate, 1), timezone);
    if (from >= toExclusive) {
      throw new Error('Período inválido. Use datas no formato YYYY-MM-DD.');
    }
    const created = leads.filter(
      (lead) => lead.created_at >= from && lead.created_at < toExclusive,
    );
    const closed = leads.filter(
      (lead) =>
        lead.closed_at !== undefined && lead.closed_at >= from && lead.closed_at < toExclusive,
    );
    const won = closed.filter((lead) => lead.status_id === 142);
    const lost = closed.filter((lead) => lead.status_id === 143);
    const revenue = won.reduce((sum, lead) => sum + (lead.price || 0), 0);
    const pipelineNames = new Map(
      (pipelinesResponse._embedded?.pipelines ?? []).map((pipeline) => [
        pipeline.id,
        pipeline.name,
      ]),
    );
    const userNames = new Map(
      (usersResponse._embedded?.users ?? []).map((user) => [user.id, user.name]),
    );
    const aggregate = <T extends number>(
      items: KommoLead[],
      key: (lead: KommoLead) => T,
      name: (id: T) => string,
    ) =>
      Array.from(
        items.reduce((groups, lead) => {
          const id = key(lead);
          const current = groups.get(id) ?? { count: 0, revenue: 0 };
          current.count += 1;
          current.revenue += lead.price || 0;
          groups.set(id, current);
          return groups;
        }, new Map<T, { count: number; revenue: number }>()),
      ).map(([id, values]) => ({ id, name: name(id), ...values }));
    const byUser = aggregate(
      won,
      (lead) => lead.responsible_user_id,
      (id) => userNames.get(id) ?? String(id),
    );
    const byPipeline = aggregate(
      won,
      (lead) => lead.pipeline_id,
      (id) => pipelineNames.get(id) ?? String(id),
    );

    return {
      period: { from: dateFrom, to: dateTo },
      leads: { total: created.length, new: created.length, won: won.length, lost: lost.length },
      revenue: {
        total: revenue,
        average: won.length > 0 ? revenue / won.length : 0,
        conversion_rate:
          won.length + lost.length > 0 ? (won.length / (won.length + lost.length)) * 100 : 0,
      },
      performance: {
        by_user: byUser.map(({ id, name, count, revenue: value }) => ({
          user_id: id,
          user_name: name,
          leads_count: count,
          revenue: value,
        })),
        by_pipeline: byPipeline.map(({ id, name, count, revenue: value }) => ({
          pipeline_id: id,
          pipeline_name: name,
          leads_count: count,
          revenue: value,
        })),
      },
    };
  }

  async getDashboardData(): Promise<KommoDashboardData> {
    const [account, leads, tasks, pipelinesResponse] = await Promise.all([
      this.getAccount(),
      this.getAllLeads(),
      this.getAllTasks(),
      this.getPipelines(),
    ]);
    const now = new Date();
    const timezone = this.getBusinessTimezone(account);
    const today = zonedCalendarDate(now, timezone);
    const todayStart = zonedStartOfDay(today, timezone);
    const monthStart = zonedStartOfDay({ ...today, day: 1 }, timezone);
    const previousMonthDate = new Date(Date.UTC(today.year, today.month - 2, 1));
    const lastMonthStart = zonedStartOfDay(
      {
        year: previousMonthDate.getUTCFullYear(),
        month: previousMonthDate.getUTCMonth() + 1,
        day: 1,
      },
      timezone,
    );
    const won = leads.filter((lead) => lead.status_id === 142);
    const revenueForPeriod = (from: number, to: number) =>
      won
        .filter(
          (lead) => lead.closed_at !== undefined && lead.closed_at >= from && lead.closed_at < to,
        )
        .reduce((sum, lead) => sum + (lead.price || 0), 0);
    const thisMonth = revenueForPeriod(monthStart, Math.floor(now.getTime() / 1000) + 1);
    const lastMonth = revenueForPeriod(lastMonthStart, monthStart);
    const pipelineNames = new Map(
      (pipelinesResponse._embedded?.pipelines ?? []).map((pipeline) => [
        pipeline.id,
        pipeline.name,
      ]),
    );
    const pipelineTotals = new Map<number, { leads_count: number; revenue: number }>();
    for (const lead of leads) {
      const current = pipelineTotals.get(lead.pipeline_id) ?? { leads_count: 0, revenue: 0 };
      current.leads_count += 1;
      if (lead.status_id === 142) current.revenue += lead.price || 0;
      pipelineTotals.set(lead.pipeline_id, current);
    }
    return {
      leads: {
        total: leads.length,
        new_today: leads.filter((lead) => lead.created_at >= todayStart).length,
        won_today: won.filter((lead) => (lead.closed_at ?? 0) >= todayStart).length,
        lost_today: leads.filter(
          (lead) => lead.status_id === 143 && (lead.closed_at ?? 0) >= todayStart,
        ).length,
      },
      tasks: {
        total: tasks.length,
        completed_today: tasks.filter((task) => task.is_completed && task.updated_at >= todayStart)
          .length,
        overdue: tasks.filter(
          (task) => !task.is_completed && task.complete_till < Math.floor(now.getTime() / 1000),
        ).length,
      },
      revenue: {
        this_month: thisMonth,
        last_month: lastMonth,
        growth_percentage: lastMonth > 0 ? ((thisMonth - lastMonth) / lastMonth) * 100 : 0,
      },
      top_pipelines: Array.from(pipelineTotals, ([id, values]) => ({
        id,
        name: pipelineNames.get(id) ?? String(id),
        ...values,
      }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 5),
    };
  }

  // ===== EVENTOS (histórico) =====

  /**
   * Builds GET /api/v4/events query parameters. Validates the constraints Kommo
   * enforces server-side (entity_id needs exactly one entity; at most 10 ids
   * or users) so the model gets a precise error instead of an opaque 400.
   */
  async buildEventListParams(options: EventListOptions): Promise<KommoQueryParams> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
    const page = Math.max(Math.trunc(options.page ?? 1), 1);
    const params: KommoQueryParams = { limit, page };
    if (options.entityType) {
      params['filter[entity]'] = EVENT_ENTITY_CODES[options.entityType];
      // Linked entity names, so the model need not fetch each entity.
      if (options.entityType !== 'tasks') {
        params.with = `${EVENT_ENTITY_CODES[options.entityType]}_name`;
      }
    }
    if (options.entityIds && options.entityIds.length > 0) {
      if (!options.entityType) {
        throw new Error('entity_ids exige entity_type: a API do Kommo filtra ids de um só tipo.');
      }
      if (options.entityIds.length > 10) {
        throw new Error('entity_ids aceita no máximo 10 ids por consulta.');
      }
      params['filter[entity_id]'] = options.entityIds.join(',');
    }
    if (options.types && options.types.length > 0) {
      if (options.types.length > 10) throw new Error('types aceita no máximo 10 tipos.');
      const perField = options.types.filter((type) =>
        /^custom_field_\d+_value_changed$/.test(type),
      );
      if (perField.length > 0 && options.types.length > 1) {
        throw new Error(
          'custom_field_<id>_value_changed não pode ser combinado com outros tipos (restrição do Kommo).',
        );
      }
      params['filter[type]'] = options.types.join(',');
    }
    if (options.createdBy && options.createdBy.length > 0) {
      if (options.createdBy.length > 10) {
        throw new Error('created_by aceita no máximo 10 usuários.');
      }
      params['filter[created_by]'] = options.createdBy.join(',');
    }
    for (const [side, pairs] of [
      ['value_after', options.statusAfter],
      ['value_before', options.statusBefore],
    ] as const) {
      if (!pairs || pairs.length === 0) continue;
      if (pairs.length > 50) throw new Error('Filtro de etapas excede 50 combinações.');
      pairs.forEach((pair, index) => {
        params[`filter[${side}][leads_statuses][${index}][pipeline_id]`] = pair.pipelineId;
        params[`filter[${side}][leads_statuses][${index}][status_id]`] = pair.statusId;
      });
    }
    if (options.createdFrom || options.createdTo) {
      const timezone = this.getBusinessTimezone(await this.getAccount());
      if (options.createdFrom) {
        params['filter[created_at][from]'] = zonedStartOfDay(
          parseCalendarDate(options.createdFrom),
          timezone,
        );
      }
      if (options.createdTo) {
        params['filter[created_at][to]'] =
          zonedStartOfDay(addCalendarDays(parseCalendarDate(options.createdTo), 1), timezone) - 1;
      }
    }
    return params;
  }

  /** Events (history) visible to the token's user. Kommo answers 204 when none match. */
  async listEvents(options: EventListOptions = {}): Promise<{
    _page?: number;
    _links?: { next?: unknown };
    _embedded: { events: KommoEvent[] };
  }> {
    const params = await this.buildEventListParams(options);
    const response = await this.client.get('/api/v4/events', { params });
    const data = response.data as
      | { _page?: number; _links?: { next?: unknown }; _embedded?: { events?: KommoEvent[] } }
      | undefined;
    if (!data || typeof data !== 'object') return { _embedded: { events: [] } };
    return { ...data, _embedded: { events: data._embedded?.events ?? [] } };
  }

  private eventTypesCache = new Map<string, { expiresAt: number; types: KommoEventType[] }>();

  /** Event type catalogue (cached 1 h per client and language). */
  async getEventTypes(languageCode?: string): Promise<KommoEventType[]> {
    const key = languageCode ?? '';
    const cached = this.eventTypesCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.types;
    const response = await this.client.get('/api/v4/events/types', {
      params: languageCode ? { language_code: languageCode } : undefined,
    });
    const data = response.data as { _embedded?: Record<string, unknown> } | undefined;
    const embedded = data?._embedded ?? {};
    const list = embedded.events_types ?? embedded.event_types ?? embedded.types;
    const types = Array.isArray(list) ? (list as KommoEventType[]) : [];
    this.eventTypesCache.set(key, { expiresAt: Date.now() + 60 * 60_000, types });
    return types;
  }

  // ===== NOTAS =====
  async getNotes(
    entityType: KommoEntityType,
    entityId: number,
    params?: Record<string, unknown>,
  ): Promise<{ _embedded: { notes: KommoNote[] } }> {
    const response = await this.client.get(`/api/v4/${entityType}/${entityId}/notes`, { params });
    return response.data;
  }

  async createNote(
    entityType: KommoEntityType,
    entityId: number,
    note: Partial<KommoNote>,
  ): Promise<KommoNote> {
    const response = await this.client.post(`/api/v4/${entityType}/${entityId}/notes`, [note]);
    return response.data._embedded.notes[0];
  }

  async pinNote(entityType: KommoEntityType, noteId: number): Promise<unknown> {
    const response = await this.client.post(`/api/v4/${entityType}/notes/${noteId}/pin`);
    return response.data;
  }

  async unpinNote(entityType: KommoEntityType, noteId: number): Promise<unknown> {
    const response = await this.client.post(`/api/v4/${entityType}/notes/${noteId}/unpin`);
    return response.data;
  }

  // ===== SALESBOT (API v4 2026) =====
  async runSalesbot(botId: number, entityId: number, entityType: 'leads'): Promise<unknown> {
    const response = await this.client.post('/api/v4/bots/run', [
      { bot_id: botId, entity_id: entityId, entity_type: entityType },
    ]);
    return { accepted: response.status === 202 };
  }

  async stopSalesbot(botId: number, entityId: number, entityType: 'leads'): Promise<unknown> {
    const response = await this.client.post(`/api/v4/bots/${botId}/stop`, {
      entity_id: entityId,
      entity_type: entityType,
    });
    return { accepted: response.status === 202 };
  }

  async linkEntities(
    entityType: KommoEntityType,
    entityId: number,
    links: Array<{
      to_entity_id: number;
      to_entity_type: 'leads' | 'contacts' | 'companies' | 'catalog_elements';
      metadata?: {
        is_main?: boolean;
        catalog_id?: number;
        quantity?: number;
        updated_by?: number;
      };
    }>,
  ): Promise<unknown> {
    const response = await this.client.post(`/api/v4/${entityType}/${entityId}/link`, links);
    return response.data;
  }

  async searchEntities(
    query: string,
    entityTypes: Array<'leads' | 'contacts' | 'companies'> = ['leads', 'contacts', 'companies'],
    limit = 25,
  ): Promise<{
    query: string;
    results: {
      leads?: KommoLead[];
      contacts?: KommoContact[];
      companies?: KommoCompany[];
    };
  }> {
    const cappedLimit = Math.min(Math.max(limit, 1), 50);
    const results: {
      leads?: KommoLead[];
      contacts?: KommoContact[];
      companies?: KommoCompany[];
    } = {};

    await Promise.all(
      entityTypes.map(async (entityType) => {
        if (entityType === 'leads') {
          const data = await this.listLeads({ query, limit: cappedLimit, page: 1 });
          results.leads = data._embedded?.leads ?? [];
          return;
        }
        if (entityType === 'contacts') {
          const data = await this.getContacts({ query, limit: cappedLimit, page: 1 });
          results.contacts = data._embedded?.contacts ?? [];
          return;
        }
        const data = await this.getCompanies({ query, limit: cappedLimit, page: 1 });
        results.companies = data._embedded?.companies ?? [];
      }),
    );

    return { query, results };
  }
}
