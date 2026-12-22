// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * MCP 接入自测（#7）：
 *  - 工具名命名空间：prefixToolName / parseToolName 往返
 *  - stdio 传输：真实拉起子进程，完成 initialize → tools/list → tools/call
 *  - 未启用 / 无 server 时不暴露任何工具
 *  - 单个 server 崩溃不影响其他 server（隔离）
 *  - 工具调用失败返回可读原因（不抛出）
 *  - 参数非法 JSON 的兜底
 *  - isError 结果会带上「工具返回错误」
 *  - HTTP 传输（用本地 HTTP server 模拟）
 *  - closeAll 能收掉子进程
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mcp-data-'));
process.env.QQBOT_DATA_DIR = dataDir;

const {
  McpManager, McpConnection, prefixToolName, parseToolName, McpError,
} = await import(toUrl(P('src/mcp.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);

const MOCK_SERVER = P('test/fixtures/mock-mcp-server.mjs');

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

/** 造一份带 MCP 配置的 manager */
function makeManager(servers, over = {}) {
  const cfg = {
    mcp: {
      enabled: true,
      servers,
      timeoutMs: 15000,
      ...over,
    },
  };
  return new McpManager(() => cfg, { log: () => {} });
}

/** 用 mock server 起一个 stdio server 配置 */
function stdioServer(id, env = {}) {
  return {
    id,
    label: `Mock ${id}`,
    transport: 'stdio',
    command: process.execPath,
    args: [MOCK_SERVER],
    enabled: true,
    env,
  };
}

// ══════════════════════════════ 一、命名空间

await test('工具名加前缀后可解析回来', () => {
  const full = prefixToolName('fs', 'read_file');
  assert.equal(full, 'mcp__fs__read_file');
  assert.deepEqual(parseToolName(full), { serverId: 'fs', tool: 'read_file' });
});

await test('非 MCP 工具名解析返回 null', () => {
  assert.equal(parseToolName('send_image'), null);
  assert.equal(parseToolName('mcp__onlyserver'), null);
  assert.equal(parseToolName(''), null);
  assert.equal(parseToolName(null), null);
});

await test('serverId 含分隔符时也能解析（按第一个分隔）', () => {
  const full = prefixToolName('a__b', 'tool');
  assert.deepEqual(parseToolName(full), { serverId: 'a', tool: 'b__tool' });
});

// ══════════════════════════════ 二、未启用

await test('未启用时不暴露工具', async () => {
  const pm = makeManager([stdioServer('s1')], { enabled: false });
  assert.equal(pm.enabled, false);
  assert.deepEqual(pm.definitions(), []);
  assert.equal(pm.has('mcp__s1__echo'), false);
});

await test('没有配置 server 时 refresh 不报错', async () => {
  const pm = makeManager([]);
  const out = await pm.refresh();
  assert.equal(out.servers, 0);
  assert.equal(out.tools, 0);
});

// ══════════════════════════════ 三、stdio 真实连接

await test('核心：stdio 连接 → 列工具 → 调工具（echo）', async () => {
  const pm = makeManager([stdioServer('s1')]);
  const out = await pm.refresh();

  assert.equal(out.tools >= 2, true, `应至少列出 echo/add，实际 ${out.tools}`);

  const names = pm.definitions().map((d) => d.function.name);
  assert.ok(names.includes('mcp__s1__echo'), '应有 echo');
  assert.ok(names.includes('mcp__s1__add'), '应有 add');

  const res = await pm.call('mcp__s1__echo', JSON.stringify({ text: '你好世界' }));
  assert.equal(res, '你好世界', '工具应收到参数并返回文本');

  await pm.closeAll();
});

await test('多个工具的返回值正确（add）', async () => {
  const pm = makeManager([stdioServer('s2')]);
  await pm.refresh();

  const res = await pm.call('mcp__s2__add', JSON.stringify({ a: 3, b: 4 }));
  assert.equal(res, '7');

  await pm.closeAll();
});

await test('工具 definition 带上服务描述与参数 schema', async () => {
  const pm = makeManager([stdioServer('s3')]);
  await pm.refresh();

  const def = pm.definitions().find((d) => d.function.name === 'mcp__s3__echo');
  assert.ok(def, '应有 echo 定义');
  assert.match(def.function.description, /原样返回/);
  assert.equal(def.function.parameters.type, 'object');
  assert.ok(def.function.parameters.properties.text, '应带上参数 schema');

  await pm.closeAll();
});

await test('serverInfo 被记录（供控制台展示）', async () => {
  const pm = makeManager([stdioServer('s4')]);
  await pm.refresh();

  const list = pm.list();
  const s = list.servers.find((x) => x.id === 's4');
  assert.equal(s.connected, true);
  assert.equal(s.serverInfo?.name, 'mock-mcp');
  assert.equal(s.serverInfo?.version, '9.9.9');
  assert.ok(s.tools >= 2);

  await pm.closeAll();
});

// ══════════════════════════════ 四、隔离与容错

await test('核心：一个 server 崩溃不影响另一个', async () => {
  const good = stdioServer('good');
  // 用 args 带上崩溃开关的环境变量做不到，改用包装命令
  const bad = {
    id: 'bad',
    label: '会崩的',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.exit(1)'],
    enabled: true,
  };

  const pm = makeManager([bad, good]);
  const out = await pm.refresh();

  const list = pm.list();
  const badStatus = list.servers.find((s) => s.id === 'bad');
  const goodStatus = list.servers.find((s) => s.id === 'good');

  assert.equal(badStatus.connected, false, '坏 server 应标记未连接');
  assert.ok(badStatus.error, '应记录错误信息');
  assert.equal(goodStatus.connected, true, '好 server 应正常连接');
  assert.equal(out.tools >= 2, true, '好 server 的工具仍应可用');

  // 好 server 的工具能正常调用
  const res = await pm.call('mcp__good__echo', JSON.stringify({ text: 'ok' }));
  assert.equal(res, 'ok');

  await pm.closeAll();
});

await test('命令不存在时记录错误而不抛', async () => {
  const pm = makeManager([{
    id: 'ghost',
    transport: 'stdio',
    command: 'definitely-not-a-real-command-xyz',
    args: [],
    enabled: true,
  }]);
  const out = await pm.refresh();
  assert.equal(out.tools, 0);

  const s = pm.list().servers[0];
  assert.equal(s.connected, false);
  assert.ok(s.error);

  await pm.closeAll();
});

await test('调用不存在的工具返回提示', async () => {
  const pm = makeManager([stdioServer('s5')]);
  await pm.refresh();
  // 工具不在映射表里 → 直接提示（不会真的去敲 server）
  const res = await pm.call('mcp__s5__nope', '{}');
  assert.match(res, /没有名为 mcp__s5__nope 的工具/);
  await pm.closeAll();
});

await test('server 端存在但工具名写错时，透传 server 的错误信息', async () => {
  const pm = makeManager([stdioServer('s5b')]);
  await pm.refresh();
  // 绕过映射表直接打 server，模拟「映射里没有但 server 也不认识」
  const conn = pm.connections.get('s5b');
  const out = await conn.callTool('definitely_missing', {});
  const texts = (out.content ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('');
  assert.match(texts, /未知工具|没有/, `server 应返回可读错误，实际：${texts}`);
  await pm.closeAll();
});

await test('参数非法 JSON 时退化为空对象（不崩）', async () => {
  const pm = makeManager([stdioServer('s6')]);
  await pm.refresh();
  const res = await pm.call('mcp__s6__echo', '{bad json');
  // echo 拿不到 text，返回空串
  assert.equal(res, '');
  await pm.closeAll();
});

await test('工具返回 isError 时结果带上「工具返回错误」', async () => {
  // 用 -e 起一个总是返回 isError 的 server 太啰嗦，这里直接验证管理器对 isError 的处理
  const pm = makeManager([stdioServer('s7')]);
  await pm.refresh();

  const conn = pm.connections.get('s7');
  // 猴补丁：模拟 server 返回 isError
  const original = conn.callTool.bind(conn);
  conn.callTool = async () => ({ content: [{ type: 'text', text: '服务器说不行' }], isError: true });

  const res = await pm.call('mcp__s7__echo', '{}');
  assert.match(res, /工具返回错误/);
  assert.match(res, /服务器说不行/);

  conn.callTool = original;
  await pm.closeAll();
});

await test('非文本内容给出说明而不是空串', async () => {
  const pm = makeManager([stdioServer('s8')]);
  await pm.refresh();

  const conn = pm.connections.get('s8');
  const original = conn.callTool.bind(conn);
  conn.callTool = async () => ({ content: [{ type: 'image', data: 'xxx' }] });

  const res = await pm.call('mcp__s8__echo', '{}');
  assert.match(res, /image/, '应说明返回了什么类型');

  conn.callTool = original;
  await pm.closeAll();
});

// ══════════════════════════════ 五、HTTP 传输

await test('核心：HTTP 传输能完成握手与工具调用', async () => {
  // 起一个最小 HTTP MCP server
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let msg = {};
      try { msg = JSON.parse(body); } catch { /* 忽略 */ }

      // 通知（无 id）直接回 200 空
      if (msg.id === undefined) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

      const reply = (result) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      };

      if (msg.method === 'initialize') {
        reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'http-mock', version: '1.0.0' },
        });
        return;
      }
      if (msg.method === 'tools/list') {
        reply({
          tools: [{
            name: 'ping_http',
            description: 'HTTP 工具',
            inputSchema: { type: 'object', properties: {} },
          }],
        });
        return;
      }
      if (msg.method === 'tools/call') {
        reply({ content: [{ type: 'text', text: `http 收到 ${msg.params?.name}` }] });
        return;
      }
      reply({});
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const pm = makeManager([{
      id: 'http1',
      label: 'HTTP mock',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      enabled: true,
    }]);

    const out = await pm.refresh();
    assert.equal(out.tools, 1);

    const res = await pm.call('mcp__http1__ping_http', '{}');
    assert.match(res, /http 收到 ping_http/);

    const s = pm.list().servers[0];
    assert.equal(s.transport, 'http');
    assert.equal(s.connected, true);

    await pm.closeAll();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test('HTTP 返回 500 时记录错误而不抛', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('boom');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const pm = makeManager([{
      id: 'httpfail',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      enabled: true,
    }]);
    const out = await pm.refresh();
    assert.equal(out.tools, 0);
    assert.ok(pm.list().servers[0].error);

    await pm.closeAll();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ══════════════════════════════ 六、清理

await test('closeAll 后连接被清空、工具不可用', async () => {
  const pm = makeManager([stdioServer('s9')]);
  await pm.refresh();
  const before = pm.definitions().length;
  assert.ok(before > 0);

  await pm.closeAll();

  // 连接表清空后，has 仍可能为 true（toolMap 未清），但调用会失败
  const res = await pm.call('mcp__s9__echo', JSON.stringify({ text: 'x' }));
  assert.match(res, /未连接|失败/, '断开后调用应给出提示');
});

await test('McpError 携带 code 与 serverId', () => {
  const err = new McpError('出错了', { code: -32000, serverId: 'abc', data: { a: 1 } });
  assert.equal(err.code, -32000);
  assert.equal(err.serverId, 'abc');
  assert.deepEqual(err.data, { a: 1 });
  assert.equal(err.name, 'McpError');
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\nMCP 接入自测失败' : '\nMCP 接入自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();