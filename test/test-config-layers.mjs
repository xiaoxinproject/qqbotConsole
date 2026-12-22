// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 配置分层自测（#11 会话级配置 + #8 多提供商 + #10 人格库基础）：
 *  - getEffectiveConfig：无覆盖时就是全局配置
 *  - 会话覆盖生效（某群单独换模型）
 *  - 人格覆盖 systemPrompt / 提供商 / 温度
 *  - 提供商展开成 baseUrl / apiKey / model
 *  - 优先级：会话 > 人格 > 全局
 *  - 归一化：providers/personas 去重、非法 providerId 自动清空
 *  - PlaygroundStore 兼容（沙盒不能崩）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cfglayer-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { normalizeConfig, DEFAULT_CONFIG } = await import(toUrl(P('src/config.mjs')).href);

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

const C2C = 'c2c:user-a';
const GROUP = 'group:group-b';

/** 重置成一份干净的基线配置 */
function reset(over = {}) {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: '全局人设',
      temperature: 0.7,
      providers: [],
      providerId: '',
    },
    personas: [],
    activePersonaId: '',
    ...over,
  });
}

// ══════════════════════════════ 一、基础：无覆盖时等于全局

await test('无会话覆盖时，getEffectiveConfig 返回全局配置', () => {
  reset();
  const eff = store.getEffectiveConfig(C2C);
  assert.equal(eff.ai.model, 'global-model');
  assert.equal(eff.ai.baseUrl, 'https://global.invalid/v1');
  assert.equal(eff.ai.systemPrompt, '全局人设');
});

await test('不传 convId 时也能工作（等价于全局解析）', () => {
  reset();
  const eff = store.getEffectiveConfig();
  assert.equal(eff.ai.model, 'global-model');
});

await test('无覆盖时返回的是全局配置本身（不重复构造，性能考虑）', () => {
  reset();
  const base = store.getConfig();
  const eff = store.getEffectiveConfig(C2C);
  // 没有 persona / provider 时应当直接复用，避免每次消息都深拷贝
  assert.equal(eff, base);
});

// ══════════════════════════════ 二、会话级覆盖

await test('核心：会话覆盖可单独换模型（某群用别的模型）', () => {
  reset();
  store.setConvOverrides(GROUP, { ai: { model: 'group-model' } });

  const groupCfg = store.getEffectiveConfig(GROUP);
  const c2cCfg = store.getEffectiveConfig(C2C);

  assert.equal(groupCfg.ai.model, 'group-model', '该群应使用自己的模型');
  assert.equal(groupCfg.ai.baseUrl, 'https://global.invalid/v1', '未覆盖的字段应继承全局');
  assert.equal(c2cCfg.ai.model, 'global-model', '其他会话不受影响');
});

await test('会话覆盖可关掉某个能力（该群不发图）', () => {
  reset();
  store.setConvOverrides(GROUP, { images: { enabled: false } });

  assert.equal(store.getEffectiveConfig(GROUP).images.enabled, false);
  assert.equal(store.getEffectiveConfig(C2C).images.enabled, true, '其他会话仍开启');
});

await test('会话覆盖的值也会被归一化（非法值被收敛）', () => {
  reset();
  store.setConvOverrides(GROUP, { ai: { temperature: 99 } });
  const eff = store.getEffectiveConfig(GROUP);
  assert.ok(eff.ai.temperature <= 2, `温度应被 clamp 到 2 以内，实际 ${eff.ai.temperature}`);
});

await test('清除覆盖后回到全局值', () => {
  reset();
  store.setConvOverrides(GROUP, { ai: { model: 'tmp-model' } });
  assert.equal(store.getEffectiveConfig(GROUP).ai.model, 'tmp-model');

  store.clearConvOverrides(GROUP);
  assert.equal(store.getEffectiveConfig(GROUP).ai.model, 'global-model');
});

await test('getConvOverrides 未设置时返回空对象（不是 undefined）', () => {
  reset();
  const ov = store.getConvOverrides(C2C);
  assert.deepEqual(ov, {});
});

await test('给还没聊过的会话设覆盖不会崩（自动建占位）', () => {
  reset();
  const fresh = 'group:never-chatted';
  assert.equal(store.setConvOverrides(fresh, { ai: { model: 'x-model' } }), true);
  assert.equal(store.getEffectiveConfig(fresh).ai.model, 'x-model');
});

// ══════════════════════════════ 三、多提供商

await test('核心：选中提供商后，baseUrl / apiKey / model 被展开', () => {
  reset({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: 'p',
      providers: [
        { id: 'ds', label: 'DeepSeek', baseUrl: 'https://ds.invalid/v1', apiKey: 'sk-ds', model: 'deepseek-chat' },
      ],
      providerId: 'ds',
    },
  });

  const eff = store.getEffectiveConfig(C2C);
  assert.equal(eff.ai.baseUrl, 'https://ds.invalid/v1');
  assert.equal(eff.ai.apiKey, 'sk-ds');
  assert.equal(eff.ai.model, 'deepseek-chat');
});

await test('提供商的空字段会回落到全局直连配置', () => {
  reset({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: 'p',
      // 只给了 baseUrl，key 和 model 留空
      providers: [{ id: 'partial', baseUrl: 'https://partial.invalid/v1', apiKey: '', model: '' }],
      providerId: 'partial',
    },
  });
  const eff = store.getEffectiveConfig(C2C);
  assert.equal(eff.ai.baseUrl, 'https://partial.invalid/v1');
  assert.equal(eff.ai.apiKey, 'sk-global', '空 apiKey 应继承全局');
  assert.equal(eff.ai.model, 'global-model', '空 model 应继承全局');
});

await test('会话可覆盖 providerId，实现「某群用某家」', () => {
  reset({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: 'p',
      providers: [
        { id: 'a', baseUrl: 'https://a.invalid/v1', apiKey: 'sk-a', model: 'model-a' },
        { id: 'b', baseUrl: 'https://b.invalid/v1', apiKey: 'sk-b', model: 'model-b' },
      ],
      providerId: 'a',
    },
  });

  assert.equal(store.getEffectiveConfig(C2C).ai.model, 'model-a');

  store.setConvOverrides(GROUP, { ai: { providerId: 'b' } });
  assert.equal(store.getEffectiveConfig(GROUP).ai.model, 'model-b', '该群应用提供商 b');
  assert.equal(store.getEffectiveConfig(C2C).ai.model, 'model-a', '其他会话仍用 a');
});

await test('归一化：providerId 指向不存在的提供商时自动清空', () => {
  const cfg = normalizeConfig({
    ...DEFAULT_CONFIG,
    ai: { ...DEFAULT_CONFIG.ai, providers: [], providerId: 'ghost' },
  });
  assert.equal(cfg.ai.providerId, '', '不存在的提供商应清空，回落到直连配置');
});

await test('归一化：providers 去重 id、丢弃空项', () => {
  const cfg = normalizeConfig({
    ...DEFAULT_CONFIG,
    ai: {
      ...DEFAULT_CONFIG.ai,
      providers: [
        { id: 'dup', baseUrl: 'https://first.invalid/v1', model: 'm1' },
        { id: 'dup', baseUrl: 'https://second.invalid/v1', model: 'm2' },
        { id: 'empty' }, // 没地址没模型 → 丢弃
      ],
    },
  });
  assert.equal(cfg.ai.providers.length, 1, '重复 id 与空项都应被去掉');
  assert.equal(cfg.ai.providers[0].baseUrl, 'https://first.invalid/v1', '保留第一个');
});

// ══════════════════════════════ 四、人格库

await test('核心：激活人格后 systemPrompt 被替换', () => {
  reset({
    personas: [
      { id: 'cat', name: '猫咪娘', prompt: '你是猫咪娘，说话带喵。' },
      { id: 'robot', name: '冷面机器人', prompt: '你是冷面机器人。' },
    ],
    activePersonaId: 'cat',
  });

  const eff = store.getEffectiveConfig(C2C);
  assert.equal(eff.ai.systemPrompt, '你是猫咪娘，说话带喵。');
});

await test('未激活人格时沿用全局 systemPrompt（向后兼容）', () => {
  reset({ personas: [{ id: 'cat', name: '猫', prompt: '喵' }], activePersonaId: '' });
  assert.equal(store.getEffectiveConfig(C2C).ai.systemPrompt, '全局人设');
});

await test('会话可单独绑定人格（不同群不同人设）', () => {
  reset({
    personas: [
      { id: 'cat', name: '猫咪娘', prompt: '喵喵喵' },
      { id: 'robot', name: '机器人', prompt: '哔哔哔' },
    ],
    activePersonaId: 'cat',
  });

  store.setConvOverrides(GROUP, { activePersonaId: 'robot' });
  assert.equal(store.getEffectiveConfig(C2C).ai.systemPrompt, '喵喵喵');
  assert.equal(store.getEffectiveConfig(GROUP).ai.systemPrompt, '哔哔哔');
});

await test('人格可带自己的提供商', () => {
  reset({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: 'p',
      providers: [{ id: 'fast', baseUrl: 'https://fast.invalid/v1', apiKey: 'sk-fast', model: 'fast-model' }],
      providerId: '',
    },
    personas: [{ id: 'p1', name: '快模型人格', prompt: 'hi', providerId: 'fast' }],
    activePersonaId: 'p1',
  });

  const eff = store.getEffectiveConfig(C2C);
  assert.equal(eff.ai.model, 'fast-model', '人格指定的提供商应生效');
});

await test('人格可带自己的温度（-1 表示不覆盖）', () => {
  reset({
    personas: [
      { id: 'cold', name: '冷静', prompt: 'p', temperature: 0.1 },
      { id: 'none', name: '不设', prompt: 'p', temperature: -1 },
    ],
    activePersonaId: 'cold',
  });
  assert.equal(store.getEffectiveConfig(C2C).ai.temperature, 0.1);

  store.resetConfig({ activePersonaId: 'none' });
  assert.equal(store.getEffectiveConfig(C2C).ai.temperature, 0.7, '-1 表示沿用全局温度');
});

await test('归一化：personas 去重、空名字被丢弃', () => {
  const cfg = normalizeConfig({
    ...DEFAULT_CONFIG,
    personas: [
      { id: 'a', name: '甲', prompt: 'p' },
      { id: 'a', name: '甲重复', prompt: 'p' },
      { id: 'b', name: '', prompt: 'p' },
    ],
  });
  assert.equal(cfg.personas.length, 1);
  assert.equal(cfg.personas[0].name, '甲');
});

// ══════════════════════════════ 五、优先级

await test('核心：优先级 会话 > 人格 > 全局', () => {
  reset({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: '全局',
      providers: [
        { id: 'persona-provider', baseUrl: 'https://pp.invalid/v1', apiKey: 'sk-pp', model: 'persona-model' },
        { id: 'conv-provider', baseUrl: 'https://cp.invalid/v1', apiKey: 'sk-cp', model: 'conv-model' },
      ],
      providerId: '',
    },
    personas: [{ id: 'p1', name: '人格', prompt: '人格人设', providerId: 'persona-provider' }],
    activePersonaId: 'p1',
  });

  // 只有人格：用人格的提供商
  assert.equal(store.getEffectiveConfig(C2C).ai.model, 'persona-model');

  // 会话覆盖了提供商 → 会话赢
  store.setConvOverrides(GROUP, { ai: { providerId: 'conv-provider' } });
  assert.equal(store.getEffectiveConfig(GROUP).ai.model, 'conv-model', '会话级应覆盖人格');
});

await test('会话可同时覆盖人格与模型（互不干扰）', () => {
  reset({
    personas: [
      { id: 'cat', name: '猫', prompt: '喵' },
    ],
    activePersonaId: 'cat',
  });
  store.setConvOverrides(GROUP, { ai: { model: 'special-model' } });

  const eff = store.getEffectiveConfig(GROUP);
  assert.equal(eff.ai.model, 'special-model');
  assert.equal(eff.ai.systemPrompt, '喵', '人格仍生效');
});

// ══════════════════════════════ 六、沙盒兼容

await test('PlaygroundStore 具备会话配置接口（否则沙盒会崩）', async () => {
  const { PlaygroundStore, Playground } = await import(toUrl(P('src/playground.mjs')).href);
  const pgStore = new PlaygroundStore({ persist: false });

  for (const m of ['getEffectiveConfig', 'getConvOverrides', 'setConvOverrides', 'clearConvOverrides']) {
    assert.equal(typeof pgStore[m], 'function', `缺少 ${m}`);
  }
  const eff = pgStore.getEffectiveConfig('c2c:sandbox-user');
  assert.ok(eff?.ai, '应能拿到生效配置');
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n配置分层自测失败' : '\n配置分层自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();