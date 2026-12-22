// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 配置版本快照自测：
 *  - 每次 updateConfig / resetConfig 前自动留快照
 *  - 快照内容与当时配置一致（含元信息隔离）
 *  - 回滚能恢复到快照时的配置
 *  - 回滚本身也会先留一份（可再退回）
 *  - 内容相同不重复保存（去重）
 *  - 数量上限裁剪
 *  - HTTP 接口：列表 / 手动创建 / 回滚
 *  - 快照列表不泄漏密钥
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cfgsnap-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);

const HISTORY_DIR = path.join(dataDir, 'config-history');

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

/** 清空快照目录，让每个用例互不影响 */
function resetHistory() {
  try {
    for (const f of fs.readdirSync(HISTORY_DIR)) {
      fs.unlinkSync(path.join(HISTORY_DIR, f));
    }
  } catch { /* 目录不存在 */ }
}

function snapshotFiles() {
  try {
    return fs.readdirSync(HISTORY_DIR).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

// ══════════════════════════════ 一、自动快照

await test('updateConfig 会在改动前留一份快照', () => {
  resetHistory();
  store.resetConfig({});
  resetHistory(); // 清掉 reset 产生的那份，便于计数

  store.updateConfig({ behavior: { maxReplyChars: 1800 } });

  const files = snapshotFiles();
  assert.equal(files.length, 1, `应产生 1 份快照，实际 ${files.length}`);

  // 快照里应是「改动前」的值（默认 1500）
  const snap = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, files[0]), 'utf8'));
  assert.equal(snap.behavior.maxReplyChars, 1500, '快照应是改动前的配置');
  assert.equal(store.getConfig().behavior.maxReplyChars, 1800, '当前配置应是改动后的');
});

await test('resetConfig 也会留快照', () => {
  resetHistory();
  store.resetConfig({});
  store.updateConfig({ behavior: { maxReplyChars: 1999 } });
  resetHistory();

  store.resetConfig({});

  const files = snapshotFiles();
  assert.equal(files.length, 1);
  const snap = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, files[0]), 'utf8'));
  assert.equal(snap.behavior.maxReplyChars, 1999, '快照应是重置前的值');
  assert.equal(store.getConfig().behavior.maxReplyChars, 1500, '重置后回到默认');
});

await test('内容相同不重复保存（去重）', () => {
  resetHistory();
  store.resetConfig({});
  resetHistory();

  // 场景：配置没有任何改动，却反复手动创建快照 → 应去重
  const r1 = store.createConfigSnapshot('manual');
  assert.equal(r1.skipped, false, '首次应真正写入');
  const after1 = snapshotFiles().length;
  assert.equal(after1, 1);

  const r2 = store.createConfigSnapshot('manual');
  assert.equal(r2.skipped, true, '配置未变，重复创建应跳过');
  const after2 = snapshotFiles().length;
  assert.equal(after2, after1, `不该新增文件，实际 ${after2}`);

  // 对照：配置改动后再创建，内容不同 → 应真正写入
  store.updateConfig({ behavior: { maxReplyChars: 1600 } });
  const r3 = store.createConfigSnapshot('manual');
  assert.equal(r3.skipped, false, '配置变了应写入');
});

// ══════════════════════════════ 二、列表

await test('listConfigSnapshots 返回摘要且不含密钥', () => {
  resetHistory();
  store.resetConfig({ bot: { appId: '123456', appSecret: 'super-secret-value' }, ai: { apiKey: 'sk-abcdef123456' } });
  store.updateConfig({ behavior: { maxReplyChars: 1700 } });

  const list = store.listConfigSnapshots();
  assert.ok(list.length >= 1, '应有快照');
  const first = list[0];
  assert.ok(first.file, '应有文件名');
  assert.ok(first.at > 0, '应有时间戳');
  assert.ok(first.summary, '应有摘要');
  assert.equal(typeof first.summary.aiModel, 'string');
  assert.equal(typeof first.summary.port, 'number');

  // 关键：摘要里不能出现密钥
  const json = JSON.stringify(list);
  assert.equal(json.includes('super-secret-value'), false, '不该泄漏 appSecret');
  assert.equal(json.includes('sk-abcdef123456'), false, '不该泄漏 apiKey');
});

await test('列表新的在前', async () => {
  resetHistory();
  store.resetConfig({});
  resetHistory();

  store.updateConfig({ behavior: { maxReplyChars: 1501 } });
  await new Promise((r) => { setTimeout(r, 1100); }); // 文件名精确到秒
  store.updateConfig({ behavior: { maxReplyChars: 1502 } });

  const list = store.listConfigSnapshots();
  assert.ok(list.length >= 2, `应有至少 2 份，实际 ${list.length}`);
  assert.ok(list[0].at >= list[1].at, '应按时间倒序');
});

// ══════════════════════════════ 三、回滚

await test('核心：回滚能恢复到快照时的配置', () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  resetHistory();

  // 改成 2000（这份快照记录了 1500）
  store.updateConfig({ behavior: { maxReplyChars: 2000 } });
  const snap = store.listConfigSnapshots()[0];
  assert.ok(snap, '应有快照');

  // 再改一次，让当前值偏离
  store.updateConfig({ behavior: { maxReplyChars: 1234 } });
  assert.equal(store.getConfig().behavior.maxReplyChars, 1234);

  // 回滚到那份记录 1500 的快照
  const r = store.restoreConfigSnapshot(snap.file);
  assert.equal(r.ok, true, '回滚应成功');
  assert.equal(store.getConfig().behavior.maxReplyChars, 1500, '应恢复到快照时的值');
});

await test('回滚前也会留一份，可再退回去', () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  resetHistory();

  store.updateConfig({ behavior: { maxReplyChars: 1777 } }); // 快照A 记录 1500
  const snapA = store.listConfigSnapshots()[0];
  store.updateConfig({ behavior: { maxReplyChars: 1888 } }); // 快照B 记录 1777

  // 回滚到快照A（它记录的是 1500）
  store.restoreConfigSnapshot(snapA.file);
  assert.equal(store.getConfig().behavior.maxReplyChars, 1500, '应恢复到快照A记录的值');

  // 回滚前应先把「1888」这一状态存下来，便于反悔
  const after = store.listConfigSnapshots();
  const hasRollbackPoint = after.some((s) => {
    const data = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, s.file), 'utf8'));
    return data.behavior?.maxReplyChars === 1888;
  });
  assert.ok(hasRollbackPoint, '回滚前应先留一份 1888 的快照，便于反悔');

  // 真的能退回去
  const point = after.find((s) => {
    const data = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, s.file), 'utf8'));
    return data.behavior?.maxReplyChars === 1888;
  });
  store.restoreConfigSnapshot(point.file);
  assert.equal(store.getConfig().behavior.maxReplyChars, 1888, '应能再退回到回滚前');
});

await test('回滚不存在的快照返回错误而不崩溃', () => {
  const r = store.restoreConfigSnapshot('不存在的文件.json');
  assert.equal(r.ok, false);
  assert.match(r.error, /不存在|损坏/);
});

await test('回滚会拒绝路径穿越（只取 basename）', () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  const before = store.getConfig().behavior.maxReplyChars;

  // 尝试用 ../ 跳出快照目录
  const r = store.restoreConfigSnapshot('../../config.json');
  assert.equal(r.ok, false, '不该成功');
  assert.equal(store.getConfig().behavior.maxReplyChars, before, '配置不该被改动');
});

// ══════════════════════════════ 四、手动快照与上限

await test('手动创建快照', () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  resetHistory();

  const r = store.createConfigSnapshot('manual');
  assert.equal(r.ok, true);
  assert.equal(r.skipped, false, '首次应真正写入');
  assert.equal(snapshotFiles().length, 1);

  // 内容没变时再建应跳过
  const r2 = store.createConfigSnapshot('manual');
  assert.equal(r2.skipped, true, '内容相同应跳过');
});

await test('快照数量有上限，超出裁剪最旧的', () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  resetHistory();

  // 造 35 份不同内容的快照（上限 30）
  for (let i = 0; i < 35; i += 1) {
    store.updateConfig({ behavior: { maxReplyChars: 1000 + i } });
    // 每份内容都不同，不会被去重
  }
  const count = snapshotFiles().length;
  assert.ok(count <= 30, `快照数应不超过 30，实际 ${count}`);
  assert.ok(count >= 28, `应保留接近上限的数量，实际 ${count}`);
});

// ══════════════════════════════ 五、HTTP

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

await test('HTTP：GET /api/config/history 返回快照列表', async () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  resetHistory();
  store.updateConfig({ behavior: { maxReplyChars: 1666 } });

  await withServer(async (base) => {
    const res = await fetch(`${base}/api/config/history`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(Array.isArray(json.snapshots), '应返回数组');
    assert.ok(json.snapshots.length >= 1);

    const text = JSON.stringify(json);
    assert.equal(/appSecret"\s*:\s*"[^"]{8,}/.test(text), false, '不该回传明文密钥');
  });
});

await test('HTTP：POST /api/config/history 手动创建快照', async () => {
  resetHistory();
  store.resetConfig({});
  resetHistory();

  await withServer(async (base) => {
    const res = await fetch(`${base}/api/config/history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'test' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.ok(json.file, '应返回文件名');
  });
});

await test('HTTP：POST /api/config/restore 回滚生效', async () => {
  resetHistory();
  store.resetConfig({ behavior: { maxReplyChars: 1500 } });
  resetHistory();
  store.updateConfig({ behavior: { maxReplyChars: 1950 } });
  const target = store.listConfigSnapshots()[0];
  store.updateConfig({ behavior: { maxReplyChars: 1111 } });

  await withServer(async (base) => {
    const res = await fetch(`${base}/api/config/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: target.file }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.config.behavior.maxReplyChars, 1500, '应恢复到快照值');
  });
});

await test('HTTP：回滚缺少 file 参数时返回 400', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/config/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });
});

await test('HTTP：回滚不存在的快照返回 400 而非 500', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/config/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: 'nope.json' }),
    });
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.ok(json.error?.message);
  });
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n配置快照自测失败' : '\n配置快照自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();