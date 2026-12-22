/**
 * AI 客户端离线自测：用 mock fetch 覆盖流式 / 非流式 / 各类错误映射。
 * 不联网、不需要真实 API Key。
 */
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const { AiClient, describeAiError } = await import(pathToFileURL('D:/QQ Bot/src/ai.mjs').href);

const baseAiConfig = {
  enabled: true,
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'sk-test',
  model: 'test-model',
  systemPrompt: 'sys',
  temperature: 0.5,
  maxTokens: 100,
  timeoutMs: 5000,
};

const realFetch = globalThis.fetch;
let lastRequest = null;

function mockFetch(handler) {
  globalThis.fetch = async (url, init) => {
    lastRequest = { url, init, body: JSON.parse(init.body) };
    return handler(url, init);
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** 把字符串按给定切点切成多块，模拟被截断的 SSE 分块 */
function streamResponse(status, pieces) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    body: stream,
    text: async () => '',
    json: async () => ({}),
  };
}

function sseChunk(text) {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

const client = (overrides = {}) => new AiClient(() => ({ ...baseAiConfig, ...overrides }));

// 1. 非流式
await test('非流式：解析 choices[0].message.content 并 trim', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: '  你好世界  ' } }] }));
  const out = await client().chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out.content, '你好世界');
  assert.equal(lastRequest.url, 'https://example.invalid/v1/chat/completions');
  assert.equal(lastRequest.init.headers.authorization, 'Bearer sk-test');
  assert.equal(lastRequest.body.stream, false);
  // system prompt 必须自动前置
  assert.equal(lastRequest.body.messages[0].role, 'system');
  assert.equal(lastRequest.body.messages[0].content, 'sys');
  assert.equal(lastRequest.body.messages.length, 2);
});

// 2. 流式：分块边界故意切在事件中间
await test('流式：跨分块拼接 SSE 并回调 onDelta', async () => {
  const full = sseChunk('你') + sseChunk('好') + sseChunk('，世界');
  const pieces = [full.slice(0, 12), full.slice(12, 45), full.slice(45, 60), full.slice(60)];
  mockFetch(() => streamResponse(200, pieces));

  const deltas = [];
  const out = await client().chat({
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    onDelta: (d) => deltas.push(d),
  });
  assert.equal(out.content, '你好，世界');
  assert.deepEqual(deltas, ['你', '好', '，世界']);
  assert.equal(lastRequest.body.stream, true);
});

// 3. 流式：[DONE] 之后的尾部内容应被忽略
await test('流式：遇到 [DONE] 立即结束', async () => {
  const payload = sseChunk('A') + 'data: [DONE]\n\n' + sseChunk('不该出现');
  mockFetch(() => streamResponse(200, [payload]));
  const out = await client().chat({ messages: [], stream: true });
  assert.equal(out.content, 'A');
});

// 4. 流式：空响应视为错误
await test('流式：没有任何内容时报 protocol 错误', async () => {
  mockFetch(() => streamResponse(200, ['data: [DONE]\n\n']));
  await assert.rejects(
    () => client().chat({ messages: [], stream: true }),
    (err) => err.kind === 'protocol',
  );
});

// 5. 非流式空回复
await test('非流式：空回复报 protocol 错误', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: '' } }] }));
  await assert.rejects(
    () => client().chat({ messages: [] }),
    (err) => err.kind === 'protocol',
  );
});

// 6. 错误映射
await test('401 → auth、429 → rate_limit、500 → server', async () => {
  mockFetch(() => jsonResponse(401, { error: { message: 'bad key' } }));
  await assert.rejects(() => client().chat({ messages: [] }), (err) => err.kind === 'auth' && err.status === 401);

  mockFetch(() => jsonResponse(429, { error: { message: 'slow down' } }));
  await assert.rejects(() => client().chat({ messages: [] }), (err) => err.kind === 'rate_limit');

  mockFetch(() => jsonResponse(503, {}));
  await assert.rejects(() => client().chat({ messages: [] }), (err) => err.kind === 'server');
});

// 7. 网络异常
await test('fetch 抛异常 → network 错误', async () => {
  mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    () => client().chat({ messages: [] }),
    (err) => err.kind === 'network' && /fetch failed/.test(err.message),
  );
});

// 8. 超时
await test('超时 → timeout 错误', async () => {
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  // AbortSignal.timeout() 的定时器是 unref 的，这里需要额外 handle 撑住事件循环
  const keepAlive = setTimeout(() => {}, 3000);
  try {
    await assert.rejects(
      () => client({ timeoutMs: 1000 }).chat({ messages: [] }),
      (err) => err.kind === 'timeout',
    );
  } finally {
    clearTimeout(keepAlive);
  }
});

// 9. 未配置
await test('未配置时拒绝并说明缺什么', async () => {
  const c = client({ enabled: false, apiKey: '' });
  assert.equal(c.configured, false);
  await assert.rejects(
    () => c.chat({ messages: [] }),
    (err) => err.kind === 'config' && /ai\.enabled/.test(err.message),
  );
});

// 10. describeAiError 覆盖各类型
await test('describeAiError 对每类错误都给出中文提示', () => {
  for (const kind of ['config', 'auth', 'rate_limit', 'timeout', 'aborted', 'network', 'server', 'unknown']) {
    const msg = describeAiError({ name: 'AiError', kind, message: 'x' });
    assert.ok(typeof msg === 'string' && msg.length > 0, `kind=${kind}`);
  }
  assert.ok(describeAiError(new Error('boom')).length > 0);
});

globalThis.fetch = realFetch;
console.log(results.join('\n'));
console.log(process.exitCode ? '\nAI 自测失败' : '\nAI 自测全部通过');