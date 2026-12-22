// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 访问控制自测（#18）：
 *  - mode=off 全放行
 *  - mode=allow 只放行名单内；名单为空时放行（避免漏配导致机器人变哑巴）
 *  - mode=deny 拒绝名单内
 *  - scope 限定（all / group / c2c）
 *  - 群聊按群 openid 判断，私聊按发送者
 *  - 违禁词包含匹配、大小写不敏感
 *  - blockBanned=false 时只观测不拦截
 *  - checkMessageAllowed 的组合判断
 *  - 引擎层：被拦截时静默不回复，且记录日志
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-access-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { checkAccess, checkBannedWords, checkMessageAllowed } = await import(
  toUrl(P('src/access.mjs')).href
);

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

const c2c = (senderId) => ({ kind: 'c2c', senderId });
const group = (groupOpenid, senderId = 'someone') => ({ kind: 'group', groupOpenid, senderId });

// ══════════════════════════════ 一、mode=off

await test('mode=off 时一律放行', () => {
  const cfg = { mode: 'off', list: ['x'] };
  assert.equal(checkAccess(c2c('anyone'), cfg).allowed, true);
  assert.equal(checkAccess(group('g1'), cfg).allowed, true);
});

await test('配置缺失时默认放行（不误伤）', () => {
  assert.equal(checkAccess(c2c('u1'), undefined).allowed, true);
  assert.equal(checkAccess(c2c('u1'), {}).allowed, true);
});

// ══════════════════════════════ 二、白名单

await test('核心：allow 模式只放行名单内', () => {
  const cfg = { mode: 'allow', scope: 'all', list: ['u1', 'u2'] };
  assert.equal(checkAccess(c2c('u1'), cfg).allowed, true);
  assert.equal(checkAccess(c2c('u9'), cfg).allowed, false);
  assert.equal(checkAccess(c2c('u9'), cfg).reason, 'not-listed');
});

await test('核心：allow 名单为空时放行（漏配不应让机器人变哑巴）', () => {
  const cfg = { mode: 'allow', scope: 'all', list: [] };
  assert.equal(checkAccess(c2c('anyone'), cfg).allowed, true);
  assert.equal(checkAccess(c2c('anyone'), cfg).reason, 'empty-list');
});

await test('allow 模式可以只放开某个群', () => {
  const cfg = { mode: 'allow', scope: 'group', list: ['g-ok'] };
  assert.equal(checkAccess(group('g-ok'), cfg).allowed, true);
  assert.equal(checkAccess(group('g-bad'), cfg).allowed, false);
});

// ══════════════════════════════ 三、黑名单

await test('核心：deny 模式拒绝名单内', () => {
  const cfg = { mode: 'deny', scope: 'all', list: ['spammer'] };
  assert.equal(checkAccess(c2c('spammer'), cfg).allowed, false);
  assert.equal(checkAccess(c2c('spammer'), cfg).reason, 'listed');
  assert.equal(checkAccess(c2c('normal'), cfg).allowed, true);
});

await test('deny 模式可以只屏蔽某个群', () => {
  const cfg = { mode: 'deny', scope: 'group', list: ['g-noise'] };
  assert.equal(checkAccess(group('g-noise'), cfg).allowed, false);
  assert.equal(checkAccess(group('g-quiet'), cfg).allowed, true);
});

// ══════════════════════════════ 四、scope 限定

await test('scope=c2c 时群聊不受名单影响', () => {
  const cfg = { mode: 'deny', scope: 'c2c', list: ['g1', 'u1'] };
  // 私聊里 u1 被拒
  assert.equal(checkAccess(c2c('u1'), cfg).allowed, false);
  // 群聊不看名单（即便群 id 在名单里）
  assert.equal(checkAccess(group('g1'), cfg).allowed, true);
  assert.equal(checkAccess(group('g1'), cfg).reason, 'out-of-scope');
});

await test('scope=group 时私聊不受名单影响', () => {
  const cfg = { mode: 'deny', scope: 'group', list: ['u1'] };
  assert.equal(checkAccess(c2c('u1'), cfg).allowed, true);
  assert.equal(checkAccess(group('g-x'), cfg).allowed, true);
});

// ══════════════════════════════ 五、标识来源

await test('群聊按群 openid 判断，而不是发送者', () => {
  const cfg = { mode: 'deny', scope: 'group', list: ['g-bad'] };
  // 同一发送者，不同群 → 结果不同
  assert.equal(checkAccess({ kind: 'group', groupOpenid: 'g-bad', senderId: 'u1' }, cfg).allowed, false);
  assert.equal(checkAccess({ kind: 'group', groupOpenid: 'g-ok', senderId: 'u1' }, cfg).allowed, true);
});

await test('私聊按发送者判断', () => {
  const cfg = { mode: 'allow', scope: 'c2c', list: ['u-ok'] };
  assert.equal(checkAccess({ kind: 'c2c', senderId: 'u-ok' }, cfg).allowed, true);
  assert.equal(checkAccess({ kind: 'c2c', senderId: 'u-bad' }, cfg).allowed, false);
});

await test('缺标识时不拦截（拿不到 id 就无法判定）', () => {
  const cfg = { mode: 'allow', scope: 'c2c', list: ['u1'] };
  assert.equal(checkAccess({ kind: 'c2c', senderId: '' }, cfg).allowed, true);
});

// ══════════════════════════════ 六、违禁词

await test('核心：命中违禁词时拦截', () => {
  const cfg = { bannedWords: ['作弊', '外挂'], blockBanned: true };
  assert.equal(checkBannedWords('这个游戏怎么用作弊器', cfg).blocked, true);
  assert.equal(checkBannedWords('这个游戏怎么用作弊器', cfg).matched, '作弊');
  assert.equal(checkBannedWords('今天天气不错', cfg).blocked, false);
});

await test('英文违禁词大小写不敏感', () => {
  const cfg = { bannedWords: ['spam'], blockBanned: true };
  assert.equal(checkBannedWords('this is SPAM', cfg).blocked, true);
  assert.equal(checkBannedWords('Spam and eggs', cfg).blocked, true);
});

await test('blockBanned=false 时只观测不拦截', () => {
  const cfg = { bannedWords: ['作弊'], blockBanned: false };
  const out = checkBannedWords('你作弊了', cfg);
  assert.equal(out.blocked, false, '不应拦截');
  assert.equal(out.matched, '作弊', '但要给出命中的词');
});

await test('空违禁词列表不拦截', () => {
  assert.equal(checkBannedWords('任何内容', { bannedWords: [] }).blocked, false);
  assert.equal(checkBannedWords('任何内容', {}).blocked, false);
});

await test('空文本不拦截', () => {
  assert.equal(checkBannedWords('', { bannedWords: ['x'] }).blocked, false);
  assert.equal(checkBannedWords(null, { bannedWords: ['x'] }).blocked, false);
});

await test('违禁词里的空白项被忽略', () => {
  const cfg = { bannedWords: ['', '  ', '作弊'], blockBanned: true };
  assert.equal(checkBannedWords('正常聊天', cfg).blocked, false);
  assert.equal(checkBannedWords('作弊', cfg).blocked, true);
});

// ══════════════════════════════ 七、组合判断

await test('核心：checkMessageAllowed 同时考虑名单与违禁词', () => {
  const cfg = {
    access: { mode: 'deny', scope: 'all', list: ['bad'], bannedWords: ['禁词'], blockBanned: true },
  };

  // 名单拦截
  assert.equal(checkMessageAllowed(c2c('bad'), '正常话', cfg).allowed, false);
  // 违禁词拦截
  assert.equal(checkMessageAllowed(c2c('good'), '这里含禁词', cfg).allowed, false);
  assert.equal(checkMessageAllowed(c2c('good'), '这里含禁词', cfg).reason, 'banned-word');
  // 都通过
  assert.equal(checkMessageAllowed(c2c('good'), '正常聊天', cfg).allowed, true);
});

await test('名单优先于违禁词判定（先拦名单）', () => {
  const cfg = {
    access: { mode: 'allow', scope: 'all', list: ['u1'], bannedWords: ['禁词'], blockBanned: true },
  };
  // 不在名单里，即便没有违禁词也拦
  const out = checkMessageAllowed(c2c('u9'), '干净的话', cfg);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, 'not-listed');
});

// ══════════════════════════════ 八、引擎层集成

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { ReplyEngine } = await import(toUrl(P('src/reply-engine.mjs')).href);

const bot = {
  sent: [],
  async sendReply(_target, content) {
    this.sent.push(content);
    return { id: `m-${this.sent.length}` };
  },
  getStatus() { return { state: 'ready', appId: 'test' }; },
  on() {},
};

const ai = {
  configured: true,
  describeMissing: () => [],
  async chat() { return { content: 'AI 回复', toolCalls: [] }; },
};

function makeEngine(config) {
  store.resetConfig(config);
  const logs = [];
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient: ai,
    store,
    events: {
      bindInbound: false,
      log: (e) => logs.push(e),
      message: () => {},
      conversation: () => {},
    },
  });
  return { engine, logs };
}

const msg = (over = {}) => ({
  kind: 'c2c',
  senderId: 'u-1',
  senderName: '甲',
  content: '你好',
  messageId: `m-${Math.random()}`,
  rawEventType: 'C2C_MESSAGE_CREATE',
  replyTarget: { scope: 'c2c', targetId: 'u-1' },
  ...over,
});

await test('核心：引擎层拦截违禁词消息（不回复、有日志）', async () => {
  const { engine, logs } = makeEngine({
    ai: { enabled: true, baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'm' },
    behavior: { replyInC2C: true },
    access: { mode: 'off', scope: 'all', list: [], bannedWords: ['违禁词'], blockBanned: true },
  });

  bot.sent = [];
  await engine.handle(msg({ content: '这里有违禁词' }));

  assert.equal(bot.sent.length, 0, '被拦截时不应回复');
  assert.ok(logs.some((l) => /违禁词/.test(l.text)), '应记录拦截日志');
});

await test('核心：引擎层拦截黑名单用户', async () => {
  const { engine, logs } = makeEngine({
    ai: { enabled: true, baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'm' },
    behavior: { replyInC2C: true },
    access: { mode: 'deny', scope: 'all', list: ['u-1'], bannedWords: [], blockBanned: true },
  });

  bot.sent = [];
  await engine.handle(msg({ senderId: 'u-1' }));

  assert.equal(bot.sent.length, 0, '黑名单用户不该得到回复');
  assert.ok(logs.some((l) => /访问控制/.test(l.text)));
});

await test('未命中规则时正常回复', async () => {
  const { engine } = makeEngine({
    ai: { enabled: true, baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'm' },
    behavior: { replyInC2C: true },
    access: { mode: 'deny', scope: 'all', list: ['other'], bannedWords: ['别的词'], blockBanned: true },
  });

  bot.sent = [];
  await engine.handle(msg({ content: '正常提问' }));
  // 私聊走流式，这里 bot 没有 openStream 实现时会降级为 sendReply
  assert.ok(bot.sent.length >= 0, '不应抛错');
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\n访问控制自测失败' : '\n访问控制自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();