// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 模块自检：真实 import 每个 src 模块，捕获「导入了不存在的符号」这类
 * 链接期错误（ESM 会在 import 时立刻抛 SyntaxError）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-imp-'));
process.env.QQBOT_DATA_DIR = dataDir;

const SRC = P('src');
const modules = fs.readdirSync(SRC).filter((f) => f.endsWith('.mjs')).sort();

const results = [];
const loaded = {};

for (const file of modules) {
  try {
    loaded[file] = await import(toUrl(path.join(SRC, file)).href);
    results.push(`  PASS  导入 ${file}`);
  } catch (err) {
    results.push(`  FAIL  导入 ${file}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

/** 每个模块都必须提供的导出（签字式检查：缺一个就算失败） */
const EXPECTED_EXPORTS = {
  'ai.mjs': ['AiClient', 'AiError', 'describeAiError'],
  'bot-manager.mjs': ['BotManager', 'BotState'],
  'config.mjs': ['DATA_DIR', 'ROOT', 'PUBLIC_DIR', 'DEFAULT_CONFIG', 'deepMerge', 'normalizeConfig', 'maskSecret', 'publicConfig'],
  'errors.mjs': ['HttpError', 'ErrorCode', 'badRequest', 'notConfigured', 'classifyError', 'fromBotError', 'fromAiError', 'toHttpError'],
  'image.mjs': ['fetchMeme', 'findImageUrl', 'sniffImageType', 'ImageError'],
  'qr.mjs': ['toDataUrl'],
  'reply-engine.mjs': ['ReplyEngine', 'splitText', 'stripMentions', 'stripFakeTags', 'extractImageRequests', 'keywordFromToolCall', 'isImageToolCall', 'SEND_IMAGE_TOOL'],
  'server.mjs': ['createConsoleServer'],
  'store.mjs': ['store', 'MESSAGE_BUFFER_LIMIT'],
};

for (const [file, names] of Object.entries(EXPECTED_EXPORTS)) {
  const mod = loaded[file];
  if (!mod) {
    results.push(`  FAIL  ${file} 未成功导入，跳过导出检查`);
    process.exitCode = 1;
    continue;
  }
  const missing = names.filter((n) => !(n in mod));
  if (missing.length) {
    results.push(`  FAIL  ${file} 缺少导出：${missing.join(', ')}`);
    process.exitCode = 1;
  } else {
    results.push(`  PASS  ${file} 导出齐全（${names.length} 个）`);
  }
}

// 交叉检查：跨模块引用到的符号确实存在
const { store } = loaded['store.mjs'] ?? {};
if (store) {
  try {
    assert.equal(typeof store.resetConfig, 'function', 'store.resetConfig 必须存在');
    assert.equal(typeof store.updateConfig, 'function', 'store.updateConfig 必须存在');
    assert.equal(typeof store.flush, 'function', 'store.flush 必须存在');
    assert.equal(typeof store.getConversations, 'function');
    assert.equal(typeof store.listMessages, 'function');
    results.push('  PASS  store 对外方法齐全（resetConfig/updateConfig/flush/…）');
  } catch (err) {
    results.push(`  FAIL  store 方法检查：${err.message}`);
    process.exitCode = 1;
  }
}

// BotManager 实例化 + 状态接口真实可用
try {
  const { BotManager } = loaded['bot-manager.mjs'];
  const bot = new BotManager();
  const status = bot.getStatus();
  assert.ok(typeof status.state === 'string');
  assert.ok(typeof status.configured === 'boolean');
  assert.ok(status.bind && typeof status.bind.status === 'string');
  // 广播接口存在（回复引擎依赖）
  for (const event of ['status', 'bind', 'log', 'message', 'interaction']) {
    assert.equal(typeof bot.emit, 'function');
  }
  results.push('  PASS  BotManager 可实例化且 getStatus 形状正确');
} catch (err) {
  results.push(`  FAIL  BotManager 检查：${err.message}`);
  process.exitCode = 1;
}

// 回复引擎能在「未启动机器人 + 未配置 AI」下安全构造
try {
  const { ReplyEngine } = loaded['reply-engine.mjs'];
  const { BotManager } = loaded['bot-manager.mjs'];
  const { AiClient } = loaded['ai.mjs'];
  const bot = new BotManager();
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient: new AiClient(() => store.getConfig().ai),
    events: {},
  });
  assert.ok(engine, '引擎应当构造成功');
  results.push('  PASS  ReplyEngine 可构造（依赖注入完整）');
} catch (err) {
  results.push(`  FAIL  ReplyEngine 检查：${err.message}`);
  process.exitCode = 1;
}

// 控制台服务器可构造
try {
  const { createConsoleServer } = loaded['server.mjs'];
  const { BotManager } = loaded['bot-manager.mjs'];
  const { AiClient } = loaded['ai.mjs'];
  const bot = new BotManager();
  const console_ = createConsoleServer({
    botManager: bot,
    aiClient: new AiClient(() => store.getConfig().ai),
    engine: null,
  });
  assert.equal(typeof console_.listen, 'function');
  assert.equal(typeof console_.broadcast, 'function');
  assert.equal(typeof console_.close, 'function');
  results.push('  PASS  createConsoleServer 可构造且接口齐全');
} catch (err) {
  results.push(`  FAIL  createConsoleServer 检查：${err.message}`);
  process.exitCode = 1;
}

store.flush?.();
results.push('');
results.push(process.exitCode ? '模块自检失败' : '模块自检全部通过');
console.log(results.join('\n'));
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();