/**
 * 插件系统：扫描 plugins/ 目录，加载插件模块，提供「指令」与「AI 工具」两个扩展点。
 *
 * 设计取舍
 * ─────────
 * 1. 插件是普通 ESM 模块，默认导出 `definePlugin` 的产物或等价对象。
 *    这样不需要构建步骤，也不需要为插件单独设计一套加载器协议。
 * 2. 单个插件加载失败只影响它自己 —— 记一条错误日志后继续加载其余插件，
 *    绝不因为某个第三方插件写错就让整个机器人起不来。
 * 3. 热加载用「带查询串重新 import」绕开 ESM 模块缓存。
 *    Node 对 file:// 带 query 的 URL 会当作不同模块，因此能真正重新执行。
 * 4. 插件拿到的能力是**受限**的 API 对象（只能发消息、读配置、记日志），
 *    不直接暴露 store / botManager 实例，避免插件绕过安全检查。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './config.mjs';

/**
 * 插件根目录。
 *
 * 默认用仓库根的 plugins/；可用 QQBOT_PLUGINS_DIR 覆盖 ——
 * 测试与隔离运行需要它，否则会扫描到用户真实的插件目录。
 */
export const PLUGINS_DIR = process.env.QQBOT_PLUGINS_DIR
  ? path.resolve(process.env.QQBOT_PLUGINS_DIR)
  : path.join(ROOT, 'plugins');

/** 插件入口文件名（按顺序尝试） */
const ENTRY_CANDIDATES = ['index.mjs', 'index.js', 'plugin.mjs'];

/** 加载超时：插件写死循环时不至于把启动拖死 */
const LOAD_TIMEOUT_MS = 5000;

/**
 * 定义一个插件。目前只是把参数原样返回并补默认值，
 * 但保留这个函数是为了让插件作者有统一的书写入口，将来加字段也不破坏兼容。
 */
export function definePlugin(spec) {
  return {
    version: '1.0.0',
    description: '',
    author: '',
    commands: [],
    tools: [],
    hooks: {},
    ...spec,
  };
}

/**
 * Python 插件的入口文件候选。
 *
 * 顺序有意义：plugin.py 是我们协议的主推写法；index.py 次之；
 * main.py 放在最后 —— 因为 AstrBot 插件就用 main.py，先判 AstrBot 特征
 * （见 scanAll），只有不像 AstrBot 的才按本协议加载。
 */
export const PY_ENTRY_CANDIDATES = ['plugin.py', 'index.py', 'main.py'];

/** 给 Promise 加超时（用于插件 onLoad，防止插件卡死启动流程） */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
      t.unref?.();
    }),
  ]);
}

/**
 * 把配置安全地转成可 JSON 序列化的普通对象。
 *
 * Python 侧只能收到 JSON，所以这里要保证：
 * - 不能有函数（配置里理论上没有，但 store 可能被替换）
 * - 拿不到时返回空对象而不是抛错（插件不该因为读配置挂掉）
 */
function safeConfig(getConfigFn) {
  try {
    const cfg = typeof getConfigFn === 'function' ? getConfigFn() : null;
    if (!cfg || typeof cfg !== 'object') return {};
    return JSON.parse(JSON.stringify(cfg));
  } catch {
    return {};
  }
}

export class PluginManager {
  /**
   * @param {{
   *   dir?: string,
   *   store?: object,
   *   log?: (level: string, text: string) => void,
   * }} options
   */
  constructor({ dir, store, log, pyBridge } = {}) {
    this.dir = dir ?? PLUGINS_DIR;
    this.store = store ?? null;
    this.log = log ?? (() => {});
    /** Python 插件桥接；未注入时 Python 插件不会被加载 */
    this.pyBridge = pyBridge ?? null;

    /** @type {Map<string, { spec: object, dir: string, file: string, loadedAt: number, error: string|null }>} */
    this.plugins = new Map();
    /** 指令名（含别名）→ 插件名 */
    this.commandIndex = new Map();
    /** 工具名 → 插件名 */
    this.toolIndex = new Map();
    /** 每次 reload 递增，用于破 ESM 缓存 */
    this.generation = 0;
    /**
     * Python 插件清单：插件名 → { name, version, description, author, dir,
     * commands:[{name,aliases,description}], tools:[{name,description}], hasOnMessage }
     * 与 JS 插件的 spec 形状不同（Python 侧没有函数对象可传），单独存放。
     */
    this.pyPlugins = new Map();
    /** Python 插件加载失败：目录名 → 原因 */
    this.pyErrors = {};
    /** Python 依赖安装结果：目录名 → { ok, message } */
    this.pyDeps = {};
  }

  /** 扫描插件目录（不加载） */
  scan() {
    if (!fs.existsSync(this.dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      const dir = path.join(this.dir, entry.name);
      const file = ENTRY_CANDIDATES.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
      if (!file) continue;
      out.push({ name: entry.name, dir, file });
    }
    return out;
  }

  /**
   * 扫描插件目录，**包括不可加载的目录**。
   *
   * 与 scan() 的区别：scan() 只返回「有 JS 入口」的目录（用于加载）；
   * 这个方法额外识别出「装了但跑不了」的目录（典型是 AstrBot 的 Python 插件），
   * 让控制台能显示它们、并说明为什么没生效 ——
   * 否则用户装完发现插件页空着，会以为安装失败了。
   *
   * @returns {Array<{ name: string, dir: string, file: string|null,
   *                   kind: 'esm'|'astrbot'|'unknown', reason: string }>}
   */
  scanAll() {
    if (!fs.existsSync(this.dir)) return [];
    const out = [];

    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;

      const dir = path.join(this.dir, entry.name);
      const file = ENTRY_CANDIDATES.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));

      if (file) {
        out.push({ name: entry.name, dir, file, kind: 'esm', reason: '' });
        continue;
      }

      // 没有 JS 入口：判断是不是「别的平台的插件」
      const has = (n) => fs.existsSync(path.join(dir, n));
      const hasMainPy = has('main.py');
      const hasMeta = has('metadata.yaml') || has('metadata.yml');
      const hasSchema = has('_conf_schema.json');

      // AstrBot 特征：main.py + (metadata.yaml 或 _conf_schema.json)
      // 这类插件 import astrbot.api.*，我们没有那套框架，加载必炸 → 明确拒载
      if (hasMainPy && (hasMeta || hasSchema)) {
        let pluginName = '';
        try {
          const yml = fs.readFileSync(
            has('metadata.yaml') ? path.join(dir, 'metadata.yaml') : path.join(dir, 'metadata.yml'),
            'utf8',
          );
          pluginName = /^\s*name:\s*(.+)$/m.exec(yml)?.[1]?.trim() ?? '';
        } catch { /* 忽略 */ }

        out.push({
          name: entry.name,
          dir,
          file: null,
          kind: 'astrbot',
          reason: `这是 AstrBot 的 Python 插件${pluginName ? `（${pluginName}）` : ''}，它依赖 AstrBot 框架（astrbot.api.*），本程序无法运行。`
            + '若想要 Python 插件，请用本程序自己的协议写：plugin.py 里 define_plugin(...)。',
        });
        continue;
      }

      // 本程序协议的 Python 插件：plugin.py / index.py，或没有 AstrBot 特征的 main.py
      const pyFile = PY_ENTRY_CANDIDATES
        .map((n) => path.join(dir, n))
        .find((p) => fs.existsSync(p));
      if (pyFile) {
        out.push({ name: entry.name, dir, file: pyFile, kind: 'python', reason: '' });
        continue;
      }

      out.push({
        name: entry.name,
        dir,
        file: null,
        kind: 'unknown',
        reason: `找不到入口文件（需要 ${ENTRY_CANDIDATES.join(' / ')} 或 ${PY_ENTRY_CANDIDATES.join(' / ')} 之一），已跳过。`,
      });
    }

    return out;
  }

  /** 读取插件的 package.json（可选，用于展示版本/作者） */
  #readMeta(pkgDir) {
    try {
      const p = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(p)) return {};
      const json = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        name: json.name,
        version: json.version,
        description: json.description,
        author: typeof json.author === 'string' ? json.author : json.author?.name,
      };
    } catch {
      return {};
    }
  }

  /** 判断插件是否被配置禁用 */
  #isDisabled(name) {
    const cfg = this.store?.getConfig?.();
    const disabled = cfg?.plugins?.disabled ?? [];
    return Array.isArray(disabled) && disabled.includes(name);
  }

  /**
   * 加载所有插件。
   * @returns {Promise<{ loaded: number, failed: number }>}
   */
  async loadAll() {
    const cfg = this.store?.getConfig?.();
    if (cfg && cfg.plugins && cfg.plugins.enabled === false) {
      this.log('info', '插件系统已关闭（config.plugins.enabled = false），跳过加载');
      return { loaded: 0, failed: 0 };
    }

    this.generation += 1;
    this.plugins.clear();
    this.commandIndex.clear();
    this.toolIndex.clear();
    this.pyPlugins.clear();
    this.pyErrors = {};
    this.pyDeps = {};

    let loaded = 0;
    let failed = 0;

    for (const item of this.scan()) {
      if (this.#isDisabled(item.name)) {
        this.plugins.set(item.name, {
          spec: null, dir: item.dir, file: item.file, loadedAt: 0, error: null, disabled: true,
        });
        continue;
      }
      try {
        const spec = await this.#loadOne(item);
        this.plugins.set(item.name, { spec, dir: item.dir, file: item.file, loadedAt: Date.now(), error: null });
        this.#indexSpec(item.name, spec);
        loaded += 1;
        this.log('info', `插件已加载：${spec.name || item.name}${spec.version ? ` v${spec.version}` : ''}`);
      } catch (err) {
        failed += 1;
        this.plugins.set(item.name, {
          spec: null, dir: item.dir, file: item.file, loadedAt: 0, error: String(err?.message ?? err),
        });
        // 单个插件出错不能拖垮整体
        this.log('error', `插件加载失败：${item.name} — ${err?.message ?? err}`);
      }
    }

    // ---- Python 插件：交给宿主统一加载
    const pyResult = await this.#loadPythonPlugins(cfg);
    loaded += pyResult.loaded;
    failed += pyResult.failed;

    return { loaded, failed };
  }

  /**
   * 加载 Python 插件（走 python/host.py 子进程）。
   *
   * 与 JS 插件分开的原因：Python 侧没有函数对象可持有，只有「名字 + 描述」，
   * 执行要跨进程。所以索引里记的是插件名，调用时再交给桥接。
   */
  async #loadPythonPlugins(cfg) {
    if (!this.pyBridge) return { loaded: 0, failed: 0 };

    const pyCfg = cfg?.plugins?.python ?? {};
    if (pyCfg.enabled === false) {
      this.log('info', 'Python 插件已关闭（config.plugins.python.enabled = false）');
      return { loaded: 0, failed: 0 };
    }

    const dirs = this.scanAll()
      .filter((item) => item.kind === 'python')
      .filter((item) => !this.#isDisabled(item.name))
      .map((item) => item.dir);

    if (dirs.length === 0) return { loaded: 0, failed: 0 };

    this.log('info', `发现 ${dirs.length} 个 Python 插件，正在启动 Python 宿主…`);

    let result;
    try {
      result = await this.pyBridge.start(dirs);
    } catch (err) {
      const detail = String(err?.message ?? err);
      this.log('error', `Python 宿主启动失败：${detail}`);
      for (const dir of dirs) this.pyErrors[path.basename(dir)] = `Python 宿主启动失败：${detail}`;
      return { loaded: 0, failed: dirs.length };
    }

    this.pyDeps = result.depResults ?? {};

    let loaded = 0;
    for (const plugin of result.plugins ?? []) {
      this.pyPlugins.set(plugin.name, plugin);
      this.#indexPythonPlugin(plugin);
      loaded += 1;
      this.log('info', `Python 插件已加载：${plugin.name}${plugin.version ? ` v${plugin.version}` : ''}`);
    }

    for (const [label, reason] of Object.entries(result.errors ?? {})) {
      this.pyErrors[label] = reason;
      this.log('error', `Python 插件加载失败：${label} — ${reason}`);
    }

    const failed = Object.keys(result.errors ?? {}).length;
    return { loaded, failed };
  }

  /** 把 Python 插件的命令与工具加进索引 */
  #indexPythonPlugin(plugin) {
    const name = plugin.name;
    for (const c of plugin.commands ?? []) {
      for (const n of [c.name, ...(c.aliases ?? [])]) {
        const key = String(n).toLowerCase();
        const prev = this.commandIndex.get(key);
        if (prev && prev !== name) {
          this.log('warn', `指令 ${n} 冲突：${prev} 与 ${name}，后者不生效`);
          continue;
        }
        this.commandIndex.set(key, name);
      }
    }
    for (const t of plugin.tools ?? []) {
      const prev = this.toolIndex.get(t.name);
      if (prev && prev !== name) {
        this.log('warn', `工具 ${t.name} 冲突：${prev} 与 ${name}，后者不生效`);
        continue;
      }
      this.toolIndex.set(t.name, name);
    }
  }

  /** 加载单个插件模块 */
  async #loadOne(item) {
    // 带 query 让 Node 认为是新模块，从而真正重新执行（热加载）
    const url = `${pathToFileURL(item.file).href}?g=${this.generation}`;
    const mod = await withTimeout(import(url), LOAD_TIMEOUT_MS, `加载 ${item.name}`);
    const raw = mod?.default ?? mod?.plugin;

    if (!raw || typeof raw !== 'object') {
      throw new Error('插件必须默认导出一个对象（可用 definePlugin 定义）');
    }

    const meta = this.#readMeta(item.dir);
    const spec = {
      version: '1.0.0',
      description: '',
      author: '',
      commands: [],
      tools: [],
      hooks: {},
      ...raw,
      // 目录名优先，保证「插件名 = 目录名」便于禁用与排查
      name: item.name,
      version: raw.version ?? meta.version ?? '1.0.0',
      description: raw.description ?? meta.description ?? '',
      author: raw.author ?? meta.author ?? '',
    };

    this.#validateSpec(spec);

    // 生命周期：onLoad 可以拿到受限 API
    if (typeof spec.hooks?.onLoad === 'function') {
      await withTimeout(
        Promise.resolve(spec.hooks.onLoad(this.#buildApi(spec))),
        LOAD_TIMEOUT_MS,
        `${spec.name} onLoad`,
      );
    }

    return spec;
  }

  /** 校验插件结构，早失败早报错（比运行到一半才炸好排查） */
  #validateSpec(spec) {
    if (!Array.isArray(spec.commands)) throw new Error('commands 必须是数组');
    if (!Array.isArray(spec.tools)) throw new Error('tools 必须是数组');

    for (const [i, c] of spec.commands.entries()) {
      if (!c || typeof c !== 'object') throw new Error(`commands[${i}] 必须是对象`);
      if (!String(c.name ?? '').startsWith('/')) {
        throw new Error(`commands[${i}].name 必须以 / 开头（收到「${c.name}」）`);
      }
      if (typeof c.handler !== 'function') throw new Error(`commands[${i}].handler 必须是函数`);
      for (const a of c.aliases ?? []) {
        if (!String(a).startsWith('/')) throw new Error(`commands[${i}] 的别名必须以 / 开头（收到「${a}」）`);
      }
    }

    for (const [i, t] of spec.tools.entries()) {
      if (!t || typeof t !== 'object') throw new Error(`tools[${i}] 必须是对象`);
      const fn = t.definition?.function;
      if (!fn?.name) throw new Error(`tools[${i}].definition.function.name 必填`);
      if (typeof t.handler !== 'function') throw new Error(`tools[${i}].handler 必须是函数`);
    }
  }

  /** 建立指令与工具索引 */
  #indexSpec(pluginName, spec) {
    for (const c of spec.commands ?? []) {
      const names = [c.name, ...(c.aliases ?? [])];
      for (const n of names) {
        const key = String(n).toLowerCase();
        const prev = this.commandIndex.get(key);
        if (prev && prev !== pluginName) {
          this.log('warn', `指令 ${n} 冲突：${prev} 与 ${pluginName}，后者不生效`);
          continue;
        }
        this.commandIndex.set(key, pluginName);
      }
    }
    for (const t of spec.tools ?? []) {
      const name = t.definition.function.name;
      const prev = this.toolIndex.get(name);
      if (prev && prev !== pluginName) {
        this.log('warn', `工具 ${name} 冲突：${prev} 与 ${pluginName}，后者不生效`);
        continue;
      }
      this.toolIndex.set(name, pluginName);
    }
  }

  /** 构造给插件用的受限 API */
  #buildApi(spec) {
    const manager = this;
    return {
      name: spec.name,
      log: (level, text) => this.log(level, `[${spec.name}] ${text}`),
      /** 读生效配置（只读副本，插件改不了全局） */
      getConfig: () => {
        try {
          return structuredClone(manager.store?.getConfig?.() ?? {});
        } catch {
          return {};
        }
      },
    };
  }

  /**
   * 重新加载某个插件（热更新）。
   * 会先调旧插件的 onUnload，再重新 import。
   */
  async reload(name) {
    const existing = this.plugins.get(name);
    if (existing?.spec?.hooks?.onUnload) {
      try {
        await withTimeout(Promise.resolve(existing.spec.hooks.onUnload()), LOAD_TIMEOUT_MS, `${name} onUnload`);
      } catch (err) {
        this.log('warn', `插件 ${name} 的 onUnload 出错：${err?.message ?? err}`);
      }
    }

    // Python 插件：交给宿主重新导入，不重建整个进程（那样会拖慢所有 Python 插件）
    if (this.pyPlugins.has(name)) {
      if (!this.pyBridge) throw new Error('Python 桥接未装配，无法热加载');
      const result = await this.pyBridge.reload(name);
      if (!result?.ok) {
        this.pyErrors[name] = String(result?.error ?? '未知错误');
        throw new Error(`热加载失败：${result?.error ?? '未知错误'}`);
      }
      // 名字可能被改（改了 define_plugin 里的 name）：旧索引先清掉
      for (const [k, v] of [...this.commandIndex]) if (v === name) this.commandIndex.delete(k);
      for (const [k, v] of [...this.toolIndex]) if (v === name) this.toolIndex.delete(k);
      this.pyPlugins.delete(name);

      const fresh = result.plugin;
      this.pyPlugins.set(fresh.name, fresh);
      this.#indexPythonPlugin(fresh);
      delete this.pyErrors[name];
      this.log('info', `Python 插件已热加载：${fresh.name}`);
      return { ok: true, name: fresh.name };
    }

    // 清掉该插件占用的索引
    for (const [k, v] of [...this.commandIndex]) if (v === name) this.commandIndex.delete(k);
    for (const [k, v] of [...this.toolIndex]) if (v === name) this.toolIndex.delete(k);
    this.plugins.delete(name);

    const item = this.scan().find((p) => p.name === name);
    if (!item) throw new Error(`找不到插件目录：${name}`);

    this.generation += 1;
    try {
      const spec = await this.#loadOne(item);
      this.plugins.set(name, { spec, dir: item.dir, file: item.file, loadedAt: Date.now(), error: null });
      this.#indexSpec(name, spec);
      this.log('info', `插件已热加载：${name}`);
      return { ok: true, name };
    } catch (err) {
      this.plugins.set(name, {
        spec: null, dir: item.dir, file: item.file, loadedAt: 0, error: String(err?.message ?? err),
      });
      throw new Error(`热加载失败：${err?.message ?? err}`);
    }
  }

  /** 供控制台展示 */
  list() {
    const rows = [...this.plugins.entries()].map(([name, p]) => ({
      name,
      version: p.spec?.version ?? '',
      description: p.spec?.description ?? '',
      author: p.spec?.author ?? '',
      loaded: Boolean(p.spec),
      disabled: Boolean(p.disabled),
      error: p.error ?? null,
      loadedAt: p.loadedAt || 0,
      commands: (p.spec?.commands ?? []).map((c) => c.name),
      tools: (p.spec?.tools ?? []).map((t) => t.definition.function.name),
      hasUnload: typeof p.spec?.hooks?.onUnload === 'function',
      incompatible: false,
      language: 'javascript',
      dirName: p.dir ? path.basename(p.dir) : name,
    }));

    // Python 插件：名字来自 define_plugin(name=...)，可能与目录名不同，
    // 所以额外带上 dirName 供 listAll 去重使用。
    for (const [name, plugin] of this.pyPlugins) {
      rows.push({
        name,
        version: plugin.version ?? '',
        description: plugin.description ?? '',
        author: plugin.author ?? '',
        loaded: true,
        disabled: false,
        error: null,
        loadedAt: 0,
        commands: (plugin.commands ?? []).map((c) => c.name),
        tools: (plugin.tools ?? []).map((t) => t.name),
        hasUnload: true,
        incompatible: false,
        language: 'python',
        dirName: plugin.dir ? path.basename(plugin.dir) : name,
      });
    }

    return rows;
  }

  /**
   * 供控制台展示的完整列表：已加载/加载失败的插件 + 磁盘上装了但跑不了的目录。
   *
   * 为什么与 list() 分开：list() 的语义是「插件系统的当前状态」，
   * 很多调用方（测试、内部逻辑）依赖它只包含已知插件。把「装错的目录」
   * 混进去会改变它的含义；这类信息属于「界面要展示的东西」，
   * 放在这个专门的方法里更清楚。
   */
  listAll() {
    const rows = this.list();
    // 按「目录名」去重，而不是插件名 —— Python 插件的 name 来自
    // define_plugin(name=...)，可能与目录名不一致；用 name 去重会漏掉目录。
    const knownDirs = new Set(rows.map((r) => r.dirName ?? r.name));
    const knownNames = new Set(rows.map((r) => r.name));

    for (const item of this.scanAll()) {
      if (knownDirs.has(item.name) || knownNames.has(item.name)) continue;

      // 已经记录了失败原因的 Python 插件，把真实原因带出来
      const pyError = this.pyErrors[item.name];
      const depInfo = this.pyDeps[item.name];

      rows.push({
        name: item.name,
        version: '',
        description: '',
        author: '',
        loaded: false,
        disabled: this.#isDisabled(item.name),
        error: pyError
          ?? (item.kind === 'esm' ? null : item.reason),
        loadedAt: 0,
        commands: [],
        tools: [],
        hasUnload: false,
        incompatible: item.kind !== 'esm' && item.kind !== 'python',
        kind: item.kind,
        // AstrBot 插件也是 Python 写的，只是依赖那套框架；标成 python 更准确
        // （「不兼容」由 incompatible 字段表达，两者不冲突）
        language: item.kind === 'python' || item.kind === 'astrbot' ? 'python' : 'javascript',
        dirName: item.name,
        ...(depInfo ? { deps: depInfo } : {}),
      });
    }

    // 可用的排前面，装错的沉底
    rows.sort((a, b) => Number(a.incompatible) - Number(b.incompatible) || a.name.localeCompare(b.name));
    return rows;
  }

  /** Python 桥接的状态快照（供控制台展示 venv / 依赖 / 宿主进程） */
  pyStatus() {
    if (!this.pyBridge) return { available: false, plugins: [], errors: {}, deps: {} };
    try {
      return { available: true, ...this.pyBridge.status() };
    } catch (err) {
      return { available: false, error: String(err?.message ?? err), plugins: [], errors: {}, deps: {} };
    }
  }

  // ---------- 指令扩展点 ----------

  /** 该指令是否由插件提供 */
  hasCommand(cmd) {
    return this.commandIndex.has(String(cmd ?? '').toLowerCase());
  }

  /** 执行插件指令 */
  async runCommand(cmd, ctx) {
    const pluginName = this.commandIndex.get(String(cmd ?? '').toLowerCase());
    if (!pluginName) return false;

    // Python 插件：跨进程执行，返回的动作由这里回放
    if (this.pyPlugins.has(pluginName)) {
      return this.#runPythonCommand(pluginName, cmd, ctx);
    }

    const entry = this.plugins.get(pluginName);
    const spec = entry?.spec;
    if (!spec) return false;

    const handler = spec.commands.find(
      (c) => [c.name, ...(c.aliases ?? [])].map((n) => n.toLowerCase()).includes(String(cmd).toLowerCase()),
    );
    if (!handler) return false;

    // 直接把同一个上下文对象交给插件（而不是展开成新对象）：
    // 插件里对 ctx 的赋值（比如回写结果）才能被调用方看到。
    ctx.plugin = pluginName;
    await handler.handler(ctx);
    return true;
  }

  /**
   * 执行 Python 插件命令，并把它缓冲的动作回放成真实发送。
   *
   * 为什么在这里回放而不是在 Python 侧直接发：Python 侧没有发送能力
   * （也不该有 —— 那样就得把凭据和平台细节复制一份过去）。
   * ctx 里的 reply/sendImage/... 恰好就是回放动作的落点。
   */
  async #runPythonCommand(pluginName, cmd, ctx) {
    const plugin = this.pyPlugins.get(pluginName);
    if (!plugin) return false;

    let result;
    try {
      result = await this.pyBridge.invokeCommand({
        plugin: pluginName,
        command: cmd,
        arg: String(ctx.arg ?? ''),
        text: String(ctx.text ?? ''),
        convId: String(ctx.convId ?? ''),
        scope: String(ctx.target?.scope ?? ''),
        targetId: String(ctx.target?.targetId ?? ''),
        label: String(ctx.label ?? ''),
        userId: String(ctx.msg?.senderId ?? ''),
        userName: String(ctx.msg?.senderName ?? ''),
        config: safeConfig(ctx.getConfig),
      });
    } catch (err) {
      this.log('error', `Python 插件 ${pluginName} 的指令 ${cmd} 调用失败：${err?.message ?? err}`);
      await this.#safeReply(ctx, `指令执行出错：${err?.message ?? err}`);
      return true;
    }

    // 无论成败都先回放已缓冲的动作（插件可能先说了「正在查」再出错）
    await this.#replayActions(ctx, result.actions ?? []);

    if (!result.ok) {
      this.log('warn', `Python 插件 ${pluginName} 的指令 ${cmd} 执行出错：${result.error ?? '未知'}`);
      // 出错时总要给用户一个反馈 —— 哪怕插件已经回过话。
      // 否则用户看到「正在查…」之后就没有下文，不知道出了什么问题。
      // 只发错误的第一行（那是「类型: 消息」），完整 traceback 在日志里。
      const firstLine = String(result.error ?? '未知错误').split('\n')[0];
      await this.#safeReply(ctx, `指令执行出错：${firstLine}`);
    }
    return true;
  }

  /** 把 Python 返回的动作回放成真实发送；单条失败不影响后续 */
  async #replayActions(ctx, actions) {
    for (const action of actions) {
      try {
        if (action.type === 'reply') {
          await ctx.reply?.(String(action.text ?? ''));
        } else if (action.type === 'image') {
          await ctx.sendImage?.(String(action.keyword ?? ''));
        } else if (action.type === 'voice') {
          await ctx.sendVoice?.(String(action.text ?? ''));
        } else if (action.type === 'audio') {
          const buffer = Buffer.from(String(action.data ?? ''), 'base64');
          await ctx.sendAudio?.(buffer, {
            name: String(action.name ?? ''),
            text: String(action.text ?? ''),
          });
        } else {
          this.log('warn', `Python 插件返回了未知动作类型：${action.type}`);
        }
      } catch (err) {
        this.log('warn', `回放 Python 插件动作（${action.type}）失败：${err?.message ?? err}`);
      }
    }
  }

  /** 回一条错误提示；发送失败就只记日志 */
  async #safeReply(ctx, text) {
    try {
      await ctx.reply?.(text);
    } catch (err) {
      this.log('warn', `发送错误提示失败：${err?.message ?? err}`);
    }
  }

  /** 所有插件指令（供 /help 汇总） */
  listCommands() {
    const out = [];
    for (const [pluginName, entry] of this.plugins) {
      for (const c of entry.spec?.commands ?? []) {
        out.push({ name: c.name, description: c.description ?? '', plugin: pluginName });
      }
    }
    // Python 插件也要进 /help，否则用户看不到它们提供了哪些指令
    for (const [pluginName, plugin] of this.pyPlugins) {
      for (const c of plugin.commands ?? []) {
        out.push({ name: c.name, description: c.description ?? '', plugin: pluginName });
      }
    }
    return out;
  }

  // ---------- AI 工具扩展点 ----------

  hasTool(name) {
    return this.toolIndex.has(String(name ?? ''));
  }

  /** 组装插件工具的 definition 列表（喂给模型） */
  toolDefinitions() {
    const out = [];
    for (const [, entry] of this.plugins) {
      for (const t of entry.spec?.tools ?? []) out.push(t.definition);
    }
    // Python 插件的工具：describe() 里带回了 name/description/parameters，
    // 这里拼成与 JS 插件一致的标准 definition，模型那边无需区分来源。
    for (const plugin of this.pyPlugins.values()) {
      for (const t of plugin.tools ?? []) {
        out.push({
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: t.parameters ?? { type: 'object', properties: {} },
          },
        });
      }
    }
    return out;
  }

  /**
   * 执行插件工具，返回值会作为 tool 消息回填给模型。
   * 出错时返回可读的失败原因（而不是抛出去），避免整轮回复失败。
   */
  async runTool(name, rawArgs, ctx) {
    const pluginName = this.toolIndex.get(String(name ?? ''));
    if (!pluginName) return `没有名为 ${name} 的工具。`;

    let args = {};
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      // 模型给的参数不是合法 JSON 时，退化成空对象并把原文交给插件自己判断
      args = {};
    }

    // Python 插件：跨进程执行，动作就地回放
    if (this.pyPlugins.has(pluginName)) {
      try {
        const result = await this.pyBridge.invokeTool({
          plugin: pluginName,
          tool: name,
          arguments: args,
          convId: String(ctx?.convId ?? ''),
          scope: String(ctx?.target?.scope ?? ''),
          targetId: String(ctx?.target?.targetId ?? ''),
          label: String(ctx?.label ?? ''),
          userId: String(ctx?.msg?.senderId ?? ''),
          userName: String(ctx?.msg?.senderName ?? ''),
          config: safeConfig(ctx?.getConfig),
        });
        await this.#replayActions(ctx ?? {}, result.actions ?? []);
        return result.content || (result.ok ? '' : '工具执行失败（无返回内容）');
      } catch (err) {
        this.log('warn', `Python 插件工具 ${name} 执行失败：${err?.message ?? err}`);
        return `工具执行失败：${err?.message ?? err}`;
      }
    }

    const entry = this.plugins.get(pluginName);
    const tool = entry?.spec?.tools.find((t) => t.definition.function.name === name);
    if (!tool) return `工具 ${name} 未找到。`;

    try {
      const out = await tool.handler(args, { ...ctx, plugin: pluginName });
      if (typeof out === 'string') return out;
      return JSON.stringify(out ?? '');
    } catch (err) {
      this.log('warn', `插件工具 ${name} 执行失败：${err?.message ?? err}`);
      return `工具执行失败：${err?.message ?? err}`;
    }
  }

  // ---------- 消息钩子扩展点 ----------

  /**
   * 依次调用所有插件的 onMessage。
   * 任一插件返回 true 表示「已处理」，后续不再走 AI。
   */
  async runMessageHooks(msg, ctx) {
    for (const [, entry] of this.plugins) {
      const fn = entry.spec?.hooks?.onMessage;
      if (typeof fn !== 'function') continue;
      try {
        const handled = await fn(msg, { ...ctx, plugin: entry.spec.name });
        if (handled === true) return true;
      } catch (err) {
        this.log('warn', `插件 ${entry.spec?.name} 的 onMessage 出错：${err?.message ?? err}`);
      }
    }

    // Python 插件：只有声明了 on_message 的才会被调用。
    // 宿主内部会对每个插件逐个调用，任一返回 True 就停 —— 语义与 JS 侧一致。
    const hasPyHook = [...this.pyPlugins.values()].some((p) => p.hasOnMessage);
    if (hasPyHook && this.pyBridge) {
      try {
        const result = await this.pyBridge.messageHook({
          message: {
            content: String(msg?.content ?? ''),
            senderId: String(msg?.senderId ?? ''),
            senderName: String(msg?.senderName ?? ''),
            messageId: String(msg?.messageId ?? ''),
            kind: String(msg?.kind ?? ''),
          },
          convId: String(ctx?.convId ?? ''),
          scope: String(ctx?.target?.scope ?? ''),
          targetId: String(ctx?.target?.targetId ?? ''),
          label: String(ctx?.label ?? ''),
          config: safeConfig(ctx?.getConfig),
        });
        await this.#replayActions(ctx ?? {}, result.actions ?? []);
        if (result.handled) {
          this.log('info', `Python 插件 ${result.by} 处理了这条消息`);
          return true;
        }
      } catch (err) {
        this.log('warn', `Python 插件 on_message 调用失败：${err?.message ?? err}`);
      }
    }

    return false;
  }

  /** 卸载全部插件（进程退出时调用） */
  async unloadAll() {
    for (const [name, entry] of this.plugins) {
      const fn = entry.spec?.hooks?.onUnload;
      if (typeof fn !== 'function') continue;
      try {
        await withTimeout(Promise.resolve(fn()), LOAD_TIMEOUT_MS, `${name} onUnload`);
      } catch (err) {
        this.log('warn', `插件 ${name} 卸载出错：${err?.message ?? err}`);
      }
    }

    // Python 宿主是一个子进程，必须显式关掉，否则会变成孤儿进程占着端口/内存
    if (this.pyBridge) {
      try {
        await this.pyBridge.stop();
      } catch (err) {
        this.log('warn', `关闭 Python 宿主出错：${err?.message ?? err}`);
      }
    }

    this.plugins.clear();
    this.pyPlugins.clear();
    this.commandIndex.clear();
    this.toolIndex.clear();
  }
}