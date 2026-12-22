// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * AI 客户端自测：mock fetch，不联网、不需要 Key。
 * 覆盖文本回复、SSE 解析、错误映射，以及新增的 function calling（工具调用）。
 */
import assert from 'node:assert/strict';
import { pathToFileURL as toUrl } from 'node:url';

const { AiClient, describeAiError } = await import(toUrl(P('src/ai.mjs')).href);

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

/** 完整的一轮流式响应：若干 delta 事件 + [DONE] */
function sseStream(parts) {
  const chunks = parts.map((p) => `data: ${JSON.stringify({ choices: [{ delta: p }] })}\n\n`);
  chunks.push('data: [DONE]\n\n');
  return streamResponse(200, chunks);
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
/** 只要文本时的简写 */
const chatText = async (c, params) => (await c.chat(params)).content;

// ══════════════════════════════ 一、文本回复（回归）

await test('非流式：解析 choices[0].message.content 并 trim', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: '  你好世界  ' } }] }));
  const out = await chatText(client(), { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out, '你好世界');
  assert.equal(lastRequest.url, 'https://example.invalid/v1/chat/completions');
  assert.equal(lastRequest.init.headers.authorization, 'Bearer sk-test');
  assert.equal(lastRequest.body.stream, false);
  assert.equal(lastRequest.body.messages[0].role, 'system');
  assert.equal(lastRequest.body.messages[0].content, 'sys');
  assert.equal(lastRequest.body.messages.length, 2);
});

await test('非流式：返回 { content, toolCalls } 结构，无工具时 toolCalls 为空数组', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
  const out = await client().chat({ messages: [] });
  assert.equal(out.content, 'ok');
  assert.ok(Array.isArray(out.toolCalls));
  assert.equal(out.toolCalls.length, 0);
});

await test('流式：跨分块拼接 SSE 并回调 onDelta', async () => {
  const full = sseChunk('你') + sseChunk('好') + sseChunk('，世界') + 'data: [DONE]\n\n';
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

await test('流式：遇到 [DONE] 立即结束，其后内容不再处理', async () => {
  mockFetch(() => streamResponse(200, [sseChunk('A') + 'data: [DONE]\n\n' + sseChunk('不该出现')]));
  const out = await chatText(client(), { messages: [], stream: true });
  assert.equal(out, 'A');
});

await test('流式：没有任何内容时报 protocol 错误', async () => {
  mockFetch(() => streamResponse(200, ['data: [DONE]\n\n']));
  await assert.rejects(() => client().chat({ messages: [], stream: true }), (e) => e.kind === 'protocol');
});

await test('非流式：空回复报 protocol 错误', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: '' } }] }));
  await assert.rejects(() => client().chat({ messages: [] }), (e) => e.kind === 'protocol');
});

await test('401 → auth、429 → rate_limit、503 → server', async () => {
  mockFetch(() => jsonResponse(401, { error: { message: 'bad key' } }));
  await assert.rejects(() => client().chat({ messages: [] }), (e) => e.kind === 'auth' && e.status === 401);

  mockFetch(() => jsonResponse(429, { error: { message: 'slow down' } }));
  await assert.rejects(() => client().chat({ messages: [] }), (e) => e.kind === 'rate_limit');

  mockFetch(() => jsonResponse(503, {}));
  await assert.rejects(() => client().chat({ messages: [] }), (e) => e.kind === 'server');
});

await test('fetch 抛异常 → network 错误', async () => {
  mockFetch(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(() => client().chat({ messages: [] }), (e) => e.kind === 'network' && /fetch failed/.test(e.message));
});

await test('超时 → timeout 错误', async () => {
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  // AbortSignal.timeout() 的定时器是 unref 的，这里需要额外 handle 撑住事件循环
  const keepAlive = setTimeout(() => {}, 3000);
  try {
    await assert.rejects(() => client({ timeoutMs: 1000 }).chat({ messages: [] }), (e) => e.kind === 'timeout');
  } finally {
    clearTimeout(keepAlive);
  }
});

await test('未配置时拒绝并说明缺什么', async () => {
  const c = client({ enabled: false, apiKey: '' });
  assert.equal(c.configured, false);
  await assert.rejects(() => c.chat({ messages: [] }), (e) => e.kind === 'config' && /ai\.enabled/.test(e.message));
});

// ══════════════════════════════ 二、工具调用

const IMAGE_TOOL = {
  type: 'function',
  function: {
    name: 'send_image',
    description: '搜一张情绪合适的表情包发给用户',
    parameters: {
      type: 'object',
      properties: { keyword: { type: 'string' } },
      required: ['keyword'],
    },
  },
};

await test('传入 tools 时请求体带上 tools 与 tool_choice=auto', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
  await client().chat({ messages: [], tools: [IMAGE_TOOL] });
  assert.ok(Array.isArray(lastRequest.body.tools), '应当带上 tools');
  assert.equal(lastRequest.body.tools[0].function.name, 'send_image');
  assert.equal(lastRequest.body.tool_choice, 'auto');
});

await test('不传 tools / 传空数组时请求体不含 tools（避免部分服务直接报错）', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
  await client().chat({ messages: [] });
  assert.ok(!('tools' in lastRequest.body), '不该出现 tools');
  assert.ok(!('tool_choice' in lastRequest.body));

  await client().chat({ messages: [], tools: [] });
  assert.ok(!('tools' in lastRequest.body), '空数组也不该出现 tools');
});

await test('可自定义 tool_choice', async () => {
  mockFetch(() => jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
  await client().chat({ messages: [], tools: [IMAGE_TOOL], toolChoice: 'required' });
  assert.equal(lastRequest.body.tool_choice, 'required');
});

await test('非流式：解析 tool_calls（含 arguments JSON 字符串）', async () => {
  mockFetch(() => jsonResponse(200, {
    choices: [{
      message: {
        content: '',
        tool_calls: [{
          id: 'call_abc',
          type: 'function',
          function: { name: 'send_image', arguments: '{"keyword":"哈哈哈 表情包"}' },
        }],
      },
    }],
  }));

  const out = await client().chat({ messages: [], tools: [IMAGE_TOOL] });
  assert.equal(out.content, '');
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].id, 'call_abc');
  assert.equal(out.toolCalls[0].name, 'send_image');
  assert.deepEqual(JSON.parse(out.toolCalls[0].arguments), { keyword: '哈哈哈 表情包' });
});

await test('只有 tool_calls、没有文本时不算空回复（关键）', async () => {
  mockFetch(() => jsonResponse(200, {
    choices: [{ message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'send_image', arguments: '{}' } }] } }],
  }));
  const out = await client().chat({ messages: [], tools: [IMAGE_TOOL] });
  assert.equal(out.content, '');
  assert.equal(out.toolCalls.length, 1, '不应因为 content 为空而报错');
});

await test('文本与工具调用同时存在时两者都返回', async () => {
  mockFetch(() => jsonResponse(200, {
    choices: [{
      message: {
        content: '好嘞，给你来一张',
        tool_calls: [{ id: 'c2', function: { name: 'send_image', arguments: '{"keyword":"开心"}' } }],
      },
    }],
  }));
  const out = await client().chat({ messages: [], tools: [IMAGE_TOOL] });
  assert.equal(out.content, '好嘞，给你来一张');
  assert.equal(out.toolCalls.length, 1);
});

await test('流式：tool_calls 分片按 index 累积，name 与 arguments 都被切开也能拼回', async () => {
  mockFetch(() => sseStream([
    // 第一片：只有 name 的前半段
    { tool_calls: [{ index: 0, id: 'call_x', type: 'function', function: { name: 'send_', arguments: '' } }] },
    // 第二片：name 后半段 + arguments 前半段
    { tool_calls: [{ index: 0, function: { name: 'image', arguments: '{"keywo' } }] },
    // 第三片：arguments 剩余部分
    { tool_calls: [{ index: 0, function: { arguments: 'rd":"猫 表情"}' } }] },
  ]));

  const out = await client().chat({ messages: [], stream: true, tools: [IMAGE_TOOL] });
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].name, 'send_image', 'name 分片必须拼回');
  assert.equal(out.toolCalls[0].id, 'call_x');
  assert.deepEqual(JSON.parse(out.toolCalls[0].arguments), { keyword: '猫 表情' });
});

await test('流式：多个工具调用按 index 区分，不互相污染', async () => {
  mockFetch(() => sseStream([
    { tool_calls: [{ index: 0, id: 'a', function: { name: 'send_image', arguments: '{"keyword":"一"}' } }] },
    { tool_calls: [{ index: 1, id: 'b', function: { name: 'send_image', arguments: '{"keyword":"二"}' } }] },
  ]));

  const out = await client().chat({ messages: [], stream: true, tools: [IMAGE_TOOL] });
  assert.equal(out.toolCalls.length, 2);
  assert.deepEqual(out.toolCalls.map((t) => JSON.parse(t.arguments).keyword), ['一', '二']);
});

await test('流式：文本与工具调用混流时都能拿到', async () => {
  mockFetch(() => sseStream([
    { content: '稍等' },
    { content: '，我找找' },
    { tool_calls: [{ index: 0, id: 'c3', function: { name: 'send_image', arguments: '{"keyword":"无语"}' } }] },
  ]));

  const out = await client().chat({ messages: [], stream: true, tools: [IMAGE_TOOL] });
  assert.equal(out.content, '稍等，我找找');
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].name, 'send_image');
});

await test('流式：只有工具调用、无文本时不报「响应为空」', async () => {
  mockFetch(() => sseStream([
    { tool_calls: [{ index: 0, id: 'c4', function: { name: 'send_image', arguments: '{"keyword":"x"}' } }] },
  ]));
  const out = await client().chat({ messages: [], stream: true, tools: [IMAGE_TOOL] });
  assert.equal(out.content, '');
  assert.equal(out.toolCalls.length, 1);
});

await test('工具调用参数不是合法 JSON 时，原始字符串仍可取出（由调用方兜底）', async () => {
  mockFetch(() => jsonResponse(200, {
    choices: [{ message: { tool_calls: [{ id: 'c5', function: { name: 'send_image', arguments: '{"keyword": ' } }] } }],
  }));
  const out = await client().chat({ messages: [], tools: [IMAGE_TOOL] });
  assert.equal(out.toolCalls[0].arguments, '{"keyword": ');
  assert.throws(() => JSON.parse(out.toolCalls[0].arguments), '交给调用方决定如何兜底');
});

await test('缺少 name 的工具调用被过滤，不会产生空名调用', async () => {
  mockFetch(() => jsonResponse(200, {
    choices: [{ message: { content: 'x', tool_calls: [{ id: 'c6', function: { arguments: '{}' } }] } }],
  }));
  const out = await client().chat({ messages: [], tools: [IMAGE_TOOL] });
  assert.equal(out.toolCalls.length, 0);
  assert.equal(out.content, 'x');
});

await test('describeAiError 覆盖各错误类型', () => {
  for (const kind of ['config', 'auth', 'rate_limit', 'timeout', 'aborted', 'network', 'server', 'unknown']) {
    const msg = describeAiError({ name: 'AiError', kind, message: 'x' });
    assert.ok(typeof msg === 'string' && msg.length > 0, `kind=${kind}`);
  }
  assert.ok(describeAiError(new Error('boom')).length > 0);
});

globalThis.fetch = realFetch;
console.log(results.join('\n'));
console.log(process.exitCode ? '\nAI 自测失败' : '\nAI 自测全部通过');
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();