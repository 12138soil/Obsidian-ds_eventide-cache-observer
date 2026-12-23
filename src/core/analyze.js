import { createHash } from 'node:crypto';

/**
 * Canonical JSON used only for local comparison. It deliberately keeps array
 * order (tool order and message order are meaningful) but sorts object keys.
 */
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function shortHash(value) {
  return sha256(value).slice(0, 16);
}

/** Plain text of an OpenAI message content field, without storing it. */
export function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (typeof part === 'string') out += part;
    else if (part && typeof part === 'object' && typeof part.text === 'string') out += part.text;
  }
  return out;
}

function contentChars(message) {
  if (typeof message?.content === 'string') return message.content.length;
  const text = extractMessageText(message?.content);
  if (text.length > 0) return text.length;
  if (message?.content === undefined || message?.content === null) return 0;
  return canonicalJson(message.content).length;
}

/**
 * Labels are diagnostic hints derived from the beginning of a message. They
 * never contain manuscript text and are the only prompt-derived information
 * retained in the metrics store.
 */
export function labelMessage(message) {
  const role = typeof message?.role === 'string' ? message.role : 'unknown';
  if (role === 'system') {
    const text = extractMessageText(message.content).trimStart();
    if (/^Context budget:/i.test(text)) return 'context-budget';
    if (/^Vault context for reference:/i.test(text)) return 'vault-context';
    if (/^Plot map \(reference\):/i.test(text)) return 'plot-map';
    if (/^Active inline directives at the cursor:/i.test(text)) return 'inline-directive';
    if (/^The writer currently has "/.test(text)) return 'active-file';
    if (/^Current manuscript \(full document\)/i.test(text)) return 'manuscript-full';
    if (/^World rules \(follow these/i.test(text)) return 'world-rules';
    if (/^## Memories \(/.test(text)) return 'memory-index';
    if (/^You have network tools available/i.test(text)) return 'network-tools-guidance';
    if (/^You have internal vault tools/i.test(text)) return 'internal-tools-guidance';
    if (/^Fandom is available/i.test(text)) return 'fandom-cache-guidance';
    return 'system';
  }
  if (role === 'user') return 'user';
  if (role === 'assistant') {
    return Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
      ? 'assistant-tool-call'
      : 'assistant';
  }
  if (role === 'tool') return 'tool-result';
  if (role === 'function') return 'function-result';
  return role || 'unknown';
}

function messageMeta(message) {
  return {
    role: typeof message?.role === 'string' ? message.role : 'unknown',
    label: labelMessage(message),
    chars: contentChars(message),
    hash: shortHash(canonicalJson(message)),
  };
}

function firstMessage(messages, role) {
  return messages.find((message) => message?.role === role);
}

/**
 * Build the small comparison profile for one request. Full messages are used
 * transiently for hashing and then discarded; only hashes, labels and lengths
 * are retained.
 */
export function profileRequest(body, headerSessionId) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const metas = messages.map(messageMeta);

  let conversationKey;
  const header = typeof headerSessionId === 'string' ? headerSessionId.trim() : '';
  if (header.length > 0) {
    conversationKey = `header:${shortHash(header)}`;
  } else {
    const firstSystem = firstMessage(messages, 'system');
    const firstUser = firstMessage(messages, 'user');
    const systemHash = firstSystem ? shortHash(canonicalJson(firstSystem)) : 'none';
    const userHash = firstUser
      ? shortHash(canonicalJson(firstUser))
      : messages[0]
        ? shortHash(canonicalJson(messages[0]))
        : 'none';
    conversationKey = `auto:${shortHash(`v1|${systemHash}|${userHash}`)}`;
  }

  return {
    conversationKey,
    model: typeof body?.model === 'string' ? body.model : null,
    stream: body?.stream === true,
    toolsHash: shortHash(canonicalJson(tools)),
    toolsCount: tools.length,
    messageCount: metas.length,
    messages: metas,
  };
}

function metaView(meta) {
  if (!meta) return null;
  return { role: meta.role, label: meta.label, chars: meta.chars };
}

/**
 * Compare the current request with the previous request in the same detected
 * conversation. The first change is classified from the cache's point of view:
 * anything before the tail invalidates the following prompt prefix.
 */
export function compareWithPrevious(profile, previous) {
  const prev = previous?.prefix;
  if (!prev) {
    return {
      kind: 'baseline',
      previousId: null,
      commonMessageCount: 0,
      previousMessageCount: 0,
      currentMessageCount: profile.messageCount,
      sameModel: null,
      sameTools: null,
      firstDiff: null,
    };
  }

  const prevMessages = Array.isArray(prev.messages) ? prev.messages : [];
  const curMessages = profile.messages;
  let common = 0;
  while (
    common < prevMessages.length &&
    common < curMessages.length &&
    prevMessages[common].hash === curMessages[common].hash
  ) {
    common += 1;
  }

  const sameModel = previous.model === profile.model;
  const sameTools = prev.toolsHash === profile.toolsHash;
  const prevCount = prevMessages.length;
  const curCount = curMessages.length;
  let kind;
  let expectedCold = false;
  let firstDiff = null;

  if (!sameModel) {
    kind = 'model-changed';
    expectedCold = true;
    firstDiff = { section: 'model', label: 'model' };
  } else if (!sameTools) {
    kind = 'tools-changed';
    expectedCold = true;
    firstDiff = { section: 'tools', label: 'tools-schema' };
  } else if (common === prevCount && common === curCount) {
    kind = 'same';
  } else if (common === prevCount && curCount > prevCount) {
    kind = 'append';
    firstDiff = {
      section: 'tail',
      index: prevCount,
      label: curMessages[prevCount]?.label ?? 'new-message',
    };
  } else if (common === curCount && curCount < prevCount) {
    kind = 'shortened';
    expectedCold = true;
    firstDiff = {
      section: 'history-end',
      index: curCount,
      label: prevMessages[curCount]?.label ?? 'history-removed',
    };
  } else {
    kind = 'history-rewritten';
    expectedCold = true;
    firstDiff = {
      section: 'messages',
      index: common,
      current: metaView(curMessages[common]),
      previous: metaView(prevMessages[common]),
      label:
        curMessages[common]?.label && prevMessages[common]?.label
          ? `${prevMessages[common].label} -> ${curMessages[common].label}`
          : curMessages[common]?.label ?? prevMessages[common]?.label ?? 'message',
    };
  }

  return {
    kind,
    previousId: previous.id ?? null,
    commonMessageCount: common,
    previousMessageCount: prevCount,
    currentMessageCount: curCount,
    sameModel,
    sameTools,
    expectedCold,
    firstDiff,
  };
}

export function hitRate(hit, miss) {
  if (!Number.isFinite(hit) || !Number.isFinite(miss) || hit < 0 || miss < 0) return null;
  const total = hit + miss;
  return total > 0 ? hit / total : null;
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Normalize usage from DeepSeek (and OpenAI-compatible fallbacks).
 * DeepSeek reports prompt_cache_hit_tokens / prompt_cache_miss_tokens;
 * prompt_tokens_details.cached_tokens is a secondary fallback.
 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = nonNegativeNumber(usage.prompt_tokens);
  const completionTokens = nonNegativeNumber(usage.completion_tokens);
  const totalTokens = nonNegativeNumber(usage.total_tokens);
  const reasoningTokens = nonNegativeNumber(usage.completion_tokens_details?.reasoning_tokens);
  let cacheHitTokens = nonNegativeNumber(usage.prompt_cache_hit_tokens);
  let cacheMissTokens = nonNegativeNumber(usage.prompt_cache_miss_tokens);
  const cachedDetails = nonNegativeNumber(usage.prompt_tokens_details?.cached_tokens);
  if (cacheHitTokens === undefined && cachedDetails !== undefined) cacheHitTokens = cachedDetails;
  if (cacheMissTokens === undefined && cacheHitTokens !== undefined && promptTokens !== undefined) {
    cacheMissTokens = Math.max(0, promptTokens - cacheHitTokens);
  }
  const hasCacheUsage = cacheHitTokens !== undefined && cacheMissTokens !== undefined;
  return {
    promptTokens: promptTokens ?? null,
    completionTokens: completionTokens ?? null,
    totalTokens: totalTokens ?? null,
    cacheHitTokens: cacheHitTokens ?? null,
    cacheMissTokens: cacheMissTokens ?? null,
    reasoningTokens: reasoningTokens ?? null,
    hasCacheUsage,
  };
}

export function usageFromBodyText(text) {
  try {
    const parsed = JSON.parse(text);
    return normalizeUsage(parsed?.usage);
  } catch {
    return null;
  }
}

/** Parse a non-streaming completion body for usage and the terminal finish reason. */
export function completionResultFromBodyText(text) {
  try {
    const parsed = JSON.parse(text);
    const finishReason = parsed?.choices?.[0]?.finish_reason;
    return {
      usage: normalizeUsage(parsed?.usage),
      finishReason: typeof finishReason === 'string' ? finishReason : null,
    };
  } catch {
    return { usage: null, finishReason: null };
  }
}

/**
 * Eventide's numeric Context budget message is regenerated before the
 * conversation on every round. When cache-safe mode is enabled, replace only
 * that message with a constant instruction so later turns can reuse the
 * already-cached conversation prefix. The local Eventide transcript is not
 * modified; this transformation only applies to the upstream request body.
 */
export const STATIC_CONTEXT_BUDGET_MESSAGE =
  'Context budget: Keep the conversation comfortably within the available context window. ' +
  'When it is safe to do so, batch independent file reads or edits in one response instead of handling one file per round.';

export function replaceDynamicContextBudgets(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return { body, replaced: 0 };
  }
  let replaced = 0;
  const messages = body.messages.map((message) => {
    if (
      message?.role === 'system' &&
      typeof message.content === 'string' &&
      /^\s*Context budget:/i.test(message.content)
    ) {
      replaced += 1;
      return { ...message, content: STATIC_CONTEXT_BUDGET_MESSAGE };
    }
    return message;
  });
  if (replaced === 0) return { body, replaced: 0 };
  return { body: { ...body, messages }, replaced };
}

export class SseUsageAccumulator {
  constructor() {
    this._decoder = new TextDecoder();
    this._buffer = '';
    this._eventData = [];
    this.usage = null;
    this.finishReason = null;
  }

  push(chunk) {
    this._buffer += this._decoder.decode(chunk, { stream: true });
    this._drainLines();
  }

  end() {
    this._buffer += this._decoder.decode();
    this._drainLines();
    if (this._buffer.length > 0) {
      this._line(this._buffer);
      this._buffer = '';
    }
    this._flushEvent();
  }

  _drainLines() {
    for (;;) {
      const newline = this._buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this._buffer.slice(0, newline).replace(/\r$/, '');
      this._buffer = this._buffer.slice(newline + 1);
      this._line(line);
    }
  }

  _line(line) {
    if (line === '') {
      this._flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      this._eventData.push(value);
    }
  }

  _flushEvent() {
    if (this._eventData.length === 0) return;
    const text = this._eventData.join('\n');
    this._eventData = [];
    if (text.trim() === '[DONE]') return;
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed?.choices)) {
        for (const choice of parsed.choices) {
          if (typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0) {
            this.finishReason = choice.finish_reason;
          }
        }
      }
      if (parsed?.usage) {
        const normalized = normalizeUsage(parsed.usage);
        if (normalized && normalized.hasCacheUsage) this.usage = normalized;
        else if (normalized && !this.usage) this.usage = normalized;
      }
    } catch {
      // A non-JSON SSE event is not relevant to usage collection. The bytes are
      // still forwarded untouched to Eventide.
    }
  }
}

const GROUPS = {
  baseline: 'coldStart',
  'model-changed': 'configChange',
  'tools-changed': 'configChange',
  append: 'steadyPrefix',
  same: 'steadyPrefix',
  'history-rewritten': 'prefixChurn',
  shortened: 'prefixChurn',
};

export function groupOf(kind) {
  return GROUPS[kind] ?? 'other';
}

function emptyAggregate() {
  return {
    requests: 0,
    requestsWithCacheUsage: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
}

function addUsage(aggregate, record) {
  if (!record.hasCacheUsage) return;
  aggregate.requestsWithCacheUsage += 1;
  aggregate.cacheHitTokens += record.cacheHitTokens;
  aggregate.cacheMissTokens += record.cacheMissTokens;
  if (record.promptTokens !== null) aggregate.promptTokens += record.promptTokens;
  if (record.completionTokens !== null) aggregate.completionTokens += record.completionTokens;
}

function finishAggregate(aggregate) {
  return {
    ...aggregate,
    hitRate: hitRate(aggregate.cacheHitTokens, aggregate.cacheMissTokens),
  };
}

export function summarizeRecords(records) {
  const overall = emptyAggregate();
  const groups = {
    steadyPrefix: emptyAggregate(),
    coldStart: emptyAggregate(),
    prefixChurn: emptyAggregate(),
    configChange: emptyAggregate(),
    other: emptyAggregate(),
  };
  const divergenceLabels = {};
  let okRequests = 0;
  let failedRequests = 0;
  let abortedRequests = 0;
  let truncatedRequests = 0;

  for (const record of records) {
    overall.requests += 1;
    if (record.ok) okRequests += 1;
    if (record.aborted) abortedRequests += 1;
    if (record.error && !record.aborted) failedRequests += 1;
    if (record.finishReason === 'length') truncatedRequests += 1;
    addUsage(overall, record);

    const group = groupOf(record.comparison?.kind);
    groups[group].requests += 1;
    addUsage(groups[group], record);

    const kind = record.comparison?.kind;
    if (kind === 'history-rewritten' && record.comparison?.firstDiff?.section === 'messages') {
      const label = record.comparison.firstDiff.current?.label ?? record.comparison.firstDiff.label ?? 'unknown';
      divergenceLabels[label] = (divergenceLabels[label] ?? 0) + 1;
    }
  }

  return {
    summary: {
      ...finishAggregate(overall),
      okRequests,
      failedRequests,
      abortedRequests,
      truncatedRequests,
    },
    groups: Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, finishAggregate(value)])),
    divergenceLabels,
  };
}

/** Remove hash-bearing prefix internals from the public API / dashboard view. */
export function publicRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const { prefix, ...rest } = record;
  return rest;
}
