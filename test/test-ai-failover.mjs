// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * LLM 多渠道 / 故障转移自测：
 *  - resolveChannels：主通道在前、备用通道留空字段继承主通道、全空通道被丢弃
 *  - 主通道失败（网络/超时/5xx/限流/鉴权）→ 自动切到备用通道
 *  - 内容审核类错误**不**切换（换通道也一样被拒）
 *  - 所有通道都失败 → 抛错并带上「已尝试通道」
 *  - 流式已推送内容后中断 → **不**切换（否则用户看到重复内容）
 *  - 安全：备用通道 apiKey 脱敏；保存时空 apiKey 不覆盖原密钥
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-failover-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { AiClient, resolveChannels, AiError } = await import(toUrl(P('src/ai.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);
const { publicConfig, normalizeConfig, DEFAULT_CONFIG } = await import(toUrl(P('src/config.mjs')).href);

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

// ────────────────────────────────────────── 基础配置

const baseAi = {
  enabled: true,
  baseUrl: 'https://primary.invalid/v1',
  apiKey: 'sk-primary',
  model: 'primary-model',
  systemPrompt: 'sys',
  temperature: 0.5,
  maxTokens: 100,
  timeoutMs: 5000,
  failoverOn: ['network', 'timeout', 'server', 'rate_limit', 'auth'],
  fallbacks: [],
};

const client = (over = {}) => new AiClient(() => ({ ...baseAi, ...over }));

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const okBody = { choices: [{ message: { content: '来自该通道的回复' } }] };

/** 按 baseUrl 分派行为的 fetch mock，并记录每个通道被调用次数 */
function mockFetchByChannel(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const host = String(url);
    calls.push({ url: host, body: JSON.parse(init.body) });
    for (const [match, handler] of Object.entries(handlers)) {
      if (host.includes(match)) return handler(url, init);
    }
    throw new TypeError('fetch failed');
  };
  return calls;
}

const realFetch = globalThis.fetch;

// ══════════════════════════════ 一、通道解析

await test('resolveChannels：无备用通道时只有主通道', () => {
  const chans = resolveChannels(baseAi);
  assert.equal(chans.length, 1);
  assert.equal(chans[0].isPrimary, true);
  assert.equal(chans[0].baseUrl, baseAi.baseUrl);
});

await test('resolveChannels：备用通道留空的字段继承主通道', () => {
  const chans = resolveChannels({
    ...baseAi,
    fallbacks: [{ label: '备用A', baseUrl: 'https://fallback.invalid/v1' }],
  });
  assert.equal(chans.length, 2);
  const fb = chans[1];
  assert.equal(fb.baseUrl, 'https://fallback.invalid/v1');
  assert.equal(fb.apiKey, 'sk-primary', '空 apiKey 应继承主通道');
  assert.equal(fb.model, 'primary-model', '空 model 应继承主通道');
  assert.equal(fb.isPrimary, false);
});

await test('resolveChannels：三项全空的备用通道被丢弃', () => {
  const chans = resolveChannels({ ...baseAi, fallbacks: [{}, { label: '空' }] });
  assert.equal(chans.length, 1, '空通道不该出现在列表里');
});

await test('resolveChannels：主通道不完整时不硬撑（继承后仍缺失则跳过）', () => {
  const chans = resolveChannels({
    ...baseAi,
    apiKey: '',
    fallbacks: [{ baseUrl: 'https://f.invalid/v1' }],
  });
  // 备用通道的 apiKey 也继承自空的主通道 → 不完整 → 只剩主通道
  assert.equal(chans.length, 1);
});

// ══════════════════════════════ 二、故障转移

await test('核心：主通道网络失败 → 自动切到备用通道', async () => {
  const calls = mockFetchByChannel({
    'primary.invalid': () => { throw new TypeError('fetch failed'); },
    'fallback.invalid': () => jsonRes(200, okBody),
  });
  try {
    const out = await client({
      fallbacks: [{ label: '备用A', baseUrl: 'https://fallback.invalid/v1', model: 'fb-model' }],
    }).chat({ messages: [{ role: 'user', content: 'hi' }] });

    assert.equal(out.content, '来自该通道的回复');
    assert.equal(calls.length, 2, '应先试主通道再试备用');

    // 备用通道必须用**它自己的** model
    const fbCall = calls.find((c) => c.url.includes('fallback.invalid'));
    assert.equal(fbCall.body.model, 'fb-model');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('5xx / 429 / 401 都能触发切换', async () => {
  for (const [status, label] of [[503, '5xx'], [429, '限流'], [401, '鉴权']]) {
    const calls = mockFetchByChannel({
      'primary.invalid': () => jsonRes(status, { error: { message: 'bad' } }),
      'fallback.invalid': () => jsonRes(200, okBody),
    });
    try {
      const out = await client({
        fallbacks: [{ baseUrl: 'https://fallback.invalid/v1' }],
      }).chat({ messages: [] });
      assert.equal(out.content, '来自该通道的回复', `${label} 应触发切换`);
      assert.equal(calls.length, 2, `${label} 应尝试 2 个通道`);
    } finally {
      globalThis.fetch = realFetch;
    }
  }
});

await test('核心：内容审核类（400 非鉴权）不切换 —— 换通道也一样被拒', async () => {
  const calls = mockFetchByChannel({
    'primary.invalid': () => jsonRes(400, { error: { message: 'content policy violation' } }),
    'fallback.invalid': () => jsonRes(200, okBody),
  });
  try {
    await assert.rejects(
      () => client({ fallbacks: [{ baseUrl: 'https://fallback.invalid/v1' }] }).chat({ messages: [] }),
      (e) => e instanceof AiError,
    );
    const fbCalled = calls.some((c) => c.url.includes('fallback.invalid'));
    assert.equal(fbCalled, false, '400 内容类错误不该切换通道');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('恰好不在 failoverOn 里的错误不切换', async () => {
  const calls = mockFetchByChannel({
    'primary.invalid': () => { throw new TypeError('fetch failed'); },
    'fallback.invalid': () => jsonRes(200, okBody),
  });
  try {
    await assert.rejects(
      () => client({
        failoverOn: [], // 关掉所有故障转移
        fallbacks: [{ baseUrl: 'https://fallback.invalid/v1' }],
      }).chat({ messages: [] }),
      (e) => e.kind === 'network',
    );
    assert.equal(calls.length, 1, 'failoverOn 为空时不该切换');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('多级备用：主 → 备1 → 备2 依次尝试', async () => {
  const calls = mockFetchByChannel({
    'p.invalid': () => jsonRes(503, {}),
    'f1.invalid': () => jsonRes(500, {}),
    'f2.invalid': () => jsonRes(200, okBody),
  });
  try {
    const out = await client({
      baseUrl: 'https://p.invalid/v1',
      fallbacks: [
        { baseUrl: 'https://f1.invalid/v1' },
        { baseUrl: 'https://f2.invalid/v1' },
      ],
    }).chat({ messages: [] });
    assert.equal(out.content, '来自该通道的回复');
    assert.equal(calls.length, 3, '应依次尝试三个通道');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('所有通道都失败 → 抛错，并带上「已尝试通道」便于排查', async () => {
  mockFetchByChannel({
    'p.invalid': () => jsonRes(503, {}),
    'f1.invalid': () => jsonRes(500, {}),
  });
  try {
    await assert.rejects(
      () => client({
        baseUrl: 'https://p.invalid/v1',
        fallbacks: [{ baseUrl: 'https://f1.invalid/v1' }],
      }).chat({ messages: [] }),
      (e) => {
        assert.ok(e instanceof AiError);
        assert.match(String(e.detail ?? ''), /已尝试通道/, `应说明试过哪些通道，实际 detail=${e.detail}`);
        return true;
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('成功后会记录 lastChannel（便于观察实际用哪个通道）', async () => {
  mockFetchByChannel({
    'primary.invalid': () => jsonRes(503, {}),
    'fallback.invalid': () => jsonRes(200, okBody),
  });
  try {
    const c = client({ fallbacks: [{ label: '备用A', baseUrl: 'https://fallback.invalid/v1' }] });
    await c.chat({ messages: [] });
    assert.ok(c.lastChannel, '应记录 lastChannel');
    assert.equal(c.lastChannel.label, '备用A');
    assert.equal(c.lastChannel.index, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ══════════════════════════════ 三、流式保护

await test('核心：流式已推送内容后中断 → 不切换（避免重复内容）', async () => {
  let fallbackCalled = false;

  globalThis.fetch = async (url) => {
    if (String(url).includes('fallback.invalid')) {
      fallbackCalled = true;
      return jsonRes(200, okBody);
    }
    // 主通道：先吐一段内容，然后流中途出错
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"半句话"}}]}\n\n'));
        // 模拟连接中断
        setTimeout(() => controller.error(new Error('stream aborted')), 5);
      },
    });
    return {
      ok: true,
      status: 200,
      body: stream,
      text: async () => '',
      json: async () => ({}),
    };
  };

  try {
    const deltas = [];
    await assert.rejects(
      () => client({ fallbacks: [{ baseUrl: 'https://fallback.invalid/v1' }] }).chat({
        messages: [],
        stream: true,
        onDelta: (d) => deltas.push(d),
      }),
      (e) => {
        assert.equal(e.partial, true, '应标记 partial（已推送过内容）');
        return true;
      },
    );
    assert.equal(fallbackCalled, false, '已推送内容后不该切换通道');
    assert.deepEqual(deltas, ['半句话'], '已推送的内容应该已经发出去了');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('流式在**未**推送任何内容前失败 → 仍可切换', async () => {
  const calls = mockFetchByChannel({
    'primary.invalid': () => {
      throw new TypeError('fetch failed');
    },
    'fallback.invalid': () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"备用通道回复"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return { ok: true, status: 200, body: stream, text: async () => '', json: async () => ({}) };
    },
  });

  try {
    const deltas = [];
    const out = await client({ fallbacks: [{ baseUrl: 'https://fallback.invalid/v1' }] }).chat({
      messages: [],
      stream: true,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(out.content, '备用通道回复');
    assert.deepEqual(deltas, ['备用通道回复']);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ══════════════════════════════ 四、安全（密钥）

await test('安全：publicConfig 会脱敏备用通道的 apiKey', () => {
  const cfg = normalizeConfig({
    ...DEFAULT_CONFIG,
    ai: {
      ...DEFAULT_CONFIG.ai,
      apiKey: 'sk-main-secret',
      fallbacks: [{ label: '备用A', baseUrl: 'https://f.invalid/v1', apiKey: 'sk-fallback-secret' }],
    },
  });
  const pub = publicConfig(cfg);
  const json = JSON.stringify(pub);

  assert.equal(json.includes('sk-main-secret'), false, '主通道密钥不该出现');
  assert.equal(json.includes('sk-fallback-secret'), false, '备用通道密钥不该出现');
  assert.equal(pub.ai.fallbacks[0].apiKey, '');
  assert.equal(pub.ai.fallbacks[0].hasApiKey, true, '应告诉前端「已设置」');
});

await test('归一化：备用通道超过 5 个会被截断', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ baseUrl: `https://f${i}.invalid/v1` }));
  const cfg = normalizeConfig({ ...DEFAULT_CONFIG, ai: { ...DEFAULT_CONFIG.ai, fallbacks: many } });
  assert.ok(cfg.ai.fallbacks.length <= 5, `应最多保留 5 个，实际 ${cfg.ai.fallbacks.length}`);
});

await test('归一化：failoverOn 只保留已知的错误类型', () => {
  const cfg = normalizeConfig({
    ...DEFAULT_CONFIG,
    ai: { ...DEFAULT_CONFIG.ai, failoverOn: ['network', '乱写的', 'timeout', 123] },
  });
  assert.deepEqual(cfg.ai.failoverOn, ['network', 'timeout']);
});

// ══════════════════════════════ 五、HTTP 保存时的密钥保护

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

await test('核心：保存配置时备用通道的 apiKey 留空 → 不覆盖原密钥', async () => {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://p.invalid/v1',
      apiKey: 'sk-main',
      model: 'm',
      fallbacks: [{ label: '备用A', baseUrl: 'https://f.invalid/v1', apiKey: 'sk-fallback-keep-me' }],
    },
  });

  await withServer(async (base) => {
    // 前端拿到的是脱敏值（apiKey 为空），原样提交回来
    const pub = (await (await fetch(`${base}/api/config`)).json()).config;
    const payload = {
      ai: {
        ...pub.ai,
        // 模拟前端把脱敏后的 fallbacks 原样回传
        fallbacks: pub.ai.fallbacks.map((f) => ({ ...f, apiKey: '' })),
      },
    };
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);

    const after = store.getConfig();
    assert.equal(
      after.ai.fallbacks[0].apiKey,
      'sk-fallback-keep-me',
      '留空不该清掉原有密钥（deepMerge 对数组是整体替换，必须回填）',
    );
  });
});

await test('保存时可显式替换备用通道密钥', async () => {
  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://p.invalid/v1',
      apiKey: 'sk-main',
      model: 'm',
      fallbacks: [{ baseUrl: 'https://f.invalid/v1', apiKey: 'sk-old' }],
    },
  });

  await withServer(async (base) => {
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ai: { fallbacks: [{ baseUrl: 'https://f.invalid/v1', apiKey: 'sk-new' }] },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(store.getConfig().ai.fallbacks[0].apiKey, 'sk-new', '显式提供时应更新');
  });
});

// ══════════════════════════════ 六、提供商与「测试连通性」一致性

/**
 * 用**真实的 AiClient** 起服务。
 *
 * 为什么不能用上面那个 withServer：它注入的是纯 stub（chat 直接返回固定文本），
 * 不会真的发请求，也就观察不到「请求打到哪个地址」。
 * 这两组用例要验证的正是地址，所以必须让真实的 AiClient 走被 mock 的 fetch。
 */
async function withRealAiServer(fn) {
  const srv = createConsoleServer({
    botManager: new MockBot(),
    aiClient: new AiClient(() => store.getEffectiveConfig().ai),
    engine: {},
  });
  const addr = await srv.listen({ port: 0, host: '127.0.0.1' });
  try {
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await srv.close();
  }
}

await test('核心：设了 providerId 后，测试连通性用 provider 的地址', async () => {
  const realFetchLocal = globalThis.fetch;

  store.resetConfig({
    ai: {
      enabled: true,
      // 设置页的直连配置（与 provider 不同，用来区分到底用了哪个）
      baseUrl: 'https://direct.invalid/v1',
      apiKey: 'sk-direct',
      model: 'direct-model',
      providers: [
        { id: 'p1', label: '供应商A', baseUrl: 'https://provider.invalid/v1', apiKey: 'sk-p1', model: 'p1-model' },
      ],
      providerId: 'p1',
    },
  });

  let captured = '';
  // 只拦截外部请求，本地控制台请求照常走
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1')) return realFetchLocal(url, init);
    captured = s;
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '连通正常' } }] }),
      text: async () => '',
    };
  };

  try {
    await withRealAiServer(async (base) => {
      const out = await (await fetch(`${base}/api/ai/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })).json();

      assert.equal(out.ok, true);
      // 关键：必须打到 provider 的地址，而不是直连配置的地址
      assert.match(captured, /provider\.invalid/, `应请求 provider 地址，实际 ${captured}`);
      assert.equal(captured.includes('direct.invalid'), false, '不该打到直连配置');
      assert.equal(out.model, 'p1-model', '模型也应来自 provider');
    });
  } finally {
    globalThis.fetch = realFetchLocal;
  }
});

await test('核心：测试与回复用同一份配置（防「测试正常、回复 404」）', async () => {
  const realFetchLocal = globalThis.fetch;

  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://direct.invalid/v1',
      apiKey: 'sk-direct',
      model: 'direct-model',
      providers: [
        { id: 'p1', baseUrl: 'https://provider.invalid/v1', apiKey: 'sk-p1', model: 'p1-model' },
      ],
      providerId: 'p1',
    },
  });

  const captured = [];
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1')) return realFetchLocal(url, init);
    captured.push(s);
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
      text: async () => '',
    };
  };

  try {
    // ① 测试连通性
    await withRealAiServer(async (base) => {
      await fetch(`${base}/api/ai/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
    });

    // ② 模拟回复引擎：它传的是 store.getEffectiveConfig(convId).ai
    const eff = store.getEffectiveConfig('c2c:u1');
    const replyClient = new AiClient(() => eff.ai);
    await replyClient.chat({ messages: [{ role: 'user', content: 'hi' }], cfg: eff.ai });

    assert.equal(captured.length, 2, `应各发一次请求，实际 ${captured.length} 次`);
    assert.equal(captured[0], captured[1], `两处必须请求同一地址：\n  测试=${captured[0]}\n  回复=${captured[1]}`);
  } finally {
    globalThis.fetch = realFetchLocal;
  }
});

await test('404 时错误信息带上实际请求地址与 /v1 提示', async () => {
  const realFetchLocal = globalThis.fetch;

  store.resetConfig({
    ai: {
      enabled: true,
      baseUrl: 'https://wrong.invalid',   // 故意不带 /v1
      apiKey: 'sk-x',
      model: 'm',
      providers: [],
      providerId: '',
    },
  });

  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith('http://127.0.0.1')) return realFetchLocal(url, init);
    return {
      ok: false,
      status: 404,
      text: async () => '{"error":"not found"}',
      json: async () => ({}),
    };
  };

  try {
    await withRealAiServer(async (base) => {
      const res = await fetch(`${base}/api/ai/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 404, '应把上游 404 透传出来');

      const out = await res.json();
      const msg = out.error?.message ?? '';
      assert.match(msg, /wrong\.invalid\/chat\/completions/, '应显示实际请求地址');
      assert.match(msg, /v1/i, '应提示可能是缺 /v1 后缀');
    });
  } finally {
    globalThis.fetch = realFetchLocal;
  }
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n多渠道故障转移自测失败' : '\n多渠道故障转移自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();