import type { McpToolDefinition } from './types.js';

const entityTypeProperty = {
  type: 'string',
  enum: ['leads', 'contacts', 'companies'],
  description: 'Tipo da entidade',
};

const paginationProperties = {
  limit: { type: 'number', description: 'Número máximo de registros (padrão: 250)' },
  page: { type: 'number', description: 'Página para paginação (padrão: 1)' },
};

const CUSTOM_FIELDS_PROPERTY = {
  type: 'object',
  description:
    'Custom field values keyed by field name, code or ID, e.g. {"NIF": "X1234", "Origen": "Web"}. Select fields take the option label; multiselect a list; checkbox true/false; numbers accept 1.500,50; dates YYYY-MM-DD or DD/MM/YYYY; phone/e-mail a string or {value, type: WORK|MOB|...}; null clears the field. Validated against the account schema and deployment rules (allowed codes, normalization, read-only fields); see get_custom_fields.',
  additionalProperties: true,
} as const;

/** Fields shared by create_lead and update_lead (see src/mcp/lead-input.ts). */
const LEAD_WRITE_PROPERTIES = {
  price: { type: 'number', description: 'Lead value (price)' },
  responsible_user: {
    type: ['string', 'number'],
    description: 'Responsible user: Kommo user ID, full name or e-mail. Must be an active user.',
  },
  responsible_user_id: { type: 'number', description: 'Responsible user ID (alias)' },
  pipeline_id: { type: 'number', description: 'Pipeline ID' },
  pipeline: { type: 'string', description: 'Pipeline name (alternative to pipeline_id)' },
  status_id: { type: 'number', description: 'Stage (status) ID' },
  status: {
    type: 'string',
    description: 'Stage name within the given pipeline (needs pipeline or pipeline_id)',
  },
  loss_reason_id: { type: 'number', description: 'Loss reason ID (see get_loss_reasons)' },
  custom_fields: CUSTOM_FIELDS_PROPERTY,
  ignore_required_fields: {
    type: 'boolean',
    description:
      'Move to a stage even if fields Kommo requires there are empty. Only when the user explicitly accepts it.',
  },
  tags_to_add: { type: 'array', items: { type: 'string' }, description: 'Tag names to add' },
  tags_to_remove: {
    type: 'array',
    items: { type: 'string' },
    description: 'Tag names to remove',
  },
  contact_ids: {
    type: 'array',
    items: { type: 'number' },
    description: 'Contact IDs to link to the lead',
  },
  main_contact_id: { type: 'number', description: 'Contact ID to mark as main contact' },
  company_id: { type: 'number', description: 'Company ID to link to the lead' },
} as const;

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'get_custom_fields',
    title: 'Campos personalizados',
    description:
      "List this Kommo account's custom field definitions (name, type, code, options, read_only, number of stages where Kommo requires the field, deployment rules) for leads, contacts and/or companies. Entity results show these fields under custom_fields keyed by field name. Pass field for one field's full detail.",
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: { ...entityTypeProperty, description: 'Omit to get all three' },
        field: {
          type: 'string',
          description:
            'Name, code or ID of one field: returns its full detail (options, allowed values with labels, stages where it is required, whether it is writable). Uses entity_type, default leads.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_account',
    title: 'Informações da conta',
    description: 'Obter informações da conta Kommo',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_leads',
    title: 'Listar leads',
    description:
      'Obter lista de leads do Kommo CRM. Por padrão devolve os mais recentes primeiro (created_at desc).',
    inputSchema: {
      type: 'object',
      properties: {
        ...paginationProperties,
        query: { type: 'string', description: 'Filtro de busca (query da API)' },
        order_by: {
          type: 'string',
          enum: ['created_at', 'updated_at', 'id'],
          description: 'Campo de ordenação (padrão: created_at)',
        },
        order_dir: {
          type: 'string',
          enum: ['asc', 'desc'],
          description: 'Direção da ordenação (padrão: desc, mais recentes primeiro)',
        },
        created_from: { type: 'string', description: 'Criado a partir de (YYYY-MM-DD, inclusivo)' },
        created_to: { type: 'string', description: 'Criado até (YYYY-MM-DD, inclusivo)' },
        updated_from: {
          type: 'string',
          description: 'Atualizado a partir de (YYYY-MM-DD, inclusivo)',
        },
        updated_to: { type: 'string', description: 'Atualizado até (YYYY-MM-DD, inclusivo)' },
        pipeline_id: { type: 'number', description: 'Filtrar por funil' },
        status_id: { type: 'number', description: 'Filtrar por etapa (exige pipeline_id)' },
        responsible_user_id: { type: 'number', description: 'Filtrar por usuário responsável' },
        with: {
          type: 'string',
          description: 'Entidades adicionais separadas por vírgula (ex.: contacts)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_lead',
    title: 'Obter lead',
    description: 'Obter um lead específico pelo ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: 'ID do lead' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_lead',
    title: 'Criar lead',
    description:
      'Create a Kommo lead. Responsible user, pipeline and stage may be given by name; custom fields by field name with option labels; contacts and a company are linked on creation. The result echoes what each name resolved to.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Lead name' },
        ...LEAD_WRITE_PROPERTIES,
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_lead',
    title: 'Atualizar lead',
    description:
      'Update a Kommo lead: name, price, responsible user, pipeline/stage, loss reason, custom fields, tags, and linked contacts/company. Only the fields given change. Responsible user may be an ID, exact name or e-mail (see get_users).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Lead ID' },
        name: { type: 'string', description: 'New lead name' },
        ...LEAD_WRITE_PROPERTIES,
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_lead',
    title: 'Mover lead',
    description:
      'Move a lead to another stage or pipeline. Refused if fields Kommo requires in the target stage are empty; fill them with update_lead (custom_fields + status in one call).',
    inputSchema: {
      type: 'object',
      properties: {
        lead_id: { type: 'number', description: 'Lead ID' },
        status_id: { type: 'number', description: 'Target stage (status) ID' },
        pipeline_id: { type: 'number', description: 'Target pipeline ID (optional)' },
        ignore_required_fields: LEAD_WRITE_PROPERTIES.ignore_required_fields,
      },
      required: ['lead_id', 'status_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_pipelines',
    title: 'Listar pipelines',
    description: 'Obter pipelines de vendas e seus status',
    inputSchema: {
      type: 'object',
      properties: {
        pipeline_id: {
          type: 'number',
          description: 'ID do pipeline (opcional, para obter status)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_sales_report',
    title: 'Relatório de vendas',
    description: 'Obter relatório de vendas do Kommo CRM',
    inputSchema: {
      type: 'object',
      properties: {
        dateFrom: { type: 'string', description: 'Data inicial (YYYY-MM-DD)' },
        dateTo: { type: 'string', description: 'Data final (YYYY-MM-DD)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_dashboard',
    title: 'Dashboard',
    description: 'Obter dados do dashboard do Kommo CRM',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_contacts',
    title: 'Listar contatos',
    description: 'Obter lista de contatos do Kommo CRM',
    inputSchema: {
      type: 'object',
      properties: {
        ...paginationProperties,
        query: { type: 'string', description: 'Filtro de busca (query da API)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_contact',
    title: 'Obter contato',
    description: 'Obter um contato específico pelo ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: 'ID do contato' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_contact',
    title: 'Criar contato',
    description: 'Create a Kommo contact, including its custom fields (phone, e-mail, ...).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Full name' },
        first_name: { type: 'string', description: 'First name' },
        last_name: { type: 'string', description: 'Last name' },
        responsible_user: {
          type: ['string', 'number'],
          description: 'Responsible user: Kommo user ID, full name or e-mail',
        },
        responsible_user_id: { type: 'number', description: 'Responsible user ID (alias)' },
        custom_fields: CUSTOM_FIELDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_contact',
    title: 'Atualizar contato',
    description:
      'Update a Kommo contact: name, responsible user and custom fields. Only the fields given change.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Contact ID' },
        name: { type: 'string', description: 'Full name' },
        first_name: { type: 'string', description: 'First name' },
        last_name: { type: 'string', description: 'Last name' },
        responsible_user: {
          type: ['string', 'number'],
          description: 'Responsible user: Kommo user ID, full name or e-mail',
        },
        responsible_user_id: { type: 'number', description: 'Responsible user ID (alias)' },
        custom_fields: CUSTOM_FIELDS_PROPERTY,
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_companies',
    title: 'Listar empresas',
    description: 'Obter lista de empresas do Kommo CRM',
    inputSchema: {
      type: 'object',
      properties: {
        ...paginationProperties,
        query: { type: 'string', description: 'Filtro de busca (query da API)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_company',
    title: 'Obter empresa',
    description: 'Obter uma empresa específica pelo ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: 'ID da empresa' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_company',
    title: 'Criar empresa',
    description: 'Create a Kommo company, including its custom fields.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Company name' },
        responsible_user: {
          type: ['string', 'number'],
          description: 'Responsible user: Kommo user ID, full name or e-mail',
        },
        responsible_user_id: { type: 'number', description: 'Responsible user ID (alias)' },
        custom_fields: CUSTOM_FIELDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_company',
    title: 'Atualizar empresa',
    description:
      'Update a Kommo company: name, responsible user and custom fields. Only the fields given change.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Company ID' },
        name: { type: 'string', description: 'Company name' },
        responsible_user: {
          type: ['string', 'number'],
          description: 'Responsible user: Kommo user ID, full name or e-mail',
        },
        responsible_user_id: { type: 'number', description: 'Responsible user ID (alias)' },
        custom_fields: CUSTOM_FIELDS_PROPERTY,
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_tasks',
    title: 'Listar tarefas',
    description: 'Obter lista de tarefas do Kommo CRM',
    inputSchema: {
      type: 'object',
      properties: paginationProperties,
      additionalProperties: false,
    },
  },
  {
    name: 'get_task',
    title: 'Obter tarefa',
    description: 'Obter uma tarefa específica pelo ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: 'ID da tarefa' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_task',
    title: 'Criar tarefa',
    description: 'Criar uma nova tarefa vinculada a lead, contato ou empresa',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Texto da tarefa' },
        entity_id: { type: 'number', description: 'ID da entidade vinculada' },
        entity_type: entityTypeProperty,
        complete_till: { type: 'number', description: 'Timestamp Unix de conclusão' },
        responsible_user_id: { type: 'number', description: 'ID do usuário responsável' },
      },
      required: ['text', 'entity_id', 'entity_type', 'complete_till'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_task',
    title: 'Atualizar tarefa',
    description: 'Atualizar texto, prazo ou conclusão de uma tarefa',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'ID da tarefa' },
        text: { type: 'string', description: 'Texto da tarefa' },
        complete_till: { type: 'number', description: 'Timestamp Unix de conclusão' },
        is_completed: { type: 'boolean', description: 'Marca a tarefa como concluída' },
        responsible_user_id: { type: 'number', description: 'ID do usuário responsável' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_entities',
    title: 'Busca unificada',
    description: 'Buscar leads, contatos e/ou empresas pela query da API Kommo',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Texto de busca' },
        entity_types: {
          type: 'array',
          description: 'Tipos a incluir (padrão: leads, contacts, companies)',
          items: { type: 'string', enum: ['leads', 'contacts', 'companies'] },
        },
        limit: { type: 'number', description: 'Máximo por tipo (padrão: 25, máx.: 50)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'link_entities',
    title: 'Vincular entidades',
    description:
      'Vincular um contato, empresa ou lead a outra entidade via POST /api/v4/{entity}/{id}/link',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: entityTypeProperty,
        entity_id: { type: 'number', description: 'ID da entidade de origem' },
        to_entity_type: {
          type: 'string',
          enum: ['leads', 'contacts', 'companies'],
          description: 'Tipo da entidade de destino',
        },
        to_entity_id: { type: 'number', description: 'ID da entidade de destino' },
        is_main: {
          type: 'boolean',
          description: 'Se true, marca o contato como principal no lead',
        },
      },
      required: ['entity_type', 'entity_id', 'to_entity_type', 'to_entity_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_users',
    title: 'Listar usuários',
    description: 'Obter lista de usuários da conta Kommo',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_loss_reasons',
    title: 'Listar motivos de perda',
    description: 'Obter lista de motivos da perda de leads (API 2026)',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_loss_reason',
    title: 'Obter motivo de perda',
    description: 'Obter um motivo de perda específico pelo ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: 'ID do motivo de perda' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_notes',
    title: 'Listar notas',
    description: 'Obter notas de um lead, contato ou empresa',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: entityTypeProperty,
        entity_id: { type: 'number', description: 'ID da entidade' },
        ...paginationProperties,
      },
      required: ['entity_type', 'entity_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_note',
    title: 'Adicionar nota',
    description: 'Adicionar uma nota de texto a lead, contato ou empresa',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: entityTypeProperty,
        entity_id: { type: 'number', description: 'ID da entidade' },
        text: { type: 'string', description: 'Texto da nota' },
        note_type: { type: 'string', description: 'Tipo da nota (padrão: common)' },
      },
      required: ['entity_type', 'entity_id', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'pin_note',
    title: 'Fixar nota',
    description: 'Fixar uma nota no cartão da entidade (lead, contato ou empresa)',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: entityTypeProperty,
        note_id: { type: 'number', description: 'ID da nota' },
      },
      required: ['entity_type', 'note_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'unpin_note',
    title: 'Desafixar nota',
    description: 'Desafixar uma nota no cartão da entidade',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: entityTypeProperty,
        note_id: { type: 'number', description: 'ID da nota' },
      },
      required: ['entity_type', 'note_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_salesbot',
    title: 'Iniciar Salesbot',
    description: 'Iniciar um Salesbot (API v4). Requer entity_id e entity_type (ex.: leads).',
    inputSchema: {
      type: 'object',
      properties: {
        bot_id: { type: 'number', description: 'ID do Salesbot' },
        entity_id: { type: 'number', description: 'ID da entidade (ex.: lead)' },
        entity_type: { type: 'string', enum: ['leads'], description: 'Tipo da entidade' },
      },
      required: ['bot_id', 'entity_id', 'entity_type'],
      additionalProperties: false,
    },
  },
  {
    name: 'stop_salesbot',
    title: 'Parar Salesbot',
    description: 'Parar um Salesbot pelo ID do bot',
    inputSchema: {
      type: 'object',
      properties: {
        bot_id: { type: 'number', description: 'ID do bot Salesbot' },
        entity_id: { type: 'number', description: 'ID do lead' },
        entity_type: { type: 'string', enum: ['leads'], description: 'Tipo da entidade' },
      },
      required: ['bot_id', 'entity_id', 'entity_type'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_lead_stage_changes',
    title: 'Mudanças de etapa de leads',
    description:
      'History of leads moving between pipeline stages (Kommo event lead_status_changed): one row per move with lead, when (ISO, account timezone), who, and from/to pipeline and stage by name (outcome won/lost for closed stages). Newest first. Filter by lead, destination or origin stage, user and date range. pipeline_id alone = moves into any stage of that pipeline; to_status_id without a pipeline matches that stage in every pipeline (e.g. 142 won, 143 lost). Use get_pipelines for ids.',
    inputSchema: {
      type: 'object',
      properties: {
        lead_ids: {
          type: 'array',
          items: { type: 'number' },
          maxItems: 10,
          description: 'Only these leads (max 10)',
        },
        pipeline_id: {
          type: 'number',
          description: 'Moves into this pipeline; also the default pipeline for to/from_status_id',
        },
        to_status_id: { type: 'number', description: 'Destination stage id' },
        to_pipeline_id: {
          type: 'number',
          description: 'Destination pipeline (overrides pipeline_id)',
        },
        from_status_id: { type: 'number', description: 'Origin stage id' },
        from_pipeline_id: {
          type: 'number',
          description: 'Origin pipeline; alone = moves out of any stage of it',
        },
        created_by: {
          type: 'array',
          items: { type: 'number' },
          maxItems: 10,
          description: 'Only moves made by these user ids (0 = robot/automation)',
        },
        created_from: {
          type: 'string',
          description: 'From date YYYY-MM-DD, inclusive (account timezone)',
        },
        created_to: {
          type: 'string',
          description: 'To date YYYY-MM-DD, inclusive (account timezone)',
        },
        limit: { type: 'number', description: 'Rows per page, 1-100 (default 50)' },
        page: { type: 'number', description: 'Page number (default 1); follow has_more' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_events',
    title: 'Histórico de eventos',
    description:
      'Read the Kommo events history (audit trail): stage changes, responsible changes, field value changes (before/after), tags, links, notes, calls, chat messages, tasks. Newest first. Filter by entity, event type, author and date; use get_event_types for valid type codes. Users, pipelines, stages and custom fields are resolved to names; times are ISO in the account timezone. Kommo only returns events the calling user may see.',
    inputSchema: {
      type: 'object',
      properties: {
        entity_type: {
          type: 'string',
          enum: ['leads', 'contacts', 'companies', 'tasks'],
          description: 'Only events of this entity type. Required with entity_ids.',
        },
        entity_ids: {
          type: 'array',
          items: { type: 'number' },
          maxItems: 10,
          description: 'Only events of these entities (max 10; needs entity_type).',
        },
        types: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 10,
          description:
            'Event type codes, e.g. lead_status_changed, entity_responsible_changed, custom_field_value_changed, sale_field_changed, entity_tag_added, incoming_chat_message. custom_field_<id>_value_changed must be used alone.',
        },
        created_by: {
          type: 'array',
          items: { type: 'number' },
          maxItems: 10,
          description: 'Only events made by these user ids (0 = robot/integration).',
        },
        created_from: {
          type: 'string',
          description: 'From date YYYY-MM-DD, inclusive (account timezone)',
        },
        created_to: {
          type: 'string',
          description: 'To date YYYY-MM-DD, inclusive (account timezone)',
        },
        limit: { type: 'number', description: 'Events per page, 1-100 (default 50)' },
        page: { type: 'number', description: 'Page number (default 1); follow has_more' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_event_types',
    title: 'Tipos de eventos',
    description:
      'List the event type codes this Kommo account supports, with their display names, for use in get_events.types.',
    inputSchema: {
      type: 'object',
      properties: {
        language_code: {
          type: 'string',
          description: 'Language of the display names: en, es or pt (account default if omitted)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ask_kommo',
    title: 'Perguntar ao Kommo',
    description: 'Fazer perguntas inteligentes sobre dados do Kommo CRM usando IA conversacional',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Pergunta sobre dados do Kommo CRM' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
];
