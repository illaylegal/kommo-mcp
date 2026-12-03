import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp, kommoHostAllowed, validateRuntimeConfig } from '../dist/http-streamable.js';
import { OAuthService } from '../dist/auth/oauth.js';
import { StaffRegistry, parseStaffRegistry } from '../dist/auth/staff-registry.js';
import { TokenSigner } from '../dist/auth/signed-token.js';

const PUBLIC = 'https://mcp.example.com';
const RESOURCE = `${PUBLIC}/mcp`;
const GOOGLE_CLIENT = 'google-client.apps.googleusercontent.com';
const accept = 'application/json, text/event-stream';
const REDIRECT = 'http://127.0.0.1:43123/callback';

function b64(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function writeStaff(dir, members) {
  const file = path.join(dir, 'staff.json');
  fs.writeFileSync(file, JSON.stringify(members), { mode: 0o600 });
  return file;
}

function setup(t, { idTokenOverrides = {}, members } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kommo-oauth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staffFile = writeStaff(
    dir,
    members ?? {
      'ana@example.com': {
        agent_name: 'Agente de Ana',
        kommo_token: 'kommo-token-ana-0001',
        write: true,
      },
      'rui@example.com': { agent_name: 'Agente de Rui', kommo_token: 'kommo-token-rui-0002' },
    },
  );
  const google = { nextEmail: 'ana@example.com', lastNonce: undefined, calls: 0 };
  const fetchImpl = async (url, init) => {
    google.calls += 1;
    assert.equal(url, 'https://google.test/token');
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('client_secret'), 'google-secret');
    const domain = google.nextEmail.split('@')[1];
    const claims = {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT,
      exp: Math.floor(Date.now() / 1000) + 300,
      email: google.nextEmail,
      email_verified: true,
      hd: domain,
      nonce: google.lastNonce,
      ...idTokenOverrides,
    };
    return new Response(
      JSON.stringify({ id_token: `${b64({ alg: 'RS256' })}.${b64(claims)}.sig` }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  };
  const audit = [];
  const staff = new StaffRegistry(staffFile, () => undefined, 0);
  const oauth = new OAuthService(
    {
      publicUrl: PUBLIC,
      googleClientId: GOOGLE_CLIENT,
      googleClientSecret: 'google-secret',
      allowedDomains: ['example.com'],
      signingSecret: crypto.randomBytes(32).toString('hex'),
      staffRegistryPath: staffFile,
      accessTokenTtlSeconds: 3600,
      sessionTtlSeconds: 86400,
      extraRedirectUris: [],
      cimdHosts: ['claude.ai'],
      googleTokenEndpoint: 'https://google.test/token',
      fetchImpl,
    },
    staff,
    (event) => audit.push(event),
  );
  const kommoCalls = [];
  const kommoFactory = (token) => ({
    async getAccount() {
      kommoCalls.push({ token, op: 'getAccount' });
      return { id: 1 };
    },
    async createLead(input) {
      kommoCalls.push({ token, op: 'createLead', input });
      return { id: 7, ...input };
    },
  });
  const app = createApp({
    logLevel: 'silent',
    oauth,
    kommoFactory,
    kommoAPI: kommoFactory('none'),
    audit: (event) => audit.push(event),
  });
  return { app, google, kommoCalls, audit, staffFile, dir };
}

async function login(app, google, { email = 'ana@example.com', scope } = {}) {
  const reg = await request(app)
    .post('/oauth/register')
    .send({ client_name: 'test client', redirect_uris: ['http://127.0.0.1/callback'] })
    .expect(201);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authorize = await request(app)
    .get('/oauth/authorize')
    .query({
      response_type: 'code',
      client_id: reg.body.client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: RESOURCE,
      ...(scope ? { scope } : {}),
    })
    .expect(302);
  const googleUrl = new URL(authorize.headers.location);
  assert.equal(googleUrl.origin, 'https://accounts.google.com');
  assert.equal(googleUrl.searchParams.get('hd'), 'example.com');
  google.lastNonce = googleUrl.searchParams.get('nonce');
  google.nextEmail = email;
  const callback = await request(app)
    .get('/oauth/google/callback')
    .query({ code: 'google-code', state: googleUrl.searchParams.get('state') })
    .expect(302);
  const back = new URL(callback.headers.location);
  return { back, clientId: reg.body.client_id, verifier };
}

function exchange(app, { back, clientId, verifier }) {
  return request(app)
    .post('/oauth/token')
    .type('form')
    .send({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code'),
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    });
}

function callTool(app, token, name, args) {
  return request(app)
    .post('/mcp')
    .set('Accept', accept)
    .set('Authorization', `Bearer ${token}`)
    .send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args },
    });
}

function toolText(response) {
  const text = response.text.includes('data:')
    ? JSON.parse(response.text.split('data:').pop().trim())
    : response.body;
  return text.result;
}

test('metadata advertises PRM, AS metadata, CIMD and S256', async (t) => {
  const { app } = setup(t);
  const unauth = await request(app).post('/mcp').set('Accept', accept).send({}).expect(401);
  assert.match(
    unauth.headers['www-authenticate'],
    /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
  const prm = await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(200);
  assert.equal(prm.body.resource, RESOURCE);
  assert.deepEqual(prm.body.authorization_servers, [PUBLIC]);
  const as = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
  assert.equal(as.body.client_id_metadata_document_supported, true);
  assert.deepEqual(as.body.code_challenge_methods_supported, ['S256']);
  assert.ok(as.body.token_endpoint_auth_methods_supported.includes('none'));
});

test('staff member logs in with Google and calls Kommo with their own integration token', async (t) => {
  const { app, google, kommoCalls, audit } = setup(t);
  const flow = await login(app, google);
  assert.equal(flow.back.searchParams.get('state'), 'xyz');
  assert.equal(flow.back.searchParams.get('iss'), PUBLIC);
  const tokens = await exchange(app, flow).expect(200);
  assert.equal(tokens.body.scope, 'kommo:read kommo:write');
  assert.equal(tokens.headers['cache-control'], 'no-store');

  const replay = await exchange(app, flow);
  assert.equal(replay.status, 400, 'authorization codes are single-use');

  const read = await callTool(app, tokens.body.access_token, 'get_account', {}).expect(200);
  assert.equal(toolText(read).isError, undefined);
  const write = await callTool(app, tokens.body.access_token, 'create_lead', {
    name: 'Lead',
    confirm: true,
  }).expect(200);
  assert.equal(toolText(write).isError, undefined);
  assert.deepEqual(
    kommoCalls.map((call) => call.token),
    ['kommo-token-ana-0001', 'kommo-token-ana-0001'],
  );
  const call = audit.find((event) => event.event === 'tool_call' && event.tool === 'create_lead');
  assert.equal(call.email, 'ana@example.com');
  assert.equal(call.agent, 'Agente de Ana');
  assert.equal(JSON.stringify(audit).includes('kommo-token'), false);
});

test('read-only staff cannot obtain or use kommo:write', async (t) => {
  const { app, google, kommoCalls } = setup(t);
  const tokens = await exchange(app, await login(app, google, { email: 'rui@example.com' })).expect(
    200,
  );
  assert.equal(tokens.body.scope, 'kommo:read');
  const write = await callTool(app, tokens.body.access_token, 'create_lead', {
    name: 'Lead',
    confirm: true,
  }).expect(200);
  assert.equal(toolText(write).isError, true);
  assert.equal(kommoCalls.length, 0);
});

test('logins outside the Workspace domain or the staff file are refused', async (t) => {
  const outsider = setup(t, { idTokenOverrides: { hd: undefined } });
  const personal = await login(outsider.app, outsider.google, { email: 'ana@gmail.com' });
  assert.equal(personal.back.searchParams.get('error'), 'access_denied');

  const { app, google } = setup(t);
  const unknown = await login(app, google, { email: 'eve@example.com' });
  assert.equal(unknown.back.searchParams.get('error'), 'access_denied');
  assert.equal(unknown.back.searchParams.get('code'), null);
});

test('PKCE, redirect and resource are enforced', async (t) => {
  const { app, google } = setup(t);
  const flow = await login(app, google);
  const badVerifier = await exchange(app, { ...flow, verifier: 'x'.repeat(43) });
  assert.equal(badVerifier.body.error, 'invalid_grant');

  await request(app)
    .post('/oauth/register')
    .send({ redirect_uris: ['https://evil.example/cb'] })
    .expect(400);
  await request(app)
    .get('/oauth/authorize')
    .query({ client_id: 'forged', redirect_uri: 'https://evil.example/cb' })
    .expect(400);
});

test('refresh tokens rotate and removing staff revokes access immediately', async (t) => {
  const { app, google, staffFile } = setup(t);
  const flow = await login(app, google);
  const tokens = await exchange(app, flow).expect(200);
  const refreshed = await request(app)
    .post('/oauth/token')
    .type('form')
    .send({
      grant_type: 'refresh_token',
      refresh_token: tokens.body.refresh_token,
      client_id: flow.clientId,
    })
    .expect(200);
  const reused = await request(app).post('/oauth/token').type('form').send({
    grant_type: 'refresh_token',
    refresh_token: tokens.body.refresh_token,
    client_id: flow.clientId,
  });
  assert.equal(reused.body.error, 'invalid_grant');

  fs.writeFileSync(staffFile, JSON.stringify({}), { mode: 0o600 });
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(staffFile, future, future);
  await callTool(app, refreshed.body.access_token, 'get_account', {}).expect(401);
});

test('tokens signed with another secret are rejected', async (t) => {
  const { app } = setup(t);
  const forged = new TokenSigner('y'.repeat(32)).sign('access', 600, {
    aud: RESOURCE,
    sub: 'ana@example.com',
    cid: 'x',
    scope: 'kommo:read kommo:write',
  });
  await callTool(app, forged, 'get_account', {}).expect(401);
});

test('staff registry validation and Kommo host pinning', () => {
  assert.throws(() => parseStaffRegistry('{"not-an-email":{}}'), /invalid email/);
  assert.throws(
    () => parseStaffRegistry('{"a@b.com":{"agent_name":"A","kommo_token":"short"}}'),
    /kommo_token/,
  );
  assert.equal(kommoHostAllowed('acme.kommo.com', {}), true);
  assert.equal(kommoHostAllowed('kommo.com.evil.io', {}), false);
  assert.equal(kommoHostAllowed('evilkommo.com', {}), false);
  assert.ok(
    validateRuntimeConfig({
      KOMMO_BASE_URL: 'https://attacker.example',
      KOMMO_ACCESS_TOKEN: 'x',
    }).some((issue) => issue.includes('Kommo domain')),
  );
});
