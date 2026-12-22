// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 控制台登录鉴权自测：
 *  - 密码用 scrypt 摘要，不存明文；校验正确/错误密码
 *  - 登录签发 session、Cookie 携带、过期与注销
 *  - 未登录时 API 一律 401（含 SSE），但登录页自身放行
 *  - 连续失败达上限后按 IP 锁定
 *  - 密码摘要不能经通用配置接口写入（安全缺口回归）
 *  - 监听非本机地址却未开鉴权时拒绝启动
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-auth-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const authMod = await import(toUrl(P('src/auth.mjs')).href);
const {
  hashPassword, verifyPassword, readCookie, buildSessionCookie,
  AuthManager, AuthError, assertAuthUsable, SESSION_COOKIE,
} = authMod;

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

/** 造一个最小 req 对象（AuthManager 只用到 headers.cookie 与 socket.remoteAddress） */
function fakeReq({ cookie = '', ip = '127.0.0.1' } = {}) {
  return { headers: cookie ? { cookie } : {}, socket: { remoteAddress: ip } };
}

function managerWith(auth) {
  store.resetConfig({ auth });
  return new AuthManager(() => store.getConfig());
}

// ══════════════════════════════ 一、密码哈希

await test('密码摘要：不含明文，格式为 scrypt$N$r$p$salt$hash', () => {
  const hash = hashPassword('my-secret-pwd');
  assert.ok(!hash.includes('my-secret-pwd'), '摘要里不该出现明文');
  const parts = hash.split('$');
  assert.equal(parts.length, 6);
  assert.equal(parts[0], 'scrypt');
  assert.ok(Number(parts[1]) >= 16384, 'N 应不小于 16384');
});

await test('密码摘要：同一密码两次结果不同（随机盐）', () => {
  const a = hashPassword('same-password');
  const b = hashPassword('same-password');
  assert.notEqual(a, b, '应使用随机盐');
  // 但都能校验通过
  assert.ok(verifyPassword('same-password', a));
  assert.ok(verifyPassword('same-password', b));
});

await test('密码校验：正确通过、错误拒绝', () => {
  const hash = hashPassword('correct-horse');
  assert.equal(verifyPassword('correct-horse', hash), true);
  assert.equal(verifyPassword('wrong-horse', hash), false);
  assert.equal(verifyPassword('', hash), false);
  assert.equal(verifyPassword('correct-horse', ''), false);
  assert.equal(verifyPassword('x', null), false);
});

await test('密码校验：摘要被篡改/格式非法时安全拒绝（不抛异常）', () => {
  const bad = [
    'not-a-hash',
    'scrypt$16384$8$1$',
    'scrypt$16384$8$1$zzzz$zzzz',
    'md5$1$2$3$aa$bb',
    'scrypt$abc$8$1$aabb$ccdd',
  ];
  for (const s of bad) {
    assert.equal(verifyPassword('anything', s), false, `应拒绝：${s}`);
  }
});

await test('密码太短时拒绝生成摘要', () => {
  assert.throws(() => hashPassword('12345'), /至少 6 位/);
  assert.throws(() => hashPassword(''), /至少 6 位/);
});

// ══════════════════════════════ 二、会话

await test('登录：签发会话，Cookie 能取回', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  const session = mgr.login(fakeReq(), 'hello-123');
  assert.ok(session.token && session.token.length >= 32, 'token 应足够长');
  assert.ok(session.expiresAt > Date.now());

  const cookie = buildSessionCookie(session.token, { maxAgeSec: session.maxAgeSec });
  assert.ok(cookie.includes(`${SESSION_COOKIE}=`));
  assert.ok(cookie.includes('HttpOnly'), 'Cookie 应带 HttpOnly（防止 XSS 读取）');
  assert.ok(cookie.includes('SameSite=Strict'), 'Cookie 应带 SameSite=Strict');

  // 用这个 cookie 校验应通过
  const token = readCookie(fakeReq({ cookie }), SESSION_COOKIE);
  assert.equal(token, session.token);
  assert.equal(mgr.check(fakeReq({ cookie })).ok, true);
});

await test('登录：密码错误时抛 AuthError 且不签发会话', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  assert.throws(() => mgr.login(fakeReq(), 'bad-password'), (e) => e instanceof AuthError && e.kind === 'bad-password');
  assert.equal(mgr.sessions.size, 0, '失败不该留下会话');
});

await test('未登录 / token 无效 → 401 类错误', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  assert.throws(() => mgr.check(fakeReq()), (e) => e instanceof AuthError && e.kind === 'unauthorized');
  assert.throws(
    () => mgr.check(fakeReq({ cookie: `${SESSION_COOKIE}=deadbeef` })),
    (e) => e instanceof AuthError && e.kind === 'unauthorized',
  );
});

await test('注销后原 token 立即失效', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  const s = mgr.login(fakeReq(), 'hello-123');
  const cookie = buildSessionCookie(s.token, { maxAgeSec: s.maxAgeSec });
  assert.equal(mgr.check(fakeReq({ cookie })).ok, true);
  mgr.logout(fakeReq({ cookie }));
  assert.throws(() => mgr.check(fakeReq({ cookie })), (e) => e.kind === 'unauthorized');
});

await test('会话过期后失效', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  const s = mgr.login(fakeReq(), 'hello-123');
  const cookie = buildSessionCookie(s.token, { maxAgeSec: s.maxAgeSec });
  // 手动把过期时间调到过去
  mgr.sessions.get(s.token).expiresAt = Date.now() - 1000;
  assert.throws(() => mgr.check(fakeReq({ cookie })), (e) => e.kind === 'expired');
});

await test('改密码会清空所有旧会话', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  const s = mgr.login(fakeReq(), 'hello-123');
  const cookie = buildSessionCookie(s.token, { maxAgeSec: s.maxAgeSec });
  const newHash = mgr.setPassword('another-456');
  store.updateConfig({ auth: { passwordHash: newHash } });
  assert.equal(mgr.sessions.size, 0, '改密码应让旧会话全部失效');
  assert.throws(() => mgr.check(fakeReq({ cookie })), (e) => e.kind === 'unauthorized');
});

// ══════════════════════════════ 三、是否启用

await test('未开鉴权时 check 直接放行', () => {
  const mgr = managerWith({ enabled: false, passwordHash: hashPassword('hello-123') });
  assert.equal(mgr.required, false);
  assert.equal(mgr.check(fakeReq()).ok, true);
});

await test('开了鉴权但没设密码时不算 required（避免自锁）', () => {
  const mgr = managerWith({ enabled: true, passwordHash: '' });
  assert.equal(mgr.hasPassword, false);
  assert.equal(mgr.required, false, '没密码不该要求登录，否则会把自己锁在外面');
});

await test('state() 不泄漏密码摘要', () => {
  const mgr = managerWith({ enabled: true, passwordHash: hashPassword('hello-123') });
  const st = mgr.state();
  assert.equal(JSON.stringify(st).includes('scrypt'), false, 'state 不该含摘要');
  assert.equal(st.hasPassword, true);
  assert.equal(st.required, true);
});

// ══════════════════════════════ 四、失败锁定

await test('连续失败达上限后锁定，且提示剩余次数', () => {
  const mgr = managerWith({
    enabled: true, passwordHash: hashPassword('hello-123'), maxFailures: 3, lockMinutes: 10,
  });
  const req = fakeReq({ ip: '10.0.0.9' });

  // 前两次：提示还剩几次
  let err1;
  try { mgr.login(req, 'wrong'); } catch (e) { err1 = e; }
  assert.equal(err1.kind, 'bad-password');
  assert.match(err1.message, /还可尝试 2 次/);

  try { mgr.login(req, 'wrong'); } catch { /* 第二次 */ }

  // 第三次触发锁定
  let err3;
  try { mgr.login(req, 'wrong'); } catch (e) { err3 = e; }
  assert.equal(err3.kind, 'locked');
  assert.ok(err3.retryAfterSec > 0, '应带 retry-after');

  // 锁定后即使密码正确也不让进
  let locked;
  try { mgr.login(req, 'hello-123'); } catch (e) { locked = e; }
  assert.equal(locked.kind, 'locked');
});

await test('锁定是按 IP 隔离的（换个 IP 不受影响）', () => {
  const mgr = managerWith({
    enabled: true, passwordHash: hashPassword('hello-123'), maxFailures: 2, lockMinutes: 5,
  });
  const bad = fakeReq({ ip: '10.0.0.1' });
  try { mgr.login(bad, 'x'); } catch { /* 1 */ }
  try { mgr.login(bad, 'x'); } catch { /* 2 → 锁 */ }

  // 另一个 IP 仍可正常登录
  const good = fakeReq({ ip: '10.0.0.2' });
  const s = mgr.login(good, 'hello-123');
  assert.ok(s.token);
});

await test('登录成功后清空该 IP 的失败计数', () => {
  const mgr = managerWith({
    enabled: true, passwordHash: hashPassword('hello-123'), maxFailures: 3, lockMinutes: 5,
  });
  const req = fakeReq({ ip: '10.0.0.3' });
  try { mgr.login(req, 'wrong'); } catch { /* 1 次失败 */ }
  mgr.login(req, 'hello-123'); // 成功
  assert.equal(mgr.attempts.has('10.0.0.3'), false, '成功应清空计数');
});

// ══════════════════════════════ 五、启动闸门

await test('启动闸门：本机地址不需要登录', () => {
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    const r = assertAuthUsable({ host, auth: { enabled: false, passwordHash: '' } });
    assert.equal(r.ok, true, `${host} 应放行`);
  }
});

await test('启动闸门：核心 —— 监听非本机但没开鉴权时拒绝启动', () => {
  const r = assertAuthUsable({ host: '0.0.0.0', auth: { enabled: false, passwordHash: '' } });
  assert.equal(r.ok, false, '0.0.0.0 且未开鉴权必须拒绝');
  assert.match(r.message, /0\.0\.0\.0/);
  assert.match(r.message, /密码/, '应给出怎么做的指引');
});

await test('启动闸门：监听非本机但开了鉴权且有密码 → 放行', () => {
  const r = assertAuthUsable({ host: '0.0.0.0', auth: { enabled: true, passwordHash: 'scrypt$x$y$z$aa$bb' } });
  assert.equal(r.ok, true);
});

await test('启动闸门：开了鉴权但没设密码 → 仍拒绝（否则等于没保护）', () => {
  const r = assertAuthUsable({ host: '0.0.0.0', auth: { enabled: true, passwordHash: '' } });
  assert.equal(r.ok, false);
});

// ══════════════════════════════ 六、HTTP 集成

class MockBot extends EventEmitter {
  requireBot() { return this; }
  isRunning() { return false; }
  getStatus() { return { state: 'stopped', appId: '', configured: false, lastError: null }; }
  getBind() { return { state: 'idle' }; }
  async sendReply() { return { id: 'x', timestamp: Date.now() }; }
}

const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);

async function withServer(authCfg, fn) {
  store.resetConfig({ auth: authCfg });
  const srv = createConsoleServer({
    botManager: new MockBot(),
    aiClient: { configured: true, describeMissing: () => [], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    engine: {},
  });
  const addr = await srv.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(base);
  } finally {
    await srv.close();
  }
}

await test('HTTP：未启用鉴权时接口照常可用', async () => {
  await withServer({ enabled: false, passwordHash: '' }, async (base) => {
    const res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(json.status);
  });
});

await test('HTTP：核心 —— 启用后未登录访问 API 返回 401', async () => {
  await withServer({ enabled: true, passwordHash: hashPassword('hello-123') }, async (base) => {
    for (const p of ['/api/status', '/api/config', '/api/messages']) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 401, `${p} 未登录应 401，实际 ${res.status}`);
    }
  });
});

await test('HTTP：登录接口本身放行，登录后可正常访问', async () => {
  await withServer({ enabled: true, passwordHash: hashPassword('hello-123') }, async (base) => {
    // 1. 状态接口（放行）
    const st = await fetch(`${base}/api/auth/status`);
    assert.equal(st.status, 200);
    const stJson = await st.json();
    assert.equal(stJson.required, true);
    assert.equal(stJson.loggedIn, false);

    // 2. 密码错误
    const bad = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(bad.status, 401);

    // 3. 密码正确 → 拿到 Set-Cookie
    const ok = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'hello-123' }),
    });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get('set-cookie');
    assert.ok(setCookie?.includes(SESSION_COOKIE), '应回传 session cookie');
    assert.ok(setCookie.includes('HttpOnly'));

    // 4. 带上 cookie 再请求 → 200
    const token = setCookie.split(';')[0];
    const authed = await fetch(`${base}/api/status`, { headers: { cookie: token } });
    assert.equal(authed.status, 200);

    // 5. 登出后再请求 → 401
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: token } });
    const after = await fetch(`${base}/api/status`, { headers: { cookie: token } });
    assert.equal(after.status, 401);
  });
});

await test('HTTP：静态页在未登录时仍可打开（由前端弹登录框）', async () => {
  await withServer({ enabled: true, passwordHash: hashPassword('hello-123') }, async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200, '登录页本体必须能打开');
    const html = await res.text();
    assert.ok(html.includes('login-mask'), '页面应包含登录遮罩元素');
  });
});

await test('HTTP：安全 —— 密码摘要不能经 PUT /api/config 写入', async () => {
  await withServer({ enabled: false, passwordHash: '' }, async (base) => {
    const fakeHash = 'scrypt$1$1$1$aaaa$bbbb';
    const res = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auth: { passwordHash: fakeHash } }),
    });
    assert.equal(res.status, 200);
    const cfg = store.getConfig();
    assert.notEqual(cfg.auth.passwordHash, fakeHash, '不该接受外部写入的摘要');
  });
});

await test('HTTP：公开配置里不含密码摘要', async () => {
  await withServer({ enabled: true, passwordHash: hashPassword('hello-123') }, async (base) => {
    const res = await fetch(`${base}/api/auth/status`);
    const text = await res.text();
    assert.equal(text.includes('scrypt'), false, '状态接口不该泄漏摘要');
  });
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n鉴权自测失败' : '\n鉴权自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();