// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 上下文压缩自测：
 *  - 历史未达阈值 → 不压缩（不多花一次模型调用）
 *  - 达到阈值 → 调模型生成摘要、写入 store、裁掉已摘要的原文
 *  - 摘要以 system 消息注入后续请求
 *  - 压缩调用使用 skipSystem（不被人设污染）
 *  - 压缩失败不影响正常回复，且按会话冷却（不每轮重试）
 *  - compress=false 时完全退回原来的截断行为
 *  - 配置归一化：keepRecent 不能 >= threshold
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ctx-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { ReplyEngine } = await import(toUrl(P('src/reply-engine.mjs')).href);
const { DEFAULT_CONFIG, normalizeConfig } = await import(toUrl(P('src/config.mjs')).href);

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
  await new Promise((r) => { setTimeout(r, 20); });
}
async function waitFor(cond, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => { setTimeout(r, 15); });
  }
  return false;
}

// ────────────────────────────────────────── mock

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

/**
 * 可编排的 AI：区分「压缩调用」（skipSystem=true）与「正常回复调用」。
 */
class MockAi {
  constructor() {
    this.calls = [];
    this.configured = true;
    this.summaryReply = '摘要是：用户喜欢猫，之前聊过天气。';
    this.summaryShouldThrow = false;
  }
  describeMissing() { return []; }
  async chat(params) {
    this.calls.push(params);
    if (params.skipSystem) {
      if (this.summaryShouldThrow) throw Object.assign(new Error('压缩失败'), { kind: 'rate_limit' });
      return { content: this.summaryReply, toolCalls: [] };
    }
    if (params.stream && params.onDelta) params.onDelta('好的', '好的');
    return { content: '好的', toolCalls: [] };
  }
  get compressCalls() { return this.calls.filter((c) => c.skipSystem); }
  get replyCalls() { return this.calls.filter((c) => !c.skipSystem); }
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

function setup(aiOverrides = {}) {
  store.resetConfig({
    ai: {
      enabled: true,
      historyTurns: 2,          // 很小的窗口，便于触发
      compress: true,
      compressThreshold: 4,
      compressKeepRecent: 2,
      compressMaxChars: 200,
      ...aiOverrides,
    },
    behavior: { replyInC2C: true, dedupWindowMs: 0, ratePerConv: 0, rateGlobal: 0 },
  });
  store.clearHistory();
  store.clearMessages();
  events.messages.length = 0;
  events.logs.length = 0;

  const bot = new MockBot();
  const ai = new MockAi();
  const engine = new ReplyEngine({ botManager: bot, aiClient: ai, events: sink });
  bot.sent.length = 0;
  return { bot, ai, engine };
}

const CONV = 'c2c:user-1';

/** 直接往历史里塞 N 轮对话（模拟已经聊了很久） */
function seedHistory(turns) {
  for (let i = 0; i < turns; i += 1) {
    store.appendHistory(CONV, { scope: 'c2c', targetId: 'user-1', label: '小明' }, [
      { role: 'user', content: `历史问题 ${i}`, at: Date.now() },
      { role: 'assistant', content: `历史回答 ${i}`, at: Date.now() },
    ], 999);
  }
}

// ══════════════════════════════ 一、阈值内不压缩

await test('历史未达阈值时不压缩（不浪费一次模型调用）', async () => {
  const { bot, ai } = setup({ compressThreshold: 4, compressKeepRecent: 2 });
  seedHistory(2); // 2 轮 < 阈值 4

  await bot.emitMessage(c2cMsg({ messageId: 'n1' }));
  await waitFor(() => ai.replyCalls.length > 0);

  assert.equal(ai.compressCalls.length, 0, '不该发起压缩调用');
  assert.equal(store.getSummary(CONV), null, '不该有摘要');
});

// ══════════════════════════════ 二、达到阈值触发压缩

await test('核心：达到阈值时压缩 —— 生成摘要、写入 store、裁掉旧原文', async () => {
  const { bot, ai } = setup({ compressThreshold: 4, compressKeepRecent: 2 });
  seedHistory(5); // 5 轮 >= 阈值 4

  await bot.emitMessage(c2cMsg({ messageId: 'c1' }));
  await waitFor(() => ai.compressCalls.length > 0);

  assert.equal(ai.compressCalls.length, 1, '应发起 1 次压缩调用');

  // 摘要已写入
  const summary = store.getSummary(CONV);
  assert.ok(summary, '应有摘要');
  assert.match(summary.text, /喜欢猫|摘要/, `摘要内容异常：${summary.text}`);

  // 原文被裁到 keepRecent 轮（2 轮 = 4 条），加上本轮刚写入的 1 轮
  const history = store.getHistory(CONV);
  assert.ok(history.length <= 6, `历史应被裁剪，实际 ${history.length} 条`);
});

await test('压缩调用使用 skipSystem（不被 6KB 人设污染）', async () => {
  const { bot, ai } = setup({ compressThreshold: 3, compressKeepRecent: 1 });
  seedHistory(4);

  await bot.emitMessage(c2cMsg({ messageId: 'c2' }));
  await waitFor(() => ai.compressCalls.length > 0);

  const call = ai.compressCalls[0];
  assert.equal(call.skipSystem, true, '摘要调用应带 skipSystem');
  // 摘要请求里不该出现工具说明
  const json = JSON.stringify(call.messages);
  assert.equal(json.includes('send_image'), false, '摘要请求不该包含工具说明');
});

await test('摘要文本有长度上限', async () => {
  // 注意：compressMaxChars 的合法下限是 100（见配置归一化），这里用 100
  const { bot, ai } = setup({ compressThreshold: 3, compressKeepRecent: 1, compressMaxChars: 100 });
  ai.summaryReply = '很长的摘要'.repeat(100); // 远超上限
  seedHistory(4);

  await bot.emitMessage(c2cMsg({ messageId: 'c3' }));
  await waitFor(() => ai.compressCalls.length > 0);

  const summary = store.getSummary(CONV);
  assert.ok(summary.text.length <= 100, `摘要应被截断到 100 字，实际 ${summary.text.length}`);
  assert.ok(summary.text.length > 0, '摘要不该为空');
});

// ══════════════════════════════ 三、摘要注入

await test('核心：摘要以 system 消息注入后续请求，且不再重复发送已压缩的原文', async () => {
  const { bot, ai } = setup({ compressThreshold: 3, compressKeepRecent: 1 });
  seedHistory(4);

  await bot.emitMessage(c2cMsg({ messageId: 'i1' }));
  await waitFor(() => ai.replyCalls.length > 0);

  // 第一次回复的请求里应带摘要
  const firstReply = ai.replyCalls[0];
  const sysMsgs = firstReply.messages.filter((m) => m.role === 'system');
  assert.ok(sysMsgs.length >= 1, '应有 system 消息注入');
  assert.ok(
    sysMsgs.some((m) => /摘要/.test(String(m.content))),
    `system 消息里应含摘要，实际：${JSON.stringify(sysMsgs.map((m) => m.content)).slice(0, 200)}`,
  );

  // 被压缩掉的旧原文不该再出现在请求里
  const json = JSON.stringify(firstReply.messages);
  assert.equal(json.includes('历史问题 0'), false, '已压缩的早期原文不该再发送');
});

// ══════════════════════════════ 四、失败与冷却

await test('压缩失败时正常回复不受影响', async () => {
  const { bot, ai } = setup({ compressThreshold: 3, compressKeepRecent: 1 });
  ai.summaryShouldThrow = true;
  seedHistory(4);

  await bot.emitMessage(c2cMsg({ messageId: 'f1' }));
  await waitFor(() => ai.replyCalls.length > 0);
  // 私聊走流式，内容进入 streams（而不是 sent）
  await waitFor(() => bot.streams.some((s) => s.completed) || bot.sent.length > 0);

  const delivered = [
    ...bot.sent.map((s) => s.content),
    ...bot.streams.flatMap((s) => s.updates),
  ].join('|');
  assert.ok(delivered.includes('好的'), `用户仍应收到正常回复，实际：${delivered}`);
  assert.ok(
    events.logs.some((l) => l.level === 'warn' && /压缩失败/.test(l.text)),
    '应记录压缩失败',
  );
  assert.equal(store.getSummary(CONV), null, '失败不该写入摘要');
});

await test('压缩失败后按会话冷却，不每轮重试', async () => {
  const { bot, ai } = setup({ compressThreshold: 3, compressKeepRecent: 1 });
  ai.summaryShouldThrow = true;
  seedHistory(4);

  await bot.emitMessage(c2cMsg({ messageId: 'cd1' }));
  await waitFor(() => ai.replyCalls.length > 0);
  const afterFirst = ai.compressCalls.length;
  assert.equal(afterFirst, 1, '第一次应尝试');

  // 立刻再发一条：历史仍然很长，但应因冷却而不再尝试
  await bot.emitMessage(c2cMsg({ messageId: 'cd2' }));
  await waitFor(() => ai.replyCalls.length > 1);
  assert.equal(ai.compressCalls.length, afterFirst, '冷却期内不该重试压缩');
});

// ══════════════════════════════ 五、关闭压缩

await test('compress=false 时不做压缩（退回原截断行为）', async () => {
  const { bot, ai } = setup({ compress: false, compressThreshold: 3, compressKeepRecent: 1 });
  seedHistory(10);

  await bot.emitMessage(c2cMsg({ messageId: 'off1' }));
  await waitFor(() => ai.replyCalls.length > 0);

  assert.equal(ai.compressCalls.length, 0, '关闭后不该压缩');
  assert.equal(store.getSummary(CONV), null, '不该有摘要');
});

// ══════════════════════════════ 六、配置归一化

await test('归一化：keepRecent 不能 >= threshold（否则永远触发不了）', () => {
  const cfg = normalizeConfig({
    ...DEFAULT_CONFIG,
    ai: { ...DEFAULT_CONFIG.ai, compressThreshold: 5, compressKeepRecent: 5 },
  });
  assert.ok(
    cfg.ai.compressKeepRecent < cfg.ai.compressThreshold,
    `keepRecent(${cfg.ai.compressKeepRecent}) 应小于 threshold(${cfg.ai.compressThreshold})`,
  );
});

await test('归一化：阈值与保留轮数有合理边界', () => {
  const tooSmall = normalizeConfig({ ...DEFAULT_CONFIG, ai: { ...DEFAULT_CONFIG.ai, compressThreshold: 0 } });
  assert.ok(tooSmall.ai.compressThreshold >= 2, '阈值不应小于 2');

  const huge = normalizeConfig({ ...DEFAULT_CONFIG, ai: { ...DEFAULT_CONFIG.ai, compressThreshold: 9999 } });
  assert.ok(huge.ai.compressThreshold <= 200, '阈值应有上限');
});

await test('归一化：compress 默认开启', () => {
  const cfg = normalizeConfig(structuredClone(DEFAULT_CONFIG));
  assert.equal(cfg.ai.compress, true);
});

// ══════════════════════════════ 七、与 appendHistory 的冲突

await test('核心：启用压缩时保留轮数自动放宽（否则历史长不到阈值）', async () => {
  // historyTurns=2 很小，compressThreshold=4。若保留上限只有 2 轮，
  // 历史永远长不到 4 轮，压缩永远不触发 —— 这是两个配置项的隐蔽冲突。
  const { bot, ai } = setup({ historyTurns: 2, compressThreshold: 4, compressKeepRecent: 1 });
  seedHistory(5);

  await bot.emitMessage(c2cMsg({ messageId: 'x1' }));
  await waitFor(() => ai.compressCalls.length > 0);

  assert.equal(ai.compressCalls.length, 1, '保留上限应被放宽到能触发压缩');
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n上下文压缩自测失败' : '\n上下文压缩自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();