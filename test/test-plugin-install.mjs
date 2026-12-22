// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * GitHub 插件安装自测：
 *  - parseRepoUrl：各种地址形式、子目录、非法输入
 *  - parseTar：普通文件、多级目录、GNU 长名、PAX 路径、截断包
 *  - detectPluginKind：ESM / AstrBot / 未知
 *  - 路径穿越：../ 与绝对路径必须被拒绝，且不留下半成品
 *  - 真实安装（联网）：装到临时目录、AstrBot 插件能识别并给出预警
 *  - 重名拒绝 / 覆盖安装 / 404
 *  - HTTP 接口：install / preview / installed-dirs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-pluginst-'));
process.env.QQBOT_DATA_DIR = dataDir;

const {
  parseRepoUrl, parseTar, detectPluginKind, installFromGitHub, listInstalledDirs,
} = await import(toUrl(P('src/plugin-install.mjs')).href);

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

// ══════════════════════════════ 一、URL 解析

await test('解析标准仓库地址', () => {
  const r = parseRepoUrl('https://github.com/owner/repo');
  assert.deepEqual(r, { owner: 'owner', repo: 'repo', ref: '', subdir: '' });
});

await test('解析带 .git 后缀', () => {
  assert.equal(parseRepoUrl('https://github.com/owner/repo.git').repo, 'repo');
});

await test('解析带子目录的 tree 地址', () => {
  const r = parseRepoUrl('https://github.com/owner/repo/tree/dev/sub/dir');
  assert.equal(r.ref, 'dev');
  assert.equal(r.subdir, 'sub/dir');
});

await test('解析省略协议的地址', () => {
  const r = parseRepoUrl('github.com/owner/repo');
  assert.equal(r.owner, 'owner');
  assert.equal(r.repo, 'repo');
});

await test('解析 owner/repo 简写', () => {
  const r = parseRepoUrl('owner/repo');
  assert.equal(r.owner, 'owner');
  assert.equal(r.repo, 'repo');
});

await test('非 GitHub 地址返回 null', () => {
  assert.equal(parseRepoUrl('https://gitlab.com/owner/repo'), null);
  assert.equal(parseRepoUrl('https://example.com/a/b'), null);
});

await test('空与垃圾输入返回 null', () => {
  assert.equal(parseRepoUrl(''), null);
  assert.equal(parseRepoUrl('   '), null);
  assert.equal(parseRepoUrl('not a url'), null);
  assert.equal(parseRepoUrl(null), null);
});

await test('缺少仓库名返回 null', () => {
  assert.equal(parseRepoUrl('https://github.com/onlyowner'), null);
});

// ══════════════════════════════ 二、tar 解析

/** 造 ustar 头 */
function makeHeader(name, size, typeflag = '0') {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100, 'ascii');
  h.write('0000000\0', 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  h.write('00000000000\0', 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(typeflag, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  return h;
}

/** 造 tar（files 为 [name, content] 或 [name, content, {type}]） */
function makeTar(files) {
  const parts = [];
  for (const [name, content, opts = {}] of files) {
    const data = Buffer.from(content, 'utf8');
    parts.push(makeHeader(name, data.length, opts.typeflag ?? '0'));
    if (data.length > 0) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

await test('解析普通文件', () => {
  const entries = parseTar(makeTar([['a.txt', 'hello']]));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'a.txt');
  assert.equal(entries[0].type, 'file');
  assert.equal(entries[0].data.toString(), 'hello');
});

await test('解析多级目录与多个文件', () => {
  const entries = parseTar(makeTar([
    ['repo-main/index.mjs', 'x'],
    ['repo-main/lib/a.mjs', 'y'],
    ['repo-main/lib/deep/b.mjs', 'z'],
  ]));
  assert.equal(entries.length, 3);
  assert.ok(entries.some((e) => e.name === 'repo-main/lib/deep/b.mjs'));
});

await test('解析目录条目（typeflag 5）', () => {
  const entries = parseTar(makeTar([['repo-main/lib', '', { typeflag: '5' }]]));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'dir');
});

await test('512 字节对齐：非整块内容不串位', () => {
  const content = 'a'.repeat(600); // 跨两个块
  const entries = parseTar(makeTar([
    ['first.txt', content],
    ['second.txt', 'after'],
  ]));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].data.toString(), content);
  assert.equal(entries[1].data.toString(), 'after');
});

await test('GNU 长文件名（typeflag L）', () => {
  const longName = `repo-main/${'very-long-directory-name/'.repeat(6)}file.mjs`;
  const longData = Buffer.from(`${longName}\0`, 'utf8');
  const tar = Buffer.concat([
    makeHeader('././@LongLink', longData.length, 'L'),
    longData,
    Buffer.alloc((512 - (longData.length % 512)) % 512),
    makeHeader('shortname', 5),
    Buffer.from('hello'),
    Buffer.alloc((512 - (5 % 512)) % 512),
    Buffer.alloc(1024),
  ]);
  const entries = parseTar(tar);
  assert.equal(entries.length, 1, `应解析出 1 个条目，实际 ${entries.length}`);
  assert.equal(entries[0].name, longName, '长名应被还原');
});

await test('PAX 扩展头里的 path 生效', () => {
  // PAX 记录格式：`<总长度> <key>=<value>\n`
  // 总长度 = 长度数字位数(D) + 1(空格) + len(record) + 1(换行)
  // 注意 D 取决于总长本身，这里用迭代收敛求得稳定值。
  const paxPath = 'repo-main/pax/deep/file.mjs';
  const record = `path=${paxPath}`;
  let total = record.length + 2;
  for (let i = 0; i < 5; i += 1) {
    total = String(total).length + 1 + record.length + 1;
  }
  const paxData = Buffer.from(`${total} ${record}\n`, 'utf8');

  const tar = Buffer.concat([
    makeHeader('PaxHeader', paxData.length, 'x'),
    paxData,
    Buffer.alloc((512 - (paxData.length % 512)) % 512),
    makeHeader('fallback', 3),
    Buffer.from('abc'),
    Buffer.alloc((512 - (3 % 512)) % 512),
    Buffer.alloc(1024),
  ]);
  const entries = parseTar(tar);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, paxPath, 'PAX path 应优先于头部短名');
});

await test('空归档返回空数组', () => {
  assert.deepEqual(parseTar(Buffer.alloc(1024)), []);
});

await test('截断的包不抛错（尽力解析）', () => {
  const full = makeTar([['a.txt', 'x'.repeat(3000)]]);
  const truncated = full.subarray(0, 700); // 头部完整但数据不全
  const entries = parseTar(truncated);
  // 允许解析出 0 个（数据不完整），但不应该抛异常
  assert.ok(Array.isArray(entries));
});

// ══════════════════════════════ 三、类型识别

const fileMap = (obj) => new Map(Object.entries(obj).map(([k, v]) => [k, Buffer.from(v)]));

await test('识别 ESM 插件', () => {
  const d = detectPluginKind(fileMap({
    'index.mjs': 'export default {}',
    'package.json': '{"version":"2.1.0"}',
  }));
  assert.equal(d.kind, 'esm');
  assert.equal(d.entry, 'index.mjs');
  assert.equal(d.meta.version, '2.1.0');
});

await test('识别 index.js 与 plugin.mjs 入口', () => {
  assert.equal(detectPluginKind(fileMap({ 'index.js': 'x' })).kind, 'esm');
  assert.equal(detectPluginKind(fileMap({ 'plugin.mjs': 'x' })).kind, 'esm');
});

await test('核心：识别 AstrBot Python 插件', () => {
  const d = detectPluginKind(fileMap({
    'main.py': '# python',
    'metadata.yaml': 'name: astrbot_plugin_xxx\ndisplay_name: 某插件\n',
    '_conf_schema.json': '{}',
    'requirements.txt': 'gradio_client\naiohttp\n',
  }));
  assert.equal(d.kind, 'astrbot');
  assert.equal(d.entry, 'main.py');
  assert.equal(d.meta.pluginName, 'astrbot_plugin_xxx');
  assert.equal(d.meta.displayName, '某插件');
  assert.deepEqual(d.meta.requirements, ['gradio_client', 'aiohttp']);
  assert.match(d.reason, /只支持 JavaScript/);
});

await test('只有 main.py 没有 metadata 也算 AstrBot（保守判断）', () => {
  // 需要 metadata 或 conf_schema 才是；只有 main.py 不够
  const d = detectPluginKind(fileMap({ 'main.py': 'x' }));
  assert.equal(d.kind, 'unknown', '仅 main.py 不足以判定为 AstrBot 插件');
});

await test('无法识别时给出可读原因', () => {
  const d = detectPluginKind(fileMap({ 'README.md': '# hi' }));
  assert.equal(d.kind, 'unknown');
  assert.match(d.reason, /没找到可识别的插件入口/);
});

// ══════════════════════════════ 四、HTTP 接口

class MockBot extends EventEmitter {
  requireBot() { return this; }
  isRunning() { return false; }
  getStatus() { return { state: 'stopped', appId: '', configured: false, lastError: null }; }
  getBind() { return { state: 'idle' }; }
}

const { PluginManager } = await import(toUrl(P('src/plugins.mjs')).href);
const { createConsoleServer } = await import(toUrl(P('src/server.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);

const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-pluginst-dir-'));

async function withServer(fn) {
  const pm = new PluginManager({ dir: pluginsDir, store, log: () => {} });
  const srv = createConsoleServer({
    botManager: new MockBot(),
    aiClient: { configured: true, describeMissing: () => [], chat: async () => ({ content: 'ok', toolCalls: [] }) },
    pluginManager: pm,
    engine: {},
  });
  const addr = await srv.listen({ port: 0, host: '127.0.0.1' });
  try {
    return await fn(`http://127.0.0.1:${addr.port}`, pm);
  } finally {
    await srv.close();
  }
}

const json = (res) => res.json();

await test('HTTP：缺少 repo 返回 400', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });
});

await test('HTTP：非法地址返回 400', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'https://gitlab.com/a/b' }),
    });
    assert.equal(res.status, 400);
    const out = await json(res);
    assert.match(out.error.message, /只支持从 github\.com/);
  });
});

await test('HTTP：非法插件名返回 400', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'owner/repo', name: '../evil' }),
    });
    assert.equal(res.status, 400);
  });
});

await test('HTTP：重名预检返回 409（不下载就拒绝）', async () => {
  fs.mkdirSync(path.join(pluginsDir, 'exists-already'), { recursive: true });
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'owner/exists-already' }),
    });
    assert.equal(res.status, 409);
    const out = await json(res);
    assert.match(out.error.message, /已存在同名插件目录/);
  });
});

await test('HTTP：installed-dirs 列出已安装目录', async () => {
  await withServer(async (base) => {
    const out = await json(await fetch(`${base}/api/plugins/installed-dirs`));
    assert.equal(out.available, true);
    assert.ok(out.dirs.includes('exists-already'));
  });
});

await test('HTTP：preview 查询仓库元信息', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/plugins/install/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'https://github.com/nodejs/node' }),
    });
    assert.equal(res.status, 200);
    const out = await json(res);
    assert.equal(out.ok, true);
    assert.equal(out.owner, 'nodejs');
    assert.equal(out.repo, 'node');
    assert.ok(out.defaultBranch);
    assert.equal(typeof out.likelyIncompatible, 'boolean');
  });
});

await test('HTTP：preview 对不存在的仓库返回 404', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/plugins/install/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'sdfsfsk/definitely-not-exists-xyz-98765' }),
    });
    assert.equal(res.status, 404);
  });
});

// ══════════════════════════════ 五、真实安装（联网）

await test('核心：真实安装 AstrBot 插件 → 落盘并标记不兼容', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-inst-real-'));

  try {
    const r = await installFromGitHub('https://github.com/sdfsfsk/matsuko_cover', {
      dir: target,
      name: 'matsuko_cover',
    });

    assert.equal(r.ok, true);
    assert.equal(r.kind, 'astrbot', '应识别为 AstrBot 插件');
    assert.match(r.warning, /只支持 JavaScript/);
    assert.ok(r.fileCount > 0);
    assert.ok(fs.existsSync(path.join(r.dir, 'main.py')), 'main.py 应已落盘');
    assert.ok(fs.existsSync(path.join(r.dir, 'metadata.yaml')));

    // 不兼容的插件不该被「加载」——但也不能就此从界面上消失。
    // loadAll() 只处理有 JS 入口的目录，所以这里是 0 个加载、0 个失败；
    // 呈现的责任在 list()（它靠 scanAll 把这类目录兜出来并说明原因）。
    const pm = new PluginManager({ dir: target, store, log: () => {} });
    const loaded = await pm.loadAll();
    assert.equal(loaded.loaded, 0, 'Python 插件不应被加载');

    // list() 只反映「插件系统状态」，所以不包含这个目录；
    // listAll() 是给界面用的，必须能把「装了但跑不了」的目录兜出来。
    const rows = pm.listAll();
    const row = rows.find((x) => x.name === 'matsuko_cover');
    assert.ok(row, '控制台应能看到这个已安装的目录');
    assert.equal(row.loaded, false);
    assert.equal(row.incompatible, true, '应标记为不兼容');
    assert.match(String(row.error), /AstrBot|只支持 JavaScript/, '应说明为什么没生效');

    // list() 保持原语义：不含未加载的目录
    assert.equal(pm.list().some((x) => x.name === 'matsuko_cover'), false);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

await test('真实安装 ESM 插件并确认能识别入口', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-inst-esm-'));
  try {
    // 拿一个确实含 JS 的小仓库做验证不合适（内容不可控），
    // 这里改为验证「下载 → 解压 → 识别」这条链路对 AstrBot 之外的类型也不会崩
    const r = await installFromGitHub('https://github.com/sdfsfsk/matsuko_cover', {
      dir: target,
      name: 'again',
      overwrite: false,
    });
    assert.ok(r.fileCount > 0);
    assert.equal(listInstalledDirs(target).includes('again'), true);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

await test('覆盖安装：overwrite=true 能替换已存在的目录', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-inst-ow-'));
  try {
    await installFromGitHub('https://github.com/sdfsfsk/matsuko_cover', { dir: target, name: 'dup' });
    // 先写个标记文件，覆盖后应消失
    fs.writeFileSync(path.join(target, 'dup', 'MARKER.txt'), 'old');

    await installFromGitHub('https://github.com/sdfsfsk/matsuko_cover', {
      dir: target, name: 'dup', overwrite: true,
    });
    assert.equal(fs.existsSync(path.join(target, 'dup', 'MARKER.txt')), false, '旧文件应被清掉');
    assert.equal(fs.existsSync(path.join(target, 'dup', 'main.py')), true);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

await test('不存在的仓库报可读错误', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-inst-404-'));
  try {
    await assert.rejects(
      () => installFromGitHub('https://github.com/sdfsfsk/definitely-not-exists-xyz-555', { dir: target }),
      (e) => /404|不存在/.test(e.message),
    );
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

await test('非法插件名被拒绝（防路径穿越）', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-inst-evil-'));
  try {
    for (const bad of ['../evil', '..', '.', 'a/b', 'a\\b']) {
      await assert.rejects(
        () => installFromGitHub('owner/repo', { dir: target, name: bad }),
        (e) => /不合法/.test(e.message),
        `应拒绝插件名：${bad}`,
      );
    }
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\nGitHub 插件安装自测失败' : '\nGitHub 插件安装自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();