// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 配置归一化自测：重点验证本次新增的 images.engine 与 imageGen 段。
 * 必须在隔离的 QQBOT_DATA_DIR 下运行（不碰用户的 data/）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cfgcheck-'));
process.env.QQBOT_DATA_DIR = dir;

const mod = await import(toUrl(P('src/config.mjs')).href);
const { DEFAULT_CONFIG, normalizeConfig, deepMerge, publicConfig } = mod;
const { store } = await import(toUrl(P('src/store.mjs')).href);

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

console.log(`测试数据目录：${dir}\n`);

// ── 默认值
test('默认值：images.engine=auto、imageGen.model=qwen-image-3.0', () => {
  assert.equal(DEFAULT_CONFIG.images.engine, 'auto');
  assert.equal(DEFAULT_CONFIG.imageGen.model, 'qwen-image-3.0');
  assert.equal(DEFAULT_CONFIG.imageGen.size, '1024*1024');
  assert.equal(DEFAULT_CONFIG.imageGen.fallbackToSearch, true);
});

// ── 归一化：合法值保留
test('归一化：三种 engine 都保留', () => {
  for (const engine of ['search', 'generate', 'auto']) {
    const cfg = normalizeConfig(deepMerge(DEFAULT_CONFIG, { images: { engine } }));
    assert.equal(cfg.images.engine, engine, `engine=${engine}`);
  }
});

test('归一化：非法 engine 回落到 auto', () => {
  for (const bad of ['foo', '', null, 123, undefined]) {
    const cfg = normalizeConfig(deepMerge(DEFAULT_CONFIG, { images: { engine: bad } }));
    assert.equal(cfg.images.engine, 'auto', `engine=${JSON.stringify(bad)}`);
  }
});

test('归一化：imageGen 模型名保留、空值回落', () => {
  const kept = normalizeConfig(deepMerge(DEFAULT_CONFIG, { imageGen: { model: 'qwen-image-3.0-pro' } }));
  assert.equal(kept.imageGen.model, 'qwen-image-3.0-pro');

  const empty = normalizeConfig(deepMerge(DEFAULT_CONFIG, { imageGen: { model: '' } }));
  assert.equal(empty.imageGen.model, 'qwen-image-3.0', '空模型名应回落默认');
});

test('归一化：imageGen.timeoutMs 越界被钳制到 10s~600s', () => {
  const tooBig = normalizeConfig(deepMerge(DEFAULT_CONFIG, { imageGen: { timeoutMs: 9999999 } }));
  assert.equal(tooBig.imageGen.timeoutMs, 600000);
  const tooSmall = normalizeConfig(deepMerge(DEFAULT_CONFIG, { imageGen: { timeoutMs: 1 } }));
  assert.equal(tooSmall.imageGen.timeoutMs, 10000);
  const ok = normalizeConfig(deepMerge(DEFAULT_CONFIG, { imageGen: { timeoutMs: 90000 } }));
  assert.equal(ok.imageGen.timeoutMs, 90000);
});

test('归一化：imageGen 布尔字段被强制为布尔', () => {
  const cfg = normalizeConfig(deepMerge(DEFAULT_CONFIG, { imageGen: { fallbackToSearch: 0, notifyWhileGenerating: 1 } }));
  assert.equal(cfg.imageGen.fallbackToSearch, false);
  assert.equal(cfg.imageGen.notifyWhileGenerating, true);
});

test('回归：老配置（没有 images.engine / imageGen 段）也能补全默认值', () => {
  const legacy = { port: 8788, images: { enabled: true, source: 'baidu' } }; // 没有任何新字段
  const cfg = normalizeConfig(legacy);
  assert.equal(cfg.images.engine, 'auto', '缺失时应有默认值');
  assert.ok(cfg.imageGen, '应补出 imageGen 段');
  assert.equal(cfg.imageGen.model, 'qwen-image-3.0');
  assert.equal(cfg.images.source, 'baidu', '原有字段应保留');
  assert.equal(cfg.port, 8788);
});

test('回归：images 其余字段不受影响', () => {
  const cfg = normalizeConfig(deepMerge(DEFAULT_CONFIG, {
    images: { enabled: false, source: 'bing', maxBytes: 1024 * 1024, protocolFallback: false, followUp: false },
  }));
  assert.equal(cfg.images.enabled, false);
  assert.equal(cfg.images.source, 'bing');
  assert.equal(cfg.images.maxBytes, 1024 * 1024);
  assert.equal(cfg.images.protocolFallback, false);
  assert.equal(cfg.images.followUp, false);
  assert.equal(cfg.images.engine, 'auto');
});

// ── 落盘往返
test('落盘往返：写入 store 后重新读回，新字段不丢', () => {
  store.resetConfig({
    images: { engine: 'generate' },
    imageGen: { model: 'qwen-image-3.0-pro', size: '1280*720', fallbackToSearch: false },
  });
  store.flush();

  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(raw.images.engine, 'generate');
  assert.equal(raw.imageGen.model, 'qwen-image-3.0-pro');
  assert.equal(raw.imageGen.size, '1280*720');
  assert.equal(raw.imageGen.fallbackToSearch, false);

  const back = store.getConfig();
  assert.equal(back.images.engine, 'generate');
  assert.equal(back.imageGen.model, 'qwen-image-3.0-pro');
});

test('脱敏：publicConfig 不含 API Key，但包含新配置', () => {
  const pub = publicConfig({ ...DEFAULT_CONFIG, ai: { ...DEFAULT_CONFIG.ai, apiKey: 'sk-secret-123' } });
  assert.equal(pub.ai.apiKey, '', 'apiKey 不应明文回传');
  assert.ok(!JSON.stringify(pub).includes('sk-secret-123'), '整体不应出现明文密钥');
  assert.equal(pub.images.engine, 'auto');
  assert.equal(pub.imageGen.model, 'qwen-image-3.0');
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n配置自测失败' : '\n配置自测全部通过');
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();