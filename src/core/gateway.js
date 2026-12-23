import http from 'node:http';
import https from 'node:https';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  compareWithPrevious,
  completionResultFromBodyText,
  hitRate,
  normalizeUsage,
  profileRequest,
  publicRecord,
  replaceDynamicContextBudgets,
  summarizeRecords,
  SseUsageAccumulator,
} from './analyze.js';

export const DEFAULT_ALLOWED_ORIGINS = [
  'app://obsidian.md',
  'capacitor://localhost',
  'http://localhost',
];

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_RESPONSE_CAPTURE_BYTES = 8 * 1024 * 1024;

function joinUrl(base, suffix) {
  return `${String(base).replace(/\/+$/, '')}${suffix}`;
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function safeTokenEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = createHash('sha256').update(actual).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function validHeaderValue(value) {
  return typeof value === 'string' && value.length > 0 && /^[\x21-\x7E]+$/.test(value);
}

function requestOrigin(req) {
  return typeof req.headers.origin === 'string' && req.headers.origin.length > 0
    ? req.headers.origin
    : null;
}

function jsonResponse(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        const error = new Error('Request body is too large');
        error.code = 'BODY_TOO_LARGE';
        fail(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('aborted', () => {
      const error = new Error('Request aborted');
      error.code = 'REQUEST_ABORTED';
      fail(error);
    });
  });
}

function minimalProfile(body) {
  if (!body || typeof body !== 'object') {
    return {
      conversationKey: 'invalid:unknown',
      model: null,
      stream: false,
      toolsHash: '',
      toolsCount: 0,
      messageCount: 0,
      messages: [],
    };
  }
  return profileRequest(body);
}

export class EventideCacheGateway {
  constructor(options = {}) {
    const {
      port = 17321,
      token,
      upstreamBaseUrl = 'https://api.deepseek.com',
      upstreamApiKeyEnv = 'DEEPSEEK_API_KEY',
      upstreamAuth = 'bearer',
      getUpstreamApiKey = async () => undefined,
      describeUpstreamKey = null,
      configureUpstreamApiKey = null,
      clearUpstreamApiKey = null,
      allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
      historyFile = null,
      historyLimit = 500,
      cacheSafeBudget = false,
      requestTimeoutMs = 600_000,
      maxBodyBytes = 32 * 1024 * 1024,
      dashboardHtml = '',
      version = '0.1.0',
      logger = console,
    } = options;

    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65_535) {
      throw new Error('port must be an integer between 0 and 65535');
    }
    if (typeof token !== 'string' || token.length < 16) {
      throw new Error('gateway token must be at least 16 characters');
    }
    new URL(upstreamBaseUrl);
    if (upstreamAuth !== 'bearer' && upstreamAuth !== 'none') {
      throw new Error("upstreamAuth must be 'bearer' or 'none'");
    }
    const origins = Array.isArray(allowedOrigins)
      ? allowedOrigins.filter((origin) => typeof origin === 'string' && origin.length > 0)
      : [];

    this.port = parsedPort;
    this.actualPort = parsedPort;
    this.host = '127.0.0.1';
    this.token = token;
    this.upstreamBaseUrl = String(upstreamBaseUrl).replace(/\/+$/, '');
    this.upstreamApiKeyEnv = upstreamApiKeyEnv;
    this.upstreamAuth = upstreamAuth;
    this.getUpstreamApiKey = getUpstreamApiKey;
    this.describeUpstreamKey = describeUpstreamKey;
    this.configureUpstreamApiKey = configureUpstreamApiKey;
    this.clearUpstreamApiKey = clearUpstreamApiKey;
    this.allowedOrigins = new Set(origins);
    this.historyFile = historyFile;
    this.historyLimit = Math.max(1, Number(historyLimit) || 500);
    this.cacheSafeBudget = Boolean(cacheSafeBudget);
    this.requestTimeoutMs = Math.max(1_000, Number(requestTimeoutMs) || 600_000);
    this.maxBodyBytes = Math.max(1_024, Number(maxBodyBytes) || 32 * 1024 * 1024);
    this.dashboardHtml = dashboardHtml;
    this.version = version;
    this.logger = logger;

    this.server = null;
    this.records = [];
    this.lastByConversation = new Map();
    this._persistTimer = null;
    this._persistQueue = Promise.resolve();
  }

  get baseUrl() {
    return `http://${this.host}:${this.actualPort}`;
  }

  get apiBaseUrl() {
    return `${this.baseUrl}/v1`;
  }

  async start() {
    await this._loadHistory();
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((error) => {
        this.logger?.warn?.('[eventide-cache-gateway] request failed:', error?.code ?? error?.message ?? error);
        if (!res.headersSent) jsonResponse(res, 500, { error: { message: 'Gateway request failed', code: 'GATEWAY_ERROR' } });
        else if (!res.writableEnded) res.destroy();
      });
    });
    this.server.requestTimeout = this.requestTimeoutMs;
    this.server.headersTimeout = 30_000;
    this.server.keepAliveTimeout = 5_000;

    try {
      await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      this.server.once('error', onError);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', onError);
        resolve();
      });
      });
    } catch (error) {
      const failedServer = this.server;
      this.server = null;
      try {
        failedServer?.close();
      } catch {
        // The failed listener may already be closed.
      }
      throw error;
    }
    this.actualPort = this.server.address().port;
    return this;
  }

  async close() {
    // Stop accepting connections first so an Obsidian plugin reload can claim
    // the port again without waiting for the metadata flush.
    const server = this.server;
    this.server = null;
    const closed = server
      ? new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        })
      : Promise.resolve();
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    await this._persistQueue;
    if (this.historyFile) {
      try {
        await this._persist();
      } catch (error) {
        this.logger?.warn?.('[eventide-cache-gateway] failed to persist history:', error?.message ?? error);
      }
    }
    await closed;
  }

  async _loadHistory() {
    if (!this.historyFile) return;
    try {
      const parsed = JSON.parse(await readFile(this.historyFile, 'utf8'));
      if (Array.isArray(parsed?.records)) {
        this.records = parsed.records
          .filter((record) => record && typeof record === 'object' && record.id && record.prefix)
          .slice(-this.historyLimit);
        for (const record of this.records) {
          const key = record.prefix?.conversationKey;
          if (typeof key === 'string') this.lastByConversation.set(key, record);
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.('[eventide-cache-gateway] ignoring unreadable history:', error?.message ?? error);
      }
    }
  }

  _schedulePersist() {
    if (!this.historyFile) return;
    if (this._persistTimer) clearTimeout(this._persistTimer);
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._persistQueue = this._persistQueue
        .then(() => this._persist())
        .catch((error) => {
          this.logger?.warn?.('[eventide-cache-gateway] failed to persist history:', error?.message ?? error);
        });
    }, 200);
    this._persistTimer.unref?.();
  }

  async _persist() {
    if (!this.historyFile) return;
    await mkdir(path.dirname(this.historyFile), { recursive: true });
    const body = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), records: this.records });
    // A unique temp name keeps overlapping persists from an old and a newly
    // enabled plugin instance in the same process from sharing one file.
    const temporary = `${this.historyFile}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 });
    try {
      await rename(temporary, this.historyFile);
    } catch (error) {
      if (process.platform === 'win32' && (error?.code === 'EEXIST' || error?.code === 'EPERM')) {
        await rm(this.historyFile, { force: true });
        await rename(temporary, this.historyFile);
      } else {
        await rm(temporary, { force: true });
        throw error;
      }
    }
  }

  _remember(record) {
    this.records.push(record);
    if (this.records.length > this.historyLimit) {
      this.records.splice(0, this.records.length - this.historyLimit);
    }
    const key = record.prefix?.conversationKey;
    if (typeof key === 'string') this.lastByConversation.set(key, record);
    this._schedulePersist();
  }

  _isAllowedHost(hostHeader) {
    if (typeof hostHeader !== 'string') return false;
    const host = hostHeader.toLowerCase();
    const port = this.actualPort;
    return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
  }

  _isAuthorized(header) {
    if (typeof header !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return Boolean(match) && safeTokenEqual(match[1], this.token);
  }

  _setCors(req, res) {
    const origin = requestOrigin(req);
    if (origin && this.allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Expose-Headers', 'x-eventide-gateway-request-id');
    }
  }

  _sendPreflight(req, res) {
    const origin = requestOrigin(req);
    if (!origin || !this.allowedOrigins.has(origin)) {
      jsonResponse(res, 403, { error: { message: 'Origin is not allowed', code: 'ORIGIN_NOT_ALLOWED' } });
      return;
    }
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, content-type, x-eventide-session-id',
      'Access-Control-Max-Age': '600',
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    };
    if (String(req.headers['access-control-request-private-network'] ?? '').toLowerCase() === 'true') {
      headers['Access-Control-Allow-Private-Network'] = 'true';
    }
    res.writeHead(204, headers);
    res.end();
  }

  _copyUpstreamHeaders(upstreamResponse, res) {
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      const lower = name.toLowerCase();
      if (value === undefined) continue;
      if (HOP_BY_HOP.has(lower) || lower.startsWith('access-control-')) continue;
      try {
        res.setHeader(name, value);
      } catch {
        // Ignore an invalid hop header rather than failing the stream.
      }
    }
  }

  async _handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!isLoopbackAddress(req.socket.remoteAddress) || !this._isAllowedHost(req.headers.host)) {
      jsonResponse(res, 403, { error: { message: 'Forbidden', code: 'FORBIDDEN' } });
      return;
    }

    if (url.pathname === '/health' && req.method === 'GET') {
      jsonResponse(res, 200, {
        ok: true,
        name: 'eventide-cache-gateway',
        version: this.version,
        port: this.actualPort,
      });
      return;
    }

    if (url.pathname === '/' && req.method === 'GET') {
      const html = this.dashboardHtml.replaceAll('__GATEWAY_VERSION__', this.version);
      const body = Buffer.from(html);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (url.pathname === '/favicon.ico' && req.method === 'GET') {
      res.writeHead(204);
      res.end();
      return;
    }

    const isApi = url.pathname === '/v1' || url.pathname.startsWith('/v1/');
    const isAdmin = url.pathname.startsWith('/__eventide-gateway/');
    const origin = requestOrigin(req);

    if (isApi) {
      if (origin && !this.allowedOrigins.has(origin)) {
        jsonResponse(res, 403, { error: { message: 'Origin is not allowed', code: 'ORIGIN_NOT_ALLOWED' } });
        return;
      }
      if (req.method === 'OPTIONS') {
        this._sendPreflight(req, res);
        return;
      }
      this._setCors(req, res);
    }

    if (isAdmin && origin) {
      const ownOrigins = new Set([
        `http://127.0.0.1:${this.actualPort}`,
        `http://localhost:${this.actualPort}`,
      ]);
      if (!ownOrigins.has(origin)) {
        jsonResponse(res, 403, { error: { message: 'Origin is not allowed', code: 'ORIGIN_NOT_ALLOWED' } });
        return;
      }
    }

    if (!this._isAuthorized(req.headers.authorization)) {
      jsonResponse(
        res,
        401,
        { error: { message: 'Missing or invalid gateway token', code: 'UNAUTHORIZED' } },
        { 'WWW-Authenticate': 'Bearer' },
      );
      return;
    }

    if (isApi && url.pathname === '/v1/models' && req.method === 'GET') {
      await this._handleModels(req, res);
      return;
    }

    if (isApi && url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      await this._handleChat(req, res);
      return;
    }

    if (isAdmin && url.pathname === '/__eventide-gateway/v1/report' && req.method === 'GET') {
      const requested = Number.parseInt(url.searchParams.get('limit') ?? '50', 10);
      const limit = Number.isFinite(requested) ? Math.min(500, Math.max(1, requested)) : 50;
      jsonResponse(res, 200, await this._report(limit));
      return;
    }

    if (isAdmin && url.pathname === '/__eventide-gateway/v1/config/api-key' && req.method === 'POST') {
      await this._handleConfigureKey(req, res);
      return;
    }

    if (isAdmin && url.pathname === '/__eventide-gateway/v1/config/api-key' && req.method === 'DELETE') {
      await this._handleClearKey(res);
      return;
    }

    if (isAdmin && url.pathname === '/__eventide-gateway/v1/reset' && req.method === 'POST') {
      this.records = [];
      this.lastByConversation.clear();
      this._schedulePersist();
      jsonResponse(res, 200, { ok: true });
      return;
    }

    jsonResponse(res, 404, { error: { message: 'Not found', code: 'NOT_FOUND' } });
  }

  async _upstreamHeaders(rawBody) {
    const headers = {
      'User-Agent': `dsh-eventide-cache-gateway/${this.version}`,
    };
    if (rawBody !== undefined) headers['Content-Type'] = 'application/json';
    if (this.upstreamAuth === 'bearer') {
      const apiKey = await this.getUpstreamApiKey();
      if (!validHeaderValue(apiKey)) {
        const error = new Error('DeepSeek API key is not configured for the gateway');
        error.code = 'UPSTREAM_KEY_MISSING';
        throw error;
      }
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  _openUpstream(target, method, headers, body) {
    return new Promise((resolve, reject) => {
      const transport = target.protocol === 'https:' ? https : http;
      let settled = false;
      const request = transport.request(
        target,
        {
          method,
          headers,
        },
        (response) => {
          settled = true;
          resolve({ request, response });
        },
      );
      request.on('error', (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      request.setTimeout(this.requestTimeoutMs, () => {
        const error = new Error('Upstream request timed out');
        error.code = 'UPSTREAM_TIMEOUT';
        request.destroy(error);
      });
      if (body) request.end(body);
      else request.end();
    });
  }

  async _handleModels(req, res) {
    let headers;
    try {
      headers = await this._upstreamHeaders(undefined);
    } catch (error) {
      if (error?.code === 'UPSTREAM_KEY_MISSING') {
        jsonResponse(res, 503, { error: { message: error.message, code: error.code } });
        return;
      }
      jsonResponse(res, 500, { error: { message: 'Could not resolve upstream credentials', code: 'KEY_RESOLUTION_FAILED' } });
      return;
    }

    let upstream;
    try {
      upstream = await this._openUpstream(new URL(joinUrl(this.upstreamBaseUrl, '/models')), 'GET', headers);
    } catch (error) {
      this.logger?.warn?.('[eventide-cache-gateway] model list upstream error:', error?.code ?? error?.message ?? error);
      jsonResponse(res, 502, { error: { message: 'Could not reach the upstream API', code: 'UPSTREAM_UNREACHABLE' } });
      return;
    }

    const { response: upstreamResponse } = upstream;
    res.statusCode = upstreamResponse.statusCode ?? 502;
    this._copyUpstreamHeaders(upstreamResponse, res);
    upstreamResponse.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded) upstreamResponse.destroy();
    });
    upstreamResponse.pipe(res);
  }

  async _handleChat(req, res) {
    let raw;
    try {
      raw = await readBody(req, this.maxBodyBytes);
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') {
        jsonResponse(res, 413, { error: { message: error.message, code: error.code } });
      } else if (!res.writableEnded) {
        jsonResponse(res, 400, { error: { message: 'Could not read request body', code: 'BAD_REQUEST_BODY' } });
      }
      return;
    }

    let parsedBody = null;
    try {
      parsedBody = JSON.parse(raw.toString('utf8'));
    } catch {
      parsedBody = null;
    }

    let effectiveRaw = raw;
    let effectiveBody = parsedBody;
    let replacedBudgetMessages = 0;
    if (parsedBody && typeof parsedBody === 'object' && this.cacheSafeBudget) {
      const transformed = replaceDynamicContextBudgets(parsedBody);
      if (transformed.replaced > 0) {
        effectiveBody = transformed.body;
        effectiveRaw = Buffer.from(JSON.stringify(effectiveBody));
        replacedBudgetMessages = transformed.replaced;
      }
    }
    const profile = effectiveBody && typeof effectiveBody === 'object'
      ? profileRequest(effectiveBody, typeof req.headers['x-eventide-session-id'] === 'string' ? req.headers['x-eventide-session-id'] : undefined)
      : minimalProfile(null);
    const previous = this.lastByConversation.get(profile.conversationKey) ?? null;
    const comparison = compareWithPrevious(profile, previous);
    const started = Date.now();
    const record = {
      id: randomUUID(),
      startedAt: new Date(started).toISOString(),
      completedAt: null,
      durationMs: null,
      ttfbMs: null,
      model: profile.model,
      stream: profile.stream,
      status: null,
      ok: false,
      aborted: false,
      error: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cacheHitTokens: null,
      cacheMissTokens: null,
      reasoningTokens: null,
      finishReason: null,
      truncated: false,
      hasCacheUsage: false,
      hitRate: null,
      cacheSafeBudget: this.cacheSafeBudget,
      replacedBudgetMessages,
      comparison,
      prefix: profile,
    };

    res.setHeader('X-Eventide-Gateway-Request-Id', record.id);

    let headers;
    try {
      headers = await this._upstreamHeaders(effectiveRaw);
    } catch (error) {
      if (error?.code === 'UPSTREAM_KEY_MISSING') {
        jsonResponse(res, 503, { error: { message: error.message, code: error.code } });
        return;
      }
      jsonResponse(res, 500, { error: { message: 'Could not resolve upstream credentials', code: 'KEY_RESOLUTION_FAILED' } });
      return;
    }

    let upstream;
    try {
      upstream = await this._openUpstream(
        new URL(joinUrl(this.upstreamBaseUrl, '/chat/completions')),
        'POST',
        headers,
        effectiveRaw,
      );
    } catch (error) {
      record.error = error?.code === 'UPSTREAM_TIMEOUT' ? 'upstream-timeout' : 'upstream-unreachable';
      record.status = 502;
      record.completedAt = new Date().toISOString();
      record.durationMs = Date.now() - started;
      this._remember(record);
      this.logger?.warn?.('[eventide-cache-gateway] chat upstream error:', record.error);
      jsonResponse(res, 502, { error: { message: 'Could not reach the upstream API', code: 'UPSTREAM_UNREACHABLE' } });
      return;
    }

    const { request: upstreamRequest, response: upstreamResponse } = upstream;
    record.status = upstreamResponse.statusCode ?? 502;
    record.ttfbMs = Date.now() - started;

    let usage = null;
    let finishReason = null;
    let upstreamError = null;
    let captured = [];
    let capturedBytes = 0;
    const isSse =
      String(upstreamResponse.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream') ||
      (profile.stream && record.status >= 200 && record.status < 300 &&
        !String(upstreamResponse.headers['content-type'] ?? '').toLowerCase().includes('application/json'));
    const parser = isSse ? new SseUsageAccumulator() : null;

    res.statusCode = record.status;
    this._copyUpstreamHeaders(upstreamResponse, res);

    try {
      await new Promise((resolve) => {
        let settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          if (error) upstreamError = error;
          resolve();
        };
        const onData = (chunk) => {
          if (isSse) {
            try {
              parser.push(chunk);
            } catch {
              // Forwarding must never depend on diagnostics parsing succeeding.
            }
          } else if (capturedBytes < MAX_RESPONSE_CAPTURE_BYTES) {
            const remaining = MAX_RESPONSE_CAPTURE_BYTES - capturedBytes;
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            captured.push(slice);
            capturedBytes += slice.length;
          }
        };
        const onEnd = () => {
          if (isSse) {
            parser.end();
            usage = parser.usage;
            finishReason = parser.finishReason;
          } else if (capturedBytes > 0) {
            const result = completionResultFromBodyText(Buffer.concat(captured).toString('utf8'));
            usage = result.usage;
            finishReason = result.finishReason;
          }
          finish();
        };
        upstreamResponse.on('data', onData);
        upstreamResponse.on('end', onEnd);
        upstreamResponse.on('error', (error) => finish(error));
        res.on('close', () => {
          if (!res.writableEnded) {
            record.aborted = true;
            upstreamRequest.destroy();
            upstreamResponse.destroy(new Error('Client closed response'));
            finish();
          }
        });
        upstreamResponse.pipe(res);
      });
    } catch (error) {
      upstreamError = error;
    }

    if (usage) {
      record.promptTokens = usage.promptTokens;
      record.completionTokens = usage.completionTokens;
      record.totalTokens = usage.totalTokens;
      record.cacheHitTokens = usage.cacheHitTokens;
      record.cacheMissTokens = usage.cacheMissTokens;
      record.reasoningTokens = usage.reasoningTokens;
      record.hasCacheUsage = usage.hasCacheUsage;
      record.hitRate = usage.hasCacheUsage ? hitRate(usage.cacheHitTokens, usage.cacheMissTokens) : null;
    }
    record.finishReason = finishReason;
    record.truncated = finishReason === 'length';
    if (upstreamError && !record.aborted) {
      record.error = 'upstream-stream-error';
      if (!res.writableEnded) res.destroy();
    } else if (record.status >= 400 && !record.aborted) {
      record.error = `upstream-http-${record.status}`;
    }
    record.ok = record.status >= 200 && record.status < 300 && !record.error && !record.aborted;
    record.completedAt = new Date().toISOString();
    record.durationMs = Date.now() - started;
    if (!record.hasCacheUsage) record.hitRate = null;
    this._remember(record);
  }

  async _describeKey() {
    try {
      if (this.describeUpstreamKey) {
        const info = await this.describeUpstreamKey();
        return {
          configured: Boolean(info?.configured),
          source: info?.source ?? null,
          writable: info?.writable ?? Boolean(this.configureUpstreamApiKey),
        };
      }
      const key = await this.getUpstreamApiKey();
      return { configured: Boolean(key), source: key ? 'resolved' : null, writable: Boolean(this.configureUpstreamApiKey) };
    } catch (error) {
      this.logger?.warn?.('[eventide-cache-gateway] could not describe upstream key:', error?.message ?? error);
      return { configured: null, source: null, writable: false, error: 'inspection-failed' };
    }
  }

  async _report(limit) {
    const aggregate = summarizeRecords(this.records);
    return {
      generatedAt: new Date().toISOString(),
      gateway: {
        name: 'eventide-cache-gateway',
        version: this.version,
        endpoint: this.apiBaseUrl,
        dashboardUrl: `${this.baseUrl}/`,
        upstreamBaseUrl: this.upstreamBaseUrl,
        upstreamApiKeyEnv: this.upstreamApiKeyEnv,
        upstreamKey: await this._describeKey(),
        allowedOrigins: [...this.allowedOrigins],
        historyLimit: this.historyLimit,
        cacheSafeBudget: this.cacheSafeBudget,
        storedRequests: this.records.length,
      },
      ...aggregate,
      recent: this.records.slice(-limit).reverse().map(publicRecord),
    };
  }

  /** Public report API used by the Obsidian dashboard and the HTTP report route. */
  async report(limit = 50) {
    return this._report(limit);
  }

  /** Clear the in-memory ring and its persisted copy without touching settings. */
  async resetHistory() {
    this.records = [];
    this.lastByConversation.clear();
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    this._persistQueue = this._persistQueue.then(() => this._persist());
    await this._persistQueue;
  }

  /** Change the ring capacity immediately, trimming the oldest metadata when needed. */
  async setHistoryLimit(limit) {
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > 5000) {
      throw new Error('historyLimit must be an integer between 1 and 5000');
    }
    this.historyLimit = value;
    if (this.records.length > value) {
      this.records = this.records.slice(-value);
      this.lastByConversation.clear();
      for (const record of this.records) {
        const key = record.prefix?.conversationKey;
        if (typeof key === 'string') this.lastByConversation.set(key, record);
      }
    }
    this._schedulePersist();
    return value;
  }

  async _handleConfigureKey(req, res) {
    if (!this.configureUpstreamApiKey) {
      jsonResponse(res, 501, { error: { message: 'This composition cannot store credentials', code: 'NOT_WRITABLE' } });
      return;
    }
    let body;
    try {
      const raw = await readBody(req, MAX_JSON_BODY_BYTES);
      body = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') jsonResponse(res, 413, { error: { message: error.message, code: error.code } });
      else jsonResponse(res, 400, { error: { message: 'Expected a JSON body with an apiKey field', code: 'BAD_REQUEST_BODY' } });
      return;
    }
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    if (apiKey.length < 8 || apiKey.length > 512 || !/^[\x21-\x7E]+$/.test(apiKey)) {
      jsonResponse(res, 400, { error: { message: 'apiKey must be a non-empty printable token of 8-512 characters', code: 'INVALID_API_KEY' } });
      return;
    }
    try {
      await this.configureUpstreamApiKey(apiKey);
    } catch (error) {
      this.logger?.warn?.('[eventide-cache-gateway] key store write failed:', error?.message ?? error);
      jsonResponse(res, 500, { error: { message: 'Could not store the API key in the DSH credential store', code: 'KEY_STORE_FAILED' } });
      return;
    }
    jsonResponse(res, 200, { ok: true, upstreamKey: await this._describeKey() });
  }

  async _handleClearKey(res) {
    if (!this.clearUpstreamApiKey) {
      jsonResponse(res, 501, { error: { message: 'This composition cannot clear credentials', code: 'NOT_WRITABLE' } });
      return;
    }
    try {
      await this.clearUpstreamApiKey();
    } catch (error) {
      this.logger?.warn?.('[eventide-cache-gateway] key store clear failed:', error?.message ?? error);
      jsonResponse(res, 500, { error: { message: 'Could not clear the stored API key', code: 'KEY_STORE_FAILED' } });
      return;
    }
    jsonResponse(res, 200, { ok: true, upstreamKey: await this._describeKey() });
  }
}
