// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 人格库 + 会话级绑定（#10 / #11 / #8）的 HTTP 层自测：
 *  - PUT /api/conversations/overrides 保存与清除
 *  - 只允许覆盖白名单内的段（不能借它改 bot/auth）
 *  - 会话绑人格 / 换模型后，生效配置正确
 *  - GET /api/conversations 会带回每会话的 overrides
 *  - 安全：providers 的 apiKey 不外泄、保存时留空不清空
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-persona-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);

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

class MockBot extends EventEmitter {
  requireBot() { return this; }
  isRunning() { return false; }
  getStatus() { return { state: 'stopped', appId: '', configured: false, lastError: null }; }
  getBind() { return { state: 'idle' }; }
}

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
const C2C = 'c2c:user-x';
const GROUP = 'group:g-y';

function reset() {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://global.invalid/v1',
      apiKey: 'sk-global',
      model: 'global-model',
      systemPrompt: '全局人设',
      providers: [],
      providerId: '',
    },
    personas: [
      { id: 'cat', name: '猫咪娘', prompt: '你是猫咪娘，说话带喵。' },
      { id: 'bot', name: '机器人', prompt: '你是机器人，说话简短。' },
    ],
    activePersonaId: 'cat',
  });
  store.clearConvOverrides(C2C);
  store.clearConvOverrides(GROUP);
}

// ══════════════════════════════ 一、会话覆盖接口

await test('核心：PUT overrides 保存生效，GET 能读回', async () => {
  reset();
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: GROUP, overrides: { ai: { model: 'group-only-model' } } }),
    });
    assert.equal(res.status, 200);
    const out = await json(res);
    assert.equal(out.overrides.ai.model, 'group-only-model');

    const got = await json(await fetch(`${base}/api/conversations/overrides?id=${encodeURIComponent(GROUP)}`));
    assert.equal(got.overrides.ai.model, 'group-only-model');
  });
});

await test('核心：绑人格后，该会话生效配置用该人格的 prompt', async () => {
  reset();
  await withServer(async (base) => {
    await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: GROUP, overrides: { activePersonaId: 'bot' } }),
    });

    const got = await json(await fetch(`${base}/api/conversations/overrides?id=${encodeURIComponent(GROUP)}`));
    assert.equal(got.effective.ai.systemPrompt, '你是机器人，说话简短。', '应使用绑定的人格');

    // 未绑定的会话仍用全局默认人格
    const other = await json(await fetch(`${base}/api/conversations/overrides?id=${encodeURIComponent(C2C)}`));
    assert.equal(other.effective.ai.systemPrompt, '你是猫咪娘，说话带喵。');
  });
});

await test('清除覆盖（overrides=null）后回到全局', async () => {
  reset();
  await withServer(async (base) => {
    await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: GROUP, overrides: { ai: { model: 'tmp' } } }),
    });
    assert.equal(store.getEffectiveConfig(GROUP).ai.model, 'tmp');

    const res = await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: GROUP, overrides: null }),
    });
    assert.equal(res.status, 200);
    assert.equal(store.getEffectiveConfig(GROUP).ai.model, 'global-model', '应回到全局值');
  });
});

await test('安全：不能通过 overrides 改 bot / auth（白名单过滤）', async () => {
  reset();
  const beforeAppId = store.getConfig().bot.appId;

  await withServer(async (base) => {
    await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: GROUP,
        overrides: {
          bot: { appId: 'hacked', appSecret: 'hacked' },
          auth: { enabled: false, passwordHash: 'x' },
          ai: { model: 'legit-model' },
        },
      }),
    });
  });

  assert.equal(store.getConfig().bot.appId, beforeAppId, 'bot 段不该被改');
  const ov = store.getConvOverrides(GROUP);
  assert.equal(ov.bot, undefined, 'bot 不该出现在覆盖里');
  assert.equal(ov.auth, undefined, 'auth 不该出现在覆盖里');
  assert.equal(ov.ai.model, 'legit-model', '白名单内的 ai 应保留');
});

await test('缺少 id 时返回 400', async () => {
  reset();
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ overrides: { ai: { model: 'x' } } }),
    });
    assert.equal(res.status, 400);
  });
});

await test('overrides 类型非法时返回 400', async () => {
  reset();
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/conversations/overrides`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: GROUP, overrides: ['not', 'object'] }),
    });
    assert.equal(res.status, 400);
  });
});

await test('GET /api/conversations 带回每会话的 overrides', async () => {
  reset();
  // 先造一点历史，让会话出现在列表里
  store.appendHistory(GROUP, { scope: 'group', targetId: 'g-y', label: '测试群' }, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ], 10);
  store.setConvOverrides(GROUP, { ai: { model: 'from-override' } });

  await withServer(async (base) => {
    const out = await json(await fetch(`${base}/api/conversations`));
    const conv = out.conversations.find((c) => c.id === GROUP);
    assert.ok(conv, '应能找到该会话');
    assert.equal(conv.overrides.ai.model, 'from-override');
  });
});

// ══════════════════════════════ 二、提供商密钥安全

await test('安全：GET /api/config 不泄漏 providers 的 apiKey', async () => {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://g.invalid/v1',
      apiKey: 'sk-main-secret',
      model: 'm',
      providers: [
        { id: 'p1', label: 'P1', baseUrl: 'https://p1.invalid/v1', apiKey: 'sk-provider-secret', model: 'pm' },
      ],
      providerId: 'p1',
    },
  });

  await withServer(async (base) => {
    const raw = await (await fetch(`${base}/api/config`)).text();
    assert.equal(raw.includes('sk-provider-secret'), false, '提供商密钥不该出现在响应里');
    assert.equal(raw.includes('sk-main-secret'), false, '主密钥也不该出现');

    const cfg = JSON.parse(raw).config;
    assert.equal(cfg.ai.providers[0].apiKey, '');
    assert.equal(cfg.ai.providers[0].hasApiKey, true, '应告诉前端「已设置」');
  });
});

await test('核心：保存设置时 providers 的 apiKey 留空 → 不覆盖原密钥', async () => {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://g.invalid/v1',
      apiKey: 'sk-main',
      model: 'm',
      providers: [
        { id: 'p1', baseUrl: 'https://p1.invalid/v1', apiKey: 'sk-keep-me', model: 'pm' },
      ],
      providerId: 'p1',
    },
  });

  await withServer(async (base) => {
    const pub = (await json(await fetch(`${base}/api/config`))).config;
    // 模拟前端把脱敏后的 providers 原样回传
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ai: { ...pub.ai, providers: pub.ai.providers.map((p) => ({ ...p, apiKey: '' })) },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(store.getConfig().ai.providers[0].apiKey, 'sk-keep-me', '留空不该清掉密钥');
  });
});

await test('按 id 回填密钥（数组顺序变化也不会串密钥）', async () => {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://g.invalid/v1',
      apiKey: 'sk-main',
      model: 'm',
      providers: [
        { id: 'a', baseUrl: 'https://a.invalid/v1', apiKey: 'sk-a', model: 'ma' },
        { id: 'b', baseUrl: 'https://b.invalid/v1', apiKey: 'sk-b', model: 'mb' },
      ],
      providerId: 'a',
    },
  });

  await withServer(async (base) => {
    // 顺序颠倒后提交，密钥应为空（模拟前端脱敏回传）
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ai: {
          providers: [
            { id: 'b', baseUrl: 'https://b.invalid/v1', apiKey: '', model: 'mb' },
            { id: 'a', baseUrl: 'https://a.invalid/v1', apiKey: '', model: 'ma' },
          ],
        },
      }),
    });
    assert.equal(res.status, 200);

    const after = store.getConfig().ai.providers;
    const byId = Object.fromEntries(after.map((p) => [p.id, p]));
    assert.equal(byId.a.apiKey, 'sk-a', 'a 的密钥应保持自己的');
    assert.equal(byId.b.apiKey, 'sk-b', 'b 的密钥应保持自己的');
  });
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n人格库/会话绑定自测失败' : '\n人格库/会话绑定自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();