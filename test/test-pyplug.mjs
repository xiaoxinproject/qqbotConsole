// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * Python 插件自测。
 *
 * 覆盖三层：
 *   · SDK（python/qqbot）：define_plugin 校验、Context 动作缓冲
 *   · 宿主（python/host.py）：JSON-RPC、stdout 保护、错误隔离
 *   · 桥接 + 插件系统：加载、命令回放、工具、热加载、AstrBot 拒载
 *
 * 没装 Python 时整套跳过（不算失败）—— 否则 Windows 上没配 Python 的用户
 * 跑 npm test 会看到一片红。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-pyplug-'));
const pluginsDir = path.join(dataDir, 'plugins');
process.env.QQBOT_DATA_DIR = dataDir;
process.env.QQBOT_PLUGINS_DIR = pluginsDir;

/** 探测 Python 是否可用 */
function detectPython() {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(process.platform === 'win32' ? 'python' : 'python3', ['--version'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve('');
      return;
    }
    let text = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* 忽略 */ }
      resolve('');
    }, 8000);
    timer.unref?.();
    proc.stdout?.on('data', (c) => { text += c.toString(); });
    proc.stderr?.on('data', (c) => { text += c.toString(); });
    proc.on('error', () => { clearTimeout(timer); resolve(''); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? text.trim() : '');
    });
  });
}

const pythonVersion = await detectPython();

if (!pythonVersion) {
  console.log('  SKIP  未检测到 Python，跳过 Python 插件测试');
  console.log('\nPython 插件：0 通过 / 0 失败（已跳过）');
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
}

const { PluginManager, PY_ENTRY_CANDIDATES } = await import(toUrl(P('src/plugins.mjs')).href);
const { PyPluginBridge } = await import(toUrl(P('src/python-plugin.mjs')).href);
const { normalizeConfig } = await import(toUrl(P('src/config.mjs')).href);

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

// ══════════════════════════════════════ 造插件目录

fs.mkdirSync(pluginsDir, { recursive: true });

/** 我们的 Python 插件 */
const pyDir = path.join(pluginsDir, 'pyhello');
fs.mkdirSync(pyDir, { recursive: true });
fs.writeFileSync(path.join(pyDir, 'plugin.py'), `
from qqbot import define_plugin

async def greet(ctx, arg):
    print("这句 print 不该污染协议流")
    ctx.reply(f"你好，{arg or '陌生人'}")
    ctx.send_image("开心")

async def voice_only(ctx, arg):
    ctx.send_voice("只有语音")

async def audio_fn(ctx, arg):
    ctx.send_audio(b"\\x01\\x02\\x03", name="t.mp3", text="说明")

async def boom(ctx, arg):
    ctx.reply("我已经说了一句")
    raise ValueError("故意出错")

def sync_fn(ctx, arg):
    ctx.reply("同步也能用")

async def tool_fn(args, ctx):
    return "py-tool:" + str(args.get("q", ""))

PLUGIN = define_plugin(
    name="hello",
    version="3.1.4",
    description="Python 测试插件",
    author="测试",
    commands=[
        {"name": "/pyhello", "aliases": ["/py"], "description": "打招呼", "handler": greet},
        {"name": "/pyvoice", "handler": voice_only},
        {"name": "/pyaudio", "handler": audio_fn},
        {"name": "/pyboom", "handler": boom},
        {"name": "/pysync", "handler": sync_fn},
    ],
    tools=[{
        "definition": {"type": "function", "function": {
            "name": "py_search", "description": "搜索",
            "parameters": {"type": "object", "properties": {"q": {"type": "string"}}},
        }},
        "handler": tool_fn,
    }],
)
`, 'utf8');

/** AstrBot 插件（应被拒载） */
const astrDir = path.join(pluginsDir, 'astr-demo');
fs.mkdirSync(astrDir, { recursive: true });
fs.writeFileSync(path.join(astrDir, 'main.py'), 'import astrbot.api\n', 'utf8');
fs.writeFileSync(path.join(astrDir, 'metadata.yaml'), 'name: astr-demo\n', 'utf8');

/** 语法坏掉的 Python 插件 */
const badDir = path.join(pluginsDir, 'pybad');
fs.mkdirSync(badDir, { recursive: true });
fs.writeFileSync(path.join(badDir, 'plugin.py'), '这是语法错误 (\n', 'utf8');

/** JS 插件（确认没被影响） */
const jsDir = path.join(pluginsDir, 'jsdemo');
fs.mkdirSync(jsDir, { recursive: true });
fs.writeFileSync(path.join(jsDir, 'index.mjs'), `
export default {
  name: 'jsdemo',
  version: '1.0.0',
  commands: [{ name: '/jshi', handler: (ctx) => ctx.reply('js hi') }],
  tools: [],
};
`, 'utf8');

// ══════════════════════════════════════ 装配

const logs = [];
const config = normalizeConfig({});
const store = { getConfig: () => config };
const bridge = new PyPluginBridge({
  log: (l, t) => logs.push(`[${l}] ${t}`),
  timeoutMs: 5000,
});
const manager = new PluginManager({
  dir: pluginsDir,
  store,
  pyBridge: bridge,
  log: (l, t) => logs.push(`[pm:${l}] ${t}`),
});

/** 造一个记录动作的 ctx */
function makeCtx(arg = '') {
  const calls = [];
  return {
    arg,
    text: `/cmd ${arg}`.trim(),
    convId: 'c2c:u1',
    label: '测试',
    target: { scope: 'c2c', targetId: 'u1' },
    msg: { senderId: 'u1', senderName: '张三', content: 'hi' },
    calls,
    reply: async (t) => calls.push({ type: 'reply', text: t }),
    sendImage: async (k) => calls.push({ type: 'image', keyword: k }),
    sendVoice: async (t) => calls.push({ type: 'voice', text: t }),
    sendAudio: async (b, o) => calls.push({ type: 'audio', bytes: b.length, name: o?.name, text: o?.text }),
    getConfig: () => config,
  };
}

// ══════════════════════════════════════ 测试

await test('入口候选包含 plugin.py / index.py / main.py', () => {
  assert.deepEqual(PY_ENTRY_CANDIDATES, ['plugin.py', 'index.py', 'main.py']);
});

await test('扫描：区分 python / astrbot / esm / 无法识别', () => {
  const scanned = manager.scanAll();
  const kind = Object.fromEntries(scanned.map((s) => [s.name, s.kind]));
  assert.equal(kind.pyhello, 'python');
  assert.equal(kind.pybad, 'python');
  assert.equal(kind['astr-demo'], 'astrbot');
  assert.equal(kind.jsdemo, 'esm');
});

await test('AstrBot 拒载理由说明依赖框架并给出替代写法', () => {
  const astr = manager.scanAll().find((s) => s.name === 'astr-demo');
  assert.match(astr.reason, /AstrBot 框架|astrbot\.api/);
  assert.match(astr.reason, /plugin\.py|define_plugin/, '应告诉用户怎么写 Python 插件');
});

await test('核心：加载 Python 插件与 JS 插件，坏插件只影响自己', async () => {
  const out = await manager.loadAll();
  assert.equal(out.loaded, 2, 'pyhello + jsdemo 应加载成功');
  assert.ok(out.failed >= 1, '坏掉的 Python 插件应计为失败');
});

await test('加载失败的原因可读（语法错误）', () => {
  const row = manager.listAll().find((r) => r.dirName === 'pybad');
  assert.ok(row, 'pybad 应出现在列表里');
  assert.equal(row.incompatible, false, 'Python 插件不该被标成不兼容');
  assert.ok(row.error, '应带回失败原因');
});

await test('指令与别名被索引', () => {
  assert.ok(manager.hasCommand('/pyhello'));
  assert.ok(manager.hasCommand('/py'), '别名应可用');
  assert.ok(manager.hasCommand('/jshi'), 'JS 指令仍可用');
  assert.ok(!manager.hasCommand('/nope'));
});

await test('listCommands 包含 Python 插件（/help 能看到）', () => {
  const cmds = manager.listCommands();
  const mine = cmds.filter((c) => c.plugin === 'hello').map((c) => c.name);
  assert.ok(mine.includes('/pyhello'));
  assert.equal(cmds.find((c) => c.name === '/pyhello')?.description, '打招呼');
});

await test('核心：执行命令并把动作回放成真实发送', async () => {
  const ctx = makeCtx('世界');
  const handled = await manager.runCommand('/pyhello', ctx);
  assert.equal(handled, true);
  assert.deepEqual(ctx.calls, [
    { type: 'reply', text: '你好，世界' },
    { type: 'image', keyword: '开心' },
  ]);
});

await test('别名走同一插件', async () => {
  const ctx = makeCtx('');
  await manager.runCommand('/py', ctx);
  assert.equal(ctx.calls[0].text, '你好，陌生人');
});

await test('voice 与 audio 动作正确回放', async () => {
  const v = makeCtx();
  await manager.runCommand('/pyvoice', v);
  assert.deepEqual(v.calls[0], { type: 'voice', text: '只有语音' });

  const a = makeCtx();
  await manager.runCommand('/pyaudio', a);
  assert.equal(a.calls[0].type, 'audio');
  assert.equal(a.calls[0].bytes, 3);
  assert.equal(a.calls[0].name, 't.mp3');
});

await test('同步 handler 也能用', async () => {
  const ctx = makeCtx();
  await manager.runCommand('/pysync', ctx);
  assert.equal(ctx.calls[0].text, '同步也能用');
});

await test('handler 抛错：已说的那句仍发出，并补一条错误提示', async () => {
  const ctx = makeCtx();
  await manager.runCommand('/pyboom', ctx);
  assert.equal(ctx.calls[0]?.text, '我已经说了一句', '出错前的动作不能丢');
  assert.ok(ctx.calls.length >= 2, '应补一条错误提示');
  assert.match(ctx.calls[1].text, /出错|ValueError/, '错误提示应说明原因');
});

await test('核心：print 不污染协议流', () => {
  assert.ok(
    !logs.some((l) => l.includes('非协议内容')),
    `出现了非协议输出：${logs.filter((l) => l.includes('非协议内容')).join(' | ')}`,
  );
});

await test('JS 插件行为不受影响', async () => {
  const ctx = makeCtx();
  await manager.runCommand('/jshi', ctx);
  assert.equal(ctx.calls[0].text, 'js hi');
});

await test('AI 工具：definition 组装保留 parameters', () => {
  const defs = manager.toolDefinitions();
  const tool = defs.find((d) => d.function?.name === 'py_search');
  assert.ok(tool, 'Python 工具应出现在 definition 列表里');
  assert.equal(tool.type, 'function');
  assert.equal(tool.function.description, '搜索');
  assert.ok(tool.function.parameters?.properties?.q, 'parameters 不能丢，否则模型不知道怎么填参数');
});

await test('AI 工具：执行返回字符串', async () => {
  const ctx = makeCtx();
  const out = await manager.runTool('py_search', JSON.stringify({ q: '关键词' }), ctx);
  assert.equal(out, 'py-tool:关键词');
});

await test('list() 带 language 与 dirName', () => {
  const rows = manager.list();
  const py = rows.find((r) => r.name === 'hello');
  assert.equal(py.language, 'python');
  assert.equal(py.dirName, 'pyhello', '插件名与目录名不同时要额外给出目录名');
  assert.equal(py.version, '3.1.4');
  assert.equal(rows.find((r) => r.name === 'jsdemo').language, 'javascript');
});

await test('listAll 不重复列出（插件名 ≠ 目录名）', () => {
  const all = manager.listAll();
  const matched = all.filter((r) => r.name === 'hello' || r.dirName === 'pyhello');
  assert.equal(matched.length, 1, '同一条目不能出现两次');
});

await test('AstrBot 插件在 listAll 里标为不兼容且语言是 python', () => {
  const row = manager.listAll().find((r) => r.name === 'astr-demo');
  assert.equal(row.incompatible, true);
  assert.equal(row.language, 'python');
  assert.match(row.error, /AstrBot/);
});

await test('pyStatus 报告宿主与 venv 状态', () => {
  const st = manager.pyStatus();
  assert.equal(st.available, true);
  assert.equal(st.running, true);
  assert.equal(typeof st.python, 'string');
  assert.ok(st.venvPath, '应给出 venv 路径');
});

await test('核心：热加载生效（改源码后跑新逻辑）', async () => {
  fs.writeFileSync(path.join(pyDir, 'plugin.py'), `
from qqbot import define_plugin

async def greet(ctx, arg):
    ctx.reply("改过了")

PLUGIN = define_plugin(name="hello", version="4.0.0", commands=[{"name": "/pyhello", "handler": greet}])
`, 'utf8');

  const out = await manager.reload('hello');
  assert.equal(out.ok, true);

  const ctx = makeCtx();
  await manager.runCommand('/pyhello', ctx);
  assert.equal(ctx.calls[0].text, '改过了');
  assert.equal(manager.list().find((r) => r.name === 'hello')?.version, '4.0.0');
});

await test('调用超时会报错而不是永远卡住', async () => {
  // 单独造一个会卡住的插件 + 短超时桥接，避免影响上面的实例
  const slowDir = path.join(pluginsDir, 'pyslow');
  fs.mkdirSync(slowDir, { recursive: true });
  fs.writeFileSync(path.join(slowDir, 'plugin.py'), `
import asyncio
from qqbot import define_plugin

async def hang(ctx, arg):
    await asyncio.sleep(30)

PLUGIN = define_plugin(name="slow", commands=[{"name": "/hang", "handler": hang}])
`, 'utf8');

  const fast = new PyPluginBridge({ log: () => {}, timeoutMs: 1200 });
  try {
    await fast.start([slowDir]);
    const began = Date.now();
    let err = null;
    try {
      await fast.invokeCommand({ plugin: 'slow', command: '/hang' });
    } catch (e) {
      err = e;
    }
    assert.ok(err, '应抛出超时错误');
    assert.equal(err.kind, 'timeout');
    assert.ok(Date.now() - began < 20000, '不能真的等 30 秒');
  } finally {
    await fast.stop();
  }
});

await test('unloadAll 关掉 Python 宿主（不留孤儿进程）', async () => {
  await manager.unloadAll();
  assert.equal(manager.pyStatus().running, false);
  assert.equal(manager.list().length, 0);
});

fs.rmSync(dataDir, { recursive: true, force: true });

console.log(results.join('\n'));
const passed = results.filter((r) => r.startsWith('  PASS')).length;
const failed = results.length - passed;
console.log(`\nPython 插件：${passed} 通过 / ${failed} 失败（${pythonVersion}）`);
if (failed > 0) process.exitCode = 1;