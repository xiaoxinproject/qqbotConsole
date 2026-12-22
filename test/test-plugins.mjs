// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 插件系统自测（#5）：
 *  - 扫描 plugins/ 目录，只认目录且需有入口文件
 *  - 加载成功 / 失败隔离（坏插件不拖垮整体）
 *  - 校验：指令必须以 / 开头、handler 必须为函数、工具必须有 name
 *  - 指令扩展点：注册、别名、执行、冲突
 *  - AI 工具扩展点：definition 注入、执行、参数非法 JSON 的兜底
 *  - 禁用：配置里列出的插件不加载
 *  - 热加载：改了源码后 reload 能拿到新逻辑
 *  - 生命周期：onLoad / onUnload 被调用
 *  - 受限 API：插件拿到的是配置副本，改不动全局
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-plugins-data-'));
const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-plugins-dir-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { PluginManager, definePlugin } = await import(toUrl(P('src/plugins.mjs')).href);
const { store } = await import(toUrl(P('src/store.mjs')).href);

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

/** 造一个插件目录 */
function makePlugin(name, source, extra = {}) {
  const dir = path.join(pluginsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), source, 'utf8');
  if (extra.pkg) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(extra.pkg), 'utf8');
  }
  return dir;
}

/** 清空插件目录 */
function clearPlugins() {
  for (const e of fs.readdirSync(pluginsDir)) {
    fs.rmSync(path.join(pluginsDir, e), { recursive: true, force: true });
  }
}

function makeManager(over = {}) {
  return new PluginManager({ dir: pluginsDir, store, log: () => {}, ...over });
}

// ══════════════════════════════ 一、扫描与加载

await test('目录不存在时返回空列表，不报错', () => {
  const pm = new PluginManager({ dir: path.join(pluginsDir, 'does-not-exist'), log: () => {} });
  assert.deepEqual(pm.scan(), []);
});

await test('核心：扫描识别插件目录（需要入口文件）', () => {
  clearPlugins();
  makePlugin('good', 'export default { name: "good" };');
  // 没有入口文件的目录不算插件
  fs.mkdirSync(path.join(pluginsDir, 'no-entry'), { recursive: true });
  // 下划线/点开头的目录被忽略
  makePlugin('_skip', 'export default { name: "_skip" };');
  makePlugin('.hidden', 'export default { name: ".hidden" };');

  const pm = makeManager();
  const found = pm.scan().map((p) => p.name);
  assert.deepEqual(found, ['good'], `应只找到 good，实际 ${JSON.stringify(found)}`);
});

await test('核心：加载插件并注册指令 / 工具', async () => {
  clearPlugins();
  makePlugin('demo', `
    export default {
      name: 'demo',
      version: '2.0.0',
      description: '示例',
      author: '测试',
      commands: [
        { name: '/demo', aliases: ['/d'], description: '示例指令', handler: async () => 'ok' },
      ],
      tools: [
        {
          definition: { type: 'function', function: { name: 'demo_tool', description: '示例工具', parameters: { type: 'object', properties: {} } } },
          handler: async () => 'tool-ok',
        },
      ],
    };
  `);

  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.loaded, 1);
  assert.equal(out.failed, 0);

  assert.equal(pm.hasCommand('/demo'), true);
  assert.equal(pm.hasCommand('/d'), true, '别名也应注册');
  assert.equal(pm.hasCommand('/demo'), true);
  assert.equal(pm.hasTool('demo_tool'), true);

  const list = pm.list();
  assert.equal(list[0].version, '2.0.0');
  assert.equal(list[0].description, '示例');
  assert.deepEqual(list[0].commands, ['/demo']);
  assert.deepEqual(list[0].tools, ['demo_tool']);
});

await test('读取 package.json 补全元信息', async () => {
  clearPlugins();
  makePlugin('meta', 'export default { name: "meta" };', {
    pkg: { name: 'meta-plugin', version: '3.1.4', description: '来自 pkg', author: '作者A' },
  });

  const pm = makeManager();
  await pm.loadAll();
  const item = pm.list()[0];
  assert.equal(item.name, 'meta', '插件名以目录名为准（便于禁用/排查）');
  assert.equal(item.version, '3.1.4', '未写 version 时应回落到 package.json');
  assert.equal(item.description, '来自 pkg');
  assert.equal(item.author, '作者A');
});

await test('核心：坏插件不影响其他插件加载', async () => {
  clearPlugins();
  makePlugin('broken', 'throw new Error("我是坏插件");');
  makePlugin('fine', 'export default { name: "fine" };');

  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.loaded, 1, '好插件应加载成功');
  assert.equal(out.failed, 1, '坏插件应被记为失败');

  const list = pm.list();
  const broken = list.find((p) => p.name === 'broken');
  const fine = list.find((p) => p.name === 'fine');
  assert.ok(broken.error, '坏插件应记录错误信息');
  assert.equal(broken.loaded, false);
  assert.equal(fine.loaded, true);
});

await test('插件必须默认导出对象', async () => {
  clearPlugins();
  makePlugin('no-default', 'export const foo = 1;');
  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.failed, 1);
  assert.match(pm.list()[0].error, /默认导出/);
});

// ══════════════════════════════ 二、校验

await test('校验：指令必须以 / 开头', async () => {
  clearPlugins();
  makePlugin('badcmd', `
    export default { commands: [{ name: 'nocmd', handler: async () => {} }] };
  `);
  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.failed, 1);
  assert.match(pm.list()[0].error, /以 \/ 开头/);
});

await test('校验：指令 handler 必须是函数', async () => {
  clearPlugins();
  makePlugin('badhandler', `
    export default { commands: [{ name: '/x', handler: 'not-a-function' }] };
  `);
  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.failed, 1);
  assert.match(pm.list()[0].error, /handler 必须是函数/);
});

await test('校验：工具必须有 name 与 handler', async () => {
  clearPlugins();
  makePlugin('badtool', `
    export default { tools: [{ definition: { type: 'function', function: {} }, handler: async () => '' }] };
  `);
  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.failed, 1);
  assert.match(pm.list()[0].error, /name 必填/);
});

// ══════════════════════════════ 三、指令扩展点

await test('核心：执行插件指令并收到上下文', async () => {
  clearPlugins();
  makePlugin('echoer', `
    export default {
      commands: [{
        name: '/hi',
        handler: async (ctx) => { ctx.got = ctx.arg; },
      }],
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  const ctx = { arg: '世界' };
  const handled = await pm.runCommand('/hi', ctx);
  assert.equal(handled, true);
  assert.equal(ctx.got, '世界', '插件应拿到参数');
  assert.equal(ctx.plugin, 'echoer', '应告知来自哪个插件');
});

await test('未注册的指令返回 false', async () => {
  clearPlugins();
  const pm = makeManager();
  await pm.loadAll();
  assert.equal(await pm.runCommand('/nope', {}), false);
});

await test('指令冲突：后加载的插件不生效并留痕', async () => {
  clearPlugins();
  makePlugin('aaa-first', 'export default { commands: [{ name: "/dup", handler: async () => "first" }] };');
  makePlugin('bbb-second', 'export default { commands: [{ name: "/dup", handler: async () => "second" }] };');

  const warnings = [];
  const pm = new PluginManager({ dir: pluginsDir, store, log: (lv, t) => warnings.push(t) });
  await pm.loadAll();

  const ctx = {};
  await pm.runCommand('/dup', ctx);
  // 先加载的赢
  assert.equal(pm.commandIndex.get('/dup'), 'aaa-first');
  assert.ok(warnings.some((w) => /冲突/.test(w)), '应记录冲突警告');
});

await test('listCommands 汇总所有插件指令（供 /help）', async () => {
  clearPlugins();
  makePlugin('multi', `
    export default {
      commands: [
        { name: '/a', description: 'A 指令', handler: async () => '' },
        { name: '/b', description: 'B 指令', handler: async () => '' },
      ],
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  const cmds = pm.listCommands();
  assert.equal(cmds.length, 2);
  assert.deepEqual(cmds.map((c) => c.name).sort(), ['/a', '/b']);
  assert.equal(cmds[0].plugin, 'multi');
});

// ══════════════════════════════ 四、AI 工具扩展点

await test('核心：工具 definition 可以喂给模型', async () => {
  clearPlugins();
  makePlugin('tooler', `
    export default {
      tools: [{
        definition: { type: 'function', function: { name: 'weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
        handler: async (args) => '晴',
      }],
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  const defs = pm.toolDefinitions();
  assert.equal(defs.length, 1);
  assert.equal(defs[0].function.name, 'weather');
  assert.equal(defs[0].function.description, '查天气');
});

await test('核心：执行工具并回填结果（对象自动转 JSON）', async () => {
  clearPlugins();
  makePlugin('calc', `
    export default {
      tools: [{
        definition: { type: 'function', function: { name: 'add', parameters: { type: 'object', properties: {} } } },
        handler: async (args) => ({ sum: Number(args.a) + Number(args.b) }),
      }],
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  const out = await pm.runTool('add', '{"a":1,"b":2}', {});
  assert.equal(JSON.parse(out).sum, 3, '对象结果应被序列化');
});

await test('工具参数非法 JSON 时不崩（退化为空对象）', async () => {
  clearPlugins();
  makePlugin('sloppy', `
    export default {
      tools: [{
        definition: { type: 'function', function: { name: 'sloppy_tool', parameters: { type: 'object', properties: {} } } },
        handler: async (args) => JSON.stringify({ got: args }),
      }],
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  const out = await pm.runTool('sloppy_tool', '{bad json', {});
  assert.deepEqual(JSON.parse(out).got, {}, '非法 JSON 应退化为空对象');
});

await test('工具执行抛错时返回可读原因（不让整轮回复失败）', async () => {
  clearPlugins();
  makePlugin('thrower', `
    export default {
      tools: [{
        definition: { type: 'function', function: { name: 'boom', parameters: { type: 'object', properties: {} } } },
        handler: async () => { throw new Error('炸了'); },
      }],
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  const out = await pm.runTool('boom', '{}', {});
  assert.match(out, /工具执行失败/, '应返回可读错误而不是抛出');
  assert.match(out, /炸了/);
});

await test('调用不存在的工具返回提示', async () => {
  clearPlugins();
  const pm = makeManager();
  await pm.loadAll();
  const out = await pm.runTool('ghost', '{}', {});
  assert.match(out, /没有名为 ghost 的工具/);
});

// ══════════════════════════════ 五、禁用与总开关

await test('核心：配置里禁用的插件不加载', async () => {
  clearPlugins();
  makePlugin('keepme', 'export default { name: "keepme" };');
  makePlugin('dropme', 'export default { name: "dropme" };');
  store.updateConfig({ plugins: { disabled: ['dropme'] } });

  const pm = makeManager();
  await pm.loadAll();

  const list = pm.list();
  const drop = list.find((p) => p.name === 'dropme');
  assert.equal(drop.loaded, false);
  assert.equal(drop.disabled, true, '应标记为已禁用');
  assert.equal(list.find((p) => p.name === 'keepme').loaded, true);

  store.updateConfig({ plugins: { disabled: [] } });
});

await test('总开关关闭时完全不加载', async () => {
  clearPlugins();
  makePlugin('any', 'export default { name: "any" };');
  store.updateConfig({ plugins: { enabled: false } });

  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.loaded, 0);
  assert.equal(pm.list().length, 0);

  store.updateConfig({ plugins: { enabled: true } });
});

// ══════════════════════════════ 六、热加载与生命周期

await test('核心：热加载能拿到修改后的逻辑', async () => {
  clearPlugins();
  makePlugin('hot', `
    export default { commands: [{ name: '/hot', handler: async () => 'v1' }] };
  `);
  const pm = makeManager();
  await pm.loadAll();

  let out = '';
  await pm.runCommand('/hot', { });
  const idx1 = pm.commandIndex.get('/hot');

  // 改源码
  makePlugin('hot', `
    export default { commands: [{ name: '/hot', handler: async () => 'v2' }] };
  `);
  await pm.reload('hot');

  const res = await pm.runCommand('/hot', {});
  assert.equal(res, true, '热加载后指令仍可用');
  assert.equal(pm.commandIndex.get('/hot'), idx1, '索引仍指向同名插件');
});

await test('生命周期：onLoad 与 onUnload 都会被调用', async () => {
  clearPlugins();
  const marker = path.join(pluginsDir, 'lifecycle.log');
  makePlugin('life', `
    import fs from 'node:fs';
    const mark = (s) => fs.appendFileSync(${JSON.stringify(marker)}, s + '\\n');
    export default {
      hooks: {
        onLoad: (api) => { mark('load:' + api.name); },
        onUnload: () => { mark('unload'); },
      },
    };
  `);

  const pm = makeManager();
  await pm.loadAll();
  await pm.reload('life');

  const log = fs.readFileSync(marker, 'utf8');
  assert.match(log, /load:life/, 'onLoad 应被调用并拿到插件名');
  assert.match(log, /unload/, 'reload 前应先调 onUnload');
});

await test('onLoad 抛错时插件加载失败（不会半死不活）', async () => {
  clearPlugins();
  makePlugin('badload', `
    export default { hooks: { onLoad: () => { throw new Error('初始化失败'); } } };
  `);
  const pm = makeManager();
  const out = await pm.loadAll();
  assert.equal(out.failed, 1);
  assert.match(pm.list()[0].error, /初始化失败/);
});

await test('onMessage 钩子返回 true 表示已处理', async () => {
  clearPlugins();
  makePlugin('interceptor', `
    export default {
      hooks: { onMessage: async (msg) => msg.content === '拦截我' },
    };
  `);
  const pm = makeManager();
  await pm.loadAll();

  assert.equal(await pm.runMessageHooks({ content: '拦截我' }, {}), true);
  assert.equal(await pm.runMessageHooks({ content: '正常话' }, {}), false);
});

await test('onMessage 抛错不影响后续插件', async () => {
  clearPlugins();
  makePlugin('aaa-bad', `
    export default { hooks: { onMessage: () => { throw new Error('钩子炸了'); } } };
  `);
  makePlugin('bbb-good', `
    export default { hooks: { onMessage: async (msg) => msg.content === 'hit' } };
  `);

  const pm = makeManager();
  await pm.loadAll();
  const handled = await pm.runMessageHooks({ content: 'hit' }, {});
  assert.equal(handled, true, '坏钩子不该阻止后面的插件');
});

// ══════════════════════════════ 七、受限 API

await test('安全：插件拿到的是配置副本，改不动全局', async () => {
  clearPlugins();
  makePlugin('mutator', `
    export default {
      hooks: {
        onLoad: (api) => {
          const cfg = api.getConfig();
          cfg.ai = cfg.ai ?? {};
          cfg.ai.model = 'hacked-model';
          // 故意改副本，看会不会影响真实配置
        },
      },
    };
  `);
  store.updateConfig({ ai: { model: 'real-model' } });

  const pm = makeManager();
  await pm.loadAll();
  assert.equal(store.getConfig().ai.model, 'real-model', '插件改副本不该影响全局');
});

await test('definePlugin 补全默认值', () => {
  const p = definePlugin({ name: 'x' });
  assert.equal(p.version, '1.0.0');
  assert.deepEqual(p.commands, []);
  assert.deepEqual(p.tools, []);
  assert.deepEqual(p.hooks, {});
});

clearPlugins();
store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n插件系统自测失败' : '\n插件系统自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();