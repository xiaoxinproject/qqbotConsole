// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 知识库自测（#9）：
 *  - tokenize：中文二元组切分、拉丁按词、单字保留
 *  - splitIntoChunks：短段合并、长段按句切、超长句硬切
 *  - KnowledgeBase：增删清空、统计、持久化、文件损坏兜底
 *  - search：命中相关片段、无关查询不命中、topK / minScore / maxChars 生效
 *  - formatKnowledge：拼装与长度上限
 *  - HTTP 路由：列表、添加、详情、删除、检索预览
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-kb-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { tokenize, splitIntoChunks, KnowledgeBase, formatKnowledge } = await import(
  toUrl(P('src/knowledge.mjs')).href
);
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

/** 造一个不落盘的实例 */
const makeKb = () => new KnowledgeBase(path.join(dataDir, 'kb-test.json'), { persist: false });

// ══════════════════════════════ 一、分词

await test('中文按二元组切分', () => {
  const tokens = tokenize('知识库检索');
  // 应包含 知识/识库/库检/检索
  assert.ok(tokens.includes('知识'), `应含「知识」，实际 ${JSON.stringify(tokens)}`);
  assert.ok(tokens.includes('检索'));
});

await test('短中文词整块保留（便于精确命中）', () => {
  const tokens = tokenize('天气');
  assert.ok(tokens.includes('天气'), '短词应整块保留');
});

await test('单个汉字也保留', () => {
  const tokens = tokenize('鱼');
  assert.ok(tokens.includes('鱼'));
});

await test('拉丁词按空格切分', () => {
  const tokens = tokenize('hello world');
  assert.ok(tokens.includes('hello'));
  assert.ok(tokens.includes('world'));
});

await test('大小写归一到小写', () => {
  const tokens = tokenize('Hello');
  assert.ok(tokens.includes('hello'));
  assert.ok(!tokens.includes('Hello'));
});

await test('中英混排都能切', () => {
  const tokens = tokenize('用 OpenAI 的接口');
  assert.ok(tokens.includes('openai'));
  assert.ok(tokens.includes('接口'));
});

await test('标点与空白不产生垃圾词元', () => {
  const tokens = tokenize('！！！   ，，。');
  assert.equal(tokens.length, 0);
});

await test('空输入返回空数组', () => {
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
});

// ══════════════════════════════ 二、切片

await test('短段落会合并，避免碎片', () => {
  const chunks = splitIntoChunks('第一段。\n\n第二段。', 500);
  assert.equal(chunks.length, 1, '都应该合成一片');
  assert.ok(chunks[0].includes('第一段'));
  assert.ok(chunks[0].includes('第二段'));
});

await test('长文本按句切分且每片不超限', () => {
  const sentence = '这是一个用来测试的句子。';
  const text = sentence.repeat(60); // 约 720 字
  const chunks = splitIntoChunks(text, 200);
  assert.ok(chunks.length > 1, '应切成多片');
  for (const c of chunks) {
    assert.ok(c.length <= 200, `片段超限：${c.length}`);
  }
});

await test('超长单句被硬切而不丢弃内容', () => {
  const text = '啊'.repeat(500);
  const chunks = splitIntoChunks(text, 200);
  assert.ok(chunks.length >= 3);
  const total = chunks.join('').length;
  assert.equal(total, 500, '硬切不应丢内容');
});

await test('空文本返回空数组', () => {
  assert.deepEqual(splitIntoChunks('', 500), []);
  assert.deepEqual(splitIntoChunks('   \n\n  ', 500), []);
});

// ══════════════════════════════ 三、文档管理

await test('核心：添加文档并统计', () => {
  const kb = makeKb();
  const r = kb.addDoc({ title: '天气说明', content: '今天天气不错，适合出门。' });
  assert.equal(r.ok, true);
  assert.ok(r.chunks >= 1);

  const stats = kb.stats;
  assert.equal(stats.docs, 1);
  assert.ok(stats.chunks >= 1);
  assert.ok(stats.chars > 0);
});

await test('空内容被拒绝', () => {
  const kb = makeKb();
  assert.throws(() => kb.addDoc({ content: '' }), /不能为空/);
  assert.throws(() => kb.addDoc({ content: '   ' }), /不能为空/);
});

await test('未给标题时自动生成', () => {
  const kb = makeKb();
  kb.addDoc({ content: '一些内容' });
  assert.match(kb.list()[0].title, /未命名文档/);
});

await test('删除文档', () => {
  const kb = makeKb();
  const { id } = kb.addDoc({ title: 'A', content: '内容 A' });
  assert.equal(kb.removeDoc(id), true);
  assert.equal(kb.stats.docs, 0);
  assert.equal(kb.removeDoc(id), false, '重复删除应返回 false');
});

await test('清空知识库', () => {
  const kb = makeKb();
  kb.addDoc({ content: 'a' });
  kb.addDoc({ content: 'b' });
  kb.clear();
  assert.equal(kb.stats.docs, 0);
});

await test('get 能取回正文', () => {
  const kb = makeKb();
  const { id } = kb.addDoc({ title: 'B', content: '这是正文内容' });
  const doc = kb.get(id);
  assert.equal(doc.title, 'B');
  assert.ok(doc.content.includes('这是正文'));
  assert.equal(kb.get('nope'), null);
});

// ══════════════════════════════ 四、检索

await test('核心：检索命中相关片段', () => {
  const kb = makeKb();
  kb.addDoc({ title: '退款政策', content: '购买后七天内可以无理由退款，联系客服办理。' });
  kb.addDoc({ title: '发货说明', content: '下单后 48 小时内发货，偏远地区可能延迟。' });

  const { hits } = kb.search('怎么退款', { topK: 4 });
  assert.ok(hits.length > 0, '应命中退款相关');
  assert.equal(hits[0].title, '退款政策', '最相关的应排第一');
});

await test('无关查询不命中', () => {
  const kb = makeKb();
  kb.addDoc({ title: 'A', content: '关于猫的说明' });
  const { hits } = kb.search('量子物理的波函数', { topK: 4 });
  assert.equal(hits.length, 0);
});

await test('空知识库检索返回空', () => {
  const kb = makeKb();
  const { hits } = kb.search('任何问题');
  assert.deepEqual(hits, []);
});

await test('空查询返回空', () => {
  const kb = makeKb();
  kb.addDoc({ content: '一些内容' });
  assert.deepEqual(kb.search('').hits, []);
  assert.deepEqual(kb.search(null).hits, []);
});

await test('topK 限制返回条数', () => {
  const kb = makeKb();
  // 造多篇都含「测试」的文档
  for (let i = 0; i < 8; i += 1) {
    kb.addDoc({ title: `文档${i}`, content: `测试内容 ${i}` });
  }
  const { hits } = kb.search('测试内容', { topK: 3, minScore: 0 });
  assert.ok(hits.length <= 3, `应不超过 3 条，实际 ${hits.length}`);
});

await test('maxChars 限制注入总量', () => {
  const kb = makeKb();
  for (let i = 0; i < 5; i += 1) {
    kb.addDoc({ title: `D${i}`, content: `重复关键词 测试${'填充'.repeat(100)}` });
  }
  const { hits, usedChars } = kb.search('重复关键词', { topK: 10, minScore: 0, maxChars: 250 });
  assert.ok(usedChars <= 250, `总长度应受限，实际 ${usedChars}`);
  assert.ok(hits.length >= 1, '至少应有一条');
});

await test('多篇文档时按相关度排序', () => {
  const kb = makeKb();
  kb.addDoc({ title: '弱相关', content: '天气 无关内容 天气' });
  kb.addDoc({ title: '强相关', content: '今天天气怎么样 天气 天气 天气' });

  const { hits } = kb.search('今天天气怎么样', { topK: 5, minScore: 0 });
  assert.equal(hits[0].title, '强相关', '更相关的排前面');
});

await test('增删文档后索引会重建（能查到新内容）', () => {
  const kb = makeKb();
  kb.addDoc({ title: '旧', content: '苹果香蕉' });
  kb.search('苹果'); // 触发建索引

  const { id } = kb.addDoc({ title: '新', content: '西瓜葡萄' });
  const { hits } = kb.search('西瓜');
  assert.ok(hits.length > 0, '新增文档应能被查到');
  assert.equal(hits[0].title, '新');

  kb.removeDoc(id);
  assert.equal(kb.search('西瓜').hits.length, 0, '删除后不应再命中');
});

// ══════════════════════════════ 五、注入格式

await test('formatKnowledge 拼装参考文本', () => {
  const text = formatKnowledge([
    { title: '政策', text: '七天内可退', score: 0.9 },
    { title: '说明', text: '48 小时发货', score: 0.5 },
  ]);
  assert.ok(text.includes('参考资料'));
  assert.ok(text.includes('《政策》'));
  assert.ok(text.includes('七天内可退'));
  assert.ok(text.includes('[1]'));
  assert.ok(text.includes('[2]'));
});

await test('无命中时返回空串（调用方据此不注入）', () => {
  assert.equal(formatKnowledge([]), '');
  assert.equal(formatKnowledge(null), '');
});

await test('formatKnowledge 遵守长度上限', () => {
  const hits = Array.from({ length: 10 }, (_, i) => ({
    title: `T${i}`,
    text: '内容'.repeat(200),
    score: 1,
  }));
  const text = formatKnowledge(hits, { maxChars: 300 });
  assert.ok(text.length <= 400, `应受长度上限约束，实际 ${text.length}`);
});

// ══════════════════════════════ 六、持久化

await test('持久化：重启后能读回文档', () => {
  const file = path.join(dataDir, 'kb-persist.json');
  const kb1 = new KnowledgeBase(file);
  kb1.addDoc({ title: '持久化测试', content: '这段内容应该被保存下来' });
  kb1.save();

  const kb2 = new KnowledgeBase(file);
  assert.equal(kb2.stats.docs, 1);
  assert.equal(kb2.list()[0].title, '持久化测试');
});

await test('persist=false 时不落盘', () => {
  const file = path.join(dataDir, 'kb-nopersist.json');
  const kb = new KnowledgeBase(file, { persist: false });
  kb.addDoc({ content: '不应保存' });
  kb.save();
  assert.equal(fs.existsSync(file), false);
});

await test('文件损坏时不崩溃，从空开始', () => {
  const file = path.join(dataDir, 'kb-broken.json');
  fs.writeFileSync(file, '{ 这不是合法 JSON', 'utf8');
  const kb = new KnowledgeBase(file);
  assert.equal(kb.stats.docs, 0);
});

// ══════════════════════════════ 七、HTTP 路由

class MockBot extends EventEmitter {
  requireBot() { return this; }
  isRunning() { return false; }
  getStatus() { return { state: 'stopped', appId: '', configured: false, lastError: null }; }
  getBind() { return { state: 'idle' }; }
}

const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);

async function withServer(fn) {
  const kb = new KnowledgeBase(path.join(dataDir, 'kb-http.json'), { persist: false });
  const srv = createConsoleServer({
    botManager: new MockBot(),
    aiClient: { configured: true, describeMissing: () => [], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    knowledgeBase: kb,
    engine: {},
  });
  const addr = await srv.listen({ port: 0, host: '127.0.0.1' });
  try {
    return await fn(`http://127.0.0.1:${addr.port}`, kb);
  } finally {
    await srv.close();
  }
}

await test('HTTP：添加文档 → 列表 → 详情', async () => {
  await withServer(async (base) => {
    const addRes = await fetch(`${base}/api/knowledge/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '接口测试', content: '这是通过接口添加的文档内容' }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.equal(added.ok, true);
    assert.ok(added.id);

    const list = await (await fetch(`${base}/api/knowledge`)).json();
    assert.equal(list.available, true);
    assert.equal(list.docs.length, 1);

    const detail = await (await fetch(`${base}/api/knowledge/doc?id=${added.id}`)).json();
    assert.ok(detail.doc.content.includes('通过接口添加'));
  });
});

await test('HTTP：空文档内容返回 400', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/knowledge/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', content: '   ' }),
    });
    assert.equal(res.status, 400);
  });
});

await test('HTTP：检索预览返回命中片段', async () => {
  await withServer(async (base) => {
    await fetch(`${base}/api/knowledge/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '退款', content: '七天内可以无理由退款' }),
    });

    const res = await fetch(`${base}/api/knowledge/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '怎么退款' }),
    });
    const out = await res.json();
    assert.equal(out.ok, true);
    assert.ok(out.hits.length > 0);
    assert.equal(out.hits[0].title, '退款');
  });
});

await test('HTTP：删除文档', async () => {
  await withServer(async (base) => {
    const added = await (await fetch(`${base}/api/knowledge/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '要被删除的内容' }),
    })).json();

    const del = await (await fetch(`${base}/api/knowledge/doc?id=${added.id}`, { method: 'DELETE' })).json();
    assert.equal(del.ok, true);

    const list = await (await fetch(`${base}/api/knowledge`)).json();
    assert.equal(list.docs.length, 0);
  });
});

await test('HTTP：清空知识库', async () => {
  await withServer(async (base) => {
    await fetch(`${base}/api/knowledge/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'a' }),
    });
    const del = await (await fetch(`${base}/api/knowledge`, { method: 'DELETE' })).json();
    assert.equal(del.ok, true);
    const list = await (await fetch(`${base}/api/knowledge`)).json();
    assert.equal(list.docs.length, 0);
  });
});

await test('HTTP：未装配知识库时列表返回 available=false', async () => {
  const srv = createConsoleServer({
    botManager: new MockBot(),
    aiClient: { configured: true, describeMissing: () => [], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    engine: {},
  });
  const addr = await srv.listen({ port: 0, host: '127.0.0.1' });
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const list = await (await fetch(`${base}/api/knowledge`)).json();
    assert.equal(list.available, false);

    const res = await fetch(`${base}/api/knowledge/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'x' }),
    });
    assert.equal(res.status, 409);
  } finally {
    await srv.close();
  }
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n知识库自测失败' : '\n知识库自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();