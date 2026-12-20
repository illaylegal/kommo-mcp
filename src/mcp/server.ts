import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import axios from 'axios';
import { z } from 'zod';
import { KommoAPI } from '../kommo-api.js';
import { MCP_TOOLS } from './tool-definitions.js';
import { executeTool } from './tool-handlers.js';
import { MCP_RESOURCES, readResource } from './resources.js';
import { MCP_PROMPTS, getPromptMessages } from './prompts.js';
import type { StaffPrincipal } from '../auth/oauth.js';
import { buildInstructions } from '../domain-notes.js';
import {
  CONVERSATION_TOOLS,
  CONVERSATION_TOOL_NAMES,
  executeConversationTool,
  type ConvosaverClient,
} from '../conversations.js';
import {
  ILLAY_LEGACY_TOOL_NAMES,
  executeIllayLegacyTool,
  illayLegacyTools,
  type IllayLegacyClient,
} from '../illay-legacy.js';

export interface KommoMcpServerOptions {
  /** Authenticated staff member (HTTP + OAuth). Undefined for stdio / static-token mode. */
  principal?: StaffPrincipal;
  /** Structured audit sink; receives metadata only, never CRM payloads or tokens. */
  audit?: (event: Record<string, unknown>) => void;
  /** Deployment domain notes (KOMMO_DOMAIN_NOTES_FILE); sent as instructions + resource. */
  domainNotes?: string;
  /** Chat archive (convosaver); its search tools are registered only when set. */
  convosaver?: ConvosaverClient;
  /** Illay legacy services (Drive folder, confirmation links); tools registered only when set. */
  illayLegacy?: IllayLegacyClient;
}

/** Numeric identifiers only, so the audit trail never copies CRM content. */
function auditIds(args: Record<string, unknown>): Record<string, number> {
  const ids: Record<string, number> = {};
  for (const [key, value] of Object.entries(args)) {
    if ((key === 'id' || key.endsWith('_id')) && typeof value === 'number') ids[key] = value;
  }
  return ids;
}

const WRITE_TOOLS = new Set([
  'create_lead',
  'update_lead',
  'move_lead',
  'create_contact',
  'update_contact',
  'create_company',
  'update_company',
  'create_task',
  'update_task',
  'link_entities',
  'add_note',
  'pin_note',
  'unpin_note',
  'run_salesbot',
  'stop_salesbot',
  'create_lead_drive_folder',
  'create_data_confirmation_links',
]);

export function writeConfirmationRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_CONFIRM_WRITES !== 'false';
}

export function isReadOnlyMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_READ_ONLY === 'true' || env.MCP_READ_ONLY === '1';
}

function safeToolError(error: unknown) {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const message =
      status === 401
        ? 'A autenticação com o Kommo falhou.'
        : status === 402
          ? 'A conta Kommo não está paga ou o plano não inclui este recurso (HTTP 402).'
          : status === 403
            ? 'A credencial não possui permissão para esta operação.'
            : status === 404
              ? 'O recurso solicitado não foi encontrado no Kommo.'
              : status === 429
                ? 'O limite de requisições do Kommo foi atingido. Tente novamente mais tarde.'
                : error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT'
                  ? 'A requisição ao Kommo excedeu o tempo limite.'
                  : 'A API do Kommo não conseguiu concluir a operação.';
    return { content: [{ type: 'text' as const, text: message }], isError: true };
  }
  return {
    content: [{ type: 'text' as const, text: 'Erro interno ao executar a tool.' }],
    isError: true,
  };
}

export function createKommoMcpServer(
  kommoAPI: KommoAPI,
  options: KommoMcpServerOptions = {},
): McpServer {
  const { principal, audit, domainNotes, convosaver, illayLegacy } = options;
  const instructions = buildInstructions(domainNotes ?? '');
  const server = new McpServer(
    {
      name: 'kommo-mcp-server',
      version: '3.0.0',
      description: 'MCP Server for Kommo CRM integration',
    },
    instructions ? { instructions } : undefined,
  );

  if (domainNotes) {
    server.registerResource(
      'Deployment domain notes',
      'kommo://domain-notes',
      {
        title: 'Deployment domain notes',
        description:
          'How this company interprets its Kommo account: pipeline/stage categories and vocabulary.',
        mimeType: 'text/markdown',
      },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: domainNotes }],
      }),
    );
  }

  const tools = [
    ...MCP_TOOLS,
    ...(convosaver ? CONVERSATION_TOOLS : []),
    ...illayLegacyTools(illayLegacy),
  ];
  for (const tool of tools) {
    const isWrite = WRITE_TOOLS.has(tool.name);
    const schema = isWrite
      ? {
          ...tool.inputSchema,
          properties: {
            ...((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}),
            confirm: {
              type: 'boolean',
              description: 'Confirma explicitamente a operação de escrita quando exigido.',
            },
          },
        }
      : tool.inputSchema;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(schema),
        annotations: {
          readOnlyHint: !isWrite,
          destructiveHint: isWrite,
          idempotentHint:
            !isWrite ||
            tool.name === 'pin_note' ||
            tool.name === 'unpin_note' ||
            ILLAY_LEGACY_TOOL_NAMES.has(tool.name),
          openWorldHint: true,
        },
      },
      async (args) => {
        if (isWrite && isReadOnlyMode()) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Servidor em modo somente leitura (MCP_READ_ONLY). Operações de escrita estão bloqueadas.',
              },
            ],
            isError: true,
          };
        }
        if (isWrite && principal && !principal.canWrite) {
          audit?.({
            event: 'tool_denied',
            email: principal.email,
            agent: principal.agentName,
            tool: tool.name,
            reason: 'missing kommo:write',
          });
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Sua conta não tem permissão de escrita (escopo kommo:write) neste servidor.',
              },
            ],
            isError: true,
          };
        }
        if (isWrite && writeConfirmationRequired() && args.confirm !== true) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Esta operação exige confirm=true. Use MCP_CONFIRM_WRITES=false apenas para desativar conscientemente esta proteção.',
              },
            ],
            isError: true,
          };
        }
        const toolArgs = { ...args };
        delete toolArgs.confirm;
        const auditBase = principal
          ? {
              email: principal.email,
              agent: principal.agentName,
              client: principal.clientId.startsWith('https://')
                ? principal.clientId
                : `dcr:${principal.clientId.slice(-8)}`,
            }
          : {};
        try {
          const result =
            convosaver && CONVERSATION_TOOL_NAMES.has(tool.name)
              ? await executeConversationTool(convosaver, kommoAPI, tool.name, toolArgs)
              : illayLegacy && ILLAY_LEGACY_TOOL_NAMES.has(tool.name)
                ? await executeIllayLegacyTool(illayLegacy, kommoAPI, tool.name, toolArgs)
                : await executeTool(kommoAPI, tool.name, toolArgs);
          audit?.({
            event: 'tool_call',
            ...auditBase,
            tool: tool.name,
            write: isWrite,
            ids: auditIds(toolArgs),
            ok: !result.isError,
          });
          return result;
        } catch (error) {
          audit?.({
            event: 'tool_call',
            ...auditBase,
            tool: tool.name,
            write: isWrite,
            ids: auditIds(toolArgs),
            ok: false,
            status: axios.isAxiosError(error) ? (error.response?.status ?? null) : null,
          });
          return safeToolError(error);
        }
      },
    );
  }

  for (const resource of MCP_RESOURCES) {
    server.registerResource(
      resource.name,
      resource.uri,
      {
        title: resource.name,
        description: resource.description,
        mimeType: resource.mimeType,
      },
      async (uri) => ({
        contents: await (async () => {
          try {
            return [
              {
                uri: uri.href,
                mimeType: resource.mimeType,
                text: await readResource(kommoAPI, uri.href),
              },
            ];
          } catch {
            throw new Error('Não foi possível carregar este resource do Kommo.');
          }
        })(),
      }),
    );
  }

  for (const prompt of MCP_PROMPTS) {
    const shape = Object.fromEntries(
      prompt.arguments.map((argument) => [
        argument.name,
        argument.required ? z.string() : z.string().optional(),
      ]),
    );
    server.registerPrompt(
      prompt.name,
      {
        description: prompt.description,
        argsSchema: z.object(shape),
      },
      async () => ({ messages: getPromptMessages(prompt.name) }),
    );
  }

  return server;
}
