// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 端到端验证（全真实，除 QQ 与 botManager）：
 *   真实 AiClient（指向 mock AI 的 SSE 流）+ 真实 image.mjs（真实联网搜图下载）+ 真实 ReplyEngine
 * 目的：确认「用户发消息 → 模型要求发图 → 真正搜到并下载图片 → 交给发送接口」整条链路可用。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-e2e-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { AiClient } = await import(toUrl(P('src/ai.mjs')).href);
const { ReplyEngine } = await import(toUrl(P('src/reply-engine.mjs')).href);
const { sniffImageType } = await import(toUrl(P('src/image.mjs')).href);

const MOCK_AI = `http://127.0.0.1:${process.env.MOCK_AI_PORT ?? 8799}/v1`;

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

class MockBot extends EventEmitter {
  sent = [];
  images = [];
  streams = [];
  requireBot() { return this; }
  isRunning() { return true; }
  getStatus() { return { state: 'running', appId: 'x', configured: true, lastError: null, bind: {} }; }
  async sendReply(target, content) {
    this.sent.push({ target, content });
    return { id: `m${this.sent.length}`, timestamp: Date.now() };
  }
  async sendImageBuffer(target, buffer, opts = {}) {
    // 真实校验：拿到的一定得是合法图片字节
    const type = sniffImageType(buffer);
    assert.ok(type, '发给 QQ 的必须是真实图片字节');
    this.images.push({ target, buffer, type, content: opts.content ?? '' });
    return { id: `i${this.images.length}`, timestamp: Date.now() };
  }
  openStream(target) {
    const s = {
      target, updates: [], completed: false, cancelled: false,
      async update(t) { s.updates.push(t); },
      async complete() { s.completed = true; return { id: 's1', timestamp: Date.now() }; },
      cancel() { s.cancelled = true; },
    };
    this.streams.push(s);
    return s;
  }
}

// ────────────────────────────────────────────── 1. mock AI 自身可用性

await test('mock AI 能按 OpenAI 协议返回一次 send_image 工具调用（SSE）', async () => {
  const client = new AiClient(() => ({
    enabled: true, baseUrl: MOCK_AI, apiKey: 'sk-mock', model: 'mock',
    systemPrompt: 's', temperature: 0.5, maxTokens: 100, timeoutMs: 10000,
  }));

  const { SEND_IMAGE_TOOL } = await import(toUrl(P('src/reply-engine.mjs')).href);
  const res = await client.chat({
    messages: [{ role: 'user', content: '讲个笑话' }],
    tools: [SEND_IMAGE_TOOL],
    stream: true,
  });

  assert.equal(res.content, '好嘞，给你来一张');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'send_image', 'name 分片应被拼回');
  const args = JSON.parse(res.toolCalls[0].arguments);
  assert.ok(args.keyword, '应当带上 keyword');
  console.log(`        → 模型要求搜图：${args.keyword}`);
});

// ────────────────────────────────────────────── 2. 端到端：真实搜图 + 真实发送接口

let e2eBot = null;

await test('端到端：用户消息 → 模型要图 → 真实联网搜到图 → 交给发送接口（私聊流式路径）', async () => {
  store.resetConfig({
    ai: { enabled: true, baseUrl: MOCK_AI, apiKey: 'sk-mock', model: 'mock', timeoutMs: 15000 },
    images: { enabled: true, source: 'auto', followUp: true },
    behavior: { replyInC2C: true },
  });
  store.clearHistory();
  store.clearMessages();

  const bot = new MockBot();
  e2eBot = bot;
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient: new AiClient(() => store.getConfig().ai),
    // 不注入 imageClient → 使用真实的 image.mjs（真实联网）
    events: {},
  });

  const t = Date.now();
  await engine.handle({
    rawEventType: 'C2C_MESSAGE_CREATE',
    kind: 'c2c',
    senderId: 'user-openid-e2e',
    senderName: '测试用户',
    content: '讲个笑话',
    messageId: 'e2e-1',
    timestamp: new Date().toISOString(),
    replyTarget: { scope: 'c2c', targetId: 'user-openid-e2e', msgId: 'trigger-e2e' },
  });
  await new Promise((r) => setTimeout(r, 400));

  // 真实搜图 + 下载成功
  assert.equal(bot.images.length, 1, `应当发出 1 张真实图片，实际 ${bot.images.length}`);
  const img = bot.images[0];
  assert.ok(img.buffer.length > 2048, `图片应当有实际大小，实际 ${img.buffer.length}B`);
  assert.ok(['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(img.type), `类型应为图片，实际 ${img.type}`);
  console.log(`        → 真实图片：${(img.buffer.length / 1024).toFixed(0)}KB ${img.type}（耗时 ${Date.now() - t}ms）`);

  // 前置文本先说了出来
  const streamed = bot.streams.flatMap((s) => s.updates).join('|');
  assert.ok(streamed.includes('好嘞'), `应当先把已说的话流式发出，实际：${streamed}`);

  // 收尾文本也发出了（普通发送通道）
  const texts = bot.sent.map((s) => s.content).join('|');
  assert.ok(texts.includes('希望你喜欢'), `收尾文本应当发出，实际：${texts}`);

  // 日志可追溯
  const logs = store.listMessages({ limit: 50 });
  const imgLog = logs.find((m) => m.mode === 'image');
  assert.ok(imgLog, '应当有 mode=image 的日志');
  assert.ok(imgLog.imageUrl?.startsWith('http'), '日志里应记录真实图片来源 URL');
  assert.ok(imgLog.bytes > 2048, '日志应记录字节数');
  assert.equal(imgLog.convId, 'c2c:user-openid-e2e');
});

await test('端到端：这一轮的对话历史被正确写入（用户话 + 机器人话）', async () => {
  const history = store.getHistory('c2c:user-openid-e2e');
  assert.equal(history.length, 2, `应当有 2 条历史，实际 ${history.length}`);
  assert.equal(history[0].content, '讲个笑话');
  assert.ok(history[1].content.includes('图片') || history[1].content.length > 0);
  console.log(`        → 历史：用户「${history[0].content}」/ 助手「${history[1].content}」`);
});

await test('端到端：流式显示的内容里不含任何工具标签（用户视角干净）', async () => {
  const delivered = [
    ...e2eBot.streams.flatMap((s) => s.updates),
    ...e2eBot.sent.map((s) => s.content),
  ].join('\n');
  assert.ok(!/<[a-z_]*image/i.test(delivered), `不应有 image 相关标签：${delivered}`);
  assert.ok(!delivered.includes('tool_calls'), '不应泄露协议字段');
});

// ────────────────────────────────────────────── 3. 文本协议端到端（不支持工具的模型）

await test('端到端：模型不支持工具调用时，文本协议也能真实搜图发出', async () => {
  store.resetConfig({
    ai: { enabled: true, baseUrl: MOCK_AI, apiKey: 'sk-mock', model: 'mock', timeoutMs: 15000 },
    images: { enabled: true, source: 'baidu', protocolFallback: true, followUp: false },
    behavior: { replyInC2C: true },
  });

  const bot = new MockBot();
  // 自造一个「不支持 tools、只回文本协议」的 AI
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient: {
      configured: true,
      describeMissing: () => [],
      async chat() {
        return { content: '这个给你 [image:开心]', toolCalls: [] };
      },
    },
    events: {},
  });

  await engine.handle({
    rawEventType: 'C2C_MESSAGE_CREATE',
    kind: 'c2c',
    senderId: 'user-openid-e2e2',
    senderName: '测试用户',
    content: '给我个表情',
    messageId: 'e2e-2',
    timestamp: new Date().toISOString(),
    replyTarget: { scope: 'c2c', targetId: 'user-openid-e2e2', msgId: 'trigger-e2e2' },
  });
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(bot.images.length, 1, '文本协议应触发真实搜图发送');
  assert.ok(bot.images[0].buffer.length > 2048);
  console.log(`        → 文本协议也成功：${(bot.images[0].buffer.length / 1024).toFixed(0)}KB ${bot.images[0].type}`);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n端到端验证失败' : '\n端到端验证全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();