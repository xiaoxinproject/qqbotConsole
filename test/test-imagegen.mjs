// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * AI 画图（生图）自测：
 *  - 工具定义与三模式分派（search / generate / auto）
 *  - 画图工具与搜图工具的区分
 *  - 生图失败回退搜图
 *  - ImageGenClient 两套端点（qwen-image 同步 / wanx 异步）与错误映射
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-imagegen-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const engineMod = await import(toUrl(P('src/reply-engine.mjs')).href);
const genMod = await import(toUrl(P('src/imagegen.mjs')).href);

const {
  ReplyEngine, buildTools, buildToolHint, SEND_DRAW_TOOL, SEND_IMAGE_TOOL,
  isDrawToolCall, isImageToolCall, drawPromptFromToolCall,
} = engineMod;
const {
  ImageGenClient, ImageGenError, describeImageGenError, endpointForModel, IMAGE_GEN_MODELS,
} = genMod;

// ────────────────────────────────────────────────────────── mock

class MockBot extends EventEmitter {
  sent = []; images = []; voices = []; streams = [];
  requireBot() { return this; }
  isRunning() { return true; }
  getStatus() { return { state: 'running', appId: 'x', configured: true, lastError: null, bind: {} }; }
  async sendReply(target, content) { this.sent.push({ target, content }); return { id: `m${this.sent.length}`, timestamp: Date.now(), refIdx: '' }; }
  async sendImageBuffer(target, buffer) { this.images.push({ target, buffer }); return { id: `img${this.images.length}` }; }
  async sendVoiceBuffer(target, buf) { this.voices.push({ target, buf }); return { id: `v${this.voices.length}` }; }
  openStream(target) {
    const s = {
      target, updates: [], completed: false, cancelled: false,
      async update(t) { s.updates.push(t); },
      async complete() { s.completed = true; return { id: 's1', timestamp: Date.now() }; },
      cancel() { s.cancelled = true; },
    };
    this.streams.push(s); return s;
  }
  emitMessage(m) { this.emit('message', m); }
}

class MockAi {
  constructor(script = []) { this.script = script.slice(); this.calls = []; this.configured = true; }
  describeMissing() { return []; }
  async chat(params) {
    this.calls.push(params);
    const next = this.script.length > 0 ? this.script.shift() : { content: '（默认）', toolCalls: [] };
    if (next.throw) throw next.throw;
    if (params.stream && params.onDelta && next.content) {
      let acc = '';
      for (const ch of next.content) { acc += ch; params.onDelta(ch, acc); }
    }
    return { content: next.content ?? '', toolCalls: next.toolCalls ?? [] };
  }
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 5)]);

/** 搜图 mock */
function mockSearch({ fail = null } = {}) {
  return {
    calls: [],
    async fetchMeme(keyword, opts) {
      this.calls.push({ keyword, opts });
      if (fail) throw fail;
      return { buffer: PNG, contentType: 'image/png', sourceUrl: 'https://example.com/searched.png', source: 'baidu', bytes: PNG.length };
    },
    async fetchImageAsDataUrl() { return { dataUrl: 'data:image/png;base64,AAAA', contentType: 'image/png', bytes: 10 }; },
  };
}

/** 生图 mock */
function mockGen({ fail = null, delayMs = 0 } = {}) {
  return {
    calls: [],
    async generate(prompt, opts = {}) {
      this.calls.push({ prompt, opts });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (fail) throw fail;
      return { buffer: PNG, contentType: 'image/png', sourceUrl: 'https://example.com/generated.png', source: 'generated', model: opts.model ?? 'qwen-image-3.0', bytes: PNG.length, latencyMs: 1234 };
    },
  };
}

function c2cMsg(over = {}) {
  return {
    rawEventType: 'C2C_MESSAGE_CREATE', kind: 'c2c', senderId: 'u1', senderName: '小明',
    content: '', messageId: `m-${Math.random().toString(36).slice(2)}`, replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 't1' },
    ...over,
  };
}

const events = { messages: [], logs: [] };
const sink = { message: (r) => events.messages.push(r), log: (l) => events.logs.push(l), conversation: () => {} };

const results = [];
async function test(name, fn) {
  const t = Date.now();
  try { await fn(); results.push(`  PASS  ${name}  (${Date.now() - t}ms)`); }
  catch (err) { results.push(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
  await new Promise((r) => setTimeout(r, 25));
}
async function waitFor(cond, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (cond()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return false;
}

async function setup({ ai, search, gen, config = {} } = {}) {
  store.resetConfig({
    ai: { enabled: true },
    images: { enabled: true, ...(config.images ?? {}) },
    imageGen: { ...(config.imageGen ?? {}) },
  });
  store.clearHistory(); store.clearMessages();
  events.messages.length = 0; events.logs.length = 0;

  const bot = new MockBot();
  const aiClient = ai ?? new MockAi();
  const searchClient = search ?? mockSearch();
  const genClient = gen === null ? null : (gen ?? mockGen());
  const engine = new ReplyEngine({
    botManager: bot, aiClient, imageClient: searchClient, imageGenClient: genClient, events: sink,
  });
  bot.sent.length = 0;
  return { bot, engine, aiClient, searchClient, genClient };
}

/** 从模型持到的文本里取出「发出去的内容」 */
function deliveredText(bot) {
  return [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
}

// ══════════════════════════════ 一、工具定义与三模式

await test('buildTools：search 模式只给搜图工具', () => {
  store.resetConfig({ images: { enabled: true, engine: 'search' }, behavior: { multiMessage: false }, tts: { enabled: false } });
  const tools = buildTools(store.getConfig());
  assert.ok(tools.some((t) => t.function.name === 'send_image'), '应有 send_image');
  assert.ok(!tools.some((t) => t.function.name === 'draw_image'), '不该有 draw_image');
});

await test('buildTools：generate 模式只给画图工具', () => {
  store.resetConfig({ images: { enabled: true, engine: 'generate' }, behavior: { multiMessage: false }, tts: { enabled: false } });
  const tools = buildTools(store.getConfig());
  assert.ok(tools.some((t) => t.function.name === 'draw_image'), '应有 draw_image');
  assert.ok(!tools.some((t) => t.function.name === 'send_image'), '不该有 send_image（避免模型误调搜图）');
});

await test('buildTools：auto 模式两个都给', () => {
  store.resetConfig({ images: { enabled: true, engine: 'auto' }, behavior: { multiMessage: false }, tts: { enabled: false } });
  const names = buildTools(store.getConfig()).map((t) => t.function.name);
  assert.ok(names.includes('send_image') && names.includes('draw_image'), `实际：${names.join(',')}`);
});

await test('buildTools：图片总开关关闭时两个都不给', () => {
  store.resetConfig({ images: { enabled: false }, behavior: { multiMessage: false }, tts: { enabled: false } });
  assert.equal(buildTools(store.getConfig()).length, 0);
});

await test('draw_image 工具定义完整（名称/描述/prompt 必填）', () => {
  assert.equal(SEND_DRAW_TOOL.function.name, 'draw_image');
  assert.ok(SEND_DRAW_TOOL.function.description.length > 10);
  assert.deepEqual(SEND_DRAW_TOOL.function.parameters.required, ['prompt']);
  assert.equal(SEND_DRAW_TOOL.function.parameters.properties.prompt.type, 'string');
});

await test('buildToolHint 说明里区分「现成的」与「现场画」', () => {
  const hint = buildToolHint([SEND_IMAGE_TOOL, SEND_DRAW_TOOL]);
  assert.match(hint, /send_image/);
  assert.match(hint, /draw_image/);
  assert.match(hint, /现成/, 'send_image 应说明是现成的');
  assert.match(hint, /现场画/, 'draw_image 应说明是现场画');
});

// ══════════════════════════════ 二、工具名判定

await test('isDrawToolCall 识别画图类名字', () => {
  for (const name of ['draw_image', 'drawImage', 'generate_image', 'generateImage', 'create_image', 'paint_image', 'text_to_image', 't2i']) {
    assert.ok(isDrawToolCall({ name }), `${name} 应识别为画图`);
  }
  for (const name of ['send_image', 'send_meme', 'send_sticker', 'send_emoji', 'get_message_images', 'send_message', 'send_voice', 'get_weather']) {
    assert.ok(!isDrawToolCall({ name }), `${name} 不该识别为画图`);
  }
});

await test('两者互斥：表情包类不算画图，画图类不算搜图', () => {
  // draw_image 含 image 但不含 send → 不算搜图
  assert.ok(!isImageToolCall({ name: 'draw_image' }), 'draw_image 不该被当成搜图');
  // send_meme 是搜图，不是画图
  assert.ok(isImageToolCall({ name: 'send_meme' }), 'send_meme 应是搜图');
  assert.ok(!isDrawToolCall({ name: 'send_meme' }), 'send_meme 不该是画图');
});

await test('drawPromptFromToolCall 取 prompt，兼容别名与坏 JSON', () => {
  assert.equal(drawPromptFromToolCall({ name: 'draw_image', arguments: '{"prompt":"一只猫"}' }), '一只猫');
  assert.equal(drawPromptFromToolCall({ name: 'draw_image', arguments: '{"description":"一只狗"}' }), '一只狗');
  assert.equal(drawPromptFromToolCall({ name: 'draw_image', arguments: '{bad' }, '用户说画个太阳'), '用户说画个太阳');
  assert.equal(drawPromptFromToolCall({ name: 'draw_image', arguments: '{}' }, '回退文本'), '回退文本');
  assert.equal(drawPromptFromToolCall({ name: 'draw_image', arguments: '{"prompt":"  空格  "}' }), '空格', '应 trim');
  assert.equal(drawPromptFromToolCall({ name: 'draw_image', arguments: `{"prompt":"${'x'.repeat(500)}"}` }).length, 300, '应截断到 300');
});

// ══════════════════════════════ 三、三模式的端到端行为

const drawCall = (prompt = '一只橘猫戴墨镜') => ({ id: 'c-draw', name: 'draw_image', arguments: JSON.stringify({ prompt }) });
const searchCall = (keyword = '哈哈哈') => ({ id: 'c-search', name: 'send_image', arguments: JSON.stringify({ keyword }) });

await test('generate 模式：模型调 draw_image → 真的走生图并发出', async () => {
  const gen = mockGen();
  const search = mockSearch();
  const ai = new MockAi([{ content: '我画一下', toolCalls: [drawCall('一只橘猫戴墨镜')] }, { content: '画好啦', toolCalls: [] }]);
  const { bot } = await setup({ ai, gen, search, config: { images: { engine: 'generate' } } });

  await bot.emitMessage(c2cMsg({ messageId: 'g-1', content: '画一个橘猫' }));
  await waitFor(() => bot.images.length > 0);

  assert.equal(gen.calls.length, 1, '应调用生图');
  assert.equal(gen.calls[0].prompt, '一只橘猫戴墨镜', '应把画面描述传给生图');
  assert.equal(search.calls.length, 0, 'generate 模式不该搜图');
  assert.equal(bot.images.length, 1, '应发出 1 张图');
  assert.ok(events.messages.some((m) => String(m.content).startsWith('[AI画图]')), '日志应标为 AI 画图');
});

await test('search 模式：模型调 draw_image 也只搜图（模式优先）', async () => {
  const gen = mockGen();
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [drawCall('一只橘猫')] }]);
  const { bot } = await setup({ ai, gen, search, config: { images: { engine: 'search' } } });

  await bot.emitMessage(c2cMsg({ messageId: 's-1', content: '画个猫' }));
  await waitFor(() => bot.images.length > 0 || bot.sent.length > 0);

  assert.equal(gen.calls.length, 0, 'search 模式不该生图');
  assert.equal(search.calls.length, 1, '应回退为搜图');
  assert.equal(bot.images.length, 1, '仍应发出图');
});

await test('auto 模式：调 send_image 搜图、调 draw_image 画图（各自正确）', async () => {
  const gen = mockGen();
  const search = mockSearch();

  // 第一次：搜图
  const ai1 = new MockAi([{ content: '', toolCalls: [searchCall('无语')] }]);
  const s1 = await setup({ ai: ai1, gen, search, config: { images: { engine: 'auto' } } });
  await s1.bot.emitMessage(c2cMsg({ messageId: 'a-1', content: '来个表情包' }));
  await waitFor(() => s1.bot.images.length > 0);
  assert.equal(search.calls.length, 1, 'auto 下 send_image 应搜图');
  assert.equal(gen.calls.length, 0);

  // 第二次：画图
  const ai2 = new MockAi([{ content: '', toolCalls: [drawCall('一辆会飞的汽车')] }]);
  const s2 = await setup({ ai: ai2, gen, search, config: { images: { engine: 'auto' } } });
  await s2.bot.emitMessage(c2cMsg({ messageId: 'a-2', content: '画一辆飞车' }));
  await waitFor(() => gen.calls.length > 0);
  assert.equal(gen.calls.length, 1, 'auto 下 draw_image 应画图');
  assert.equal(gen.calls[0].prompt, '一辆会飞的汽车');
  assert.equal(search.calls.length, 1, '搜图次数不该增加');
});

await test('generate 模式：模型调 send_image 也走生图（模式优先）', async () => {
  const gen = mockGen();
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [searchCall('开心')] }]);
  const { bot } = await setup({ ai, gen, search, config: { images: { engine: 'generate' } } });

  await bot.emitMessage(c2cMsg({ messageId: 'gx-1', content: '来张图' }));
  await waitFor(() => bot.images.length > 0);

  assert.equal(gen.calls.length, 1, 'generate 模式下即使调 send_image 也应生图');
  assert.equal(search.calls.length, 0);
});

// ══════════════════════════════ 四、回退与失败

await test('核心：生图失败 → 自动回退搜图，图仍能发出', async () => {
  const gen = mockGen({ fail: new ImageGenError('画图超时', { kind: 'timeout' }) });
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [drawCall('一只猫')] }, { content: '给你', toolCalls: [] }]);
  const { bot } = await setup({ ai, gen, search, config: { images: { engine: 'generate' } } });

  await bot.emitMessage(c2cMsg({ messageId: 'f-1', content: '画个猫' }));
  await waitFor(() => bot.images.length > 0);

  assert.equal(gen.calls.length, 1, '生图试过');
  assert.equal(search.calls.length, 1, '应回退搜图');
  assert.equal(bot.images.length, 1, '最终仍应发出图');
  assert.ok(events.logs.some((l) => /回退/.test(l.text)), '应记录回退日志');
});

await test('回退关闭时：生图失败给出可读原因，不搜图', async () => {
  const gen = mockGen({ fail: new ImageGenError('画图超时', { kind: 'timeout' }) });
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [drawCall('一只猫')] }]);
  const { bot } = await setup({
    ai, gen, search,
    config: { images: { engine: 'generate' }, imageGen: { fallbackToSearch: false } },
  });

  await bot.emitMessage(c2cMsg({ messageId: 'n-1', content: '画个猫' }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  assert.equal(search.calls.length, 0, '关闭回退后不该搜图');
  assert.equal(bot.images.length, 0);
  assert.ok(/超时|再试/.test(deliveredText(bot)), `应给可读提示，实际：${deliveredText(bot)}`);
});

await test('内容审核不通过时回退搜图', async () => {
  const gen = mockGen({ fail: new ImageGenError('没过审核', { kind: 'content-filter' }) });
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [drawCall('敏感内容')] }]);
  const { bot } = await setup({ ai, gen, search, config: { images: { engine: 'generate' } } });

  await bot.emitMessage(c2cMsg({ messageId: 'cf-1', content: '画这个' }));
  await waitFor(() => bot.images.length > 0 || bot.sent.length > 0);

  assert.equal(search.calls.length, 1, '应回退搜图');
  assert.equal(bot.images.length, 1);
});

await test('未装配生图客户端时（generate 模式）给出提示且不崩', async () => {
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [drawCall('一只猫')] }]);
  const { bot } = await setup({ ai, gen: null, search, config: { images: { engine: 'generate' }, imageGen: { fallbackToSearch: false } } });

  await bot.emitMessage(c2cMsg({ messageId: 'no-1', content: '画个猫' }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  assert.ok(/画图|API Key/.test(deliveredText(bot)), `应给可读提示，实际：${deliveredText(bot)}`);
  assert.ok(events.logs.some((l) => l.level === 'warn'), '应有 warn 日志');
});

await test('「正在画」提示：开启时会先吱一声，默认关闭时不打扰', async () => {
  // 开启
  const gen1 = mockGen({ delayMs: 120 });
  const ai1 = new MockAi([{ content: '', toolCalls: [drawCall('猫')] }]);
  const s1 = await setup({ ai: ai1, gen: gen1, config: { images: { engine: 'generate' }, imageGen: { notifyWhileGenerating: true } } });
  await s1.bot.emitMessage(c2cMsg({ messageId: 'nt-1', content: '画个猫' }));
  await waitFor(() => s1.bot.images.length > 0);
  assert.ok(/稍等|画一下/.test(deliveredText(s1.bot)), `开启时应提示，实际：${deliveredText(s1.bot)}`);

  // 默认关闭
  const gen2 = mockGen();
  const ai2 = new MockAi([{ content: '', toolCalls: [drawCall('猫')] }]);
  const s2 = await setup({ ai: ai2, gen: gen2, config: { images: { engine: 'generate' } } });
  await s2.bot.emitMessage(c2cMsg({ messageId: 'nt-2', content: '画个猫' }));
  await waitFor(() => s2.bot.images.length > 0);
  assert.ok(!/稍等|画一下/.test(deliveredText(s2.bot)), `默认不该提示，实际：${deliveredText(s2.bot)}`);
});

// ══════════════════════════════ 五、ImageGenClient 两套端点

await test('endpointForModel：wanx 走异步，qwen-image 走同步', () => {
  assert.equal(endpointForModel('wanx2.1-t2i-turbo'), 'async');
  assert.equal(endpointForModel('wanx-v1'), 'async');
  assert.equal(endpointForModel('qwen-image-3.0'), 'sync');
  assert.equal(endpointForModel('qwen-image-2.1-turbo'), 'sync');
  assert.equal(endpointForModel(''), 'sync');
});

await test('IMAGE_GEN_MODELS 含 qwen-image-3.0 且标注端点', () => {
  const m = IMAGE_GEN_MODELS.find((x) => x.id === 'qwen-image-3.0');
  assert.ok(m, '应含 qwen-image-3.0');
  assert.equal(m.endpoint, 'sync');
  assert.ok(IMAGE_GEN_MODELS.some((x) => x.endpoint === 'async'), '应含异步模型');
});

function genClient(cfg = {}) {
  store.resetConfig({ ai: { apiKey: 'sk-test' }, imageGen: { model: 'qwen-image-3.0', ...cfg } });
  return new ImageGenClient(() => store.getConfig());
}

await test('同步端点：从 choices[].message.content[].image 取图并下载', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes('multimodal-generation')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ output: { choices: [{ message: { content: [{ image: 'https://oss.example.com/a.png' }] } }] } }),
      };
    }
    // 下载图片
    return { ok: true, status: 200, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) };
  };

  const out = await genClient().generate('一只橘猫', { fetchImpl, maxBytes: 1024 * 1024 });
  assert.equal(out.source, 'generated');
  assert.equal(out.model, 'qwen-image-3.0');
  assert.equal(out.contentType, 'image/png');
  assert.ok(out.buffer.length > 0);

  const submit = calls[0];
  assert.match(submit.url, /multimodal-generation/, '应走同步端点');
  assert.equal(submit.body.model, 'qwen-image-3.0');
  assert.equal(submit.body.input.messages[0].content[0].text, '一只橘猫');
  assert.ok(submit.body.parameters.size, '应带 size');
});

await test('同步端点：多个 content 项时能挑出带 image 的那个', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('multimodal-generation')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ output: { choices: [{ message: { content: [{ text: '这是说明' }, { image: 'https://oss.example.com/b.png' }] } }] } }),
      };
    }
    return { ok: true, status: 200, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) };
  };
  const out = await genClient().generate('测试', { fetchImpl });
  assert.equal(out.sourceUrl, 'https://oss.example.com/b.png');
});

await test('异步端点：提交拿 task_id → 轮询到 SUCCEEDED → 取 results[].url', async () => {
  let polls = 0;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    if (String(url).includes('text2image/image-synthesis')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ output: { task_id: 'task-123' } }) };
    }
    if (String(url).includes('/tasks/')) {
      polls += 1;
      const status = polls >= 2 ? 'SUCCEEDED' : 'RUNNING';
      const body = status === 'SUCCEEDED'
        ? { output: { task_status: 'SUCCEEDED', results: [{ url: 'https://oss.example.com/wanx.png' }] } }
        : { output: { task_status: 'RUNNING' } };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }
    return { ok: true, status: 200, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) };
  };

  const out = await genClient({ model: 'wanx2.1-t2i-turbo' }).generate('一只猫', { fetchImpl, pollIntervalMs: 10, timeoutMs: 5000 });
  assert.equal(out.model, 'wanx2.1-t2i-turbo');
  assert.equal(out.sourceUrl, 'https://oss.example.com/wanx.png');

  const submit = calls[0];
  assert.match(submit.url, /text2image\/image-synthesis/, '应走异步端点');
  assert.equal(submit.headers['X-DashScope-Async'], 'enable', '异步端点必须带 X-DashScope-Async');
  assert.ok(polls >= 2, '应轮询直到成功');
});

await test('异步端点：FAILED 时报可读错误', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('text2image')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ output: { task_id: 't' } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ output: { task_status: 'FAILED', message: '内容不合规' } }) };
  };
  await assert.rejects(
    () => genClient({ model: 'wanx2.1-t2i-turbo' }).generate('x', { fetchImpl, pollIntervalMs: 10 }),
    (e) => e instanceof ImageGenError && /内容不合规/.test(e.message),
  );
});

await test('错误映射：限流 / 模型不存在 / 审核 / 端点错 / 鉴权', async () => {
  const cases = [
    [429, { code: 'Throttling', message: 'rate' }, 'rate-limit'],
    [400, { code: 'InvalidParameter', message: 'Model not exist.' }, 'model-not-found'],
    [400, { code: 'DataInspectionFailed', message: 'sensitive' }, 'content-filter'],
    [400, { code: 'InvalidParameter', message: 'url error, please check url！' }, 'wrong-endpoint'],
    [401, { code: 'InvalidApiKey', message: 'bad' }, 'auth'],
    [500, { code: 'InternalError', message: 'boom' }, 'upstream'],
  ];
  for (const [status, body, expected] of cases) {
    const fetchImpl = async () => ({ ok: false, status, text: async () => JSON.stringify(body) });
    await assert.rejects(
      () => genClient().generate('x', { fetchImpl }),
      (e) => e.kind === expected,
      `HTTP ${status} ${body.code} 应映射为 ${expected}`,
    );
  }
});

await test('缺 API Key / 空描述 → 明确错误', async () => {
  store.resetConfig({ ai: { apiKey: '' }, imageGen: {} });
  const c = new ImageGenClient(() => store.getConfig());
  await assert.rejects(() => c.generate('x'), (e) => e.kind === 'not-configured');
  assert.equal(c.configured, false);

  store.resetConfig({ ai: { apiKey: 'sk-test' } });
  const c2 = new ImageGenClient(() => store.getConfig());
  await assert.rejects(() => c2.generate('   '), (e) => e.kind === 'bad-input');
});

await test('未返回图片时报 no-image', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ output: { choices: [{ message: { content: [{ text: '画失败了' }] } }] } }) });
  await assert.rejects(() => genClient().generate('x', { fetchImpl }), (e) => e.kind === 'no-image');
});

await test('describeImageGenError 覆盖各类型且不含 undefined', () => {
  for (const kind of ['not-configured', 'bad-input', 'content-filter', 'rate-limit', 'model-not-found', 'wrong-endpoint', 'timeout', 'auth', 'too-large', 'download', 'format', 'no-image', 'network', 'protocol', 'upstream', 'unknown']) {
    const msg = describeImageGenError({ kind, message: 'x' });
    assert.ok(typeof msg === 'string' && msg.length > 0, `kind=${kind}`);
    assert.ok(!/undefined/.test(msg), `kind=${kind}`);
  }
  assert.ok(describeImageGenError(new Error('boom')).length > 0);
});

await test('generate 的 test() 返回可预览的 dataUrl', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('multimodal-generation')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ output: { choices: [{ message: { content: [{ image: 'https://oss.example.com/t.png' }] } }] } }) };
    }
    return { ok: true, status: 200, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) };
  };
  const out = await genClient().test('一只猫', { fetchImpl });
  assert.equal(out.ok, true);
  assert.ok(out.dataUrl.startsWith('data:image/png;base64,'), '应给出 dataUrl 供前端预览');
  assert.ok(out.latencyMs >= 0);
});

// ══════════════════════════════ 六、回归

await test('回归：search 模式行为与从前一致（默认 auto 也是搜图）', async () => {
  const gen = mockGen();
  const search = mockSearch();
  const ai = new MockAi([{ content: '', toolCalls: [searchCall('哈哈哈')] }]);
  const { bot } = await setup({ ai, gen, search }); // 默认 auto
  await bot.emitMessage(c2cMsg({ messageId: 'r-1', content: '来个表情包' }));
  await waitFor(() => bot.images.length > 0);
  assert.equal(search.calls.length, 1);
  assert.equal(gen.calls.length, 0, 'auto 下 send_image 不该生图');
  assert.ok(events.messages.some((m) => String(m.content).startsWith('[图片]')), '日志仍是 [图片] 前缀');
});

await test('回归：搜图失败提示未受影响', async () => {
  const search = mockSearch({ fail: new (await import(toUrl(P('src/image.mjs')).href)).ImageError('没搜到', { kind: 'not-found' }) });
  const ai = new MockAi([{ content: '', toolCalls: [searchCall('不存在的东西')] }]);
  const { bot } = await setup({ ai, search, gen: mockGen() });
  await bot.emitMessage(c2cMsg({ messageId: 'r-2', content: '来张图' }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));
  assert.ok(/没找到/.test(deliveredText(bot)), `实际：${deliveredText(bot)}`);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n生图自测失败' : '\n生图自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();