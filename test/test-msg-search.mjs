// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 消息搜索与分页自测：
 *  - 关键词搜索（内容 / 发送者 / 目标 / 模式）
 *  - 按收发方向过滤
 *  - 分页：limit / offset / hasMore
 *  - 兼容性：list() 仍返回数组（大量调用方依赖）
 *  - HTTP 接口透传 q/offset 并返回 total/hasMore
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-search-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);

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

/** 造一批可预期的测试消息 */
function seed() {
  store.clearMessages();
  const rows = [
    { direction: 'in', content: '今天天气真好', senderName: '小明', targetId: 'u1', mode: 'text' },
    { direction: 'out', content: '是啊，适合出去玩', senderName: '', targetId: 'u1', mode: 'text' },
    { direction: 'in', content: '发张猫猫表情包', senderName: '小红', targetId: 'u2', mode: 'text' },
    { direction: 'out', content: '[图片] 猫猫', senderName: '', targetId: 'u2', mode: 'image' },
    { direction: 'in', content: '[语音] 你好呀', senderName: '小明', targetId: 'u1', mode: 'voice' },
  ];
  for (const r of rows) store.logMessage(r);
  return rows;
}

// ══════════════════════════════ 一、兼容性

await test('兼容：list() 仍返回数组（既有调用方不受影响）', () => {
  seed();
  const arr = store.listMessages({ limit: 10 });
  assert.ok(Array.isArray(arr), 'list() 必须仍返回数组');
  assert.equal(arr.length, 5);
});

await test('兼容：queryMessages 返回 { messages, total, hasMore }', () => {
  seed();
  const r = store.queryMessages({ limit: 10 });
  assert.ok(Array.isArray(r.messages));
  assert.equal(r.total, 5);
  assert.equal(r.hasMore, false);
  assert.equal(r.messages.length, 5);
});

// ══════════════════════════════ 二、搜索

await test('搜索：按内容命中', () => {
  seed();
  const r = store.queryMessages({ q: '天气', limit: 50 });
  assert.equal(r.total, 1);
  assert.match(r.messages[0].content, /天气/);
});

await test('搜索：按发送者命中', () => {
  seed();
  const r = store.queryMessages({ q: '小红', limit: 50 });
  assert.equal(r.total, 1);
  assert.equal(r.messages[0].senderName, '小红');
});

await test('搜索：按模式命中（image / voice）', () => {
  seed();
  const img = store.queryMessages({ q: 'image', limit: 50 });
  assert.equal(img.total, 1);
  assert.equal(img.messages[0].mode, 'image');

  const voice = store.queryMessages({ q: 'voice', limit: 50 });
  assert.equal(voice.total, 1);
});

await test('搜索：大小写不敏感', () => {
  seed();
  const a = store.queryMessages({ q: 'IMAGE', limit: 50 });
  const b = store.queryMessages({ q: 'image', limit: 50 });
  assert.equal(a.total, b.total);
  assert.equal(a.total, 1);
});

await test('搜索：无命中返回空且 total=0', () => {
  seed();
  const r = store.queryMessages({ q: '这几个字肯定不存在', limit: 50 });
  assert.equal(r.total, 0);
  assert.equal(r.messages.length, 0);
  assert.equal(r.hasMore, false);
});

await test('搜索：空关键词等于不过滤', () => {
  seed();
  const r = store.queryMessages({ q: '   ', limit: 50 });
  assert.equal(r.total, 5);
});

await test('搜索：可搜中文与空格混排', () => {
  seed();
  const r = store.queryMessages({ q: '猫猫', limit: 50 });
  assert.ok(r.total >= 2, `「猫猫」应命中至少 2 条，实际 ${r.total}`);
});

// ══════════════════════════════ 三、方向过滤

await test('方向过滤：只看收 / 只看发', () => {
  seed();
  const inOnly = store.queryMessages({ direction: 'in', limit: 50 });
  assert.equal(inOnly.total, 3);
  assert.ok(inOnly.messages.every((m) => m.direction === 'in'));

  const outOnly = store.queryMessages({ direction: 'out', limit: 50 });
  assert.equal(outOnly.total, 2);
  assert.ok(outOnly.messages.every((m) => m.direction === 'out'));
});

await test('方向过滤：非法值等于不过滤', () => {
  seed();
  const r = store.queryMessages({ direction: 'weird', limit: 50 });
  assert.equal(r.total, 5);
});

await test('搜索 + 方向可组合', () => {
  seed();
  const r = store.queryMessages({ q: '小明', direction: 'in', limit: 50 });
  assert.equal(r.total, 2, '小明发的两条应命中');
  assert.ok(r.messages.every((m) => m.direction === 'in'));
});

// ══════════════════════════════ 四、分页

await test('分页：limit 限制条数，hasMore 反映还有更早的', () => {
  seed();
  const page1 = store.queryMessages({ limit: 2 });
  assert.equal(page1.messages.length, 2, '第一页应取最新 2 条');
  assert.equal(page1.total, 5);
  assert.equal(page1.hasMore, true);
  // 最新的两条应是最后写入的两条
  assert.match(page1.messages[1].content, /你好呀|猫猫/);
});

await test('分页：offset 往前翻，且不重复', () => {
  seed();
  const page1 = store.queryMessages({ limit: 2, offset: 0 });
  const page2 = store.queryMessages({ limit: 2, offset: 2 });
  const page3 = store.queryMessages({ limit: 2, offset: 4 });

  assert.equal(page1.messages.length, 2);
  assert.equal(page2.messages.length, 2);
  assert.equal(page3.messages.length, 1);

  // 三页拼起来应覆盖全部 5 条，且无重复
  const all = [...page3.messages, ...page2.messages, ...page1.messages];
  const ids = new Set(all.map((m) => m.seq));
  assert.equal(ids.size, 5, '分页不该重复');
});

await test('分页：offset 超过总数时返回空且 hasMore=false', () => {
  seed();
  const r = store.queryMessages({ limit: 10, offset: 100 });
  assert.equal(r.messages.length, 0);
  assert.equal(r.hasMore, false);
  assert.equal(r.total, 5);
});

await test('分页：offset 为负数/非法值按 0 处理', () => {
  seed();
  const a = store.queryMessages({ limit: 10, offset: -5 });
  const b = store.queryMessages({ limit: 10, offset: 0 });
  assert.deepEqual(a.messages.map((m) => m.seq), b.messages.map((m) => m.seq));
  const c = store.queryMessages({ limit: 10, offset: 'abc' });
  assert.equal(c.messages.length, 5);
});

await test('分页：搜索与分页可组合', () => {
  store.clearMessages();
  for (let i = 0; i < 10; i += 1) {
    store.logMessage({ direction: 'in', content: `猫猫第 ${i} 号`, senderName: 'u', targetId: 't', mode: 'text' });
  }
  store.logMessage({ direction: 'in', content: '无关内容', senderName: 'u', targetId: 't', mode: 'text' });

  const p1 = store.queryMessages({ q: '猫猫', limit: 4, offset: 0 });
  assert.equal(p1.total, 10, '命中 10 条');
  assert.equal(p1.messages.length, 4);
  assert.equal(p1.hasMore, true);

  const p3 = store.queryMessages({ q: '猫猫', limit: 4, offset: 8 });
  assert.equal(p3.messages.length, 2, '最后一页剩 2 条');
  assert.equal(p3.hasMore, false);
});

// ══════════════════════════════ 五、HTTP

class MockBot extends EventEmitter {
  requireBot() { return this; }
  isRunning() { return false; }
  getStatus() { return { state: 'stopped', appId: '', configured: false, lastError: null }; }
  getBind() { return { state: 'idle' }; }
}

const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);

async function withServer(fn) {
  const srv = createConsoleServer({
    botManager: new MockBot(),
    aiClient: { configured: true, describeMissing: () => [], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    engine: {},
  });
  const addr = await srv.listen({ port: 0, host: '127.0.0.1' });
  try {
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await srv.close();
  }
}

await test('HTTP：/api/messages 支持 q 搜索并返回 total/hasMore', async () => {
  seed();
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/messages?q=${encodeURIComponent('天气')}`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(Array.isArray(json.messages), 'messages 应是数组');
    assert.equal(json.total, 1);
    assert.equal(json.hasMore, false);
    assert.match(json.messages[0].content, /天气/);
  });
});

await test('HTTP：/api/messages 支持 offset 分页', async () => {
  seed();
  await withServer(async (base) => {
    const p1 = await (await fetch(`${base}/api/messages?limit=2&offset=0`)).json();
    const p2 = await (await fetch(`${base}/api/messages?limit=2&offset=2`)).json();
    assert.equal(p1.messages.length, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p2.messages.length, 2);
    // 两页不重叠
    const seqs = new Set([...p1.messages, ...p2.messages].map((m) => m.seq));
    assert.equal(seqs.size, 4);
  });
});

await test('HTTP：无参数时行为与从前一致（返回数组）', async () => {
  seed();
  await withServer(async (base) => {
    const json = await (await fetch(`${base}/api/messages`)).json();
    assert.ok(Array.isArray(json.messages));
    assert.equal(json.messages.length, 5);
    assert.equal(json.total, 5);
  });
});

await test('HTTP：方向过滤参数生效', async () => {
  seed();
  await withServer(async (base) => {
    const json = await (await fetch(`${base}/api/messages?direction=out`)).json();
    assert.equal(json.total, 2);
    assert.ok(json.messages.every((m) => m.direction === 'out'));
  });
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n消息搜索/分页自测失败' : '\n消息搜索/分页自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();