import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../dist/http-streamable.js';
import { DomainNotes, DOMAIN_NOTES_MAX_BYTES, buildInstructions } from '../dist/domain-notes.js';

test('domain notes reload on change and ignore oversized files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kommo-notes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, 'Sales = pipeline Ventas, won.');
  const warnings = [];
  const notes = new DomainNotes(file, (message) => warnings.push(message), 0);
  assert.equal(notes.get(), 'Sales = pipeline Ventas, won.');

  fs.writeFileSync(file, 'Processing = pipeline Tramitación.');
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(file, future, future);
  assert.equal(notes.get(), 'Processing = pipeline Tramitación.');

  fs.writeFileSync(file, 'x'.repeat(DOMAIN_NOTES_MAX_BYTES + 1));
  const later = new Date(Date.now() + 10_000);
  fs.utimesSync(file, later, later);
  assert.equal(notes.get(), '');
  assert.ok(warnings.some((message) => message.includes('exceeds')));

  assert.equal(buildInstructions(''), undefined);
  assert.match(buildInstructions('abc'), /Deployment notes ---\nabc$/);
});

test('clients receive domain notes as instructions and as a resource', async (t) => {
  const domainNotes = { get: () => 'Appointments = stage "Cita agendada" in pipeline Ventas.' };
  const server = createApp({ logLevel: 'silent', kommoAPI: {}, domainNotes }).listen(
    0,
    '127.0.0.1',
  );
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = new Client({ name: 'notes-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)),
  );
  try {
    assert.match(client.getInstructions() ?? '', /Cita agendada/);
    const resource = await client.readResource({ uri: 'kommo://domain-notes' });
    assert.match(resource.contents[0].text, /Cita agendada/);
  } finally {
    await client.close();
  }
});
