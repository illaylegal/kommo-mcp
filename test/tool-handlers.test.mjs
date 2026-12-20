import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../dist/mcp/tool-handlers.js';
import { MCP_TOOLS } from '../dist/mcp/tool-definitions.js';

function resultData(result) {
  assert.equal(result.isError, undefined);
  assert.equal(result.content.length, 1);
  return JSON.parse(result.content[0].text);
}

test('get_lead delegates the requested ID and serializes the response', async () => {
  const calls = [];
  const api = {
    async getLead(id) {
      calls.push(id);
      return { id, name: 'Lead de teste' };
    },
  };

  const result = await executeTool(api, 'get_lead', { id: 42 });

  assert.deepEqual(calls, [42]);
  assert.deepEqual(resultData(result), { entity_type: 'lead', id: 42, name: 'Lead de teste' });
});

test('get_leads applies pagination defaults and preserves the query', async () => {
  const calls = [];
  const api = {
    async listLeads(options) {
      calls.push(options);
      return { _embedded: { leads: [] } };
    },
  };

  await executeTool(api, 'get_leads', { query: 'Maria' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].limit, 250);
  assert.equal(calls[0].page, 1);
  assert.equal(calls[0].query, 'Maria');
});

test('get_leads forwards ordering and filters to the API', async () => {
  const calls = [];
  const api = {
    async listLeads(options) {
      calls.push(options);
      return { _embedded: { leads: [] } };
    },
  };

  await executeTool(api, 'get_leads', {
    order_by: 'updated_at',
    order_dir: 'asc',
    created_from: '2026-09-01',
    created_to: '2026-09-07',
    pipeline_id: 10,
    status_id: 20,
    responsible_user_id: 5,
    with: 'contacts',
  });

  assert.deepEqual(calls[0], {
    limit: 250,
    page: 1,
    query: undefined,
    orderBy: 'updated_at',
    orderDirection: 'asc',
    createdFrom: '2026-09-01',
    createdTo: '2026-09-07',
    updatedFrom: undefined,
    updatedTo: undefined,
    pipelineId: 10,
    statusId: 20,
    responsibleUserId: 5,
    withParam: 'contacts',
  });
});

test('create_lead forwards only the supplied payload', async () => {
  const calls = [];
  const payload = { name: 'Novo lead', price: 1500, pipeline_id: 7, created_by: 999 };
  const expectedPayload = { name: 'Novo lead', price: 1500, pipeline_id: 7 };
  const api = {
    async createLead(input) {
      calls.push(input);
      return { id: 101, ...input };
    },
  };

  const result = await executeTool(api, 'create_lead', payload);

  assert.deepEqual(calls, [expectedPayload]);
  assert.deepEqual(resultData(result), { lead: { id: 101, ...expectedPayload }, resolved: {} });
});

test('write tool schemas reject undeclared properties', () => {
  for (const name of [
    'create_lead',
    'update_lead',
    'create_contact',
    'update_contact',
    'create_company',
    'update_company',
    'create_task',
    'update_task',
    'link_entities',
  ]) {
    const tool = MCP_TOOLS.find((candidate) => candidate.name === name);
    assert.equal(tool?.inputSchema.additionalProperties, false, name);
  }
});

test('create_contact forwards only declared fields', async () => {
  const calls = [];
  const api = {
    async createContact(input) {
      calls.push(input);
      return { id: 9, ...input };
    },
  };

  const result = await executeTool(api, 'create_contact', {
    name: 'Maria',
    first_name: 'Maria',
    created_by: 1,
  });

  assert.deepEqual(calls, [{ name: 'Maria', first_name: 'Maria' }]);
  assert.deepEqual(resultData(result), { contact: { id: 9, name: 'Maria', first_name: 'Maria' } });
});

test('link_entities posts the documented payload', async () => {
  const calls = [];
  const api = {
    async linkEntities(entityType, entityId, links) {
      calls.push({ entityType, entityId, links });
      return { _embedded: { links } };
    },
  };

  const result = await executeTool(api, 'link_entities', {
    entity_type: 'leads',
    entity_id: 10,
    to_entity_type: 'contacts',
    to_entity_id: 20,
    is_main: true,
  });

  assert.deepEqual(calls, [
    {
      entityType: 'leads',
      entityId: 10,
      links: [{ to_entity_id: 20, to_entity_type: 'contacts', metadata: { is_main: true } }],
    },
  ]);
  assert.equal(result.isError, undefined);
});

test('search_entities delegates query and entity types', async () => {
  const calls = [];
  const api = {
    async searchEntities(query, entityTypes, limit) {
      calls.push({ query, entityTypes, limit });
      return { query, results: { leads: [] } };
    },
  };

  await executeTool(api, 'search_entities', {
    query: 'Acme',
    entity_types: ['leads', 'companies'],
    limit: 10,
  });

  assert.deepEqual(calls, [{ query: 'Acme', entityTypes: ['leads', 'companies'], limit: 10 }]);
});

test('move_lead selects the pipeline operation when pipeline_id is present', async () => {
  const calls = [];
  const api = {
    async moveLeadToPipeline(leadId, pipelineId, statusId) {
      calls.push({ leadId, pipelineId, statusId });
      return { id: leadId, pipeline_id: pipelineId, status_id: statusId };
    },
  };

  const result = await executeTool(api, 'move_lead', {
    lead_id: 12,
    pipeline_id: 3,
    status_id: 8,
  });

  assert.deepEqual(calls, [{ leadId: 12, pipelineId: 3, statusId: 8 }]);
  assert.deepEqual(resultData(result), { id: 12, pipeline_id: 3, status_id: 8 });
});

test('invalid handler arguments return an MCP tool error without calling Kommo', async () => {
  const api = {
    async getLead() {
      assert.fail('Kommo must not be called for invalid arguments');
    },
  };

  const result = await executeTool(api, 'get_lead', { id: 'invalid' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /id/);
});

test('Kommo API failures are propagated to the transport error boundary', async () => {
  const apiError = new Error('Kommo unavailable');
  const api = {
    async createLead() {
      throw apiError;
    },
  };

  await assert.rejects(() => executeTool(api, 'create_lead', { name: 'Teste' }), apiError);
});

test('every advertised tool has an executable handler', async () => {
  const validArguments = {
    get_custom_fields: { entity_type: 'leads' },
    get_account: {},
    get_leads: {},
    get_lead: { id: 1 },
    create_lead: { name: 'Teste' },
    update_lead: { id: 1, name: 'Teste' },
    move_lead: { lead_id: 1, status_id: 142 },
    get_pipelines: {},
    get_sales_report: { dateFrom: '2026-01-01', dateTo: '2026-01-31' },
    get_dashboard: {},
    get_contacts: {},
    get_contact: { id: 1 },
    create_contact: { name: 'Maria' },
    update_contact: { id: 1, name: 'Maria' },
    get_companies: {},
    get_company: { id: 1 },
    create_company: { name: 'Acme' },
    update_company: { id: 1, name: 'Acme' },
    get_tasks: {},
    get_task: { id: 1 },
    create_task: { text: 'Teste', entity_id: 1, entity_type: 'leads', complete_till: 1 },
    update_task: { id: 1, text: 'Atualizada' },
    search_entities: { query: 'Acme' },
    link_entities: {
      entity_type: 'leads',
      entity_id: 1,
      to_entity_type: 'contacts',
      to_entity_id: 2,
    },
    get_users: {},
    get_loss_reasons: {},
    get_loss_reason: { id: 1 },
    get_notes: { entity_type: 'leads', entity_id: 1 },
    add_note: { entity_type: 'leads', entity_id: 1, text: 'Teste' },
    pin_note: { entity_type: 'leads', note_id: 1 },
    unpin_note: { entity_type: 'leads', note_id: 1 },
    run_salesbot: { bot_id: 1, entity_id: 1, entity_type: 'leads' },
    stop_salesbot: { bot_id: 1, entity_id: 1, entity_type: 'leads' },
    ask_kommo: { question: 'ajuda' },
    get_lead_stage_changes: { lead_ids: [1] },
    get_events: { entity_type: 'leads', entity_ids: [1] },
    get_event_types: {},
  };
  const api = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === 'getAllLeads' || property === 'getCustomFields') return async () => [];
        return async () => ({});
      },
    },
  );

  for (const tool of MCP_TOOLS) {
    assert.ok(validArguments[tool.name], `missing fixture for ${tool.name}`);
    const result = await executeTool(api, tool.name, validArguments[tool.name]);
    assert.equal(result.isError, undefined, `${tool.name} returned an error`);
  }
});

test('entities are normalized: typed custom fields, names, timezone, tracking', async () => {
  const context = {
    timezone: 'Europe/Madrid',
    pipelines: new Map([
      [6097463, { name: 'Tramitació', statuses: new Map([[52831923, 'Presentat']]) }],
    ]),
    users: new Map([[7, 'Ana']]),
  };
  const api = {
    async getEnrichmentContext() {
      return context;
    },
    async getLead() {
      return {
        id: 1,
        name: 'Expedient 42',
        pipeline_id: 6097463,
        status_id: 52831923,
        responsible_user_id: 7,
        created_by: 0,
        created_at: 1767225600,
        account_id: 30648531,
        _links: { self: { href: 'x' } },
        custom_fields_values: [
          {
            field_id: 825040,
            field_name: 'Expedient',
            field_type: 'text',
            values: [{ value: 'EX-1' }],
          },
          {
            field_id: 825042,
            field_name: 'Data_Esperada',
            field_type: 'date',
            values: [{ value: 1767225600 }],
          },
          {
            field_id: 825446,
            field_name: 'DATA PRESENTACIO',
            field_type: 'date_time',
            values: [{ value: 1767268800 }],
          },
          {
            field_id: 826052,
            field_name: 'Pallars',
            field_type: 'checkbox',
            values: [{ value: true }],
          },
          {
            field_id: 826516,
            field_name: 'Cobrat',
            field_type: 'numeric',
            values: [{ value: '1250.5' }],
          },
          {
            field_id: 825226,
            field_name: 'ESTAT',
            field_type: 'select',
            values: [{ value: 'FAVORABLE', enum_id: 550884 }],
          },
          {
            field_id: 704554,
            field_name: 'utm_source',
            field_type: 'tracking_data',
            values: [{ value: 'google' }],
          },
          {
            field_id: 999,
            field_name: 'NIE',
            field_type: 'text',
            values: [{ value: 'X0000000T' }],
          },
        ],
        _embedded: { tags: [{ id: 1, name: 'VIP' }], companies: [{ id: 9, _links: {} }] },
      };
    },
  };
  const previous = process.env.KOMMO_HIDDEN_FIELDS;
  process.env.KOMMO_HIDDEN_FIELDS = 'nie';
  try {
    const lead = resultData(await executeTool(api, 'get_lead', { id: 1 }));
    assert.equal(lead.entity_type, 'lead');
    assert.equal(lead.pipeline, 'Tramitació');
    assert.equal(lead.status, 'Presentat');
    assert.equal(lead.responsible_user, 'Ana');
    assert.equal(lead.created_by_user, 'robot (automation/integration)');
    assert.equal(lead.created_at, '2026-01-01T01:00:00+01:00');
    assert.equal(lead.account_id, undefined);
    assert.equal(lead._links, undefined);
    assert.deepEqual(lead.custom_fields, {
      Expedient: 'EX-1',
      Data_Esperada: '2026-01-01',
      'DATA PRESENTACIO': '2026-01-01T13:00:00+01:00',
      Pallars: true,
      Cobrat: 1250.5,
      ESTAT: 'FAVORABLE',
    });
    assert.deepEqual(lead.tracking, { utm_source: 'google' });
    assert.deepEqual(lead.tags, ['VIP']);
    assert.deepEqual(lead.companies, [{ id: 9 }]);
  } finally {
    if (previous === undefined) delete process.env.KOMMO_HIDDEN_FIELDS;
    else process.env.KOMMO_HIDDEN_FIELDS = previous;
  }
});

test('contact phones and emails keep their type', async () => {
  const api = {
    async getContacts() {
      return {
        _page: 1,
        _links: { next: { href: 'x' } },
        _embedded: {
          contacts: [
            {
              id: 2,
              name: 'Maria',
              custom_fields_values: [
                {
                  field_id: 704540,
                  field_name: 'Teléfono',
                  field_code: 'PHONE',
                  field_type: 'multitext',
                  values: [{ value: '+34 600 000 000', enum_code: 'MOB' }],
                },
              ],
            },
          ],
        },
      };
    },
  };
  const data = resultData(await executeTool(api, 'get_contacts', {}));
  assert.equal(data.has_more, true);
  assert.deepEqual(data.contacts[0].custom_fields, {
    Teléfono: [{ value: '+34 600 000 000', type: 'MOB' }],
  });
});

test('get_custom_fields returns compact definitions per entity type', async () => {
  const requested = [];
  const api = {
    async getCustomFields(type) {
      requested.push(type);
      return [
        {
          id: 11,
          name: 'Servicio',
          type: 'select',
          code: null,
          sort: 3,
          enums: [{ id: 5, value: 'Arraigo', sort: 1 }],
        },
      ];
    },
  };
  const all = JSON.parse((await executeTool(api, 'get_custom_fields', {})).content[0].text);
  assert.deepEqual(requested, ['leads', 'contacts', 'companies']);
  assert.deepEqual(all.leads, [
    { id: 11, name: 'Servicio', type: 'select', options: [{ id: 5, value: 'Arraigo' }] },
  ]);
});
