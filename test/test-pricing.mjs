// —— 测试根目录（由 import.meta.url 推导）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 模型计价自测：
 *  - 单位换算（元/百万 ↔ 元/千）：差 1000 倍，最容易填错的地方
 *  - findPriceTemplate：精确匹配、前缀匹配、最长前缀优先
 *  - templateToConfig：正确产出可直接写配置的值
 *  - 价格最终能算进费用（estimateCost 串联）
 *  - HTTP：/api/pricing/templates、/api/pricing/match
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-pricing-'));
process.env.QQBOT_DATA_DIR = dataDir;

const {
  toPerK, toPerM, findPriceTemplate, listPriceTemplates, templateToConfig, describePrice,
  PRICE_TEMPLATES, PRICE_SOURCE,
} = await import(toUrl(P('src/pricing.mjs')).href);
const { estimateCost } = await import(toUrl(P('src/ai.mjs')).href);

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

// ══════════════════════════════ 一、单位换算

await test('核心：元/百万 → 元/千（差 1000 倍）', () => {
  // qwen3.8-max 输入 ¥12/M  →  0.012/千
  assert.equal(toPerK(12), 0.012);
  assert.equal(toPerK(0.8), 0.0008);
  assert.equal(toPerK(36), 0.036);
});

await test('核心：元/千 → 元/百万（反向）', () => {
  assert.equal(toPerM(0.012), 12);
  assert.equal(toPerM(0.0008), 0.8);
});

await test('换算往返保持一致', () => {
  for (const v of [0.2, 0.8, 2, 12, 26, 136]) {
    const round = toPerM(toPerK(v));
    assert.ok(Math.abs(round - v) < 1e-6, `${v} 往返后变成 ${round}`);
  }
});

await test('非法输入归零（不产生 NaN）', () => {
  for (const bad of [null, undefined, '', NaN, -1, 'abc']) {
    assert.equal(toPerK(bad), 0, `toPerK(${String(bad)}) 应为 0`);
    assert.equal(toPerM(bad), 0, `toPerM(${String(bad)}) 应为 0`);
  }
});

// ══════════════════════════════ 二、模板匹配

await test('核心：精确匹配模型名', () => {
  const e = findPriceTemplate('qwen3.8-max');
  assert.ok(e);
  assert.equal(e.input, 12);
  assert.equal(e.output, 36);
});

await test('匹配忽略大小写', () => {
  const e = findPriceTemplate('QWEN3.8-MAX');
  assert.ok(e, '大写也应匹配');
  assert.equal(e.model, 'qwen3.8-max');
});

await test('核心：最长前缀优先（不被短名抢走）', () => {
  // qwen3.7-flash 存在，qwen3.7-plus 也存在；
  // 查 qwen3.7-flash-20250101 应命中 flash 而不是别的
  const e = findPriceTemplate('qwen3.7-flash-20250101');
  assert.ok(e);
  assert.equal(e.model, 'qwen3.7-flash');
});

await test('带日期后缀的模型能前缀匹配', () => {
  const e = findPriceTemplate('deepseek-v4.1-flash-1017');
  assert.ok(e);
  // 精确命中自己的模板（不是 flash 的）
  assert.equal(e.model, 'deepseek-v4.1-flash-1017');
});

await test('未知模型返回 null', () => {
  assert.equal(findPriceTemplate('gpt-4o-mini'), null);
  assert.equal(findPriceTemplate('完全不存在的模型'), null);
  assert.equal(findPriceTemplate(''), null);
  assert.equal(findPriceTemplate(null), null);
});

await test('listPriceTemplates 按名字排序且字段完整', () => {
  const list = listPriceTemplates();
  assert.ok(list.length > 0);
  const names = list.map((x) => x.model);
  // 实现用的是 localeCompare（大小写不敏感，适合给人看的下拉框），
  // 这里要用同一个比较器来验证，不能用默认的 ASCII 序 sort()。
  const expected = [...names].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(names, expected, '应按 localeCompare 排序');
  for (const t of list) {
    assert.ok(t.model);
    assert.equal(typeof t.input, 'number');
    assert.equal(typeof t.output, 'number');
  }
});

// ══════════════════════════════ 三、写入配置的值

await test('核心：templateToConfig 产出元/千的配置值', () => {
  const e = findPriceTemplate('qwen3.8-max');
  const cfg = templateToConfig(e);
  assert.equal(cfg.pricePromptPerK, 0.012);
  assert.equal(cfg.priceCompletionPerK, 0.036);
});

await test('可切换到备用档（如闲时价）', () => {
  const e = findPriceTemplate('deepseek-v4.1-flash');
  assert.ok(e.alt, '该模型应有闲时价');

  const busy = templateToConfig(e);
  const idle = templateToConfig(e, { alt: true });
  assert.equal(busy.pricePromptPerK, 0.002, '忙时 2/M → 0.002/K');
  assert.equal(idle.pricePromptPerK, 0.001, '闲时 1/M → 0.001/K');
});

await test('空模板返回 0 而不是崩', () => {
  assert.deepEqual(templateToConfig(null), { pricePromptPerK: 0, priceCompletionPerK: 0 });
});

// ══════════════════════════════ 四、与费用计算串联

await test('核心：模板价格能算出正确费用', () => {
  const e = findPriceTemplate('qwen3.8-max');
  const { pricePromptPerK, priceCompletionPerK } = templateToConfig(e);

  // 1000 输入 + 500 输出
  const cost = estimateCost(
    { promptTokens: 1000, completionTokens: 500 },
    { promptPerK: pricePromptPerK, completionPerK: priceCompletionPerK },
  );
  // 1 * 0.012 + 0.5 * 0.036 = 0.012 + 0.018 = 0.03
  assert.ok(Math.abs(cost - 0.03) < 1e-9, `应约 0.03 元，实际 ${cost}`);
});

await test('用万元/百万做单位会差 1000 倍（防回归）', () => {
  const e = findPriceTemplate('qwen3.8-max');
  const correct = templateToConfig(e);
  const wrong = { pricePromptPerK: e.input, priceCompletionPerK: e.output }; // 直接把 /M 当 /K

  const usage = { promptTokens: 1000, completionTokens: 500 };
  const c1 = estimateCost(usage, { promptPerK: correct.pricePromptPerK, completionPerK: correct.priceCompletionPerK });
  const c2 = estimateCost(usage, { promptPerK: wrong.pricePromptPerK, completionPerK: wrong.priceCompletionPerK });
  assert.ok(Math.abs(c2 / c1 - 1000) < 1, '错误用法应恰好大 1000 倍');
});

await test('价格为 0 时不算费用', () => {
  assert.equal(estimateCost({ promptTokens: 1000, completionTokens: 500 }, { promptPerK: 0, completionPerK: 0 }), 0);
});

// ══════════════════════════════ 五、描述与元数据

await test('describePrice 生成可读描述', () => {
  const e = findPriceTemplate('qwen3.8-max');
  const d = describePrice(e);
  assert.match(d, /输入/);
  assert.match(d, /输出/);
  assert.match(d, /¥12/);
});

await test('带 note 的模型描述里含说明', () => {
  const e = findPriceTemplate('qwen3.7-plus');
  const d = describePrice(e);
  assert.match(d, /256k/);
});

await test('PRICE_SOURCE 标注了来源与抓取时间', () => {
  assert.match(PRICE_SOURCE.url, /qianwenai\.com/);
  assert.ok(PRICE_SOURCE.fetchedAt);
  assert.equal(PRICE_SOURCE.unit, 'perM');
});

await test('模板里所有价格都是「元/百万」量级（非 /千）', () => {
  // 断言合理性：/M 的价格不该出现 0.0008 这种 /K 量级的数
  for (const t of PRICE_TEMPLATES) {
    assert.ok(t.input >= 0.01, `${t.model} 输入价 ${t.input} 太小，疑似误用 /K 单位`);
    assert.ok(t.output >= 0.01, `${t.model} 输出价 ${t.output} 太小`);
  }
});

// ══════════════════════════════ 六、HTTP 接口

class MockBot extends EventEmitter {
  requireBot() { return this; }
  isRunning() { return false; }
  getStatus() { return { state: 'stopped', appId: '', configured: false, lastError: null }; }
  getBind() { return { state: 'idle' }; }
}

const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);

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

const json = (res) => res.json();

await test('HTTP：GET /api/pricing/templates 返回模板与来源', async () => {
  store.resetConfig({ ai: { model: 'qwen3.8-max', pricePromptPerK: 0, priceCompletionPerK: 0 } });

  await withServer(async (base) => {
    const out = await json(await fetch(`${base}/api/pricing/templates`));
    assert.ok(Array.isArray(out.templates));
    assert.ok(out.templates.length > 0);
    assert.match(out.source.url, /qianwenai/);
    assert.equal(out.current, 'qwen3.8-max');
    assert.deepEqual(out.currentPrice, { promptPerK: 0, completionPerK: 0 });
  });
});

await test('核心：POST /api/pricing/match 返回已换算的 perK', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/pricing/match`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.8-max' }),
    });
    assert.equal(res.status, 200);
    const out = await json(res);

    assert.equal(out.matched, true);
    assert.equal(out.model, 'qwen3.8-max');
    // 原样给 /M
    assert.equal(out.perM.input, 12);
    assert.equal(out.perM.output, 36);
    // 换算后的 /K，前端直接写入
    assert.equal(out.perK.promptPerK, 0.012);
    assert.equal(out.perK.completionPerK, 0.036);
  });
});

await test('HTTP：未匹配的模型返回 matched=false', async () => {
  await withServer(async (base) => {
    const out = await json(await fetch(`${base}/api/pricing/match`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini' }),
    }));
    assert.equal(out.matched, false);
  });
});

await test('HTTP：缺少 model 返回 400', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/pricing/match`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });
});

await test('核心：自定义价格能保存并读回', async () => {
  await withServer(async (base) => {
    // 用户手动填自己谈的价格
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ai: { pricePromptPerK: 0.005, priceCompletionPerK: 0.015 } }),
    });
    assert.equal(res.status, 200);

    const cfg = store.getConfig();
    assert.equal(cfg.ai.pricePromptPerK, 0.005);
    assert.equal(cfg.ai.priceCompletionPerK, 0.015);

    // 读回来的也应是这个值（不是被归一化吃掉）
    const pub = (await json(await fetch(`${base}/api/config`))).config;
    assert.equal(pub.ai.pricePromptPerK, 0.005);
    assert.equal(pub.ai.priceCompletionPerK, 0.015);
  });
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n模型计价自测失败' : '\n模型计价自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();