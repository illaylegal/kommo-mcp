import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../dist/mcp/tool-handlers.js';

const USERS = [
  { id: 1, name: 'Martiño Vega', email: 'mv@example.com', rights: { is_active: true } },
  { id: 2, name: 'Sergei Zamuruev', email: 'sz@example.com', rights: { is_active: true } },
  { id: 3, name: 'Sergei Old', email: 'old@example.com', rights: { is_active: false } },
  { id: 4, name: 'Ana López', email: 'ana@example.com', rights: { is_active: true } },
  { id: 5, name: 'Ana Lopez', email: 'ana2@example.com', rights: { is_active: true } },
];

const FIELDS = [
  { id: 100, name: 'NIF', code: null, type: 'text' },
  {
    id: 101,
    name: 'Origen',
    code: null,
    type: 'select',
    enums: [
      { id: 1001, value: 'Web' },
      { id: 1002, value: 'Teléfono' },
    ],
  },
  {
    id: 102,
    name: 'Servicios',
    code: null,
    type: 'multiselect',
    enums: [
      { id: 2001, value: 'Visado' },
      { id: 2002, value: 'Arraigo' },
    ],
  },
  { id: 103, name: 'Fecha cita', code: null, type: 'date' },
  { id: 104, name: 'Secreto', code: null, type: 'text' },
];

const PIPELINES = {
  _embedded: {
    pipelines: [
      {
        id: 10,
        name: 'Ventas',
        _embedded: {
          statuses: [
            { id: 11, name: 'Cita agendada' },
            { id: 12, name: 'Nuevo' },
          ],
        },
      },
      { id: 20, name: 'Tramitación', _embedded: { statuses: [{ id: 21, name: 'Nuevo' }] } },
    ],
  },
};

function fakeApi() {
  const calls = { update: [], create: [], link: [] };
  return {
    calls,
    async getUsers() {
      return { _embedded: { users: USERS } };
    },
    async getCustomFields(type) {
      assert.equal(type, 'leads');
      return FIELDS;
    },
    async getPipelines() {
      return PIPELINES;
    },
    async getLead(id) {
      return { id, price: 0, pipeline_id: 20, status_id: 21 };
    },
    async updateLead(id, data) {
      calls.update.push([id, data]);
      return { id, updated_at: 1 };
    },
    async createLead(data) {
      calls.create.push(data);
      return { id: 900 };
    },
    async linkEntities(type, id, links) {
      calls.link.push([type, id, links]);
      return { ok: true };
    },
  };
}

function data(result) {
  assert.equal(result.isError, undefined, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

test('update_lead reassigns the responsible user by e-mail', async () => {
  const api = fakeApi();
  const out = data(
    await executeTool(api, 'update_lead', { id: 34781557, responsible_user: 'SZ@example.com' }),
  );
  assert.deepEqual(api.calls.update, [[34781557, { responsible_user_id: 2 }]]);
  assert.deepEqual(out.resolved.responsible_user, { id: 2, name: 'Sergei Zamuruev' });
});

test('responsible user resolves by accent-insensitive full name, numeric id, and alias', async () => {
  for (const [ref, expected] of [
    ['martino vega', 1],
    [2, 2],
    ['4', 4],
  ]) {
    const api = fakeApi();
    data(await executeTool(api, 'update_lead', { id: 1, responsible_user: ref }));
    assert.equal(api.calls.update[0][1].responsible_user_id, expected, String(ref));
  }
  const api = fakeApi();
  data(await executeTool(api, 'update_lead', { id: 1, responsible_user_id: 2 }));
  assert.equal(api.calls.update[0][1].responsible_user_id, 2);
});

test('a partial name resolves only when one active user matches', async () => {
  const api = fakeApi();
  data(await executeTool(api, 'update_lead', { id: 1, responsible_user: 'Sergei' }));
  assert.equal(api.calls.update[0][1].responsible_user_id, 2);
});

test('ambiguous, unknown and inactive users are refused without writing', async () => {
  for (const ref of ['Ana Lopez', 'Nobody', 3, 'old@example.com']) {
    const api = fakeApi();
    const result = await executeTool(api, 'update_lead', { id: 1, responsible_user: ref });
    assert.equal(result.isError, true, String(ref));
    assert.equal(api.calls.update.length, 0);
  }
  const api = fakeApi();
  const result = await executeTool(api, 'update_lead', { id: 1, responsible_user: 'Ana Lopez' });
  assert.match(result.content[0].text, /ambiguous.*id 4.*id 5/);
});

test('pipeline and stage resolve by name; stage alone needs a pipeline', async () => {
  const api = fakeApi();
  const out = data(
    await executeTool(api, 'update_lead', { id: 1, pipeline: 'ventas', status: 'Cita agendada' }),
  );
  assert.deepEqual(api.calls.update[0][1], { pipeline_id: 10, status_id: 11 });
  assert.equal(out.resolved.pipeline, 'Ventas');

  const byId = fakeApi();
  data(await executeTool(byId, 'update_lead', { id: 1, pipeline_id: 20, status: 'Nuevo' }));
  assert.deepEqual(byId.calls.update[0][1], { pipeline_id: 20, status_id: 21 });

  const missing = fakeApi();
  const result = await executeTool(missing, 'update_lead', { id: 1, status: 'Nuevo' });
  assert.equal(result.isError, true);
});

test('custom fields are written by name with option labels and typed values', async () => {
  const api = fakeApi();
  data(
    await executeTool(api, 'update_lead', {
      id: 1,
      custom_fields: {
        nif: 'X1234',
        Origen: 'telefono',
        Servicios: ['Visado', 'Arraigo'],
        'Fecha cita': '2026-12-10T10:00:00Z',
      },
    }),
  );
  assert.deepEqual(api.calls.update[0][1].custom_fields_values, [
    { field_id: 100, values: [{ value: 'X1234' }] },
    { field_id: 101, values: [{ enum_id: 1002 }] },
    { field_id: 102, values: [{ enum_id: 2001 }, { enum_id: 2002 }] },
    { field_id: 103, values: [{ value: Date.parse('2026-12-10T10:00:00Z') / 1000 }] },
  ]);
});

test('custom fields accept an ID key and refuse the same field twice', async () => {
  const api = fakeApi();
  data(
    await executeTool(api, 'update_lead', { id: 1, custom_fields: { 100: 'Y9', Origen: null } }),
  );
  assert.deepEqual(api.calls.update[0][1].custom_fields_values, [
    { field_id: 100, values: [{ value: 'Y9' }] },
    { field_id: 101, values: null },
  ]);
  const dup = fakeApi();
  const result = await executeTool(dup, 'update_lead', {
    id: 1,
    custom_fields: { 100: 'a', NIF: 'b' },
  });
  assert.equal(result.isError, true);
  assert.equal(dup.calls.update.length, 0);
});

test('custom fields reject unknown options and hidden fields', async () => {
  const bad = fakeApi();
  const result = await executeTool(bad, 'update_lead', {
    id: 1,
    custom_fields: { Origen: 'Fax' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Web, Teléfono/);

  process.env.KOMMO_HIDDEN_FIELDS = 'Secreto';
  try {
    const hidden = fakeApi();
    const refused = await executeTool(hidden, 'update_lead', {
      id: 1,
      custom_fields: { Secreto: 'x' },
    });
    assert.equal(refused.isError, true);
    assert.equal(hidden.calls.update.length, 0);
  } finally {
    delete process.env.KOMMO_HIDDEN_FIELDS;
  }
});

test('tags map to tags_to_add / tags_to_delete', async () => {
  const api = fakeApi();
  data(
    await executeTool(api, 'update_lead', {
      id: 1,
      tags_to_add: ['VIP', ' urgente '],
      tags_to_remove: ['frío'],
    }),
  );
  assert.deepEqual(api.calls.update[0][1], {
    tags_to_add: [{ name: 'VIP' }, { name: 'urgente' }],
    tags_to_delete: [{ name: 'frío' }],
  });
});

test('create_lead embeds contacts and company; update_lead links them', async () => {
  const created = fakeApi();
  data(
    await executeTool(created, 'create_lead', {
      name: 'Nuevo',
      responsible_user: 'sz@example.com',
      contact_ids: [5, 6],
      main_contact_id: 6,
      company_id: 7,
    }),
  );
  assert.deepEqual(created.calls.create[0], {
    name: 'Nuevo',
    responsible_user_id: 2,
    _embedded: {
      contacts: [
        { id: 5, is_main: false },
        { id: 6, is_main: true },
      ],
      companies: [{ id: 7 }],
    },
  });

  const updated = fakeApi();
  const out = data(
    await executeTool(updated, 'update_lead', { id: 1, contact_ids: [5], company_id: 7 }),
  );
  assert.equal(updated.calls.update.length, 0, 'no empty PATCH when only linking');
  assert.deepEqual(updated.calls.link, [
    [
      'leads',
      1,
      [
        { to_entity_id: 5, to_entity_type: 'contacts' },
        { to_entity_id: 7, to_entity_type: 'companies' },
      ],
    ],
  ]);
  assert.deepEqual(out.linked, { ok: true });
});

test('update_lead with nothing to change is an error', async () => {
  const api = fakeApi();
  const result = await executeTool(api, 'update_lead', { id: 1 });
  assert.equal(result.isError, true);
});

test('billing fields resolve accent-insensitively (e.g. "Numero fiscal" -> "Nùmero fiscal")', async () => {
  const api = fakeApi();
  api.getCustomFields = async () => [
    { id: 828752, name: 'Nùmero fiscal', code: null, type: 'text' },
    {
      id: 846963,
      name: 'Facturar a',
      code: null,
      type: 'select',
      enums: [
        { id: 572411, value: 'Persona del lead' },
        { id: 572415, value: 'Empresa' },
      ],
    },
  ];
  data(
    await executeTool(api, 'update_lead', {
      id: 1,
      custom_fields: { 'numero fiscal': 'B12345678', 'Facturar a': 'empresa' },
    }),
  );
  assert.deepEqual(api.calls.update[0][1].custom_fields_values, [
    { field_id: 828752, values: [{ value: 'B12345678' }] },
    { field_id: 846963, values: [{ enum_id: 572415 }] },
  ]);
});
