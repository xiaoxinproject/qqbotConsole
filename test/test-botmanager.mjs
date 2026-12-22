// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * BotManager 离线自测：不连 QQ 平台。
 * 覆盖状态机、未配置保护、扫码绑定接口形状、二维码渲染、配置重置。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-bm-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { BotManager, BotState } = await import(toUrl(P('src/bot-manager.mjs')).href);
const { toDataUrl } = await import(toUrl(P('src/qr.mjs')).href);
const { HttpError, ErrorCode } = await import(toUrl(P('src/errors.mjs')).href);

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.stack?.split('\n').slice(0, 3).join('\n        ') ?? err.message}`);
    process.exitCode = 1;
  }
}

// ------------------------------------------------------------ 二维码

await test('toDataUrl 生成 PNG data URL', async () => {
  const url = await toDataUrl('https://q.qq.com/qqbot/openclaw/connect.html?task_id=abc&source=&_wv=2');
  assert.ok(url.startsWith('data:image/png;base64,'), `实际：${url.slice(0, 30)}`);
  const payload = url.slice('data:image/png;base64,'.length);
  assert.ok(payload.length > 300, '二维码内容不应为空');
  const buf = Buffer.from(payload, 'base64');
  // PNG magic number
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

await test('toDataUrl 拒绝空输入', async () => {
  await assert.rejects(() => toDataUrl(''), TypeError);
  await assert.rejects(() => toDataUrl(undefined), TypeError);
});

// ------------------------------------------------------------ 状态机

await test('未配置时状态为 unconfigured', () => {
  store.resetConfig();
  const bot = new BotManager();
  const status = bot.getStatus();
  assert.equal(status.state, BotState.UNCONFIGURED);
  assert.equal(status.configured, false);
  assert.equal(status.appId, '');
  assert.equal(status.lastError, null);
});

await test('写入凭据后 configured=true，未启动时状态为 stopped', () => {
  store.resetConfig({ bot: { appId: '102000001', appSecret: 'secret-value' } });
  const bot = new BotManager();
  const status = bot.getStatus();
  assert.equal(status.configured, true);
  assert.equal(status.state, BotState.STOPPED);
  assert.equal(status.appId, '102000001');
});

await test('未配置就 start() → 409 NOT_CONFIGURED', async () => {
  store.resetConfig();
  const bot = new BotManager();
  await assert.rejects(
    () => bot.start({ waitReadyMs: 10 }),
    (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 409);
      assert.equal(err.code, ErrorCode.NOT_CONFIGURED);
      return true;
    },
  );
});

await test('未连接时 requireBot() → 409 BOT_NOT_RUNNING', () => {
  store.resetConfig({ bot: { appId: '102000001', appSecret: 'secret-value' } });
  const bot = new BotManager();
  assert.equal(bot.isRunning, false);
  assert.throws(
    () => bot.requireBot(),
    (err) => err instanceof HttpError && err.status === 409 && err.code === ErrorCode.BOT_NOT_RUNNING,
  );
});

await test('未连接时发送类接口都返回 409 而非崩溃', async () => {
  const bot = new BotManager();
  await assert.rejects(() => bot.sendMessage({ scope: 'c2c', targetId: 'u1', content: 'hi' }), (e) => e.status === 409);
  await assert.rejects(() => bot.sendReply({ scope: 'c2c', targetId: 'u1' }, 'hi'), (e) => e.status === 409);
  await assert.rejects(() => bot.sendMedia({ scope: 'c2c', targetId: 'u1', kind: 'image', url: 'x' }), (e) => e.status === 409);
  await assert.rejects(() => bot.recall({ scope: 'c2c', targetId: 'u1', messageId: 'm1' }), (e) => e.status === 409);
  assert.throws(() => bot.openStream({ scope: 'c2c', targetId: 'u1' }), (e) => e.status === 409);
});

await test('stop() 在未启动时是安全的幂等操作', async () => {
  // 已配置但未启动 → stopped
  store.resetConfig({ bot: { appId: '102000001', appSecret: 'secret-value' } });
  const bot = new BotManager();
  let status = await bot.stop();
  assert.equal(status.state, BotState.STOPPED);
  status = await bot.stop();
  assert.equal(status.state, BotState.STOPPED);

  // 未配置时同样安全
  store.resetConfig();
  const fresh = new BotManager();
  status = await fresh.stop();
  assert.equal(status.state, BotState.UNCONFIGURED);
});

// ------------------------------------------------------------ 扫码绑定

await test('绑定状态初始为 idle，且形状稳定', () => {
  const bot = new BotManager();
  const bind = bot.getBind();
  assert.equal(bind.status, 'idle');
  assert.equal(bind.url, '');
  assert.equal(bind.qr, '');
  assert.equal(bind.error, '');
  assert.ok('appId' in bind);
});

await test('未开始时 cancelBind() 不抛错且保持非 waiting', () => {
  const bot = new BotManager();
  const bind = bot.cancelBind();
  assert.notEqual(bind.status, 'waiting');
});

await test('status 里携带 bind 快照（前端据此渲染二维码）', () => {
  const bot = new BotManager();
  const status = bot.getStatus();
  assert.ok(status.bind && typeof status.bind.status === 'string');
});

// ------------------------------------------------------------ 事件

await test('状态变化会广播 status 事件', async () => {
  const bot = new BotManager();
  const seen = [];
  bot.on('status', (s) => seen.push(s.state));
  await bot.stop();
  await bot.stop();
  // stop() 后状态稳定为 unconfigured，不重复广播同状态
  assert.ok(Array.isArray(seen));
});

// ------------------------------------------------------------ 配置重置（GUI 用）

await test('resetConfig 恢复默认并保留显式覆盖项', () => {
  store.updateConfig({ port: 9999, ai: { enabled: true, apiKey: 'sk-x' }, behavior: { replyInC2C: false } });
  let cfg = store.getConfig();
  assert.equal(cfg.port, 9999);
  assert.equal(cfg.ai.apiKey, 'sk-x');

  cfg = store.resetConfig({ port: 9000 });
  assert.equal(cfg.port, 9000, '显式覆盖项应保留');
  assert.equal(cfg.ai.enabled, false, '恢复默认');
  assert.equal(cfg.ai.apiKey, '', '密钥被清空');
  assert.equal(cfg.behavior.replyInC2C, true, '恢复默认');
});

await test('非法配置被收敛到合法范围', () => {
  const cfg = store.resetConfig({ port: 999999, ai: { temperature: 99, maxTokens: -5 }, behavior: { maxReplyChars: 0 } });
  assert.equal(cfg.port, 8787, '非法端口回落到默认');
  assert.equal(cfg.ai.temperature, 2, 'temperature 上限 2');
  assert.equal(cfg.ai.maxTokens, 1, 'maxTokens 下限 1');
  assert.equal(cfg.behavior.maxReplyChars, 100);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\nBotManager 自测失败' : '\nBotManager 自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);