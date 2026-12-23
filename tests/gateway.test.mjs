import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { STATIC_CONTEXT_BUDGET_MESSAGE } from '../src/core/analyze.js';
import { EventideCacheGateway } from '../src/core/gateway.js';

const GATEWAY_TOKEN = 'gateway-token-0123456789abcdef';
const UPSTREAM_KEY = 'sk-real-upstream-secret-123456';
const ORIGIN = 'app://obsidian.md';
const DASHBOARD_HTML = '<!doctype html><html><head><title>Eventide Cache Gateway</title></head><body></body></html>';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readIncoming(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function startMock(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500;
      res.end(String(error?.stack ?? error));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function request(port, { path: requestPath = '/', method = 'GET', headers = {}, body } = {}) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      const chunks = [];
      let firstDataAt = null;
      res.on('data', (chunk) => {
        if (firstDataAt === null) firstDataAt = Date.now();
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
          json() { return JSON.parse(this.text); },
          started,
          firstDataAt,
          endedAt: Date.now(),
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function authHeaders(extra = {}) {
  return { Authorization: `Bearer ${GATEWAY_TOKEN}`, ...extra };
}

function chatBody(overrides = {}) {
  return JSON.stringify({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'hello' }],
    stream: false,
    ...overrides,
  });
}

const defaultUsage = {
  prompt_tokens: 100,
  completion_tokens: 5,
  total_tokens: 105,
  prompt_cache_hit_tokens: 80,
  prompt_cache_miss_tokens: 20,
};

function jsonResponse(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function makeGateway(options = {}) {
  const gateway = new EventideCacheGateway({
    port: 0,
    token: GATEWAY_TOKEN,
    upstreamBaseUrl: 'http://127.0.0.1:1',
    upstreamAuth: 'bearer',
    dashboardHtml: DASHBOARD_HTML,
    getUpstreamApiKey: async () => UPSTREAM_KEY,
    logger: { warn() {}, info() {}, error() {} },
    ...options,
  });
  await gateway.start();
  return gateway;
}

test('health, dashboard, auth, Host and CORS preflight behave as a loopback API', async (t) => {
  const gateway = await makeGateway();
  t.after(() => gateway.close());

  const health = await request(gateway.actualPort, { path: '/health' });
  assert.equal(health.status, 200);
  assert.equal(health.json().name, 'eventide-cache-gateway');

  const dashboard = await request(gateway.actualPort, { path: '/' });
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.headers['content-type'], /text\/html/);
  assert.match(dashboard.text, /Eventide Cache Gateway/);

  const unauthorized = await request(gateway.actualPort, { path: '/__eventide-gateway/v1/report' });
  assert.equal(unauthorized.status, 401);

  const wrongToken = await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report',
    headers: { Authorization: 'Bearer not-the-token-0123456789' },
  });
  assert.equal(wrongToken.status, 401);

  const report = await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report',
    headers: authHeaders(),
  });
  assert.equal(report.status, 200);
  assert.equal(report.json().gateway.endpoint, `http://127.0.0.1:${gateway.actualPort}/v1`);

  const badHost = await request(gateway.actualPort, {
    path: '/health',
    headers: { Host: 'evil.example' },
  });
  assert.equal(badHost.status, 403);

  const preflight = await request(gateway.actualPort, {
    path: '/v1/chat/completions',
    method: 'OPTIONS',
    headers: {
      Origin: ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
      'Access-Control-Request-Private-Network': 'true',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], ORIGIN);
  assert.match(preflight.headers['access-control-allow-headers'], /authorization/);
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');

  const badOriginPreflight = await request(gateway.actualPort, {
    path: '/v1/chat/completions',
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(badOriginPreflight.status, 403);
});

test('non-streaming chat is forwarded byte-for-byte, key is replaced, and usage is recorded', async (t) => {
  let received;
  let responsePayload;
  const mock = await startMock(async (req, res) => {
    const body = await readIncoming(req);
    received = { method: req.method, url: req.url, auth: req.headers.authorization, body };
    responsePayload = {
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: defaultUsage,
    };
    jsonResponse(res, 200, responsePayload);
  });
  t.after(() => closeServer(mock.server));

  const gateway = await makeGateway({ upstreamBaseUrl: `http://127.0.0.1:${mock.port}` });
  t.after(() => gateway.close());
  const raw = JSON.stringify({
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: 'You are an editor. SECRET_MANUSCRIPT_TEXT' },
      { role: 'user', content: 'hello' },
    ],
    stream: false,
    temperature: 0.7,
  });

  const response = await request(gateway.actualPort, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Origin: ORIGIN }),
    body: raw,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.json(), responsePayload);
  assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
  assert.match(response.headers['x-eventide-gateway-request-id'], /^[0-9a-f-]{36}$/);
  assert.equal(received.method, 'POST');
  assert.equal(received.url, '/chat/completions');
  assert.equal(received.auth, `Bearer ${UPSTREAM_KEY}`);
  assert.equal(received.body, raw);

  const report = await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report?limit=10',
    headers: authHeaders(),
  });
  const data = report.json();
  assert.equal(data.recent.length, 1);
  const item = data.recent[0];
  assert.equal(item.ok, true);
  assert.equal(item.cacheHitTokens, 80);
  assert.equal(item.cacheMissTokens, 20);
  assert.equal(item.hitRate, 0.8);
  assert.equal(item.comparison.kind, 'baseline');
  assert.equal(data.summary.hitRate, 0.8);
  assert.equal(data.groups.coldStart.requests, 1);
  assert.ok(!report.text.includes('SECRET_MANUSCRIPT_TEXT'));
  assert.ok(!report.text.includes(UPSTREAM_KEY));
  assert.equal(data.recent[0].prefix, undefined);
});

test('SSE is streamed before upstream completion and final cache usage is recorded', async (t) => {
  const sse =
    'data: {"id":"x","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n' +
    'data: {"id":"x","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n' +
    'data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":2,"total_tokens":102,"prompt_cache_hit_tokens":60,"prompt_cache_miss_tokens":40}}\n\n' +
    'data: [DONE]\n\n';
  const mock = await startMock(async (req, res) => {
    await readIncoming(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('data: {"id":"x","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n');
    await delay(180);
    res.write('data: {"id":"x","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n');
    res.write('data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":2,"total_tokens":102,"prompt_cache_hit_tokens":60,"prompt_cache_miss_tokens":40}}\n\n');
    res.end('data: [DONE]\n\n');
  });
  t.after(() => closeServer(mock.server));

  const gateway = await makeGateway({ upstreamBaseUrl: `http://127.0.0.1:${mock.port}` });
  t.after(() => gateway.close());

  const response = await request(gateway.actualPort, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Origin: ORIGIN }),
    body: chatBody({ stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/event-stream/);
  assert.equal(response.text, sse);
  assert.ok(response.firstDataAt !== null, 'client should receive a streaming data event');
  assert.ok(
    response.endedAt - response.firstDataAt >= 80,
    `gateway should not buffer the whole SSE response (first/end gap ${response.endedAt - response.firstDataAt}ms)`,
  );

  const report = await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report',
    headers: authHeaders(),
  });
  const item = report.json().recent[0];
  assert.equal(item.stream, true);
  assert.equal(item.hasCacheUsage, true);
  assert.equal(item.cacheHitTokens, 60);
  assert.equal(item.cacheMissTokens, 40);
  assert.equal(item.hitRate, 0.6);
  assert.equal(item.ok, true);
});

test('prefix analysis detects budget rewrites appended turns and tool-schema changes', async (t) => {
  const mock = await startMock(async (req, res) => {
    await readIncoming(req);
    jsonResponse(res, 200, {
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: defaultUsage,
    });
  });
  t.after(() => closeServer(mock.server));
  const gateway = await makeGateway({ upstreamBaseUrl: `http://127.0.0.1:${mock.port}` });
  t.after(() => gateway.close());

  async function chat(messages, extra = {}) {
    return request(gateway.actualPort, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: 'deepseek-chat', messages, stream: false, ...extra }),
    });
  }
  const firstMessages = [
    { role: 'system', content: 'You are a thoughtful editor.' },
    { role: 'system', content: 'Context budget: 1000 used, 100 available.' },
    { role: 'user', content: 'First question' },
  ];
  await chat(firstMessages);
  await chat([...firstMessages, { role: 'assistant', content: 'First answer' }, { role: 'user', content: 'Second question' }]);
  const changedMessages = structuredClone(firstMessages);
  changedMessages[1].content = 'Context budget: 1100 used, 0 available.';
  await chat([...changedMessages, { role: 'assistant', content: 'First answer' }, { role: 'user', content: 'Second question' }]);
  await chat(firstMessages, { tools: [{ type: 'function', function: { name: 'lookup', description: 'Look up a note', parameters: { type: 'object', properties: {} } } }] });

  const report = (await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report?limit=10',
    headers: authHeaders(),
  })).json();
  const newestFirst = report.recent;
  assert.equal(newestFirst[0].comparison.kind, 'tools-changed');
  assert.equal(newestFirst[1].comparison.kind, 'history-rewritten');
  assert.equal(newestFirst[1].comparison.firstDiff.index, 1);
  assert.equal(newestFirst[1].comparison.firstDiff.current.label, 'context-budget');
  assert.equal(newestFirst[2].comparison.kind, 'append');
  assert.equal(newestFirst[3].comparison.kind, 'baseline');
  assert.equal(report.summary.requests, 4);
  assert.equal(report.groups.steadyPrefix.requests, 1);
  assert.equal(report.groups.prefixChurn.requests, 1);
  assert.equal(report.groups.configChange.requests, 1);
  assert.equal(report.divergenceLabels['context-budget'], 1);
});

test('dashboard credential flow stores and clears a key without exposing it in reports', async (t) => {
  let storedKey = null;
  let upstreamAuthorization = null;
  const mock = await startMock(async (req, res) => {
    await readIncoming(req);
    upstreamAuthorization = req.headers.authorization;
    jsonResponse(res, 200, { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: defaultUsage });
  });
  t.after(() => closeServer(mock.server));
  const gateway = await makeGateway({
    upstreamBaseUrl: `http://127.0.0.1:${mock.port}`,
    getUpstreamApiKey: async () => storedKey ?? undefined,
    describeUpstreamKey: async () => ({ configured: Boolean(storedKey), source: storedKey ? 'store' : null, writable: true }),
    configureUpstreamApiKey: async (apiKey) => { storedKey = apiKey; },
    clearUpstreamApiKey: async () => { storedKey = null; },
  });
  t.after(() => gateway.close());

  const missing = await request(gateway.actualPort, {
    path: '/v1/chat/completions', method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: chatBody(),
  });
  assert.equal(missing.status, 503);
  assert.equal(missing.json().error.code, 'UPSTREAM_KEY_MISSING');

  const save = await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/config/api-key',
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${gateway.actualPort}` }),
    body: JSON.stringify({ apiKey: '  sk-dashboard-secret-987654  ' }),
  });
  assert.equal(save.status, 200);
  assert.equal(save.json().upstreamKey.configured, true);
  assert.equal(storedKey, 'sk-dashboard-secret-987654');

  const report = await request(gateway.actualPort, { path: '/__eventide-gateway/v1/report', headers: authHeaders() });
  assert.equal(report.json().gateway.upstreamKey.configured, true);
  assert.ok(!report.text.includes('sk-dashboard-secret-987654'));

  const chat = await request(gateway.actualPort, {
    path: '/v1/chat/completions', method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: chatBody(),
  });
  assert.equal(chat.status, 200);
  assert.equal(upstreamAuthorization, 'Bearer sk-dashboard-secret-987654');

  const clear = await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/config/api-key', method: 'DELETE', headers: authHeaders({ Origin: `http://127.0.0.1:${gateway.actualPort}` }),
  });
  assert.equal(clear.status, 200);
  assert.equal(clear.json().upstreamKey.configured, false);
  assert.equal(storedKey, null);
});

test('history persists cache metadata across a gateway restart', async (t) => {
  const testTmpRoot = path.join(process.cwd(), 'tests', '.tmp');
  await mkdir(testTmpRoot, { recursive: true });
  const directory = await mkdtemp(path.join(testTmpRoot, 'eventide-gateway-test-'));
  const historyFile = path.join(directory, 'history.json');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mock = await startMock(async (req, res) => {
    await readIncoming(req);
    jsonResponse(res, 200, { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: defaultUsage });
  });
  t.after(() => closeServer(mock.server));
  const options = { upstreamBaseUrl: `http://127.0.0.1:${mock.port}`, historyFile, historyLimit: 25 };
  let gateway = await makeGateway(options);
  await request(gateway.actualPort, {
    path: '/v1/chat/completions', method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: chatBody(),
  });
  await gateway.close();
  const saved = JSON.parse(await readFile(historyFile, 'utf8'));
  assert.equal(saved.records.length, 1);
  assert.equal(saved.records[0].cacheHitTokens, 80);
  assert.ok(saved.records[0].prefix.messages);

  gateway = await makeGateway(options);
  t.after(() => gateway.close());
  const report = (await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report', headers: authHeaders(),
  })).json();
  assert.equal(report.gateway.storedRequests, 1);
  assert.equal(report.recent[0].hitRate, 0.8);
  assert.equal(report.recent[0].prefix, undefined);
});

test('cache-safe budget mode makes a rewritten turn appendable and records output truncation', async (t) => {
  const forwardedBodies = [];
  let call = 0;
  const mock = await startMock(async (req, res) => {
    const raw = await readIncoming(req);
    forwardedBodies.push(JSON.parse(raw));
    call += 1;
    jsonResponse(res, 200, {
      id: 'mock-cache-safe',
      choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: call === 1 ? 'stop' : 'length' }],
      usage: {
        ...defaultUsage,
        completion_tokens: 2048,
        total_tokens: 2148,
        completion_tokens_details: { reasoning_tokens: 1900 },
      },
    });
  });
  t.after(() => closeServer(mock.server));

  const gateway = await makeGateway({
    upstreamBaseUrl: `http://127.0.0.1:${mock.port}`,
    cacheSafeBudget: true,
  });
  t.after(() => gateway.close());

  const baseMessages = [
    { role: 'system', content: 'You are an editor.' },
    { role: 'system', content: 'Context budget: 1000 used, 100 available. Batch up to 3 files.' },
    { role: 'user', content: 'First question' },
  ];
  const send = (messages) => request(gateway.actualPort, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ model: 'deepseek-flash', messages, stream: false }),
  });
  await send(baseMessages);
  const changed = structuredClone(baseMessages);
  changed[1].content = 'Context budget: 9999 used, 0 available. Batch up to 1 file.';
  await send([...changed, { role: 'assistant', content: 'OK' }, { role: 'user', content: 'Second question' }]);

  assert.equal(forwardedBodies.length, 2);
  assert.equal(forwardedBodies[0].messages[1].content, STATIC_CONTEXT_BUDGET_MESSAGE);
  assert.equal(forwardedBodies[1].messages[1].content, STATIC_CONTEXT_BUDGET_MESSAGE);
  assert.ok(!JSON.stringify(forwardedBodies[1]).includes('9999 used'));

  const report = (await request(gateway.actualPort, {
    path: '/__eventide-gateway/v1/report',
    headers: authHeaders(),
  })).json();
  assert.equal(report.gateway.cacheSafeBudget, true);
  assert.equal(report.recent[1].comparison.kind, 'baseline');
  assert.equal(report.recent[0].comparison.kind, 'append');
  assert.equal(report.recent[0].finishReason, 'length');
  assert.equal(report.recent[0].truncated, true);
  assert.equal(report.recent[0].reasoningTokens, 1900);
  assert.equal(report.recent[0].replacedBudgetMessages, 1);
  assert.equal(report.summary.truncatedRequests, 1);
});

test('setHistoryLimit trims oldest metadata immediately and persists the smaller ring', async (t) => {
  const testTmpRoot = path.join(process.cwd(), 'tests', '.tmp');
  await mkdir(testTmpRoot, { recursive: true });
  const directory = await mkdtemp(path.join(testTmpRoot, 'eventide-limit-test-'));
  const historyFile = path.join(directory, 'history.json');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mock = await startMock(async (req, res) => {
    await readIncoming(req);
    jsonResponse(res, 200, { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: defaultUsage });
  });
  t.after(() => closeServer(mock.server));
  const gateway = await makeGateway({ upstreamBaseUrl: `http://127.0.0.1:${mock.port}`, historyFile, historyLimit: 50 });
  t.after(() => gateway.close());

  for (let i = 0; i < 5; i += 1) {
    await request(gateway.actualPort, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: chatBody({ messages: [{ role: 'user', content: `question ${i}` }] }),
    });
  }
  assert.equal((await gateway.report(10)).gateway.storedRequests, 5);
  assert.equal(await gateway.setHistoryLimit(2), 2);
  let report = await gateway.report(10);
  assert.equal(report.gateway.historyLimit, 2);
  assert.equal(report.gateway.storedRequests, 2);
  assert.equal(report.recent.length, 2);
  assert.equal(report.recent[0].comparison.kind, 'baseline');
  await new Promise((resolve) => setTimeout(resolve, 350));
  const saved = JSON.parse(await readFile(historyFile, 'utf8'));
  assert.equal(saved.records.length, 2);
  await assert.rejects(() => gateway.setHistoryLimit(0), /historyLimit must be/);
  await assert.rejects(() => gateway.setHistoryLimit(5001), /historyLimit must be/);
});
