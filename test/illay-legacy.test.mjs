import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  IllayLegacyClient,
  createIllayLegacyFromEnv,
  executeIllayLegacyTool,
  illayLegacyTools,
  parseLegacyUrl,
} from '../dist/illay-legacy.js';
import { validateRuntimeConfig } from '../dist/http-streamable.js';

const FOLDER_FIELD = 111;
const LINK_FIELD = 222;

/** Fake legacy service: records requests and answers with respond(path). */
async function legacy(context, respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, auth: req.headers.authorization });
    const [status, body] = respond(req.url);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests };
}

function field(id, value) {
  return [{ field_id: id, values: [{ value }] }];
}

function fakeKommo({ lead = {}, contacts = {}, onRead } = {}) {
  return {
    async getLead(id) {
      return { id, ...lead };
    },
    async getLeadWithContacts(id) {
      return { id, _embedded: { contacts: Object.keys(contacts).map((c) => ({ id: Number(c) })) } };
    },
    async getContact(id) {
      onRead?.(id);
      return { id, name: `Contact ${id}`, ...contacts[id]() };
    },
  };
}

function payload(result) {
  return JSON.parse(result.content[0].text);
}

test('parseLegacyUrl requires https except for local hosts', () => {
  assert.equal(parseLegacyUrl('X', 'https://h.example.com/'), 'https://h.example.com');
  assert.equal(parseLegacyUrl('X', 'http://backend:5000'), 'http://backend:5000');
  assert.throws(() => parseLegacyUrl('X', 'http://h.example.com'), /https/);
  assert.throws(() => parseLegacyUrl('X', 'https://u:p@h.example.com'), /credentials/);
});

test('config: each service needs its Kommo field id; tools follow what is configured', () => {
  assert.equal(createIllayLegacyFromEnv({}), undefined);
  assert.throws(
    () => createIllayLegacyFromEnv({ ILLAY_FOLDER_URL: 'https://h.example.com' }),
    /ILLAY_FOLDER_LINK_FIELD_ID/,
  );
  assert.throws(
    () => createIllayLegacyFromEnv({ ILLAY_CONFIRM_URL: 'https://h.example.com' }),
    /ILLAY_CONFIRM_LINK_FIELD_ID/,
  );
  const folderOnly = createIllayLegacyFromEnv({
    ILLAY_FOLDER_URL: 'https://h.example.com',
    ILLAY_FOLDER_LINK_FIELD_ID: '5',
  });
  assert.deepEqual(
    illayLegacyTools(folderOnly).map((t) => t.name),
    ['create_lead_drive_folder'],
  );
  const issues = validateRuntimeConfig({
    KOMMO_BASE_URL: 'https://x.kommo.com',
    KOMMO_ACCESS_TOKEN: 't',
    ILLAY_CONFIRM_URL: 'http://h.example.com',
    ILLAY_CONFIRM_LINK_FIELD_ID: '5',
  });
  assert.ok(issues.some((issue) => /ILLAY_CONFIRM_URL/.test(issue)));
});

test('folder: an existing Documentació link is returned and the service is not called', async (t) => {
  const svc = await legacy(t, () => [500, {}]);
  const client = new IllayLegacyClient({ folderUrl: svc.url, folderLinkFieldId: FOLDER_FIELD });
  const kommo = fakeKommo({
    lead: { custom_fields_values: field(FOLDER_FIELD, 'https://drive/x') },
  });
  const result = await executeIllayLegacyTool(client, kommo, 'create_lead_drive_folder', {
    lead_id: 7,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(payload(result), { lead_id: 7, created: false, folder_link: 'https://drive/x' });
  assert.equal(svc.requests.length, 0);
});

test('folder: a missing folder is created through the legacy route, with the shared key', async (t) => {
  const svc = await legacy(t, () => [
    200,
    {
      status: 'success',
      message: 'Folder created successfully',
      folder_id: 'F1',
      folder_link: 'https://drive/F1',
    },
  ]);
  const client = new IllayLegacyClient({
    folderUrl: svc.url,
    folderLinkFieldId: FOLDER_FIELD,
    apiKey: 'k',
  });
  const result = await executeIllayLegacyTool(client, fakeKommo(), 'create_lead_drive_folder', {
    lead_id: 7,
  });
  assert.deepEqual(svc.requests, [
    { method: 'POST', path: '/folder/create-shared-folder/7', auth: 'Bearer k' },
  ]);
  assert.equal(payload(result).created, true);
  assert.equal(payload(result).folder_link, 'https://drive/F1');
});

test('folder: a service error is reported with its message', async (t) => {
  const svc = await legacy(t, () => [
    500,
    { status: 'error', message: 'SHARED_CASES_DRIVE not configured' },
  ]);
  const client = new IllayLegacyClient({ folderUrl: svc.url, folderLinkFieldId: FOLDER_FIELD });
  const result = await executeIllayLegacyTool(client, fakeKommo(), 'create_lead_drive_folder', {
    lead_id: 7,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 500: SHARED_CASES_DRIVE not configured/);
});

test('folder: an answer without a link (creation in progress) is an error, not a success', async (t) => {
  const svc = await legacy(t, () => [
    200,
    { status: 'success', message: 'Folder creation already in progress' },
  ]);
  const client = new IllayLegacyClient({ folderUrl: svc.url, folderLinkFieldId: FOLDER_FIELD });
  const result = await executeIllayLegacyTool(client, fakeKommo(), 'create_lead_drive_folder', {
    lead_id: 7,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /in progress/);
});

test('confirmation links: only contacts without a link are sent to the service', async (t) => {
  const svc = await legacy(t, () => [200, {}]);
  const client = new IllayLegacyClient({ confirmUrl: svc.url, confirmLinkFieldId: LINK_FIELD });
  let minted = false;
  const kommo = fakeKommo({
    contacts: {
      1: () => ({ custom_fields_values: field(LINK_FIELD, 'https://s/old') }),
      2: () => (minted ? { custom_fields_values: field(LINK_FIELD, 'https://s/new') } : {}),
    },
  });
  const original = client.setConfirmationLink.bind(client);
  client.setConfirmationLink = async (id) => {
    await original(id);
    minted = true;
  };
  const result = await executeIllayLegacyTool(client, kommo, 'create_data_confirmation_links', {
    lead_id: 9,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    svc.requests.map((r) => r.path),
    ['/client/2/set_confirmation_link'],
  );
  assert.deepEqual(payload(result).contacts, [
    { contact_id: 1, name: 'Contact 1', created: false, link: 'https://s/old' },
    { contact_id: 2, name: 'Contact 2', created: true, link: 'https://s/new' },
  ]);
});

test('confirmation links: a contact still without a link after the call is an error', async (t) => {
  const svc = await legacy(t, () => [200, {}]);
  const client = new IllayLegacyClient({ confirmUrl: svc.url, confirmLinkFieldId: LINK_FIELD });
  const kommo = fakeKommo({ contacts: { 3: () => ({}) } });
  const result = await executeIllayLegacyTool(client, kommo, 'create_data_confirmation_links', {
    contact_ids: [3],
  });
  assert.equal(result.isError, true);
  assert.match(payload(result).contacts[0].error, /still has no link/);
});

test('confirmation links: input is validated', async () => {
  const client = new IllayLegacyClient({ confirmUrl: 'http://x', confirmLinkFieldId: LINK_FIELD });
  const kommo = fakeKommo();
  for (const args of [{}, { lead_id: -1 }, { contact_ids: ['a'] }]) {
    const result = await executeIllayLegacyTool(
      client,
      kommo,
      'create_data_confirmation_links',
      args,
    );
    assert.equal(result.isError, true);
  }
});
