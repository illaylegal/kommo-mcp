import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { KommoAPI } from '../dist/kommo-api.js';
import { executeTool } from '../dist/mcp/tool-handlers.js';

async function withServer(context, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

const context = {
  timezone: 'Europe/Madrid',
  pipelines: new Map([
    [
      10,
      {
        name: 'Ventas',
        statuses: new Map([
          [101, 'Cita agendada'],
          [102, 'Cita realizada'],
          [142, 'Logrado con éxito'],
          [143, 'Perdido'],
        ]),
      },
    ],
    [
      20,
      {
        name: 'Tramitación',
        statuses: new Map([
          [201, 'Nuevo'],
          [142, 'Cerrado'],
          [143, 'Perdido'],
        ]),
      },
    ],
  ]),
  users: new Map([[7, 'Ana']]),
};

function data(result) {
  assert.equal(result.isError, undefined, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function stageEvent(id, from, to, extra = {}) {
  return {
    id,
    type: 'lead_status_changed',
    entity_id: 55,
    entity_type: 'lead',
    created_by: 7,
    created_at: 1764756000, // 2025-12-03T10:00:00Z
    value_before: [{ lead_status: { pipeline_id: from[0], id: from[1] } }],
    value_after: [{ lead_status: { pipeline_id: to[0], id: to[1] } }],
    account_id: 1,
    _links: { self: { href: 'x' } },
    _embedded: { entity: { id: 55, name: 'Expediente Pérez' } },
    ...extra,
  };
}

test('get_lead_stage_changes returns readable from/to rows', async () => {
  const calls = [];
  const api = {
    getEnrichmentContext: async () => context,
    async listEvents(options) {
      calls.push(options);
      return {
        _page: 1,
        _links: { next: { href: 'n' } },
        _embedded: { events: [stageEvent('e1', [10, 101], [10, 142])] },
      };
    },
  };
  const result = data(
    await executeTool(api, 'get_lead_stage_changes', {
      lead_ids: [55],
      pipeline_id: 10,
      to_status_id: 142,
      created_from: '2025-12-01',
    }),
  );
  assert.deepEqual(calls[0].types, ['lead_status_changed']);
  assert.equal(calls[0].entityType, 'leads');
  assert.deepEqual(calls[0].entityIds, [55]);
  assert.deepEqual(calls[0].statusAfter, [{ pipelineId: 10, statusId: 142 }]);
  assert.equal(calls[0].statusBefore, undefined);
  assert.equal(result.has_more, true);
  assert.deepEqual(result.stage_changes[0], {
    event_id: 'e1',
    lead_id: 55,
    lead_name: 'Expediente Pérez',
    at: '2025-12-03T11:00:00+01:00',
    by_user_id: 7,
    by: 'Ana',
    from: { pipeline_id: 10, status_id: 101, pipeline: 'Ventas', status: 'Cita agendada' },
    to: {
      pipeline_id: 10,
      status_id: 142,
      pipeline: 'Ventas',
      status: 'Logrado con éxito',
      outcome: 'won',
    },
  });
});

test('stage filters expand pipelines and statuses from the account context', async () => {
  const calls = [];
  const api = {
    getEnrichmentContext: async () => context,
    async listEvents(options) {
      calls.push(options);
      return { _embedded: { events: [] } };
    },
  };
  // Won in any pipeline.
  await executeTool(api, 'get_lead_stage_changes', { to_status_id: 142 });
  assert.deepEqual(calls[0].statusAfter, [
    { pipelineId: 10, statusId: 142 },
    { pipelineId: 20, statusId: 142 },
  ]);
  // Into any stage of a pipeline, out of a given stage.
  await executeTool(api, 'get_lead_stage_changes', {
    pipeline_id: 20,
    from_status_id: 101,
    from_pipeline_id: 10,
  });
  assert.equal(calls[1].statusAfter.length, 3);
  assert.deepEqual(calls[1].statusBefore, [{ pipelineId: 10, statusId: 101 }]);
  // Unknown pipeline is a clear error, not an unfiltered query.
  const error = await executeTool(api, 'get_lead_stage_changes', { pipeline_id: 999 });
  assert.equal(error.isError, true);
  assert.match(error.content[0].text, /get_pipelines/);
  assert.equal(calls.length, 2);
});

test('events query string follows the documented Kommo filters', async (t) => {
  const seen = [];
  const baseUrl = await withServer(t, (request, response) => {
    const url = new URL(request.url, 'http://x');
    if (url.pathname === '/api/v4/account') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ id: 1, timezone: 'Europe/Madrid' }));
      return;
    }
    seen.push(url);
    response.writeHead(204).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 't', maxRetries: 0 });
  const result = await api.listEvents({
    entityType: 'leads',
    entityIds: [1, 2],
    types: ['lead_status_changed'],
    createdBy: [7, 0],
    statusAfter: [{ pipelineId: 10, statusId: 142 }],
    statusBefore: [{ pipelineId: 10, statusId: 101 }],
    createdFrom: '2025-12-01',
    createdTo: '2025-12-01',
    limit: 500,
  });
  assert.deepEqual(result, { _embedded: { events: [] } }, '204 means no events');
  const q = seen[0].searchParams;
  assert.equal(seen[0].pathname, '/api/v4/events');
  assert.equal(q.get('filter[entity]'), 'lead');
  assert.equal(q.get('with'), 'lead_name');
  assert.equal(q.get('filter[entity_id]'), '1,2');
  assert.equal(q.get('filter[type]'), 'lead_status_changed');
  assert.equal(q.get('filter[created_by]'), '7,0');
  assert.equal(q.get('filter[value_after][leads_statuses][0][pipeline_id]'), '10');
  assert.equal(q.get('filter[value_after][leads_statuses][0][status_id]'), '142');
  assert.equal(q.get('filter[value_before][leads_statuses][0][status_id]'), '101');
  // 2025-12-01 in Madrid (UTC+1): [2025-11-30T23:00Z, 2025-12-01T22:59:59Z]
  assert.equal(q.get('filter[created_at][from]'), String(Date.UTC(2025, 10, 30, 23) / 1000));
  assert.equal(q.get('filter[created_at][to]'), String(Date.UTC(2025, 11, 1, 23) / 1000 - 1));
  assert.equal(q.get('limit'), '100', 'limit is capped');
});

test('invalid event filters fail before any request', async () => {
  const api = new KommoAPI({ baseUrl: 'http://127.0.0.1:9', accessToken: 't', maxRetries: 0 });
  await assert.rejects(() => api.listEvents({ entityIds: [1] }), /entity_type/);
  await assert.rejects(
    () =>
      api.listEvents({ entityType: 'leads', entityIds: Array.from({ length: 11 }, (_, i) => i) }),
    /10/,
  );
  await assert.rejects(
    () => api.listEvents({ types: ['custom_field_5_value_changed', 'lead_added'] }),
    /combinado/,
  );
  const result = await executeTool(api, 'get_events', { entity_ids: [1] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /entity_type/);
});

test('event types are cached per client, so tokens never share results', async (t) => {
  const tokens = [];
  const baseUrl = await withServer(t, (request, response) => {
    tokens.push(request.headers.authorization);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ _embedded: { events_types: [{ key: 'lead_added' }] } }));
  });
  const alice = new KommoAPI({ baseUrl, accessToken: 'alice', maxRetries: 0 });
  const bob = new KommoAPI({ baseUrl, accessToken: 'bob', maxRetries: 0 });
  await alice.getEventTypes();
  await alice.getEventTypes();
  await bob.getEventTypes();
  assert.deepEqual(tokens, ['Bearer alice', 'Bearer bob']);
});

function withHidden(value, fn) {
  return async () => {
    const previous = process.env.KOMMO_HIDDEN_FIELDS;
    process.env.KOMMO_HIDDEN_FIELDS = value;
    try {
      await fn();
    } finally {
      if (previous === undefined) delete process.env.KOMMO_HIDDEN_FIELDS;
      else process.env.KOMMO_HIDDEN_FIELDS = previous;
    }
  };
}

const fieldEvent = (id, fieldId, before, after) => ({
  id,
  type: 'custom_field_value_changed',
  entity_id: 55,
  entity_type: 'lead',
  created_by: 0,
  created_at: 1764756000,
  value_before: [
    { custom_field_value: { field_id: fieldId, field_type: 1, enum_id: null, text: before } },
  ],
  value_after: [
    { custom_field_value: { field_id: fieldId, field_type: 1, enum_id: null, text: after } },
  ],
});

const definitions = [
  { id: 900, name: 'NIE', type: 'text' },
  { id: 901, name: 'Origen', type: 'select', enums: [{ id: 5, value: 'Web' }] },
];

test(
  'get_events drops changes of hidden fields and names visible ones',
  withHidden('nie', async () => {
    const api = {
      getEnrichmentContext: async () => context,
      getCustomFields: async (type) => (type === 'leads' ? definitions : []),
      listEvents: async () => ({
        _embedded: {
          events: [
            fieldEvent('a', 900, 'X1', 'X2'),
            fieldEvent('b', 901, 'Tel', 'Web'),
            {
              id: 'c',
              type: 'custom_field_900_value_changed',
              entity_type: 'lead',
              value_after: [],
            },
            stageEvent('d', [10, 101], [10, 102]),
          ],
        },
      }),
    };
    const result = data(await executeTool(api, 'get_events', { entity_type: 'leads' }));
    assert.equal(result.omitted_hidden_field_events, 2);
    assert.deepEqual(
      result.events.map((event) => event.id),
      ['b', 'd'],
    );
    assert.equal(JSON.stringify(result).includes('X1'), false);
    assert.deepEqual(result.events[0].value_after, [
      { custom_field_value: { field_id: 901, field: 'Origen', value: 'Web' } },
    ]);
    assert.equal(result.events[0].created_by_user, 'robot (automation/integration)');
    assert.equal(result.events[1].value_after[0].lead_status.status, 'Cita realizada');
  }),
);

test(
  'hidden fields by name fail closed when definitions cannot be loaded',
  withHidden('nie', async () => {
    const api = {
      getEnrichmentContext: async () => context,
      getCustomFields: async () => {
        throw new Error('down');
      },
      listEvents: async () => ({
        _embedded: {
          events: [fieldEvent('a', 900, 'X1', 'X2'), fieldEvent('b', 901, 'Tel', 'Web')],
        },
      }),
    };
    const result = data(await executeTool(api, 'get_events', {}));
    assert.equal(result.count, 0);
    assert.equal(result.omitted_hidden_field_events, 2);
  }),
);

test(
  'event type catalogue hides per-field types of hidden fields',
  withHidden('900', async () => {
    const api = {
      getCustomFields: async () => definitions,
      getEventTypes: async () => [
        { key: 'lead_status_changed' },
        { key: 'custom_field_900_value_changed' },
        { key: 'custom_field_901_value_changed' },
      ],
    };
    const result = data(await executeTool(api, 'get_event_types', {}));
    assert.deepEqual(
      result.event_types.map((type) => type.key),
      ['lead_status_changed', 'custom_field_901_value_changed'],
    );
  }),
);
