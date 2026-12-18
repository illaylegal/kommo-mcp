import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  ConvosaverClient,
  createConvosaverFromEnv,
  executeConversationTool,
  parseConvosaverUrl,
} from '../dist/conversations.js';
import { createApp } from '../dist/http-streamable.js';

const KEY = 'mirror-read-key';

/** Fake Kommo Mirror: records requests and answers with the given items. */
async function mirror(context, respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    requests.push({
      path: url.pathname,
      params: url.searchParams,
      auth: req.headers.authorization,
    });
    const [status, body, headers] = respond(url);
    res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const archive = new ConvosaverClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    apiKey: KEY,
  });
  return { archive, requests, port: server.address().port };
}

const kommo = {
  async calendarRange(from, to) {
    // Europe/Madrid in December is UTC+1.
    return {
      ...(from ? { from: Date.parse(`${from}T00:00:00+01:00`) / 1000 } : {}),
      ...(to ? { to: Date.parse(`${to}T00:00:00+01:00`) / 1000 + 86399 } : {}),
    };
  },
  async getEnrichmentContext() {
    return { timezone: 'Europe/Madrid', pipelines: new Map(), users: new Map() };
  },
};

const scraped = {
  id: 'a1',
  data: {
    id: 'a1',
    type: 'internal',
    kind: 'internal',
    text: 'Please call the client about the NIE appointment',
    created_at: 1765965600, // 2025-12-17T10:00:00Z
    entity_type: 'lead',
    entity_id: 55,
    author: { name: 'Ana', title: 'Ana López', amojo_id: 'x' },
    recipient: { name: 'Marc' },
    attachments: [{ file_id: 'f', name: 'nie.pdf', kind: 'file', url: 'https://drive/x' }],
    sources: ['scraper'],
  },
};

const webhook = {
  id: 'b2',
  data: {
    id: 'b2',
    type: 'incoming',
    text: 'Hola, ¿cuándo es mi cita?',
    created_at: 1765969200,
    element_type: '2',
    element_id: '55',
    talk_id: 9,
    origin: 'waba',
    author: { id: 'u', type: 'external', name: 'Client' },
  },
};

function body(result) {
  assert.equal(result.isError, undefined, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

test('search_conversations queries the archive and normalizes both message sources', async (t) => {
  const { archive, requests } = await mirror(t, () => [
    200,
    { page: 1, has_more: true, total: 7, items: [webhook, scraped] },
  ]);

  const result = body(
    await executeConversationTool(archive, kommo, 'search_conversations', {
      query: '  cita ',
      kind: 'external',
      created_from: '2025-12-01',
      created_to: '2025-12-31',
      limit: 2,
    }),
  );

  const [request] = requests;
  assert.equal(request.path, '/api/mirror/entities/chat_messages');
  assert.equal(request.auth, `Bearer ${KEY}`);
  assert.equal(request.params.get('query'), 'cita');
  assert.equal(request.params.get('order[created_at]'), 'desc');
  assert.equal(request.params.get('filter[type][0]'), 'incoming');
  assert.equal(request.params.get('filter[type][1]'), 'outgoing');
  assert.equal(request.params.get('filter[created_at][from]'), String(1764543600));
  assert.equal(request.params.get('filter[created_at][to]'), String(1767221999));
  assert.equal(request.params.get('limit'), '2');
  assert.equal(request.params.get('scope'), '');

  assert.equal(result.has_more, true);
  assert.equal(result.total, 7);
  assert.equal(result.count, 2);
  assert.deepEqual(result.messages[0], {
    id: 'b2',
    at: '2025-12-17T12:00:00+01:00',
    kind: 'external',
    direction: 'incoming',
    author: 'Client',
    channel: 'waba',
    text: 'Hola, ¿cuándo es mi cita?',
    entity_type: 'leads',
    entity_id: 55,
    talk_id: 9,
  });
  assert.deepEqual(result.messages[1], {
    id: 'a1',
    at: '2025-12-17T11:00:00+01:00',
    kind: 'internal',
    direction: 'internal',
    author: 'Ana',
    recipient: 'Marc',
    text: 'Please call the client about the NIE appointment',
    attachments: [{ name: 'nie.pdf', kind: 'file' }],
    entity_type: 'leads',
    entity_id: 55,
  });
  // Download links to the archive never reach the model.
  assert.doesNotMatch(JSON.stringify(result), /drive\/x/);
});

test('get_conversation reads one card oldest first and drops other card types with the same id', async (t) => {
  const contactMessage = { id: 'c3', data: { ...scraped.data, id: 'c3', entity_type: 'contact' } };
  const { archive, requests } = await mirror(t, () => [
    200,
    { page: 1, has_more: false, total: 3, items: [scraped, webhook, contactMessage] },
  ]);

  const result = body(
    await executeConversationTool(archive, kommo, 'get_conversation', {
      entity_id: 55,
      kind: 'internal',
    }),
  );

  const params = requests[0].params;
  assert.equal(params.get('filter[entity_id]'), '55');
  assert.equal(params.get('filter[type]'), 'internal');
  assert.equal(params.get('order[created_at]'), 'asc');
  assert.equal(params.get('limit'), '100');
  assert.equal(params.has('query'), false);
  assert.deepEqual(
    result.messages.map((message) => message.id),
    ['a1', 'b2'],
  );
  assert.equal(result.total, undefined);
});

test('invalid input is answered without calling the archive', async (t) => {
  const { archive, requests } = await mirror(t, () => [200, { items: [] }]);
  const cases = [
    ['search_conversations', {}, /query, an entity_id/],
    ['search_conversations', { query: 'x', kind: 'team' }, /kind must be/],
    ['search_conversations', { query: 'x', entity_type: 'leads' }, /needs entity_id/],
    ['search_conversations', { query: 'x', limit: 500 }, /limit must be/],
    ['get_conversation', {}, /entity_id is required/],
    ['get_conversation', { entity_id: 1, entity_type: 'tasks' }, /entity_type must be/],
  ];
  for (const [name, args, message] of cases) {
    const result = await executeConversationTool(archive, kommo, name, args);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, message);
  }
  assert.equal(requests.length, 0);
});

test('archive errors become a safe tool error and redirects are not followed', async (t) => {
  const { archive } = await mirror(t, () => [401, { detail: 'secret detail' }]);
  const denied = await executeConversationTool(archive, kommo, 'search_conversations', {
    query: 'x',
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /rejected the server key/);
  assert.doesNotMatch(denied.content[0].text, /secret detail/);

  const redirected = await mirror(t, () => [302, {}, { location: 'https://evil.example/' }]);
  const moved = await executeConversationTool(redirected.archive, kommo, 'search_conversations', {
    query: 'x',
  });
  assert.equal(moved.isError, true);
  assert.equal(redirected.requests.length, 1);
});

test('archive URL must be https unless it is loopback or a service name', () => {
  assert.equal(parseConvosaverUrl('https://mrr.example.com/'), 'https://mrr.example.com');
  assert.equal(parseConvosaverUrl('http://127.0.0.1:8000'), 'http://127.0.0.1:8000');
  assert.equal(parseConvosaverUrl('http://api:8000'), 'http://api:8000');
  assert.throws(() => parseConvosaverUrl('http://mrr.example.com'), /must use https/);
  assert.throws(() => parseConvosaverUrl('https://u:p@mrr.example.com'), /credentials/);
  assert.throws(() => parseConvosaverUrl('mrr'), /absolute URL/);
  assert.equal(createConvosaverFromEnv({}), undefined);
  assert.throws(
    () => createConvosaverFromEnv({ CONVOSAVER_URL: 'https://mrr.example.com' }),
    /CONVOSAVER_API_KEY is required/,
  );
});

test('conversation tools are listed only when the archive is configured', async (t) => {
  const { archive } = await mirror(t, () => [200, { items: [scraped] }]);
  const kommoAPI = { ...kommo };
  for (const [convosaver, expected] of [
    [archive, true],
    [null, false],
  ]) {
    const server = createApp({ logLevel: 'silent', kommoAPI, convosaver }).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const client = new Client({ name: 'conversations-test', version: '1.0.0' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)),
      );
      const { tools } = await client.listTools();
      const search = tools.find((tool) => tool.name === 'search_conversations');
      assert.equal(Boolean(search), expected);
      assert.equal(Boolean(tools.find((tool) => tool.name === 'get_conversation')), expected);
      if (expected) {
        assert.equal(search.annotations?.readOnlyHint, true);
        const result = await client.callTool({
          name: 'search_conversations',
          arguments: { query: 'NIE' },
        });
        assert.equal(result.isError, undefined);
        assert.equal(JSON.parse(result.content[0].text).messages[0].id, 'a1');
      }
    } finally {
      await client.close();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
