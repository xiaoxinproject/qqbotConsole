// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 语音识别接入 reply-engine 的自测：
 * 语音消息 → 识别 → 当普通消息处理 → 正常回复。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-asr-engine-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const engineMod = await import(toUrl(P('src/reply-engine.mjs')).href);
const { ReplyEngine, isVoiceAttachment } = engineMod;
const { AsrError } = await import(toUrl(P('src/asr.mjs')).href);

// ------------------------------------------------------------ mock

class MockBot extends EventEmitter {
  sent = [];
  streams = [];
  voices = [];
  images = [];
  requireBot() { return this; }
  isRunning() { return true; }
  getStatus() { return { state: 'running', appId: 'x', configured: true, lastError: null, bind: {} }; }
  async sendReply(target, content) {
    this.sent.push({ target, content });
    return { id: `m${this.sent.length}`, timestamp: Date.now(), refIdx: '' };
  }
  async sendImageBuffer(target, buffer) {
    this.images.push({ target, buffer });
    return { id: `i${this.images.length}` };
  }
  async sendVoiceBuffer(target, buf) {
    this.voices.push({ target, buf });
    return { id: `v${this.voices.length}` };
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
  emitMessage(m) { this.emit('message', m); }
}

class MockAi {
  constructor(script = []) {
    this.script = script.slice();
    this.calls = [];
    this.configured = true;
  }
  describeMissing() { return []; }
  async chat(params) {
    this.calls.push(params);
    const next = this.script.length > 0 ? this.script.shift() : { content: '（默认回复）', toolCalls: [] };
    if (next.throw) throw next.throw;
    if (params.stream && params.onDelta && next.content) {
      let acc = '';
      for (const ch of next.content) { acc += ch; params.onDelta(ch, acc); }
    }
    return { content: next.content ?? '', toolCalls: next.toolCalls ?? [] };
  }
}

/** 可编排的 ASR mock */
class MockAsr {
  constructor({ text = '用户说的话', source = 'aliyun', failWith = null, delayMs = 0 } = {}) {
    this.text = text;
    this.source = source;
    this.failWith = failWith;
    this.delayMs = delayMs;
    this.calls = [];
  }
  async transcribe(att, opts = {}) {
    this.calls.push({ att, opts });
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failWith) throw this.failWith;
    return { text: this.text, source: this.source };
  }
}

function c2cMsg(over = {}) {
  return {
    rawEventType: 'C2C_MESSAGE_CREATE',
    kind: 'c2c',
    senderId: 'user-1',
    senderName: '小明',
    content: '',
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    timestamp: new Date().toISOString(),
    replyTarget: { scope: 'c2c', targetId: 'user-1', msgId: 't1' },
    ...over,
  };
}

/** 构造一条语音附件（形状取自真实 QQ 消息） */
function voiceAtt(over = {}) {
  return {
    content_type: 'voice',
    url: 'https://multimedia.nt.qq.com.cn/download?fileid=abc',
    filename: '8efb7752bd36c2f5b58e860a97b0822d.amr',
    ...over,
  };
}

const events = { messages: [], logs: [] };
const sink = {
  message: (r) => events.messages.push(r),
  log: (l) => events.logs.push(l),
  conversation: () => {},
};

const results = [];
async function test(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`  PASS  ${name}  (${Date.now() - t}ms)`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
  await new Promise((r) => setTimeout(r, 30));
}
async function waitFor(cond, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

async function setup({ ai, asr, image, config = {} } = {}) {
  store.resetConfig({ ai: { enabled: true }, asr: { enabled: true, model: 'qwen-audio-3.0-asr-flash' }, ...config });
  store.clearHistory();
  store.clearMessages();
  // 清空共享的事件收集器，避免用例之间互相污染
  events.messages.length = 0;
  events.logs.length = 0;

  const bot = new MockBot();
  const aiClient = ai ?? new MockAi();
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient,
    asrClient: asr === null ? null : (asr ?? new MockAsr()),
    // 假的看图/搜图实现，避免测试依赖真实网络
    imageClient: image ?? {
      async fetchMeme() {
        return {
          buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 7)]),
          contentType: 'image/png',
          sourceUrl: 'https://example.com/m.png',
          source: 'baidu',
          bytes: 608,
        };
      },
      async fetchImageAsDataUrl() {
        return { dataUrl: 'data:image/png;base64,AAAA', contentType: 'image/png', bytes: 10 };
      },
    },
    events: sink,
  });
  bot.sent.length = 0;
  return { bot, engine, aiClient };
}

// ══════════════════════════════ 一、纯函数

await test('isVoiceAttachment 识别语音附件（含 QQ 的 .amr 形态）', () => {
  assert.ok(isVoiceAttachment({ content_type: 'voice' }));
  assert.ok(isVoiceAttachment({ content_type: 'audio/mpeg' }));
  assert.ok(isVoiceAttachment({ filename: 'a.amr' }), '真实 QQ 的 .amr 应识别');
  assert.ok(isVoiceAttachment({ filename: 'a.silk' }));
  assert.ok(isVoiceAttachment({ filename: 'a.mp3' }));

  assert.ok(!isVoiceAttachment({ content_type: 'image/png' }));
  assert.ok(!isVoiceAttachment({ filename: 'a.png' }));
  assert.ok(!isVoiceAttachment(null));
  assert.ok(!isVoiceAttachment({}));
});

// ══════════════════════════════ 二、核心链路

await test('核心：收到语音 → 识别成文字 → 当普通消息回复', async () => {
  const ai = new MockAi([{ content: '我听到你说的话了', toolCalls: [] }]);
  const asr = new MockAsr({ text: '今天天气怎么样' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-1', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.streams.some((s) => s.completed) || bot.sent.length > 0);

  assert.equal(asr.calls.length, 1, '应调用一次识别');
  assert.equal(asr.calls[0].att.filename, '8efb7752bd36c2f5b58e860a97b0822d.amr', '应把原始附件传给识别');

  // 识别出的文字要真的进了 AI 请求
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(userMsg, '应有 user 消息');
  const content = typeof userMsg.content === 'string' ? userMsg.content : JSON.stringify(userMsg.content);
  assert.ok(content.includes('今天天气怎么样'), `识别结果应传给 AI，实际：${content}`);

  // 回复正常发出
  const delivered = [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
  assert.ok(delivered.includes('我听到你说的话了'), '应正常回复');
});

await test('识别结果写进入站消息记录（日志能看到「[语音] xxx」）', async () => {
  const ai = new MockAi([{ content: '好的', toolCalls: [] }]);
  const asr = new MockAsr({ text: '帮我查下天气' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-log', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => events.messages.some((m) => m.direction === 'in' && m.voiceText));

  const inbound = events.messages.find((m) => m.direction === 'in' && m.voiceText);
  assert.ok(inbound, '应有带 voiceText 的入站记录');
  assert.equal(inbound.voiceText, '帮我查下天气');
  assert.ok(inbound.content.includes('帮我查下天气'), `内容应含识别结果，实际：${inbound.content}`);
});

await test('语音 + 文字同时存在时，文字优先（识别结果作为补充）', async () => {
  const ai = new MockAi([{ content: '回复', toolCalls: [] }]);
  const asr = new MockAsr({ text: '语音里的内容' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-both', content: '我打的字', attachments: [voiceAtt()] }));
  await waitFor(() => ai.calls.length > 0);

  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  const content = typeof userMsg.content === 'string' ? userMsg.content : JSON.stringify(userMsg.content);
  assert.ok(content.includes('我打的字'), `应保留用户文字，实际：${content}`);
});

await test('语音说出的指令也能识别（/help 走指令而非 AI）', async () => {
  const ai = new MockAi();
  const asr = new MockAsr({ text: '/help' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-cmd', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.sent.length > 0);

  assert.equal(ai.calls.length, 0, '指令不该走 AI');
  assert.ok(bot.sent.some((s) => s.content.includes('/voice')), '应返回帮助内容');
});

// ══════════════════════════════ 三、失败与开关

await test('识别失败 → 给出可读提示且不回复空内容', async () => {
  const ai = new MockAi();
  const asr = new MockAsr({ failWith: new AsrError('下载失败', { kind: 'download' }) });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-fail', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  const all = [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
  assert.ok(/打字|下载失败/.test(all), `应给可读提示，实际：${all}`);
  assert.equal(ai.calls.length, 0, '识别失败不该继续走 AI');
  assert.ok(events.logs.some((l) => l.level === 'warn'), '应有 warn 日志');
});

await test('识别超时 → 提示稍后再说', async () => {
  const ai = new MockAi();
  const asr = new MockAsr({ failWith: new AsrError('超时', { kind: 'timeout' }) });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-timeout', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  const all = [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
  assert.ok(/再说一次|超时/.test(all), `实际：${all}`);
});

await test('识别出空内容 → 提示没听清，不调 AI', async () => {
  const ai = new MockAi();
  const asr = new MockAsr({ failWith: new AsrError('没有识别出内容', { kind: 'empty' }) });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-empty', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  assert.equal(ai.calls.length, 0);
  const all = [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
  assert.ok(/听清/.test(all), `实际：${all}`);
});

await test('ASR 关闭时：提示已关闭，不识别', async () => {
  const ai = new MockAi();
  const asr = new MockAsr();
  const { bot } = await setup({ ai, asr, config: { asr: { enabled: false } } });

  await bot.emitMessage(c2cMsg({ messageId: 'v-off', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  assert.equal(asr.calls.length, 0, '关闭后不该识别');
  const all = [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
  assert.ok(/已关闭/.test(all), `应提示已关闭，实际：${all}`);
});

await test('未装配 ASR 客户端时不崩溃，给出提示', async () => {
  const ai = new MockAi();
  const { bot } = await setup({ ai, asr: null });

  await bot.emitMessage(c2cMsg({ messageId: 'v-noasr', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  const all = [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');
  assert.ok(/语音识别/.test(all), `应提示未启用，实际：${all}`);
});

// ══════════════════════════════ 四、回归

await test('回归：纯文字消息不受影响', async () => {
  const ai = new MockAi([{ content: '收到', toolCalls: [] }]);
  const asr = new MockAsr();
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 't-1', content: '你好' }));
  await waitFor(() => ai.calls.length > 0);

  assert.equal(asr.calls.length, 0, '纯文字消息不该触发识别');
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.equal(userMsg.content, '你好');
});

await test('回归：图片消息仍走多模态（不被当成语音）', async () => {
  const ai = new MockAi([{ content: '看到图了', toolCalls: [] }]);
  const asr = new MockAsr();
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({
    messageId: 'i-1',
    content: '这是什么',
    attachments: [{ content_type: 'image/png', url: 'https://example.com/a.png' }],
  }));
  await waitFor(() => ai.calls.length > 0);

  assert.equal(asr.calls.length, 0, '图片不该触发语音识别');
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content), '应走多模态数组');
});

await test('回归：语音只发一条时只识别一次（不重复调用）', async () => {
  const ai = new MockAi([{ content: '嗯', toolCalls: [] }]);
  const asr = new MockAsr({ text: '一条语音' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(c2cMsg({ messageId: 'v-once', content: '', attachments: [voiceAtt()] }));
  await waitFor(() => ai.calls.length > 0);

  assert.equal(asr.calls.length, 1, `应只识别一次，实际 ${asr.calls.length}`);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n语音识别接入自测失败' : '\n语音识别接入自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();