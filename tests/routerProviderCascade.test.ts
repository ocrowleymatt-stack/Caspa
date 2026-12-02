import assert from 'node:assert/strict';
import test from 'node:test';
import { isBillingFailure, providerOrder } from '../src/services/cloudModelRouter';
import { callWithProviderFailover } from '../src/services/routerFailover';

test('billing exhaustion remains a failover-class error', () => {
  assert.equal(isBillingFailure(new Error('BILLING_UNAVAILABLE: insufficient_quota')), true);
});

test('provider cascade retains viable alternatives after an explicit primary', () => {
  const order = providerOrder('openai', 'balanced', 'reasoning');
  assert.equal(order[0], 'openai');
  assert.ok(order.slice(1).some((provider) => provider !== 'openai'));
  assert.ok(order.includes('gemini'));
  assert.ok(order.includes('venice'));
});

test('strict Hetzner requests discover and call a model with the server token', async (t) => {
  const originalToken = process.env.HETZNER_INFERENCE_TOKEN;
  t.after(() => {
    if (originalToken === undefined) delete process.env.HETZNER_INFERENCE_TOKEN;
    else process.env.HETZNER_INFERENCE_TOKEN = originalToken;
  });
  process.env.HETZNER_INFERENCE_TOKEN = 'fixture-token';
  const model = 'zai-org/GLM-5.3';
  const endpoint = 'https://inference.hetzner.com/v1';
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-token');
    if (url === `${endpoint}/models`) return Response.json({ data: [{ id: model }] });
    assert.equal(url, `${endpoint}/chat/completions`);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, model);
    assert.equal(body.messages[1].role, 'user');
    assert.match(body.messages[1].content, /Return ONLY valid JSON/);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.reasoning_effort, 'low');
    return Response.json({ choices: [{ message: { content: '{"ready":true}' } }] });
  });
  assert.equal(providerOrder('hetzner', 'balanced', 'creative')[0], 'hetzner');
  const result = await callWithProviderFailover('Return readiness.', {
    primaryProvider: 'hetzner', strictProvider: true, json: true,
  });
  assert.equal(result.provider, 'hetzner');
  assert.equal(result.model, model);
  assert.equal(result.text, '{"ready":true}');
  assert.equal(fetch.mock.callCount(), 2);
});
