import axios from 'axios';

/**
 * Process type catalogue of l'Eina (the firm's case-management platform),
 * read through its External API v1:
 *
 *   GET {EINA_URL}/api/external/v1/process-types?active=true&limit=200[&cursor=...]
 *   Authorization: Bearer <EINA_API_KEY>   (a client key with process_types:read)
 *
 * A process type's `sku` is what Kommo's CODI_PROCEDIMENT holds. A field rule
 * with `"allowed_from": "eina_process_types"` takes its allowed values from
 * here (SKU -> Spanish name), so a new procedure in l'Eina is accepted
 * without editing the rules file.
 *
 * Network egress added by this module: EINA_URL only (default
 * https://eina.illay.me), approved by the account owner on 2026-12-20.
 * Only the API key leaves; no CRM data is sent.
 */

export const EINA_DEFAULT_URL = 'https://eina.illay.me';
const TTL_MS = 60 * 60_000;
const FAILURE_TTL_MS = 5 * 60_000;
const MAX_PAGES = 50;

export class EinaUnavailableError extends Error {}

interface ProcessTypeItem {
  sku?: unknown;
  names?: Record<string, unknown> | null;
  active?: unknown;
}

interface ProcessTypePage {
  items?: ProcessTypeItem[];
  next_cursor?: string | null;
}

export function parseEinaUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('EINA_URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('EINA_URL must use https');
  return url.origin;
}

type Fetcher = (url: string, apiKey: string, cursor?: string) => Promise<ProcessTypePage>;

const defaultFetcher: Fetcher = async (baseUrl, apiKey, cursor) => {
  const response = await axios.get(`${baseUrl}/api/external/v1/process-types`, {
    params: { active: true, limit: 200, ...(cursor ? { cursor } : {}) },
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    timeout: 10_000,
    maxRedirects: 0,
  });
  return response.data as ProcessTypePage;
};

let cache: { expiresAt: number; value?: Record<string, string>; error?: string } | undefined;
let inflight: Promise<Record<string, string>> | undefined;
let fetcher: Fetcher = defaultFetcher;

/** Test hook. */
export function setEinaFetcherForTesting(next: Fetcher | undefined): void {
  fetcher = next ?? defaultFetcher;
  cache = undefined;
  inflight = undefined;
}

export function einaConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.EINA_API_KEY);
}

async function load(): Promise<Record<string, string>> {
  const apiKey = process.env.EINA_API_KEY;
  if (!apiKey) throw new EinaUnavailableError('EINA_API_KEY is not set');
  const baseUrl = parseEinaUrl(process.env.EINA_URL || EINA_DEFAULT_URL);
  const skus: Record<string, string> = {};
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await fetcher(baseUrl, apiKey, cursor);
    for (const item of data.items ?? []) {
      if (typeof item.sku !== 'string' || !item.sku.trim() || item.active === false) continue;
      const name = item.names?.es ?? item.names?.en ?? '';
      skus[item.sku.trim()] = typeof name === 'string' ? name : '';
    }
    if (!data.next_cursor) break;
    cursor = data.next_cursor;
  }
  if (Object.keys(skus).length === 0) {
    throw new EinaUnavailableError('l\u2019Eina returned no active process types');
  }
  return skus;
}

/**
 * Active process type SKUs -> Spanish name, cached one hour (a failure is
 * cached five minutes). Throws EinaUnavailableError when it cannot be read.
 */
export async function einaProcessTypes(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cache && cache.expiresAt > now) {
    if (cache.value) return cache.value;
    throw new EinaUnavailableError(cache.error ?? 'l\u2019Eina is unavailable');
  }
  inflight ??= load()
    .then((value) => {
      cache = { expiresAt: Date.now() + TTL_MS, value };
      return value;
    })
    .catch((error: unknown) => {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      const message =
        error instanceof EinaUnavailableError
          ? error.message
          : `l\u2019Eina process types could not be read${status ? ` (HTTP ${status})` : ''}`;
      // Never log the error object: its config carries the Authorization header.
      console.error(message);
      cache = { expiresAt: Date.now() + FAILURE_TTL_MS, error: message };
      throw new EinaUnavailableError(message);
    })
    .finally(() => {
      inflight = undefined;
    });
  return inflight;
}
