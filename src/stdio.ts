#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { KommoAPI } from './kommo-api.js';
import { DomainNotes } from './domain-notes.js';
import { createConvosaverFromEnv } from './conversations.js';
import { createIllayLegacyFromEnv } from './illay-legacy.js';
import { createKommoMcpServer, writeConfirmationRequired } from './mcp/server.js';
import { describeError, validateRuntimeConfig } from './http-streamable.js';

dotenv.config({ quiet: true });

export function startStdioServer() {
  const configIssues = validateRuntimeConfig();
  // stdio is single-user: it always runs with one local Kommo token.
  if (!process.env.KOMMO_ACCESS_TOKEN && !configIssues.includes('KOMMO_ACCESS_TOKEN is required')) {
    configIssues.push('KOMMO_ACCESS_TOKEN is required');
  }
  if (configIssues.length > 0) throw new Error(configIssues.join('; '));
  if (!writeConfirmationRequired()) {
    console.warn(
      `[${new Date().toISOString()}] WARN: Write confirmation is disabled by MCP_CONFIRM_WRITES=false.`,
    );
  }

  const kommoAPI = new KommoAPI({
    baseUrl: process.env.KOMMO_BASE_URL!,
    accessToken: process.env.KOMMO_ACCESS_TOKEN!,
    timeoutMs: Number(process.env.KOMMO_TIMEOUT_MS ?? 15_000),
    maxRetries: Number(process.env.KOMMO_MAX_RETRIES ?? 3),
    timezone: process.env.KOMMO_TIMEZONE,
    requestsPerSecond: Number(process.env.KOMMO_REQUESTS_PER_SECOND ?? 6),
  });

  const domainNotes = process.env.KOMMO_DOMAIN_NOTES_FILE
    ? new DomainNotes(process.env.KOMMO_DOMAIN_NOTES_FILE, (message) =>
        console.warn(`[${new Date().toISOString()}] WARN: ${message}`),
      )
    : undefined;

  const convosaver = createConvosaverFromEnv();
  const illayLegacy = createIllayLegacyFromEnv();

  return serveStdio(
    () =>
      createKommoMcpServer(kommoAPI, { domainNotes: domainNotes?.get(), convosaver, illayLegacy }),
    {
      legacy: 'serve',
      onerror: (error) =>
        console.error(`[${new Date().toISOString()}] MCP stdio error: ${describeError(error)}`),
    },
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) startStdioServer();
