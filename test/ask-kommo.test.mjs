import test from 'node:test';
import assert from 'node:assert/strict';
import { getMonthFromQuestion, handleAskKommo } from '../dist/ask-kommo.js';

test('getMonthFromQuestion ignores substrings inside other words', () => {
  assert.equal(getMonthFromQuestion('vendas de marketing'), null);
  assert.equal(getMonthFromQuestion('quero saber mais'), null);
  assert.equal(getMonthFromQuestion('leads do setor'), null);
  assert.equal(getMonthFromQuestion('vendas em maio'), 4);
  assert.equal(getMonthFromQuestion('relatório de março'), 2);
  assert.equal(getMonthFromQuestion('pipeline em set'), 8);
});

test('sales questions with period do a single getAllLeads and keep category filter', async () => {
  const calls = [];
  const now = Math.floor(Date.now() / 1000);
  const api = {
    async getAllLeads() {
      calls.push('getAllLeads');
      return [
        {
          id: 1,
          name: 'Design Premium',
          price: 1000,
          status_id: 142,
          pipeline_id: 1,
          created_at: now,
          closed_at: now,
        },
        {
          id: 2,
          name: 'Tráfego Ads',
          price: 500,
          status_id: 142,
          pipeline_id: 1,
          created_at: now,
          closed_at: now,
        },
        {
          id: 3,
          name: 'Design antigo',
          price: 200,
          status_id: 142,
          pipeline_id: 1,
          created_at: now - 90 * 24 * 3600,
          closed_at: now - 90 * 24 * 3600,
        },
      ];
    },
    async getAllLeadsMatching() {
      calls.push('getAllLeadsMatching');
      assert.fail('sales path must not page by created_at');
    },
    async getSalesReport() {
      calls.push('getSalesReport');
      assert.fail('sales path must not call getSalesReport');
    },
  };

  const result = await handleAskKommo(api, 'vendas de design este mês');
  const payload = JSON.parse(result.content[0].text);

  assert.deepEqual(calls, ['getAllLeads']);
  assert.equal(payload.agent_response.metadata.category_filter, 'design');
  assert.equal(payload.agent_response.metadata.total_leads_analyzed, 1);
  assert.equal(payload.agent_response.citations[0].type, 'lead');
  assert.equal(payload.agent_response.citations[0].id, 1);
  assert.match(payload.agent_response.response, /Total de vendas:\*\* 1/);
  assert.ok(!payload.agent_response.query_plan.some((step) => step.includes('getSalesReport')));

  // A segunda pergunta deve reutilizar o cache em memória.
  await handleAskKommo(api, 'vendas de hoje');
  assert.deepEqual(calls, ['getAllLeads']);
});

test('lead cache is isolated per Kommo client (per staff member)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const clientFor = (id, name) => ({
    calls: 0,
    async getAllLeads() {
      this.calls += 1;
      return [
        { id, name, price: 10, status_id: 142, pipeline_id: 1, created_at: now, closed_at: now },
      ];
    },
  });
  const ana = clientFor(1, 'Lead visível só para Ana');
  const rui = clientFor(2, 'Lead do Rui');

  await handleAskKommo(ana, 'vendas de hoje');
  const result = await handleAskKommo(rui, 'vendas de hoje');
  const payload = JSON.parse(result.content[0].text);

  assert.equal(rui.calls, 1, 'second staff member must not hit the first one’s cache');
  assert.deepEqual(
    payload.agent_response.citations.map((citation) => citation.id),
    [2],
  );
});
