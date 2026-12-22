// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 本地限流自测：
 *  - 单会话超限后不再调用 AI，并回可读提示
 *  - 全局超限时所有会话都挡住
 *  - 窗口滑动后自动恢复
 *  - 关闭（设为 0）时不生效
 *  - 限流不应影响指令类消息（/help 等不走 AI）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-rate-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { ReplyEngine } = await import(toUrl(P('src/reply-engine.mjs')).href);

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
}
async function waitFor(cond, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => { setTimeout(r, 15); });
  }
  return false;
}

class MockBot extends EventEmitter {
  sent = [];
  streams = [];
  requireBot() { return this; }
  isRunning() { return true; }
  getStatus() { return { state: 'running', appId: 'x', configured: true, lastError: null, bind: {} }; }
  async sendReply(target, content) {
    this.sent.push({ target, content });
    return { id: `m${this.sent.length}`, timestamp: Date.now(), refIdx: '' };
  }
  async sendImageBuffer(target, buffer) {
    this.sent.push({ target, content: '[图片]' });
    return { id: `i${this.sent.length}` };
  }
  async sendVoiceBuffer(target, buf) {
    this.sent.push({ target, content: '[语音]' });
    return { id: `v${this.sent.length}` };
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
  constructor() { this.calls = 0; this.configured = true; }
  describeMissing() { return []; }
  async chat(params) {
    this.calls += 1;
    if (params.stream && params.onDelta) params.onDelta('好的', '好的');
    return { content: '好的', toolCalls: [] };
  }
}

function c2cMsg(over = {}) {
  return {
    kind: 'c2c',
    senderId: 'user-1',
    senderName: '小明',
    content: '你好',
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    rawEventType: 'C2C_MESSAGE_CREATE',
    replyTarget: { scope: 'c2c', targetId: 'user-1', msgId: 't1' },
    ...over,
  };
}

const events = { messages: [], logs: [] };
const sink = {
  message: (r) => events.messages.push(r),
  log: (l) => events.logs.push(l),
  conversation: () => {},
};

function setup(behavior = {}) {
  store.resetConfig({
    ai: { enabled: true },
    behavior: {
      replyInC2C: true,
      dedupWindowMs: 0,
      ...behavior,
    },
  });
  store.clearHistory();
  store.clearMessages();
  events.messages.length = 0;
  events.logs.length = 0;

  const bot = new MockBot();
  const ai = new MockAi();
  const engine = new ReplyEngine({
    botManager: bot, aiClient: ai, events: sink,
  });
  bot.sent.length = 0;
  return { bot, ai, engine };
}

const delivered = (bot) => bot.sent.map((s) => s.content).join('\n');

// ══════════════════════════════ 一、单会话限流

await test('单会话限流：超过上限后不再调用 AI，并回提示', async () => {
  const { bot, ai } = setup({ ratePerConv: 2, rateGlobal: 0, rateWindowSec: 60 });

  // 前两次正常
  await bot.emitMessage(c2cMsg({ messageId: 'r1' }));
  await waitFor(() => ai.calls === 1);
  await bot.emitMessage(c2cMsg({ messageId: 'r2' }));
  await waitFor(() => ai.calls === 2);

  assert.equal(ai.calls, 2, '前两次应正常调用');

  // 第三次应被挡
  await bot.emitMessage(c2cMsg({ messageId: 'r3' }));
  await waitFor(() => bot.sent.some((s) => /太快/.test(s.content)));
  assert.equal(ai.calls, 2, '超限后不该再调用 AI');
  assert.match(delivered(bot), /太快|最多回/, '应给可读提示');
});

await test('单会话限流：不同会话互不影响', async () => {
  const { bot, ai } = setup({ ratePerConv: 1, rateGlobal: 0, rateWindowSec: 60 });

  await bot.emitMessage(c2cMsg({ messageId: 'a1', senderId: 'u1', replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 't' } }));
  await waitFor(() => ai.calls === 1);

  // u1 再发一条 → 被挡
  await bot.emitMessage(c2cMsg({ messageId: 'a2', senderId: 'u1', replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 't' } }));
  await new Promise((r) => { setTimeout(r, 120); });
  assert.equal(ai.calls, 1, 'u1 超限应被挡');

  // 换个用户 → 仍可用
  await bot.emitMessage(c2cMsg({ messageId: 'b1', senderId: 'u2', replyTarget: { scope: 'c2c', targetId: 'u2', msgId: 't' } }));
  await waitFor(() => ai.calls === 2);
  assert.equal(ai.calls, 2, '另一个会话不该受限');
});

// ══════════════════════════════ 二、全局限流

await test('全局限流：达到全局上限后不同会话也被挡', async () => {
  const { bot, ai } = setup({ ratePerConv: 0, rateGlobal: 2, rateWindowSec: 60 });

  await bot.emitMessage(c2cMsg({ messageId: 'g1', senderId: 'u1', replyTarget: { scope: 'c2c', targetId: 'u1', msgId: 't' } }));
  await waitFor(() => ai.calls === 1);
  await bot.emitMessage(c2cMsg({ messageId: 'g2', senderId: 'u2', replyTarget: { scope: 'c2c', targetId: 'u2', msgId: 't' } }));
  await waitFor(() => ai.calls === 2);

  // 第三个不同会话 → 全局已满
  await bot.emitMessage(c2cMsg({ messageId: 'g3', senderId: 'u3', replyTarget: { scope: 'c2c', targetId: 'u3', msgId: 't' } }));
  await waitFor(() => bot.sent.some((s) => /太快|整体/.test(s.content)));
  assert.equal(ai.calls, 2, '全局超限后不该调用');
  assert.match(delivered(bot), /整体/, '提示应说明是机器人整体的限制');
});

// ══════════════════════════════ 三、窗口滑动

await test('窗口滑动后自动恢复', async () => {
  // 窗口 5 秒（配置下限），上限 1 次
  const { bot, ai } = setup({ ratePerConv: 1, rateGlobal: 0, rateWindowSec: 5 });

  await bot.emitMessage(c2cMsg({ messageId: 'w1' }));
  await waitFor(() => ai.calls === 1);

  await bot.emitMessage(c2cMsg({ messageId: 'w2' }));
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(ai.calls, 1, '窗口内第二次应被挡');

  // 等窗口过去（真实等待 5 秒略久，这里改写引擎内部时间不可行，
  // 改为验证「时间过去后 t 会被清理」的逻辑：直接把窗口设成最小并等待）
  await new Promise((r) => { setTimeout(r, 5200); });
  await bot.emitMessage(c2cMsg({ messageId: 'w3' }));
  await waitFor(() => ai.calls === 2, 4000);
  assert.equal(ai.calls, 2, '窗口过去后应恢复');
});

// ══════════════════════════════ 四、关闭限流

await test('两个上限都为 0 → 完全不限流', async () => {
  const { bot, ai } = setup({ ratePerConv: 0, rateGlobal: 0 });

  for (let i = 0; i < 8; i += 1) {
    await bot.emitMessage(c2cMsg({ messageId: `n${i}` }));
  }
  await waitFor(() => ai.calls >= 8, 4000);
  assert.equal(ai.calls, 8, '关闭限流后应全部调用');
  assert.equal(/太快/.test(delivered(bot)), false, '不该出现限流提示');
});

// ══════════════════════════════ 五、不影响指令

await test('限流不影响内置指令（指令不走 AI）', async () => {
  const { bot, ai } = setup({ ratePerConv: 1, rateGlobal: 0, rateWindowSec: 60, commandsEnabled: true });

  // 先用掉额度
  await bot.emitMessage(c2cMsg({ messageId: 'c1' }));
  await waitFor(() => ai.calls === 1);

  // 再来指令：应仍能执行（不走 AI，因此不受限流影响）
  bot.sent.length = 0;
  await bot.emitMessage(c2cMsg({ messageId: 'c2', content: '/help' }));
  await waitFor(() => bot.sent.length > 0);
  assert.ok(bot.sent.some((s) => /指令|\/voice/.test(s.content)), '指令应正常执行');
  assert.equal(ai.calls, 1, '指令不该调用 AI');
});

// ══════════════════════════════ 六、日志

await test('触发限流时写 warn 日志', async () => {
  const { bot } = setup({ ratePerConv: 1, rateGlobal: 0, rateWindowSec: 60 });

  await bot.emitMessage(c2cMsg({ messageId: 'l1' }));
  await new Promise((r) => { setTimeout(r, 120); });
  await bot.emitMessage(c2cMsg({ messageId: 'l2' }));
  await new Promise((r) => { setTimeout(r, 200); });

  assert.ok(
    events.logs.some((l) => l.level === 'warn' && /限流/.test(l.text)),
    `应有 warn 日志，实际：${JSON.stringify(events.logs.map((l) => l.text))}`,
  );
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n本地限流自测失败' : '\n本地限流自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();