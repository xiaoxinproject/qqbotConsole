// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 对话窗口（沙盒）自测：
 * 用真实 ReplyEngine 跑完整链路，但发送只记录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-pg-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { Playground, PlaygroundStore } = await import(toUrl(P('src/playground.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);

const realKey = (() => {
  try {
    return JSON.parse(fs.readFileSync(P('data/config.json'), 'utf8'))?.ai?.apiKey ?? '';
  } catch {
    return '';
  }
})();

/** 可编排的 AI mock */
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

/** 假的搜图/看图 */
const fakeImage = {
  async fetchMeme(keyword) {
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
}

function makePg({ ai, ttsClient = null } = {}) {
  store.resetConfig({
    ai: { enabled: true, apiKey: realKey },
    images: { enabled: true },
    tts: { enabled: true, engine: 'system' },
    behavior: { multiMessage: true, replyInC2C: true, replyInGroupOnMention: true },
  });
  // 每个用例用**独立且不落盘**的 store：沙盒现在会写 playground.json，
  // 若共用同一份文件，历史记录会跨用例串用（例如旧的纯文本消息干扰多模态断言）。
  return new Playground({
    aiClient: ai ?? new MockAi(),
    ttsClient,
    imageClient: fakeImage,
    store: new PlaygroundStore({ persist: false }),
  });
}

// ══════════════════════════════ 一、沙盒隔离

await test('沙盒 store 的会话与消息不落真实 store（隔离）', async () => {
  const pg = makePg({ ai: new MockAi([{ content: '你好', toolCalls: [] }]) });
  await pg.send({ content: '在吗' });

  // 沙盒里能看到
  assert.ok(pg.listMessages().length > 0, '沙盒应有消息记录');
  assert.ok(pg.getHistory('c2c:pg-user-1').length === 2, '沙盒应有历史');

  // 真实 store 不受影响
  const realMsgs = store.listMessages({ limit: 50 }).filter((m) => m.playground);
  assert.equal(realMsgs.length, 0, '真实 store 不应有沙盒消息');
  assert.equal(store.getHistory('c2c:pg-user-1').length, 0, '真实 store 不应有沙盒历史');
});

await test('沙盒能读到真实配置（调设置会影响沙盒）', async () => {
  const pg = makePg({ ai: new MockAi() });
  store.updateConfig({ ai: { model: 'pg-test-model' } });
  assert.equal(pg.store.getConfig().ai.model, 'pg-test-model', '沙盒应读到真实配置');
});

await test('clear() 清空沙盒但不动真实数据', async () => {
  const pg = makePg({ ai: new MockAi([{ content: 'a', toolCalls: [] }]) });
  await pg.send({ content: 'hi' });
  assert.ok(pg.stats().messages > 0);

  pg.clear();
  assert.equal(pg.stats().messages, 0, '消息应清空');
  assert.equal(pg.stats().sent, 0, '已发送记录应清空');
  assert.equal(pg.getConversations().length, 0, '会话应清空');
});

// ══════════════════════════════ 二、完整链路

await test('核心：模拟发消息 → 走完整链路 → 记录「会发出去的东西」', async () => {
  const pg = makePg({ ai: new MockAi([{ content: '这是一条回复', toolCalls: [] }]) });
  const out = await pg.send({ content: '你好' });

  assert.equal(out.sent.length, 1, `应记录 1 条发送，实际 ${out.sent.length}`);
  assert.equal(out.sent[0].kind, 'text');
  assert.equal(out.sent[0].content, '这是一条回复');
  assert.equal(out.sent[0].scope, 'c2c');
  assert.ok(out.history.length === 2, '应有历史');
  assert.equal(out.history[0].content, '你好', '历史里应有用户消息');
  console.log(`        → 记录到：${out.sent.map((s) => `${s.kind}:${(s.content || s.text).slice(0, 20)}`).join(' / ')}`);
});

await test('私聊走流式：最终定稿才算一条发送（不重复计入中间态）', async () => {
  const pg = makePg({ ai: new MockAi([{ content: '流式回复', toolCalls: [] }]) });
  const out = await pg.send({ content: '你好' });

  assert.equal(out.sent.length, 1, `流式应只记录最终 1 条，实际 ${out.sent.length}`);
  assert.ok(out.sent[0].streamed, '应标记为流式');
  assert.equal(out.sent[0].content, '流式回复');
});

await test('群聊不启用流式，走普通发送', async () => {
  const pg = makePg({ ai: new MockAi([{ content: '群里的回复', toolCalls: [] }]) });
  const out = await pg.send({ kind: 'group', content: '你好' });

  assert.equal(out.sent.length, 1);
  assert.equal(out.sent[0].scope, 'group');
  assert.ok(!out.sent[0].streamed, '群聊不该标记流式');
  assert.equal(out.sent[0].content, '群里的回复');
});

await test('内置指令在沙盒里同样生效（/help 不调用 AI）', async () => {
  const ai = new MockAi();
  const pg = makePg({ ai });
  const out = await pg.send({ content: '/help' });

  assert.equal(ai.calls.length, 0, '指令不该调用 AI');
  assert.equal(out.sent.length, 1);
  assert.ok(out.sent[0].content.includes('/voice'), '帮助里应含语音指令');
});

await test('/status 在沙盒里可用且显示沙盒状态', async () => {
  const pg = makePg({ ai: new MockAi() });
  const out = await pg.send({ content: '/status' });
  assert.ok(out.sent[0].content.includes('连接状态'), '应有状态信息');
});

// ══════════════════════════════ 三、多模态能力也能调

await test('发图：模型调 send_image → 记录一条 image（带二进制）', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [{ id: 'c1', type: 'function', name: 'send_image', arguments: JSON.stringify({ keyword: '哈哈哈' }) }] },
    { content: '', toolCalls: [] },
  ]);
  const pg = makePg({ ai });
  const out = await pg.send({ content: '逗我笑' });

  const img = out.sent.find((s) => s.kind === 'image');
  assert.ok(img, `应记录图片，实际：${JSON.stringify(out.sent.map((s) => s.kind))}`);
  assert.ok(img.bytes > 0, '应记录字节数');
  assert.ok(pg.getBuffer(img.seq), '二进制应可取回（供前端预览）');
});

await test('发语音：模型调 send_voice → 记录一条 voice（真实合成 SILK）', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [{ id: 'v1', type: 'function', name: 'send_voice', arguments: JSON.stringify({ text: '你好呀' }) }] },
    { content: '', toolCalls: [] },
  ]);
  const { TtsClient } = await import(toUrl(P('src/tts.mjs')).href);
  const pg = makePg({ ai, ttsClient: new TtsClient(() => store.getConfig()) });
  const out = await pg.send({ content: '说句话' });

  const voice = out.sent.find((s) => s.kind === 'voice');
  assert.ok(voice, `应记录语音，实际：${JSON.stringify(out.sent.map((s) => s.kind))}`);
  assert.ok(voice.bytes > 1000, `SILK 应够大，实际 ${voice.bytes}`);
  const buf = pg.getBuffer(voice.seq);
  assert.ok(buf.subarray(0, 10).toString('ascii').includes('#!SILK'), '取回的应是 SILK');
  console.log(`        → SILK ${voice.bytes} 字节`);
});

await test('分条发消息：记录多条 text', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [{ id: 'm1', type: 'function', name: 'send_message', arguments: JSON.stringify({ messages: ['？', '你再说一遍'] }) }] },
    { content: '', toolCalls: [] },
  ]);
  const pg = makePg({ ai });
  const out = await pg.send({ content: '怼我' });

  const texts = out.sent.filter((s) => s.kind === 'text').map((s) => s.content);
  assert.ok(texts.includes('？') && texts.includes('你再说一遍'), `应分两条，实际：${JSON.stringify(texts)}`);
});

await test('用户发图片：看图链路也能跑（多模态内容）', async () => {
  const ai = new MockAi([{ content: '我看到一只猫', toolCalls: [] }]);
  const pg = makePg({ ai });
  const out = await pg.send({
    content: '这是什么',
    attachments: [{ content_type: 'image/png', url: 'https://example.com/cat.png' }],
  });

  assert.ok(out.sent.length >= 1, '应有回复');
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content), 'user content 应是多模态数组');
  assert.ok(userMsg.content.some((p) => p.type === 'image_url'), '应含图片');
});

// ══════════════════════════════ 四、边界

await test('空输入被拒绝（既不发送也不报错崩溃）', async () => {
  const pg = makePg();
  await assert.rejects(() => pg.send({ content: '' }), /请输入内容/);
  await assert.rejects(() => pg.send({ content: '   ' }), /请输入内容/);
});

await test('AI 报错时沙盒不崩溃，且记录友好提示', async () => {
  const ai = new MockAi([{ throw: Object.assign(new Error('boom'), { kind: 'rate_limit' }) }]);
  const pg = makePg({ ai });
  const out = await pg.send({ content: '你好' });

  assert.ok(out.sent.length >= 1, '应至少给出提示');
  const text = out.sent.map((s) => s.content).join('|');
  assert.ok(/限流|失败|稍后/.test(text), `应有可读提示，实际：${text}`);
});

await test('沙盒统计正确', async () => {
  const pg = makePg({ ai: new MockAi([{ content: 'a', toolCalls: [] }]) });
  await pg.send({ content: 'hi' });
  const s = pg.stats();
  assert.ok(s.messages > 0 && s.sent > 0, `统计应有数据：${JSON.stringify(s)}`);
});

// ══════════════════════════════ 五、持久化

await test('持久化：写入后新建实例能读回（重启可回看）', async () => {
  const file = path.join(dataDir, 'pg-persist-test.json');
  try { fs.unlinkSync(file); } catch { /* 首次无文件 */ }

  const s1 = new PlaygroundStore({ filePath: file, persist: true });
  s1.logMessage({ direction: 'in', content: '持久化测试消息', senderName: '测试', targetId: 't1', mode: 'text' });
  s1.appendHistory('c2c:t1', { scope: 'c2c', targetId: 't1', label: '测试会话' }, [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在的' },
  ], 10);
  s1.saveNow();

  assert.ok(fs.existsSync(file), '应生成落盘文件');

  // 新实例（模拟进程重启）
  const s2 = new PlaygroundStore({ filePath: file, persist: true });
  const msgs = s2.listMessages({ limit: 10 });
  assert.equal(msgs.length, 1, `应读回 1 条，实际 ${msgs.length}`);
  assert.equal(msgs[0].content, '持久化测试消息');
  assert.equal(msgs[0].playground, true, '应保留沙盒标记');

  const convs = s2.getConversations();
  assert.equal(convs.length, 1, '会话应读回');
  assert.equal(s2.getHistory('c2c:t1').length, 2, '历史应读回');
});

await test('持久化：clear() 后立刻落盘，重启不会复活旧记录', async () => {
  const file = path.join(dataDir, 'pg-clear-test.json');
  try { fs.unlinkSync(file); } catch { /* 忽略 */ }

  const s1 = new PlaygroundStore({ filePath: file, persist: true });
  s1.logMessage({ direction: 'in', content: '待清除', senderName: 'x', targetId: 't', mode: 'text' });
  s1.saveNow();
  assert.equal(s1.listMessages().length, 1);

  s1.clearMessages();
  s1.clearHistory();
  s1.saveNow();

  const s2 = new PlaygroundStore({ filePath: file, persist: true });
  assert.equal(s2.listMessages().length, 0, '清空后不该复活');
  assert.equal(s2.getConversations().length, 0);
});

await test('持久化：文件损坏时不崩溃，从空开始', async () => {
  const file = path.join(dataDir, 'pg-broken.json');
  fs.writeFileSync(file, '{ 这不是合法 JSON', 'utf8');

  const s = new PlaygroundStore({ filePath: file, persist: true });
  assert.equal(s.listMessages().length, 0, '损坏文件应被忽略');
  assert.equal(s.getConversations().length, 0);

  // 仍能正常写入
  s.logMessage({ direction: 'in', content: 'ok', senderName: 'x', targetId: 't', mode: 'text' });
  s.saveNow();
  const s2 = new PlaygroundStore({ filePath: file, persist: true });
  assert.equal(s2.listMessages().length, 1, '应恢复正常写入');
});

await test('持久化：persist=false 时不落盘（测试隔离用）', async () => {
  const file = path.join(dataDir, 'pg-nopersist.json');
  try { fs.unlinkSync(file); } catch { /* 忽略 */ }

  const s = new PlaygroundStore({ filePath: file, persist: false });
  s.logMessage({ direction: 'in', content: '不落盘', senderName: 'x', targetId: 't', mode: 'text' });
  s.saveNow();
  assert.equal(fs.existsSync(file), false, 'persist=false 不该产生文件');
});

await test('隔离：沙盒落盘不影响真实 store 的消息与历史', async () => {
  const file = path.join(dataDir, 'pg-isolation.json');
  try { fs.unlinkSync(file); } catch { /* 忽略 */ }

  const realBefore = store.listMessages({ limit: 100 }).length;
  const s = new PlaygroundStore({ filePath: file, persist: true });
  s.logMessage({ direction: 'in', content: '只属于沙盒', senderName: 'x', targetId: 't', mode: 'text' });
  s.appendHistory('c2c:sandbox', { scope: 'c2c', targetId: 't', label: '沙盒' }, [
    { role: 'user', content: 'hi' },
  ], 10);
  s.saveNow();

  assert.equal(store.listMessages({ limit: 100 }).length, realBefore, '真实消息日志不该变化');
  assert.equal(store.getHistory('c2c:sandbox').length, 0, '真实历史不该出现沙盒会话');
  assert.equal(store.getConversations().some((c) => c.id === 'c2c:sandbox'), false);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n对话窗口自测失败' : '\n对话窗口自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();