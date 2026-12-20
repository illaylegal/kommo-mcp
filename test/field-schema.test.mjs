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
  { id: 8, name: 'Nùmero fiscal', code: null, type: 'text' },
  { id: 9, name: 'Païs de facturació', code: null, type: 'text' },
  {
    id: 10,
    name: 'Personalitat legal',
    code: null,
    type: 'select',
    enums: [
      { id: 101, value: 'Persona física' },
      { id: 102, value: 'Persona Jurídica' },
    ],
  },
  { id: 11, name: 'Provincia Facturacio', code: null, type: 'text' },
  { id: 12, name: 'CP Facturacio', code: null, type: 'text' },
  { id: 13, name: 'Titular', code: null, type: 'text' },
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
  { id: 53, name: 'Nacionalitat', code: null, type: 'text' },
];

const COMPANY_FIELDS = [{ id: 60, name: 'NIF empresa', code: null, type: 'text' }];

const RULES = {
  leads: {
    CODI_PROCEDIMENT: {
      normalize: 'upper',
      allowed: { NOMD17: 'Nómada digital', MOD03A: 'Modificación', RM1: 'Regularización' },
      note: 'Procedure code from the nomenclature',
    },
    'Presupost total': { format: 'number', min: 0 },
    Cobrat: { min: 0, max_field: 'Presupost total' },
    8: {
      validate: 'tax_id',
      context: { country: 'Païs de facturació', legal_form: 'Personalitat legal' },
    },
    9: { validate: 'country' },
    11: { validate: 'province', context: { country: '9' } },
    12: { validate: 'postal_code', context: { country: '9', province: '11' } },
    Titular: { validate: 'text' },
  },
  contacts: { Nacionalitat: { validate: 'country' } },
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

test('paid lead: stage move refused while required fields are empty', async () => {
  const api = fakeApi({
    id: 1,
    price: 900,
    pipeline_id: 10,
    status_id: 12,
    custom_fields_values: [],
  });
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
});

test('lead with Sale = 0 moves freely', async () => {
  const api = fakeApi({
    id: 1,
    price: 0,
    pipeline_id: 10,
    status_id: 12,
    custom_fields_values: [],
  });
  const moved = await executeTool(api, 'move_lead', { lead_id: 1, status_id: 11 });
  assert.equal(moved.isError, undefined);
  assert.deepEqual(api.calls.move, [[1, 11]]);

  // ...unless the same call sets a sale.
  const paid = await executeTool(api, 'update_lead', { id: 1, status_id: 11, price: 500 });
  assert.equal(paid.isError, true);
});

test('paid lead: stage move refused while a stored value is invalid', async () => {
  const api = fakeApi({
    id: 1,
    price: 900,
    pipeline_id: 10,
    status_id: 12,
    custom_fields_values: [
      { field_id: 2, values: [{ value: 'GENERIC_PROCESS' }] },
      { field_id: 3, values: [{ value: 'ESTRANGERIA', enum_id: 31 }] },
    ],
  });
  const moved = await executeTool(api, 'move_lead', { lead_id: 1, status_id: 11 });
  assert.equal(moved.isError, true);
  assert.match(moved.content[0].text, /Invalid values: "CODI_PROCEDIMENT"/);
  assert.equal(api.calls.move.length, 0);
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

test('invoicing fields: real values only', async () => {
  const lead = { id: 1, price: 0, pipeline_id: 10, status_id: 12, custom_fields_values: [] };
  const bad = async (custom_fields, pattern) => {
    const api = fakeApi(lead);
    const result = await executeTool(api, 'update_lead', { id: 1, custom_fields });
    assert.equal(result.isError, true, JSON.stringify(custom_fields));
    assert.match(result.content[0].text, pattern);
    assert.equal(api.calls.lead.length, 0);
  };
  await bad({ 'Nùmero fiscal': '12345678A' }, /wrong DNI\/NIE control letter/);
  await bad({ 'Nùmero fiscal': 'x' }, /placeholder/);
  await bad(
    { 'Nùmero fiscal': '12345678Z', 'Personalitat legal': 'Persona Jurídica' },
    /needs a CIF/,
  );
  await bad({ 'CP Facturacio': '08001', 'Provincia Facturacio': 'Girona' }, /belongs to Barcelona/);
  await bad({ 'CP Facturacio': '99001' }, /not a valid Spanish postal code/);
  await bad({ 'Provincia Facturacio': 'Paris' }, /not a Spanish province/);
  await bad({ 'Païs de facturació': 'Atlantis' }, /cannot infer an ISO alpha-2/);
  await bad({ 'Païs de facturació': 'española' }, /cannot infer an ISO alpha-2/);
  await bad({ Titular: 'test' }, /placeholder/);
  await bad({ Cobrat: 2000, 'Presupost total': '1500' }, /exceeds Presupost total/);
  await bad({ Cobrat: -1 }, /below the minimum/);

  const api = fakeApi(lead);
  const ok = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: {
      'Nùmero fiscal': 'b-1234567.4',
      'Personalitat legal': 'Persona Jurídica',
      'Païs de facturació': 'Espanya',
      'Provincia Facturacio': 'Barcelona',
      'CP Facturacio': '08001',
      Titular: 'Acme SL',
      Cobrat: '750',
      'Presupost total': '1500',
    },
  });
  assert.equal(ok.isError, undefined, ok.content[0].text);
  const written = api.calls.lead[0][1].custom_fields_values;
  assert.deepEqual(written[0], { field_id: 8, values: [{ value: 'B12345674' }] });

  // Foreign client: generic tax ID and postal code shapes.
  const foreign = fakeApi(lead);
  const abroad = await executeTool(foreign, 'update_lead', {
    id: 1,
    custom_fields: {
      'Païs de facturació': 'Regne Unit',
      'Nùmero fiscal': 'GB123456789',
      'CP Facturacio': 'SW1A 1AA',
    },
  });
  assert.equal(abroad.isError, undefined, abroad.content[0].text);
});

test('passports are accepted; countries are stored as alpha-2 codes', async () => {
  const lead = { id: 1, price: 0, pipeline_id: 10, status_id: 12, custom_fields_values: [] };
  const api = fakeApi(lead);
  const result = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: { 'Nùmero fiscal': 'paa 123456', 'Païs de facturació': 'España' },
  });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(api.calls.lead[0][1].custom_fields_values, [
    { field_id: 8, values: [{ value: 'PAA123456' }] },
    { field_id: 9, values: [{ value: 'ES' }] },
  ]);
});

test('a move corrects stored values to their canonical form in the same write', async () => {
  const api = fakeApi({
    id: 1,
    price: 900,
    pipeline_id: 10,
    status_id: 12,
    custom_fields_values: [
      { field_id: 2, values: [{ value: 'rm1' }] },
      { field_id: 3, values: [{ value: 'ESTRANGERIA', enum_id: 31 }] },
      { field_id: 9, values: [{ value: 'Espanya' }] },
    ],
  });
  const moved = await executeTool(api, 'move_lead', { lead_id: 1, status_id: 11 });
  assert.equal(moved.isError, undefined, moved.content[0].text);
  assert.equal(api.calls.move.length, 0);
  assert.deepEqual(api.calls.lead[0], [
    1,
    {
      status_id: 11,
      custom_fields_values: [
        { field_id: 2, values: [{ value: 'RM1' }] },
        { field_id: 9, values: [{ value: 'ES' }] },
      ],
    },
  ]);
  assert.deepEqual(JSON.parse(moved.content[0].text).corrected['Païs de facturació'], {
    from: 'Espanya',
    to: 'ES',
  });
});

test('changing a related field re-checks stored values', async () => {
  const api = fakeApi({
    id: 1,
    price: 0,
    pipeline_id: 10,
    status_id: 12,
    custom_fields_values: [{ field_id: 8, values: [{ value: '12345678Z' }] }],
  });
  const result = await executeTool(api, 'update_lead', {
    id: 1,
    custom_fields: { 'Personalitat legal': 'Persona Jurídica' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /needs a CIF.*current value/);
});

test('field rules file is validated', () => {
  assert.throws(() => parseFieldRules('{"deals": {}}'), /unknown entity/);
  assert.throws(() => parseFieldRules('{"leads": {"X": {"normalize": "title"}}}'), /normalize/);
  assert.deepEqual(parseFieldRules('{"$comment": "x", "leads": {"X": {"read_only": true}}}'), {
    leads: { X: { read_only: true } },
  });
});

test('CODI_PROCEDIMENT from the Eina catalogue, static list as fallback', async () => {
  const { setEinaFetcherForTesting } = await import('../dist/eina.js');
  const saved = process.env.EINA_API_KEY;
  process.env.EINA_API_KEY = 'ak_test.secret';
  const seen = [];
  setEinaFetcherForTesting(async (url, key, cursor) => {
    seen.push([url, key, cursor]);
    return cursor
      ? { items: [{ sku: 'NEW9', names: { es: 'Nuevo' }, active: true }], next_cursor: null }
      : {
          items: [
            { sku: 'RM1', names: { es: 'Regularización' }, active: true },
            { sku: 'OLD1', names: { es: 'Retirado' }, active: false },
          ],
          next_cursor: 'c2',
        };
  });
  const live = {
    leads: { CODI_PROCEDIMENT: { normalize: 'upper', allowed_from: 'eina_process_types' } },
  };
  try {
    setFieldRulesForTesting(live);
    const api = fakeApi();
    const ok = await executeTool(api, 'update_lead', {
      id: 1,
      custom_fields: { CODI_PROCEDIMENT: 'new9' },
    });
    assert.equal(ok.isError, undefined, ok.content[0].text);
    assert.deepEqual(seen[0], ['https://eina.illay.me', 'ak_test.secret', undefined]);
    assert.equal(seen[1][2], 'c2');
    const retired = await executeTool(api, 'update_lead', {
      id: 1,
      custom_fields: { CODI_PROCEDIMENT: 'OLD1' },
    });
    assert.equal(retired.isError, true);

    // l'Eina down: the static list is the fallback; without one, nothing is written.
    setEinaFetcherForTesting(async () => {
      throw new Error('boom');
    });
    setFieldRulesForTesting({
      leads: { CODI_PROCEDIMENT: { ...live.leads.CODI_PROCEDIMENT, allowed: ['RM1'] } },
    });
    const fallback = await executeTool(api, 'update_lead', {
      id: 1,
      custom_fields: { CODI_PROCEDIMENT: 'rm1' },
    });
    assert.equal(fallback.isError, undefined, fallback.content[0].text);
    setEinaFetcherForTesting(async () => {
      throw new Error('boom');
    });
    setFieldRulesForTesting(live);
    const refused = await executeTool(api, 'update_lead', {
      id: 1,
      custom_fields: { CODI_PROCEDIMENT: 'RM1' },
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /cannot be verified/);
  } finally {
    setEinaFetcherForTesting(undefined);
    if (saved === undefined) delete process.env.EINA_API_KEY;
    else process.env.EINA_API_KEY = saved;
  }
});

test('contact country fields store alpha-2 codes or are refused', async () => {
  const api = fakeApi();
  const ok = await executeTool(api, 'update_contact', {
    id: 5,
    custom_fields: { Nacionalitat: 'Marruecos' },
  });
  assert.equal(ok.isError, undefined, ok.content[0].text);
  assert.deepEqual(api.calls.contact[0][1].custom_fields_values, [
    { field_id: 53, values: [{ value: 'MA' }] },
  ]);
  const bad = await executeTool(api, 'update_contact', {
    id: 5,
    custom_fields: { Nacionalitat: 'marroquí' },
  });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /cannot infer an ISO alpha-2/);
});
