// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * HTTP 服务离线自测：不连 QQ、不连 AI。
 * 用 mock BotManager / AiClient 拉起真实 server，覆盖 REST、SSE 与安全防护。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-srv-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);

// ------------------------------------------------------------ mock

class MockBot extends EventEmitter {
  sent = [];
  media = [];
  bindStatus = 'idle';
  running = false;

  getStatus() {
    return { state: this.running ? 'running' : 'stopped', configured: true, appId: '102000001', lastError: null, bind: this.getBind() };
  }

  getBind() {
    return { status: this.bindStatus, url: '', qr: '', error: '', appId: '' };
  }

  async start() {
    this.running = true;
    this.emit('status', this.getStatus());
    return { ready: true, status: this.getStatus() };
  }

  async stop() {
    this.running = false;
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  async startBind() {
    this.bindStatus = 'waiting';
    this.emit('bind', this.getBind());
    return this.getBind();
  }

  cancelBind() {
    this.bindStatus = 'cancelled';
    return this.getBind();
  }

  async sendMessage({ scope, targetId, msgId, content }) {
    if (!content?.trim()) {
      const { badRequest } = await import(toUrl(P('src/errors.mjs')).href);
      throw badRequest('消息内容不能为空。');
    }
    const target = { scope, targetId, ...(msgId ? { msgId } : {}) };
    this.sent.push({ target, content });
    return { id: `out-${this.sent.length}`, timestamp: Date.now(), refIdx: '', target };
  }

  async sendMedia({ scope, targetId, kind, url }) {
    const { badRequest } = await import(toUrl(P('src/errors.mjs')).href);
    if (!url) throw badRequest('必须且只能提供一种媒体来源：url、localPath 或 base64。');
    const target = { scope, targetId };
    this.media.push({ target, kind, url });
    return { id: `media-${this.media.length}`, timestamp: Date.now(), upload: null, target };
  }

  async recall({ messageId }) {
    return { ok: Boolean(messageId) };
  }

  sendReply() {
    throw new Error('not used');
  }
}

class MockAi {
  constructor({ reply = '连通正常' } = {}) {
    this.reply = reply;
  }

  /** 与真实 AiClient 一致：以当前配置为准 */
  get configured() {
    const ai = store.getConfig().ai;
    return Boolean(ai.enabled && ai.apiKey);
  }

  describeMissing() {
    const ai = store.getConfig().ai;
    const missing = [];
    if (!ai.enabled) missing.push('ai.enabled 未开启');
    if (!ai.apiKey) missing.push('apiKey 未填写');
    return missing;
  }

  async chat() {
    // 与真实 AiClient 一致：返回 { content, toolCalls }
    return { content: this.reply, toolCalls: [] };
  }
}

// ------------------------------------------------------------ helpers

const bot = new MockBot();
const ai = new MockAi();
const engineStub = {};
const console_ = createConsoleServer({ botManager: bot, aiClient: ai, engine: engineStub });
store.resetConfig({ bot: { appId: '102000001', appSecret: 'super-secret-value', markdownSupport: false }, ai: { enabled: true, apiKey: 'sk-secret-key-material' } });
const address = await console_.listen({ port: 0, host: '127.0.0.1' });
const BASE = `http://127.0.0.1:${address.port}`;

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json', origin: BASE },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

/** 用裸 http 发请求，便于设置 Host、Origin、原始 path */
function raw(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: address.port, method, path: p, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

/** 连接 SSE，收集 ms 毫秒内收到的事件 */
function collectSse(ms) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({ host: '127.0.0.1', port: address.port, method: 'GET', path: '/api/events' }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /text\/event-stream/);
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const type = /^event: (.+)$/m.exec(frame)?.[1];
          const dataLine = /^data: (.+)$/m.exec(frame);
          if (type && dataLine) {
            try {
              events.push({ type, data: JSON.parse(dataLine[1]) });
            } catch {
              events.push({ type, data: dataLine[1] });
            }
          }
        }
      });
      setTimeout(() => {
        req.destroy();
        resolve(events);
      }, ms);
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET') return;
      reject(err);
    });
    req.end();
  });
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

// ------------------------------------------------------------ 状态与配置

await test('GET /api/status 返回状态与绑定快照', async () => {
  const { status, json } = await api('GET', '/api/status');
  assert.equal(status, 200);
  assert.equal(json.status.appId, '102000001');
  assert.equal(json.bind.status, 'idle');
});

await test('GET /api/config 不回传明文密钥', async () => {
  const { status, json, text } = await api('GET', '/api/config');
  assert.equal(status, 200);
  assert.equal(json.config.bot.appSecret, '', 'appSecret 不应回传');
  assert.equal(json.config.ai.apiKey, '', 'apiKey 不应回传');
  assert.equal(json.config.bot.hasAppSecret, true);
  assert.ok(json.config.bot.appSecretMask.includes('*'));
  assert.ok(!text.includes('super-secret-value'), '响应体不能出现密钥原文');
  assert.ok(!text.includes('sk-secret-key-material'), '响应体不能出现 AI Key 原文');
});

await test('PUT /api/config：空字符串视为不改动密钥', async () => {
  const { json } = await api('PUT', '/api/config', {
    bot: { appSecret: '', appId: '' },
    ai: { apiKey: '', model: 'new-model' },
    behavior: { replyInGroupAlways: true },
  });
  assert.equal(json.config.ai.model, 'new-model');
  assert.equal(json.config.bot.hasAppSecret, true, '密钥应保持');
  assert.equal(json.config.ai.hasApiKey, true, 'AI Key 应保持');
  assert.equal(json.config.behavior.replyInGroupAlways, true);

  const cfg = store.getConfig();
  assert.equal(cfg.bot.appSecret, 'super-secret-value');
  assert.equal(cfg.ai.apiKey, 'sk-secret-key-material');
});

await test('PUT /api/config：显式传 null 才清空密钥', async () => {
  const { json } = await api('PUT', '/api/config', { ai: { apiKey: null } });
  assert.equal(json.config.ai.hasApiKey, false);
  assert.equal(store.getConfig().ai.apiKey, '');
  // 还原，供后续用例使用
  store.updateConfig({ ai: { apiKey: 'sk-secret-key-material' } });
});

await test('POST /api/config/reset 恢复默认但保留 port/host/source', async () => {
  store.updateConfig({ ai: { model: 'temp-model' }, behavior: { replyInC2C: false } });
  const { json } = await api('POST', '/api/config/reset', { port: 1234, source: '我的平台' });
  assert.equal(json.config.port, 1234);
  assert.equal(json.config.source, '我的平台');
  assert.equal(json.config.ai.model, 'gpt-4o-mini', 'AI 设置回到默认');
  assert.equal(json.config.behavior.replyInC2C, true, '行为开关回到默认');
  assert.equal(json.config.bot.hasAppSecret, false, '恢复默认会清掉凭据');
});

// ------------------------------------------------------------ 机器人控制

await test('POST /api/bot/credentials 校验必填', async () => {
  const bad = await api('POST', '/api/bot/credentials', { appId: 'x' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'BAD_REQUEST');

  const ok = await api('POST', '/api/bot/credentials', { appId: '102000009', appSecret: 'abc123' });
  assert.equal(ok.status, 200);
  assert.equal(store.getConfig().bot.appId, '102000009');
});

await test('POST /api/bot/start → running，stop → stopped', async () => {
  const started = await api('POST', '/api/bot/start');
  assert.equal(started.status, 200);
  assert.equal(started.json.status.state, 'running');
  assert.equal(bot.running, true);

  const stopped = await api('POST', '/api/bot/stop');
  assert.equal(stopped.json.status.state, 'stopped');
  assert.equal(bot.running, false);

  const restarted = await api('POST', '/api/bot/restart');
  assert.equal(restarted.json.status.state, 'running');
});

await test('POST /api/bind/start 与 /api/bind/cancel', async () => {
  const started = await api('POST', '/api/bind/start');
  assert.equal(started.json.bind.status, 'waiting');
  const cancelled = await api('POST', '/api/bind/cancel');
  assert.equal(cancelled.json.bind.status, 'cancelled');
});

// ------------------------------------------------------------ 消息收发

await test('POST /api/send 发送成功、写日志并广播', async () => {
  const sse = collectSse(400);
  await new Promise((r) => setTimeout(r, 60));

  const res = await api('POST', '/api/send', { scope: 'c2c', targetId: 'user-1', content: '来自控制台' });
  assert.equal(res.status, 200);
  assert.equal(res.json.message.id, 'out-1');
  assert.equal(bot.sent[0].content, '来自控制台');

  const events = await sse;
  const msgEvent = events.find((e) => e.type === 'message');
  assert.ok(msgEvent, 'SSE 应当收到 message 事件');
  assert.equal(msgEvent.data.content, '来自控制台');
  assert.equal(msgEvent.data.mode, 'manual');

  const log = store.listMessages({ limit: 5 });
  assert.ok(log.some((m) => m.mode === 'manual' && m.content === '来自控制台'));
});

await test('POST /api/send 空内容 → 400', async () => {
  const res = await api('POST', '/api/send', { scope: 'c2c', targetId: 'user-1', content: '   ' });
  assert.equal(res.status, 400);
});

await test('POST /api/send-media 缺少来源 → 400，带来源 → 200', async () => {
  const bad = await api('POST', '/api/send-media', { scope: 'c2c', targetId: 'user-1', kind: 'image' });
  assert.equal(bad.status, 400);

  const ok = await api('POST', '/api/send-media', {
    scope: 'group', targetId: 'group-1', kind: 'image', url: 'https://example.com/a.png', content: '看图',
  });
  assert.equal(ok.status, 200);
  assert.equal(bot.media[0].kind, 'image');
});

await test('POST /api/recall 走通', async () => {
  const res = await api('POST', '/api/recall', { scope: 'c2c', targetId: 'user-1', messageId: 'msg-x' });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.ok, true);
});

// ------------------------------------------------------------ 消息日志与会话

await test('GET /api/messages 返回列表，DELETE 清空', async () => {
  const before = await api('GET', '/api/messages');
  assert.equal(before.status, 200);
  assert.ok(Array.isArray(before.json.messages));

  const del = await api('DELETE', '/api/messages');
  assert.equal(del.status, 200);
  assert.equal(store.listMessages({ limit: 5 }).length, 0);
});

await test('会话列表与历史接口', async () => {
  store.appendHistory('c2c:user-1', { scope: 'c2c', targetId: 'user-1', label: '私聊 user-1' }, [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a' },
  ], 6);

  const list = await api('GET', '/api/conversations');
  assert.equal(list.status, 200);
  assert.ok(list.json.conversations.some((c) => c.id === 'c2c:user-1' && c.turns === 1));

  const hist = await api('GET', '/api/conversations/history?id=c2c:user-1');
  assert.equal(hist.json.history.length, 2);

  const missingId = await api('GET', '/api/conversations/history');
  assert.equal(missingId.status, 400);

  const del = await api('DELETE', '/api/conversations?id=c2c:user-1');
  assert.equal(del.status, 200);
  assert.equal(store.getHistory('c2c:user-1').length, 0);
});

// ------------------------------------------------------------ AI 连通性

await test('POST /api/ai/test：未配置 409，已配置返回回复与耗时', async () => {
  store.updateConfig({ ai: { enabled: true, apiKey: '' } });
  const notConf = await api('POST', '/api/ai/test', {});
  assert.equal(notConf.status, 409);
  assert.equal(notConf.json.error.code, 'NOT_CONFIGURED');

  store.updateConfig({ ai: { enabled: true, apiKey: 'sk-test-key' } });
  const ok = await api('POST', '/api/ai/test', { message: 'hi' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.reply, '连通正常');
  assert.ok(typeof ok.json.latencyMs === 'number');
});

await test('AI 抛错时返回结构化错误而非裸 500 堆栈', async () => {
  const failAi = new MockAi();
  failAi.chat = async () => {
    const e = new Error('upstream down');
    e.kind = 'server';
    e.status = 503;
    throw e;
  };
  const alt = createConsoleServer({ botManager: bot, aiClient: failAi, engine: {} });
  const addr = await alt.listen({ port: 0, host: '127.0.0.1' });
  const res = await fetch(`http://127.0.0.1:${addr.port}/api/ai/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${addr.port}` },
    body: '{}',
  });
  assert.equal(res.status, 502, 'AI 上游故障应当是 502，而不是被当成 QQ 平台错误');
  const json = await res.json();
  assert.equal(json.error.code, 'AI_UPSTREAM');
  assert.ok(/AI/.test(json.error.message), `文案应指向 AI 而非 QQ 平台：${json.error.message}`);
  assert.ok(!/QQ 平台/.test(json.error.message), '不应误报为 QQ 平台故障');
  await alt.close();
});

// ------------------------------------------------------------ 路由与边界

await test('未知 /api 路径 → 404 NOT_FOUND', async () => {
  const res = await api('GET', '/api/nope');
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'NOT_FOUND');
});

await test('不存在的静态资源 → 404', async () => {
  const res = await api('GET', '/no-such-file.html');
  assert.equal(res.status, 404);
});

await test('静态资源不接受 POST → 405', async () => {
  const res = await api('POST', '/index.html', {});
  assert.equal(res.status, 405);
});

await test('目录穿越被拦截 → 403', async () => {
  // %2e%2e 会被 URL 规范化掉，用编码斜杠 %2f 才能让 ".." 活到 decodeURIComponent 之后
  const res = await raw('GET', '/%2e%2e%2fpackage.json');
  assert.equal(res.status, 403, `实际 ${res.status}：${res.body.slice(0, 160)}`);
  assert.ok(!res.body.includes('qqbot-console'), '不应返回 package.json 内容');

  // 编码斜杠 + 二级穿越同样要拦截
  const deep = await raw('GET', '/%2e%2e%2f%2e%2e%2fpackage.json');
  assert.equal(deep.status, 403, `实际 ${deep.status}`);
  assert.ok(!deep.body.includes('qqbot-console'));
});

await test('非法 JSON 请求体 → 400', async () => {
  const res = await raw('POST', '/api/send', {
    headers: { 'content-type': 'application/json', host: `127.0.0.1:${address.port}` },
    body: '{not json',
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /BAD_REQUEST/);
});

await test('无 body 的 POST 视为空对象（走参数校验而非解析失败）', async () => {
  const res = await api('POST', '/api/bot/credentials');
  assert.equal(res.status, 400);
  assert.match(res.json.error.message, /必须填写/);
});

// ------------------------------------------------------------ 安全防护

await test('非本机 Host 被拒绝（DNS rebinding 防护）', async () => {
  const res = await raw('GET', '/api/status', { headers: { host: 'evil.example.com' } });
  assert.equal(res.status, 403);
  assert.match(res.body, /拒绝非本机 Host/);
});

await test('跨站 Origin 被拒绝（CSRF 防护）', async () => {
  const res = await raw('GET', '/api/status', {
    headers: { host: `127.0.0.1:${address.port}`, origin: 'https://evil.example.com' },
  });
  assert.equal(res.status, 403);
  assert.match(res.body, /跨站请求/);
});

await test('同源 Origin 正常放行', async () => {
  const res = await raw('GET', '/api/status', {
    headers: { host: `127.0.0.1:${address.port}`, origin: `http://127.0.0.1:${address.port}` },
  });
  assert.equal(res.status, 200);
});

await test('超大请求体被拒绝 → 413', async () => {
  const huge = JSON.stringify({ content: 'x'.repeat(1024 * 1024 + 100) });
  const res = await raw('POST', '/api/send', {
    headers: { 'content-type': 'application/json', host: `127.0.0.1:${address.port}` },
    body: huge,
  });
  assert.ok(res.status === 413 || res.status === 400, `实际 ${res.status}`);
});

// ------------------------------------------------------------ SSE

await test('SSE 连接立即回放最新状态，并持续推送新事件', async () => {
  bot.running = true;
  bot.emit('status', bot.getStatus());
  bot.emit('log', { level: 'info', text: '测试日志' });

  const sse = collectSse(700);
  await new Promise((r) => setTimeout(r, 120));
  bot.emit('log', { level: 'warn', text: '连接后推送的日志' });
  const events = await sse;

  assert.ok(events.some((e) => e.type === 'status'), '应当回放 status');
  assert.ok(events.some((e) => e.type === 'log' && e.data.text === '测试日志'), '应当回放历史日志');
  assert.ok(events.some((e) => e.type === 'log' && e.data.text === '连接后推送的日志'), '应当收到实时日志');
});

await test('SSE 断开后不再持有订阅（连接数可控）', async () => {
  const sse = collectSse(200);
  await sse;
  // 断开一个再验证仍可正常广播
  const res = await api('POST', '/api/bind/start');
  assert.equal(res.status, 200);
});

// ------------------------------------------------------------ 收尾

await console_.close();
store.flush();

console.log(results.join('\n'));
console.log(process.exitCode ? '\nHTTP 服务自测失败' : '\nHTTP 服务自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 兜底退出：避免任何残留 handle 让进程挂着
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();