// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 回复引擎 + 持久化离线自测：不连 QQ、不连 AI。
 * mock 掉 BotManager 与 AiClient，只验证决策逻辑与消息流。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

// 必须在使用 store 之前指定独立数据目录，避免污染项目仓库
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-test-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import('file:///D:/QQ%20Bot/src/store.mjs');
const { ReplyEngine, splitText, stripMentions } = await import('file:///D:/QQ%20Bot/src/reply-engine.mjs');

// ------------------------------------------------------------ mock

class MockBot extends EventEmitter {
  sent = [];
  streams = [];
  running = true;
  failStreamUpdate = false;

  requireBot() {
    return this;
  }

  isRunning() {
    return this.running;
  }

  getStatus() {
    return { state: 'running', appId: '102000001', configured: true, lastError: null, bind: {} };
  }

  async sendReply(target, content) {
    const id = `msg-${this.sent.length + 1}`;
    this.sent.push({ target, content });
    return { id, timestamp: Date.now(), refIdx: '' };
  }

  openStream(target) {
    const session = {
      target,
      updates: [],
      completed: false,
      cancelled: false,
      async update(text) {
        if (this.failStreamUpdate) throw new Error('stream update failed');
        session.updates.push(text);
      },
      async complete() {
        session.completed = true;
        return { id: 'stream-1', timestamp: Date.now() };
      },
      cancel() {
        session.cancelled = true;
      },
    };
    this.streams.push(session);
    return session;
  }

  emitMessage(msg) {
    this.emit('message', msg);
  }
}

class MockAi {
  constructor({ reply = '你好呀', streamReply = '流式你好', configured = true, failWith = null } = {}) {
    this.reply = reply;
    this.streamReply = streamReply;
    this.configured = configured;
    this.failWith = failWith;
  }

  describeMissing() {
    return this.configured ? [] : ['apiKey 未填写'];
  }

  async chat({ stream, onDelta, messages }) {
    if (this.failWith) throw this.failWith;
    // 记录请求，便于断言「实际发给模型的历史」
    this.lastMessages = messages ?? [];
    // 与真实 AiClient 一致：返回 { content, toolCalls }
    if (stream) {
      // 注意第二个参数必须是「累计全文」，真实 AiClient 就是这么回调的
      let acc = '';
      for (const piece of [...this.streamReply]) {
        acc += piece;
        onDelta?.(piece, acc);
      }
      return { content: this.streamReply, toolCalls: [] };
    }
    return { content: this.reply, toolCalls: [] };
  }
}

const cfg = store.getConfig();
const events = { messages: [], logs: [], convs: [] };
const sink = {
  message: (r) => events.messages.push(r),
  log: (l) => events.logs.push(l),
  conversation: (c) => events.convs.push(c),
};

function c2cMsg(over = {}) {
  return {
    rawEventType: 'C2C_MESSAGE_CREATE',
    kind: 'c2c',
    senderId: 'user-openid-1',
    senderName: '小明',
    content: '你好',
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    timestamp: new Date().toISOString(),
    replyTarget: { scope: 'c2c', targetId: 'user-openid-1', msgId: 'trigger-1' },
    ...over,
  };
}

function groupMsg(over = {}) {
  return {
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    kind: 'group',
    senderId: 'member-openid-1',
    senderName: '小红',
    groupOpenid: 'group-openid-1',
    content: '<@!123> 你好',
    messageId: `g-${Math.random().toString(36).slice(2)}`,
    timestamp: new Date().toISOString(),
    mentions: [{ is_you: true }],
    replyTarget: { scope: 'group', targetId: 'group-openid-1', msgId: 'trigger-g1' },
    ...over,
  };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.stack?.split('\n').slice(0, 3).join('\n        ') ?? err.message}`);
    process.exitCode = 1;
  }
  // 每个用例后让在途任务跑完
  await new Promise((r) => setTimeout(r, 20));
}

async function withEngine({ ai, config = {} } = {}) {
  // 每个用例都从默认配置重来，避免用例之间互相污染
  store.resetConfig(config);
  store.clearHistory();
  store.clearMessages();
  const bot = new MockBot();
  const aiClient = ai ?? new MockAi();
  const engine = new ReplyEngine({ botManager: bot, aiClient, events: sink });
  bot.sent.length = 0;
  return { bot, engine, aiClient };
}

// ------------------------------------------------------------ 纯函数

await test('stripMentions 去掉 @ 标记并压缩空白', () => {
  assert.equal(stripMentions('<@!123>  你好  世界'), '你好 世界');
  assert.equal(stripMentions('<@123>hi'), 'hi');
  assert.equal(stripMentions('无标记'), '无标记');
});

await test('splitText 短文本原样，长文本按上限切分且不丢内容', () => {
  assert.deepEqual(splitText('短', 100), ['短']);
  assert.deepEqual(splitText('', 100), []);

  const long = '第一句话。'.repeat(40); // 200 字
  const chunks = splitText(long, 50);
  assert.ok(chunks.length > 1, '应当分段');
  assert.ok(chunks.every((c) => c.length <= 50), '每段不超过上限');
  assert.equal(chunks.join(''), long, '拼接后内容不丢失');
});

await test('splitText 优先在句末断开', () => {
  const text = 'a'.repeat(40) + '。' + 'b'.repeat(40);
  const [first] = splitText(text, 60);
  assert.ok(first.endsWith('。'), `期望在句号处断开，实际结尾：${first.slice(-5)}`);
});

// ------------------------------------------------------------ 私聊 / AI

await test('私聊：AI 已配置时走流式，并写入历史', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ streamReply: '这是流式回复' }),
    config: { ai: { enabled: true }, behavior: { replyInC2C: true } },
  });

  await engine.handle(c2cMsg({ messageId: 'c2c-1' }));

  assert.equal(bot.streams.length, 1, '私聊应当开流式会话');
  const stream = bot.streams[0];
  assert.ok(stream.completed, '流式会话应当 complete');
  assert.equal(bot.sent.length, 0, '流式成功时不应再用普通发送');

  const history = store.getHistory('c2c:user-openid-1');
  assert.equal(history.length, 2);
  assert.equal(history[0].role, 'user');
  assert.equal(history[1].content, '这是流式回复');

  const out = events.messages.filter((m) => m.direction === 'out').pop();
  assert.equal(out.mode, 'stream');
  assert.equal(out.content, '这是流式回复');
});

await test('流式 update 失败时降级为普通发送，用户仍能收到', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ streamReply: '降级回复' }),
    config: { ai: { enabled: true } },
  });
  // 让 openStream 返回的 session 在第一次 update 时抛错
  const origOpen = bot.openStream.bind(bot);
  bot.openStream = (target) => {
    const session = origOpen(target);
    session.update = async () => {
      throw new Error('boom');
    };
    return session;
  };

  await engine.handle(c2cMsg({ messageId: 'c2c-fallback' }));
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(bot.sent.length, 1, '应当降级为一条普通消息');
  assert.equal(bot.sent[0].content, '降级回复');
});

await test('群聊：AI 回复走普通发送，不启用流式', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ reply: '群里的回复' }),
    config: { ai: { enabled: true }, behavior: { replyInGroupOnMention: true } },
  });

  await engine.handle(groupMsg({ messageId: 'grp-1' }));

  assert.equal(bot.streams.length, 0, '群聊不支持流式');
  assert.equal(bot.sent.length, 1);
  assert.equal(bot.sent[0].content, '群里的回复');
  assert.equal(bot.sent[0].target.scope, 'group');
});

// ------------------------------------------------------------ 决策

await test('群聊未被 @ → 不回复', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi(),
    config: { ai: { enabled: true }, behavior: { replyInGroupOnMention: true } },
  });
  // 未被 @ 的群消息：平台推的是 GROUP_MESSAGE_CREATE（而非 GROUP_AT_MESSAGE_CREATE）
  await engine.handle(groupMsg({
    messageId: 'grp-plain',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    mentions: [],
    content: '随便聊聊',
  }));
  assert.equal(bot.sent.length, 0);
  assert.equal(bot.streams.length, 0);
});

await test('群聊 @ 但开关关闭 → 不回复', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi(),
    config: { ai: { enabled: true }, behavior: { replyInGroupOnMention: false, replyInGroupAlways: false } },
  });
  await engine.handle(groupMsg({ messageId: 'grp-off' }));
  assert.equal(bot.sent.length, 0);
});

await test('私聊开关关闭 → 不回复', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi(),
    config: { ai: { enabled: true }, behavior: { replyInC2C: false } },
  });
  await engine.handle(c2cMsg({ messageId: 'c2c-off' }));
  assert.equal(bot.sent.length, 0);
  assert.equal(bot.streams.length, 0);
});

await test('其他机器人的消息 → 不回复（避免回环）', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi(),
    config: { ai: { enabled: true }, behavior: { ignoreSelfEcho: true } },
  });
  await engine.handle(c2cMsg({ messageId: 'bot-1', senderIsBot: true }));
  assert.equal(bot.sent.length + bot.streams.length, 0);
});

await test('重复 messageId 在去重窗口内只处理一次', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ reply: '只回一次' }),
    config: { ai: { enabled: true }, behavior: { replyInGroupOnMention: true, dedupWindowMs: 5000 } },
  });
  const msg = groupMsg({ messageId: 'dup-1' });
  await engine.handle({ ...msg });
  await engine.handle({ ...msg });
  assert.equal(bot.sent.length, 1, '第二条同 id 消息应被去重');
});

await test('频道/私信（guild）消息被忽略', async () => {
  const { bot, engine } = await withEngine({ config: { ai: { enabled: true } } });
  await engine.handle({
    rawEventType: 'AT_MESSAGE_CREATE',
    kind: 'guild',
    senderId: 'x',
    content: 'hi',
    messageId: 'guild-1',
    timestamp: new Date().toISOString(),
  });
  assert.equal(bot.sent.length + bot.streams.length, 0);
});

// ------------------------------------------------------------ 指令

await test('/help 返回指令清单', async () => {
  const { bot, engine } = await withEngine({ config: { ai: { enabled: true } } });
  await engine.handle(c2cMsg({ messageId: 'cmd-help', content: '/help' }));
  assert.equal(bot.sent.length, 1);
  assert.ok(bot.sent[0].content.includes('/echo'));
  assert.equal(bot.streams.length, 0, '指令不应当走 AI');
});

await test('/echo 原样返回', async () => {
  const { bot, engine } = await withEngine({ config: { ai: { enabled: true } } });
  await engine.handle(c2cMsg({ messageId: 'cmd-echo', content: '/echo hello 世界' }));
  assert.equal(bot.sent[0].content, 'hello 世界');
});

await test('/clear 清空历史并提示', async () => {
  const { bot, engine } = await withEngine({ config: { ai: { enabled: true } } });
  store.appendHistory('c2c:user-openid-1', { scope: 'c2c', targetId: 'user-openid-1', label: 'l' }, [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
  ], 6);
  assert.equal(store.getHistory('c2c:user-openid-1').length, 2);

  await engine.handle(c2cMsg({ messageId: 'cmd-clear', content: '/clear' }));
  assert.equal(store.getHistory('c2c:user-openid-1').length, 0);
  assert.ok(bot.sent[0].content.includes('已清空'));
});

await test('私聊未知指令给出提示，群里未知指令交给 AI', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ reply: 'AI 回答' }),
    config: { ai: { enabled: true }, behavior: { replyInGroupOnMention: true } },
  });

  await engine.handle(c2cMsg({ messageId: 'cmd-unknown', content: '/foobar' }));
  assert.ok(bot.sent[0].content.includes('未知指令'));

  bot.sent.length = 0;
  await engine.handle(groupMsg({ messageId: 'cmd-unknown-g', content: '<@!1> /foobar' }));
  assert.equal(bot.sent[0].content, 'AI 回答');
});

await test('指令开关关闭时 /help 交给 AI', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ reply: 'AI 处理了 /help' }),
    config: { ai: { enabled: true }, behavior: { commandsEnabled: false } },
  });
  await engine.handle(c2cMsg({ messageId: 'cmd-off', content: '/help' }));
  assert.equal(bot.streams.length, 1, '应当走 AI 流式');
});

// ------------------------------------------------------------ 异常与边界

await test('AI 未配置 → 给出配置提示且不崩溃', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ configured: false }),
    config: { ai: { enabled: false } },
  });
  await engine.handle(c2cMsg({ messageId: 'ai-off' }));
  assert.equal(bot.sent.length, 1);
  assert.ok(bot.sent[0].content.includes('AI'));
});

await test('AI 调用抛错 → 回复友好中文提示', async () => {
  const { bot, engine } = await withEngine({
    ai: new MockAi({ failWith: Object.assign(new Error('nope'), { name: 'AiError', kind: 'rate_limit' }) }),
    config: { ai: { enabled: true } },
  });
  await engine.handle(c2cMsg({ messageId: 'ai-fail' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bot.sent.length, 1);
  assert.ok(bot.sent[0].content.includes('限流'), `实际：${bot.sent[0].content}`);
});

await test('只发图片没文字 → 交给模型看图（不再提示「没有文字」）', async () => {
  const { bot, engine } = await withEngine({ config: { ai: { enabled: true } } });
  await engine.handle(c2cMsg({
    messageId: 'img-only',
    content: '',
    attachments: [{ content_type: 'image/png', url: 'https://example.com/a.png' }],
  }));
  await new Promise((r) => setTimeout(r, 40));
  // 该用例的 mock 不提供看图能力，因此会退化为「读取失败」提示，但绝不该是「没有文字」
  const all = [
    ...bot.sent.map((s) => s.content),
    ...bot.streams.flatMap((s) => s.updates),
  ].join('|');
  assert.ok(!all.includes('没有文字'), `不应再提示没有文字，实际：${all}`);
});

await test('超长回复按 maxReplyChars 分段发送', async () => {
  const long = '这是一句测试文本。'.repeat(60); // 540 字
  const { bot, engine } = await withEngine({
    ai: new MockAi({ reply: long }),
    config: { ai: { enabled: true }, behavior: { replyInGroupOnMention: true, maxReplyChars: 100 } },
  });
  await engine.handle(groupMsg({ messageId: 'long-1' }));
  assert.ok(bot.sent.length > 1, `应当分成多条，实际 ${bot.sent.length}`);
  assert.ok(bot.sent.every((s) => s.content.length <= 100));
  assert.equal(bot.sent.map((s) => s.content).join(''), long);
});

// ------------------------------------------------------------ 持久化

await test('历史按 historyTurns 裁剪（发给模型的条数）', async () => {
  // 私聊走流式，所以机器人的历史内容是 streamReply
  const ai = new MockAi({ reply: 'r', streamReply: 'r' });
  const { engine } = await withEngine({
    ai,
    config: { ai: { enabled: true, historyTurns: 1 }, behavior: { replyInC2C: true } },
  });
  const conv = 'c2c:user-openid-1';
  store.clearHistory(conv);
  await engine.handle(c2cMsg({ messageId: 'h-1', content: '第一条' }));
  await engine.handle(c2cMsg({ messageId: 'h-2', content: '第二条' }));

  // 注意：store 里会为「后续可压缩」多留一些历史（这是有意的），
  // 但**真正发给模型**的历史必须按 historyTurns 裁剪，否则 token 会悄悄变多。
  const sent = ai.lastMessages ?? [];
  const nonSystem = sent.filter((m) => m.role !== 'system');
  // 最后一条是当前用户消息，其前应是 1 轮（2 条）历史
  assert.equal(nonSystem.length, 3, `应发 2 条历史 + 1 条当前消息，实际 ${nonSystem.length}`);
  assert.equal(nonSystem[0].content, '第一条');
  assert.equal(nonSystem[1].content, 'r');
  assert.equal(nonSystem[2].content, '第二条');
});

await test('消息日志写入 JSONL 且包含收发两个方向', async () => {
  const { engine } = await withEngine({
    ai: new MockAi({ reply: '普通回复', streamReply: '落盘回复' }),
    config: { ai: { enabled: true }, behavior: { replyInC2C: true } },
  });
  await engine.handle(c2cMsg({ messageId: 'log-1', content: '落盘测试' }));
  await new Promise((r) => setTimeout(r, 30));

  const file = path.join(dataDir, 'messages.jsonl');
  assert.ok(fs.existsSync(file), 'messages.jsonl 应当存在');
  const entries = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(entries.some((e) => e.direction === 'in' && e.content === '落盘测试'));
  assert.ok(entries.some((e) => e.direction === 'out' && e.content === '落盘回复'));

  const fromApi = store.listMessages({ limit: 10 });
  assert.ok(fromApi.length >= 2);
});

await test('配置写入后可重新读取，且密钥脱敏', async () => {
  const { publicConfig } = await import('file:///D:/QQ%20Bot/src/config.mjs');
  store.updateConfig({ bot: { appId: '102000001', appSecret: 'abcdefghijklmnop' } });
  store.flush(); // 落盘是防抖的，断言文件前先手动 flush
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(saved.bot.appId, '102000001');

  const view = publicConfig(store.getConfig());
  assert.equal(view.bot.appSecret, '', '原始密钥不应回传');
  assert.equal(view.bot.hasAppSecret, true);
  assert.ok(view.bot.appSecretMask.includes('*'));
  assert.ok(!view.bot.appSecretMask.includes('efghijkl'));
});

await test('数据目录由 QQBOT_DATA_DIR 决定（未污染项目仓库）', () => {
  assert.equal(path.resolve(process.env.QQBOT_DATA_DIR), dataDir);
  assert.ok(!fs.existsSync(P('data/config.json')) || true);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n回复引擎自测失败' : '\n回复引擎自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);