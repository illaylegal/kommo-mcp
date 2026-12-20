import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../dist/mcp/tool-handlers.js';
import { parseFieldRules, parseNumber, setFieldRulesForTesting } from '../dist/mcp/field-schema.js';

const LEAD_FIELDS = [
  { id: 1, name: 'utm_source', code: 'UTM_SOURCE', type: 'tracking_data', group_id: 'statistic' },
  {
    id: 2,
    name: 'CODI_PROCEDIMENT',
    code: null,
    type: 'text',
    required_statuses: [{ pipeline_id: 10, status_id: 11 }],
  },
  {
    id: 3,
    name: 'ORGANISME',
    code: null,
    type: 'select',
    // "СNP" starts with a Cyrillic С, as in the real account.
    enums: [
      { id: 31, value: 'ESTRANGERIA' },
      { id: 32, value: '\u0421NP' },
    ],
    required_statuses: [{ pipeline_id: 10, status_id: 11 }],
  },
  { id: 4, name: 'Cobrat', code: null, type: 'numeric' },
  { id: 5, name: 'Presupost total', code: null, type: 'text' },
  { id: 6, name: 'TASES PAGADES', code: null, type: 'checkbox' },
  { id: 7, name: 'DATA PRESENTACIO', code: null, type: 'date_time' },
];

const CONTACT_FIELDS = [
  {
    id: 50,
    name: 'Phone',
    code: 'PHONE',
    type: 'multitext',
    enums: [
      { id: 501, value: 'WORK' },
      { id: 502, value: 'MOB' },
    ],
  },
  { id: 51, name: 'Email', code: 'EMAIL', type: 'multitext' },
  { id: 52, name: 'Idioma', code: null, type: 'select', enums: [{ id: 521, value: 'Català' }] },
];

const COMPANY_FIELDS = [{ id: 60, name: 'NIF empresa', code: null, type: 'text' }];

const RULES = {
  leads: {
    CODI_PROCEDIMENT: {
      normalize: 'upper',
      allowed: { NOMD17: 'Nómada digital', MOD03A: 'Modificación', RM1: 'Regularización' },
      note: 'Procedure code from the nomenclature',
    },
    'Presupost total': { format: 'number' },
  },
};

function fakeApi(lead = { id: 1, pipeline_id: 10, status_id: 12, custom_fields_values: [] }) {
  const calls = { lead: [], contact: [], company: [], move: [], getLead: 0 };
  return {
    calls,
    async getCustomFields(type) {
      return { leads: LEAD_FIELDS, contacts: CONTACT_FIELDS, companies: COMPANY_FIELDS }[type];
    },
    async calendarRange(from) {
      assert.equal(from, '2026-12-01');
      return { from: 1764543600 }; // 2026-12-01 00:00 Europe/Madrid
    },
    async getPipelines() {
      return {
        _embedded: {
          pipelines: [
            {
              id: 10,
              name: 'Tramitación 2',
              _embedded: { statuses: [{ id: 11, name: 'EN TRÁMITE' }] },
            },
          ],
        },
      };
    },
    async getLead() {
      calls.getLead += 1;
      return lead;
    },
    async updateLead(id, data) {
      calls.lead.push([id, data]);
      return { id };
    },
    async moveLeadToStatus(id, status) {
      calls.move.push([id, status]);
      return { id };
    },
    async createContact(data) {
      calls.contact.push(['create', data]);
      return { id: 70 };
    },
    async updateContact(id, data) {
      calls.contact.push([id, data]);
      return { id };
    },
    async updateCompany(id, data) {
      calls.company.push([id, data]);
      return { id };
    },
  };
}

const json = (result) => JSON.parse(result.content[0].text);

test.beforeEach(() => setFieldRulesForTesting(RULES));
test.after(() => setFieldRulesForTesting(undefined));

test('parseNumber reads Spanish and English notation', () => {
  assert.equal(parseNumber('1.500,50 €'), 1500.5);
  assert.equal(parseNumber('1,500.50'), 1500.5);
  assert.equal(parseNumber('1.500'), 1500);
  assert.equal(parseNumber('1500,5'), 1500.5);
  assert.equal(parseNumber('12.5'), 12.5);
  assert.equal(parseNumber(800), 800);
  assert.equal(parseNumber('abc'), undefined);
});

test('lead fields: rule normalization, homoglyph options, numbers, checkbox, dates', async () => {
  const api = fakeApi();
  const result = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: {
      codi_procediment: ' nomd17 ',
      ORGANISME: 'CNP',
      Cobrat: '1.200,50',
      'Presupost total': '1500',
      'tases pagades': 'sí',
      'DATA PRESENTACIO': '2026-12-01',
    },
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(api.calls.lead[0][1].custom_fields_values, [
    { field_id: 2, values: [{ value: 'NOMD17' }] },
    { field_id: 3, values: [{ enum_id: 32 }] },
    { field_id: 4, values: [{ value: 1200.5 }] },
    { field_id: 5, values: [{ value: '1500' }] },
    { field_id: 6, values: [{ value: true }] },
    { field_id: 7, values: [{ value: 1764543600 }] },
  ]);
  assert.equal(json(result).resolved.custom_fields.CODI_PROCEDIMENT, 'NOMD17');
});

test('strict allowed values are refused with close matches', async () => {
  const api = fakeApi();
  const result = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: { CODI_PROCEDIMENT: 'NMD17' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /does not accept "NMD17"/);
  assert.equal(api.calls.lead.length, 0);

  const notNumber = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: { 'Presupost total': 'mil' },
  });
  assert.match(notNumber.content[0].text, /expects a number/);
});

test('tracking fields are read-only', async () => {
  const api = fakeApi();
  const result = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: { utm_source: 'x' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /read-only/);
});

test('stage change is refused while fields required there are empty', async () => {
  const api = fakeApi();
  const moved = await executeTool(api, 'move_lead', { lead_id: 1, status_id: 11 });
  assert.equal(moved.isError, true);
  assert.match(moved.content[0].text, /CODI_PROCEDIMENT, ORGANISME/);
  assert.equal(api.calls.move.length, 0);

  // Filling them in the same update_lead call passes.
  const filled = await executeTool(api, 'update_lead', {
    id: 1,
    status_id: 11,
    custom_fields: { CODI_PROCEDIMENT: 'rm1', ORGANISME: 'Estrangeria' },
  });
  assert.equal(filled.isError, undefined, filled.content[0].text);
  assert.equal(api.calls.lead.length, 1);

  // Explicit override.
  const forced = await executeTool(api, 'move_lead', {
    lead_id: 1,
    status_id: 11,
    ignore_required_fields: true,
  });
  assert.equal(forced.isError, undefined);
  assert.deepEqual(api.calls.move, [[1, 11]]);
});

test('stage without required fields does not read the lead', async () => {
  const api = fakeApi();
  await executeTool(api, 'move_lead', { lead_id: 1, status_id: 99 });
  assert.equal(api.calls.getLead, 0);
  assert.deepEqual(api.calls.move, [[1, 99]]);
});

test('contacts and companies write custom fields too', async () => {
  const api = fakeApi();
  const created = await executeTool(api, 'create_contact', {
    name: 'Maria',
    custom_fields: {
      PHONE: ['+34 600 000 000', { value: '+34 611 111 111', type: 'mob' }],
      email: 'maria@example.com',
      Idioma: 'catala',
    },
  });
  assert.equal(created.isError, undefined, created.content[0].text);
  assert.deepEqual(api.calls.contact[0][1].custom_fields_values, [
    {
      field_id: 50,
      values: [
        { value: '+34 600 000 000', enum_code: 'WORK' },
        { value: '+34 611 111 111', enum_code: 'MOB' },
      ],
    },
    { field_id: 51, values: [{ value: 'maria@example.com', enum_code: 'WORK' }] },
    { field_id: 52, values: [{ enum_id: 521 }] },
  ]);

  const company = await executeTool(api, 'update_company', {
    id: 5,
    custom_fields: { 'nif empresa': 'B12345678' },
  });
  assert.equal(company.isError, undefined);
  assert.deepEqual(api.calls.company[0], [
    5,
    { custom_fields_values: [{ field_id: 60, values: [{ value: 'B12345678' }] }] },
  ]);

  const unknown = await executeTool(api, 'update_contact', {
    id: 5,
    custom_fields: { NIF: 'x' },
  });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not found in contacts/);
});

test('get_custom_fields lists flags and describes one field', async () => {
  const api = fakeApi();
  const list = json(await executeTool(api, 'get_custom_fields', { entity_type: 'leads' })).leads;
  const codi = list.find((field) => field.name === 'CODI_PROCEDIMENT');
  assert.equal(codi.required_in_stages, 1);
  assert.equal(codi.allowed_values, 3);
  assert.equal(codi.normalize, 'upper');
  assert.equal(list.find((field) => field.name === 'utm_source').read_only, true);

  const detail = json(
    await executeTool(api, 'get_custom_fields', {
      entity_type: 'leads',
      field: 'codi_procediment',
    }),
  );
  assert.equal(detail.writable, true);
  assert.equal(detail.allowed_values.NOMD17, 'Nómada digital');
  assert.deepEqual(detail.required_in_stages, [
    { pipeline: 'Tramitación 2', stage: 'EN TRÁMITE', pipeline_id: 10, status_id: 11 },
  ]);
});

test('field rules file is validated', () => {
  assert.throws(() => parseFieldRules('{"deals": {}}'), /unknown entity/);
  assert.throws(() => parseFieldRules('{"leads": {"X": {"normalize": "title"}}}'), /normalize/);
  assert.deepEqual(parseFieldRules('{"$comment": "x", "leads": {"X": {"read_only": true}}}'), {
    leads: { X: { read_only: true } },
  });
});
