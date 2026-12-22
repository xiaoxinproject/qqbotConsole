// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 群聊修复自测：
 *  1. @ 判定以平台的 rawEventType 为准（实测被@的消息 content 里常无 <@> 标记）
 *  2. 附件合并顶层与 msg_elements（群聊顶层 attachments 常为空）
 *  3. 决策：不@不回复（replyInGroupAlways=false）
 *  4. 非@消息不进入 AI 上下文（「不看消息」）
 *  5. 群里的语音能被识别并回复
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-group-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const engineMod = await import(toUrl(P('src/reply-engine.mjs')).href);
const { ReplyEngine, isBotMentioned, collectAttachments } = engineMod;

// ────────────────────────────────────────── mock

class MockBot extends EventEmitter {
  sent = []; images = []; voices = []; streams = [];
  requireBot() { return this; }
  isRunning() { return true; }
  getStatus() { return { state: 'running', appId: 'x', configured: true, lastError: null, bind: {} }; }
  async sendReply(target, content) { this.sent.push({ target, content }); return { id: `m${this.sent.length}`, timestamp: Date.now(), refIdx: '' }; }
  async sendImageBuffer(target, buffer) { this.images.push({ target, buffer }); return { id: `i${this.images.length}` }; }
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
    const next = this.script.length > 0 ? this.script.shift() : { content: '（默认回复）', toolCalls: [] };
    if (next.throw) throw next.throw;
    if (params.stream && params.onDelta && next.content) {
      let acc = ''; for (const ch of next.content) { acc += ch; params.onDelta(ch, acc); }
    }
    return { content: next.content ?? '', toolCalls: next.toolCalls ?? [] };
  }
}

class MockAsr {
  constructor({ text = '语音识别结果', failWith = null } = {}) { this.text = text; this.failWith = failWith; this.calls = []; }
  async transcribe(att, opts = {}) {
    this.calls.push({ att, opts });
    if (this.failWith) throw this.failWith;
    return { text: this.text, source: 'aliyun' };
  }
}

/** 群聊消息（顶层 attachments 可为空，真附件放 msgElements） */
function groupMsg(over = {}) {
  return {
    kind: 'group',
    senderId: 'member-1',
    senderName: '群友',
    content: '',
    messageId: `gm-${Math.random().toString(36).slice(2)}`,
    groupOpenid: 'GROUP-OPENID-1',
    replyTarget: { scope: 'group', targetId: 'GROUP-OPENID-1', msgId: 'gmsg-1' },
    rawEventType: 'GROUP_MESSAGE_CREATE',
    attachments: [],
    ...over,
  };
}

/** 被 @ 的群消息（平台用 rawEventType 标明） */
function atMsg(over = {}) {
  return groupMsg({ rawEventType: 'GROUP_AT_MESSAGE_CREATE', ...over });
}

const events = { messages: [], logs: [] };
const sink = { message: (r) => events.messages.push(r), log: (l) => events.logs.push(l), conversation: () => {} };

const results = [];
async function test(name, fn) {
  const t = Date.now();
  try { await fn(); results.push(`  PASS  ${name}  (${Date.now() - t}ms)`); }
  catch (err) { results.push(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
  await new Promise((r) => setTimeout(r, 30));
}
async function waitFor(cond, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (cond()) return true; await new Promise((r) => setTimeout(r, 25)); }
  return false;
}

async function setup({ ai, asr, behavior = {} } = {}) {
  store.resetConfig({
    ai: { enabled: true },
    asr: { enabled: true },
    behavior: { replyInC2C: true, replyInGroupOnMention: true, replyInGroupAlways: false, ...behavior },
  });
  store.clearHistory(); store.clearMessages();
  events.messages.length = 0; events.logs.length = 0;

  const bot = new MockBot();
  const aiClient = ai ?? new MockAi();
  const asrClient = asr ?? new MockAsr();
  const engine = new ReplyEngine({
    botManager: bot, aiClient, asrClient,
    imageClient: {
      async fetchMeme() { return { buffer: PNG, contentType: 'image/png', sourceUrl: 'u', source: 'baidu', bytes: PNG.length }; },
      async fetchImageAsDataUrl() { return { dataUrl: 'data:image/png;base64,AA', contentType: 'image/png', bytes: 5 }; },
    },
    events: sink,
  });
  bot.sent.length = 0;
  return { bot, engine, aiClient, asrClient };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 3)]);
const deliveredText = (bot) => [...bot.sent.map((s) => s.content), ...bot.streams.flatMap((s) => s.updates)].join('|');

// ══════════════════════════════ 一、@ 判定

await test('@ 判定：GROUP_AT_MESSAGE_CREATE 即视为被@（content 无标记也能识别）', () => {
  // 这是实测踩到的坑：被@的消息 content 只有 " 唱首儿歌"，没有 <@...>
  assert.ok(isBotMentioned(atMsg({ content: ' 唱首儿歌' })), '应识别为被@');
  assert.ok(isBotMentioned(atMsg({ content: ' ' })), '空白 content 也应识别为被@');
  assert.ok(isBotMentioned(atMsg({ content: '' })), '空 content 也应识别为被@');
});

await test('@ 判定：GROUP_MESSAGE_CREATE 且无标记 → 未@', () => {
  assert.ok(!isBotMentioned(groupMsg({ content: '大猴叫' })), '普通群消息不该算被@');
  assert.ok(!isBotMentioned(groupMsg({ content: '又蠢又倔' })));
});

await test('@ 判定：content 里的 <@...> 标记仍作为兜底', () => {
  assert.ok(isBotMentioned(groupMsg({ content: '<@A364B419DDB98ADFE342AED0F9CA3470> 在吗' })));
  assert.ok(isBotMentioned(groupMsg({ content: '<@!1234> hi' })));
});

await test('@ 判定：mentions[].is_you 也算被@', () => {
  assert.ok(isBotMentioned(groupMsg({ content: 'hello', mentions: [{ is_you: true }] })));
  assert.ok(!isBotMentioned(groupMsg({ content: 'hello', mentions: [{ is_you: false }] })));
});

await test('@ 判定：缺字段不崩溃', () => {
  assert.equal(isBotMentioned({}), false);
  assert.equal(isBotMentioned(null), false);
  assert.equal(isBotMentioned(undefined), false);
});

// ══════════════════════════════ 二、附件合并

await test('附件：群聊顶层 attachments 为空时，从 msgElements 里取到', () => {
  const msg = groupMsg({
    attachments: [],
    msgElements: [{ msg_idx: '1', attachments: [{ content_type: 'voice', url: 'https://x/voice.silk', filename: 'a.amr' }] }],
  });
  const list = collectAttachments(msg);
  assert.equal(list.length, 1, '应从 msgElements 取到附件');
  assert.equal(list[0].content_type, 'voice');
  assert.equal(list[0].url, 'https://x/voice.silk');
});

await test('附件：顶层与 msgElements 合并，重复项去重', () => {
  const shared = { content_type: 'image/jpeg', url: 'https://x/a.jpg', filename: 'a.jpg' };
  const msg = groupMsg({
    attachments: [shared],
    msgElements: [{ attachments: [shared, { content_type: 'image/png', url: 'https://x/b.png', filename: 'b.png' }] }],
  });
  const list = collectAttachments(msg);
  assert.equal(list.length, 2, '重复的那条应被去掉');
  assert.deepEqual(list.map((a) => a.filename).sort(), ['a.jpg', 'b.png']);
});

await test('附件：保留语音相关字段（voice_wav_url / asr_refer_text）', () => {
  const msg = groupMsg({
    msgElements: [{ attachments: [{ content_type: 'voice', url: 'u', voice_wav_url: 'w', asr_refer_text: '识别文本' }] }],
  });
  const a = collectAttachments(msg)[0];
  assert.equal(a.voice_wav_url, 'w');
  assert.equal(a.asr_refer_text, '识别文本');
});

await test('附件：无附件/异常输入返回空数组', () => {
  assert.deepEqual(collectAttachments(groupMsg()), []);
  assert.deepEqual(collectAttachments({}), []);
  assert.deepEqual(collectAttachments(null), []);
  assert.deepEqual(collectAttachments(groupMsg({ attachments: [null, 'x', 1] })), []);
});

// ══════════════════════════════ 三、决策：不@不回复

await test('核心：不@ 就不回复（replyInGroupAlways=false）', async () => {
  const ai = new MockAi();
  const { bot } = await setup({ ai });

  await bot.emitMessage(groupMsg({ messageId: 'n-1', content: '大猴叫' }));
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(ai.calls.length, 0, '不该调用 AI');
  assert.equal(bot.sent.length, 0, '不该回复');
  assert.equal(bot.streams.length, 0, '不该开流式');

  // 但要被记录（控制台可见），并标明未处理
  const logged = events.messages.find((m) => m.messageId === 'n-1');
  assert.ok(logged, '应记录到消息流');
  assert.equal(logged.handled, 'ignore');
});

await test('核心：@ 了就回复', async () => {
  const ai = new MockAi([{ content: '在的', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(atMsg({ messageId: 'a-1', content: ' 唱首儿歌' }));
  await waitFor(() => ai.calls.length > 0);

  assert.equal(ai.calls.length, 1, '应调用 AI');
  // system 提示由 AiClient 注入，这里传进去的是「历史 + 当前用户消息」
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(userMsg, '应带上用户消息');
  assert.ok(String(userMsg.content).includes('唱首儿歌'), `应带上识别后的正文，实际：${JSON.stringify(userMsg.content)}`);
});

await test('被@ 但 switch 关闭时不回复', async () => {
  const ai = new MockAi();
  const { bot } = await setup({ ai, behavior: { replyInGroupOnMention: false } });

  await bot.emitMessage(atMsg({ messageId: 'd-1', content: '在吗' }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ai.calls.length, 0);
  const logged = events.messages.find((m) => m.messageId === 'd-1');
  assert.equal(logged.handled, 'ignore');
});

await test('replyInGroupAlways=true 时才回复所有群消息', async () => {
  const ai = new MockAi([{ content: '好的', toolCalls: [] }]);
  const { bot } = await setup({ ai, behavior: { replyInGroupAlways: true } });

  await bot.emitMessage(groupMsg({ messageId: 'all-1', content: '随便说点啥' }));
  await waitFor(() => ai.calls.length > 0);
  assert.equal(ai.calls.length, 1, '开启后应回复非@消息');
});

// ══════════════════════════════ 四、非@消息不进入 AI 上下文

await test('核心：非@消息不进入对话历史（AI 看不到）', async () => {
  const ai = new MockAi([{ content: '回复1', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  // 先一条不@的（不该进历史）
  await bot.emitMessage(groupMsg({ messageId: 'h-1', content: '这是不@的悄悄话' }));
  await new Promise((r) => setTimeout(r, 100));

  // 再 @ 一次
  await bot.emitMessage(atMsg({ messageId: 'h-2', content: '在吗' }));
  await waitFor(() => ai.calls.length > 0);

  const joined = JSON.stringify(ai.calls[0].messages);
  assert.ok(!joined.includes('这是不@的悄悄话'), '不@的消息不该出现在 AI 上下文里');

  // 历史里也不该有那条
  const history = store.getHistory('group:GROUP-OPENID-1');
  const historyText = JSON.stringify(history);
  assert.ok(!historyText.includes('这是不@的悄悄话'), '不该写入会话历史');
});

await test('被@ 的消息会进入历史，供后续对话引用', async () => {
  const ai = new MockAi([{ content: '记下了', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(atMsg({ messageId: 'hh-1', content: '记住我喜欢猫' }));
  await waitFor(() => ai.calls.length > 0);

  const history = store.getHistory('group:GROUP-OPENID-1');
  assert.ok(JSON.stringify(history).includes('记住我喜欢猫'), '被@的内容应进历史');
});

// ══════════════════════════════ 五、群语音

await test('核心：群里发语音（附件在 msgElements）→ 识别 → 正常回复', async () => {
  const ai = new MockAi([{ content: '我听到你说的话了', toolCalls: [] }]);
  const asr = new MockAsr({ text: '群里说的一句话' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(atMsg({
    messageId: 'v-1',
    content: ' ',
    attachments: [],
    msgElements: [{ attachments: [{ content_type: 'voice', url: 'https://x/v.silk', filename: 'v.amr' }] }],
  }));
  await waitFor(() => ai.calls.length > 0 || bot.sent.length > 0);

  assert.equal(asr.calls.length, 1, '群语音应触发识别');
  assert.equal(asr.calls[0].att.filename, 'v.amr', '应把 msgElements 里的附件传给识别');

  const joined = JSON.stringify(ai.calls[0].messages);
  assert.ok(joined.includes('群里说的一句话'), '识别结果应传给 AI');
});

await test('群语音识别结果写入消息记录（带 [语音] 标记）', async () => {
  const ai = new MockAi([{ content: '好', toolCalls: [] }]);
  const asr = new MockAsr({ text: '识别出来的话' });
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(atMsg({
    messageId: 'v-2', content: ' ',
    msgElements: [{ attachments: [{ content_type: 'voice', url: 'https://x/v.silk', filename: 'v.amr' }] }],
  }));
  await waitFor(() => events.messages.some((m) => m.voiceText));

  const rec = events.messages.find((m) => m.voiceText);
  assert.ok(rec, '应有带 voiceText 的记录');
  assert.ok(String(rec.content).includes('识别出来的话'));
});

await test('群里发语音但附件确实为空 → 给「没文字」提示，不崩', async () => {
  const ai = new MockAi();
  const asr = new MockAsr();
  const { bot } = await setup({ ai, asr });

  await bot.emitMessage(atMsg({ messageId: 'v-3', content: ' ', attachments: [], msgElements: [] }));
  await waitFor(() => bot.sent.length > 0 || bot.streams.some((s) => s.completed));

  assert.equal(asr.calls.length, 0, '没有附件就不该调识别');
  assert.ok(/没.*文字|说说/.test(deliveredText(bot)), `应给可读提示，实际：${deliveredText(bot)}`);
});

// ══════════════════════════════ 六、回归

await test('回归：私聊不受影响', async () => {
  const ai = new MockAi([{ content: '私聊回复', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage({
    kind: 'c2c', senderId: 'u1', senderName: '小明', content: '你好',
    messageId: 'c-1', rawEventType: 'C2C_MESSAGE_CREATE',
    replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 't1' },
  });
  await waitFor(() => ai.calls.length > 0);

  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.equal(userMsg.content, '你好');
});

await test('回归：群里带 <@> 标记的消息仍能回复（老路径不破）', async () => {
  const ai = new MockAi([{ content: '收到', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(groupMsg({ messageId: 'reg-1', content: '<@BOTID> 你好呀' }));
  await waitFor(() => ai.calls.length > 0);
  assert.equal(ai.calls.length, 1);
});

await test('回归：群图片消息仍能走看图', async () => {
  const ai = new MockAi([{ content: '看到图了', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(atMsg({
    messageId: 'img-1', content: '这是什么',
    msgElements: [{ attachments: [{ content_type: 'image/jpeg', url: 'https://x/a.jpg', filename: 'a.jpg' }] }],
  }));
  await waitFor(() => ai.calls.length > 0);

  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content), '应走多模态数组');
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n群聊修复自测失败' : '\n群聊修复自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();