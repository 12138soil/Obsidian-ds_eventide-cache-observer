import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalJson,
  completionResultFromBodyText,
  compareWithPrevious,
  hitRate,
  labelMessage,
  normalizeUsage,
  profileRequest,
  replaceDynamicContextBudgets,
  STATIC_CONTEXT_BUDGET_MESSAGE,
  SseUsageAccumulator,
  summarizeRecords,
} from '../src/core/analyze.js';

test('canonical JSON sorts object keys but preserves array order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, 1] } }), '{"a":{"c":[3,1],"d":2},"b":1}');
  assert.notEqual(canonicalJson({ tools: ['a', 'b'] }), canonicalJson({ tools: ['b', 'a'] }));
});

test('labels identify the Eventide prompt sections that sit before history', () => {
  assert.equal(labelMessage({ role: 'system', content: 'Context budget: 10 used' }), 'context-budget');
  assert.equal(labelMessage({ role: 'system', content: 'Vault context for reference:\nstuff' }), 'vault-context');
  assert.equal(labelMessage({ role: 'system', content: 'You have internal vault tools to ground' }), 'internal-tools-guidance');
  assert.equal(labelMessage({ role: 'assistant', content: 'hi' }), 'assistant');
  assert.equal(labelMessage({ role: 'assistant', content: '', tool_calls: [{}] }), 'assistant-tool-call');
  assert.equal(labelMessage({ role: 'tool', content: 'result' }), 'tool-result');
});

test('conversation key stays stable when a middle budget message changes', () => {
  const base = {
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: 'You are an editor.' },
      { role: 'system', content: 'Context budget: 10 used' },
      { role: 'user', content: 'First question' },
    ],
  };
  const changed = structuredClone(base);
  changed.messages[1].content = 'Context budget: 99 used';
  assert.equal(profileRequest(base).conversationKey, profileRequest(changed).conversationKey);
  assert.equal(profileRequest(base, 'explicit-session').conversationKey, profileRequest(changed, 'explicit-session').conversationKey);
  assert.notEqual(profileRequest(base).conversationKey, profileRequest({ ...base, messages: [{ role: 'system', content: 'Other' }, { role: 'user', content: 'First question' }] }).conversationKey);
});

test('comparison reports append, rewrite, tool change and model change', () => {
  const first = profileRequest({
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: 'system' },
      { role: 'system', content: 'Context budget: 1 used' },
      { role: 'user', content: 'q1' },
    ],
  });
  assert.equal(compareWithPrevious(first, null).kind, 'baseline');

  const appended = profileRequest({
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: 'system' },
      { role: 'system', content: 'Context budget: 1 used' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ],
  });
  const previous = { id: 'prev-1', model: first.model, prefix: first };
  const append = compareWithPrevious(appended, previous);
  assert.equal(append.kind, 'append');
  assert.equal(append.commonMessageCount, 3);
  assert.equal(append.firstDiff.section, 'tail');

  const rewritten = profileRequest({
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: 'system' },
      { role: 'system', content: 'Context budget: 2 used' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ],
  });
  const rewrite = compareWithPrevious(rewritten, { id: 'prev-2', model: appended.model, prefix: appended });
  assert.equal(rewrite.kind, 'history-rewritten');
  assert.equal(rewrite.firstDiff.section, 'messages');
  assert.equal(rewrite.firstDiff.index, 1);
  assert.equal(rewrite.firstDiff.current.label, 'context-budget');
  assert.equal(rewrite.firstDiff.current.chars, 'Context budget: 2 used'.length);

  const changedTools = { ...appended, toolsHash: 'different-tools-hash' };
  const tools = compareWithPrevious(changedTools, { id: 'prev-3', model: appended.model, prefix: appended });
  assert.equal(tools.kind, 'tools-changed');
  assert.equal(tools.firstDiff.section, 'tools');

  const changedModel = { ...appended, model: 'deepseek-reasoner' };
  const model = compareWithPrevious(changedModel, { id: 'prev-4', model: appended.model, prefix: appended });
  assert.equal(model.kind, 'model-changed');
  assert.equal(model.firstDiff.section, 'model');
});

test('usage normalization reads DeepSeek cache fields and fallback cached_tokens', () => {
  assert.deepEqual(
    normalizeUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 }),
    { promptTokens: 100, completionTokens: 5, totalTokens: 105, cacheHitTokens: 80, cacheMissTokens: 20, reasoningTokens: null, hasCacheUsage: true },
  );
  assert.equal(
    normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 15 } }).reasoningTokens,
    15,
  );
  assert.equal(normalizeUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4 } }).cacheMissTokens, 6);
  assert.equal(normalizeUsage({ prompt_tokens: 10 }).hasCacheUsage, false);
  assert.equal(hitRate(80, 20), 0.8);
  assert.equal(hitRate(0, 0), null);
});

test('SSE usage accumulator handles fragmented chunks and multiple events', () => {
  const parser = new SseUsageAccumulator();
  const text =
    'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":2,"total_tokens":52,"prompt_cache_hit_tokens":30,"prompt_cache_miss_tokens":20,"completion_tokens_details":{"reasoning_tokens":1}}}\n\n' +
    'data: [DONE]\n\n';
  const buffer = Buffer.from(text);
  parser.push(buffer.subarray(0, 37));
  parser.push(buffer.subarray(37, 99));
  parser.push(buffer.subarray(99));
  parser.end();
  assert.equal(parser.usage.cacheHitTokens, 30);
  assert.equal(parser.usage.cacheMissTokens, 20);
  assert.equal(parser.usage.reasoningTokens, 1);
  assert.equal(parser.finishReason, 'stop');
});

test('cache-safe budget replacement stabilizes the prefix without mutating the original body', () => {
  const body = {
    model: 'deepseek-flash',
    messages: [
      { role: 'system', content: 'You are an editor.' },
      { role: 'system', content: 'Context budget: 1000 used, 100 available. Batch up to 3 files.' },
      { role: 'user', content: 'First question' },
    ],
  };
  const original = structuredClone(body);
  const first = replaceDynamicContextBudgets(body);
  assert.equal(first.replaced, 1);
  assert.equal(first.body.messages[1].content, STATIC_CONTEXT_BUDGET_MESSAGE);
  assert.deepEqual(body, original, 'the parsed original request must not be mutated');

  const later = structuredClone(body);
  later.messages[1].content = 'Context budget: 9999 used, 0 available. Batch up to 1 file.';
  later.messages.push({ role: 'assistant', content: 'First answer' }, { role: 'user', content: 'Second question' });
  const second = replaceDynamicContextBudgets(later);
  const firstProfile = profileRequest(first.body);
  const secondProfile = profileRequest(second.body);
  assert.equal(compareWithPrevious(secondProfile, { id: 'p1', model: firstProfile.model, prefix: firstProfile }).kind, 'append');
  assert.equal(labelMessage(first.body.messages[1]), 'context-budget');
});

test('non-stream result parser returns finish_reason and reasoning tokens', () => {
  const parsed = completionResultFromBodyText(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 2048,
      total_tokens: 2148,
      prompt_cache_hit_tokens: 80,
      prompt_cache_miss_tokens: 20,
      completion_tokens_details: { reasoning_tokens: 1900 },
    },
  }));
  assert.equal(parsed.finishReason, 'length');
  assert.equal(parsed.usage.reasoningTokens, 1900);
  assert.equal(parsed.usage.completionTokens, 2048);
});

test('summaries keep steady and churn groups separate', () => {
  const base = { ok: true, aborted: false, error: null, promptTokens: 100, completionTokens: 5, cacheHitTokens: 80, cacheMissTokens: 20, hasCacheUsage: true };
  const records = [
    { ...base, id: 'a', comparison: { kind: 'baseline' } },
    { ...base, id: 'b', comparison: { kind: 'append' } },
    { ...base, id: 'c', comparison: { kind: 'history-rewritten', firstDiff: { section: 'messages', current: { label: 'context-budget' } } } },
    { ...base, id: 'd', comparison: { kind: 'append' }, cacheHitTokens: 0, cacheMissTokens: 100 },
    { ...base, id: 'e', comparison: { kind: 'append' }, finishReason: 'length' },
  ];
  const result = summarizeRecords(records);
  assert.equal(result.groups.steadyPrefix.requests, 3);
  assert.equal(result.groups.coldStart.requests, 1);
  assert.equal(result.groups.prefixChurn.requests, 1);
  assert.equal(result.groups.steadyPrefix.cacheHitTokens, 160);
  assert.equal(result.groups.steadyPrefix.cacheMissTokens, 140);
  assert.equal(result.divergenceLabels['context-budget'], 1);
  assert.equal(result.summary.requests, 5);
  assert.equal(result.summary.truncatedRequests, 1);
});
