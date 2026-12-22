/**
 * Python 插件桥接。
 *
 * 让本程序能加载**自己协议**的 Python 插件（见 python/qqbot/__init__.py）。
 *
 * 架构
 * ────
 *   Node 主进程 ──JSON-RPC 2.0 / stdio──▶ python/host.py（子进程）
 *                                          └─ 加载 plugins/xxx/plugin.py
 *
 * 为什么用「单宿主 + 多插件」而不是「一插件一进程」
 * ────────────────────────────────────────────────
 * 共享 venv 下每个插件单开进程要重复付 Python 启动 + import 开销（1~2 秒/个），
 * 而插件数量通常只有几个。单宿主把启动成本压到一次。
 * 代价是一个插件把宿主搞崩会连累其它 Python 插件 —— 所以超时和崩溃都走
 * 「杀掉重启 + 重新加载全部」并在日志里指明是哪个插件的问题。
 *
 * 三个必须处理的问题
 * ─────────────────
 * 1. **venv 要懒创建**。首次用到 Python 插件时才建 venv（要几秒），
 *    不能让没装 Python 插件的用户也陪着等。
 * 2. **依赖要能看懂失败**。某个包在 Python 3.14 上没有 wheel 而编译失败时，
 *    必须报「哪个包、什么错、插件已禁用」，而不是静默不工作。
 * 3. **调用要有超时**。插件写死循环会卡住整条回复链路，超时就杀宿主重启。
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './atomic-fs.mjs';

import { DATA_DIR, ROOT } from './config.mjs';

/** 宿主脚本位置 */
const HOST_SCRIPT = path.join(ROOT, 'python', 'host.py');
/** 插件 SDK 所在目录（要塞进 PYTHONPATH） */
const SDK_DIR = path.join(ROOT, 'python');
/** 共享 venv 位置 */
const VENV_DIR = path.join(DATA_DIR, 'pyenv');
/** 依赖安装记录（内容哈希 → 已装过的 requirements 指纹） */
const DEPS_STATE = path.join(VENV_DIR, '.installed.json');

/** 单次调用默认超时 */
const DEFAULT_TIMEOUT_MS = 15_000;
/** 启动宿主（含 import 插件）的超时 */
const STARTUP_TIMEOUT_MS = 60_000;
/** pip install 的超时（大包可能很慢） */
const PIP_TIMEOUT_MS = 300_000;

export class PyPluginError extends Error {
  constructor(message, { kind = 'error', detail = '' } = {}) {
    super(message);
    this.name = 'PyPluginError';
    this.kind = kind;
    this.detail = detail;
  }
}

/** venv 里的 python 解释器路径（Win 与 POSIX 不同） */
function venvPythonPath() {
  return process.platform === 'win32'
    ? path.join(VENV_DIR, 'Scripts', 'python.exe')
    : path.join(VENV_DIR, 'bin', 'python');
}

/**
 * Python 插件桥接。
 *
 * 用法：
 *   const bridge = new PyPluginBridge({ log });
 *   const info = await bridge.start([...插件目录]);
 *   const out = await bridge.invokeCommand({ plugin, command, arg, ...ctx });
 */
export class PyPluginBridge {
  /**
   * @param {{
   *   log?: (level: string, text: string) => void,
   *   pythonPath?: string,
   *   timeoutMs?: number,
   *   autoInstall?: boolean,
   * }} [options]
   */
  constructor({ log, pythonPath = '', timeoutMs = DEFAULT_TIMEOUT_MS, autoInstall = true } = {}) {
    this.log = log ?? (() => {});
    /** 用户指定的解释器；空表示用 venv 或系统 python */
    this.pythonPath = pythonPath;
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.autoInstall = autoInstall !== false;

    /** 宿主子进程 */
    this.proc = null;
    /** id → { resolve, reject, timer } */
    this.pending = new Map();
    this.nextId = 1;
    this.stdoutBuf = '';
    /** 已交给宿主的插件目录（重启后要重新加载） */
    this.dirs = [];
    /** 宿主导出的插件清单：插件名 → describe() */
    this.plugins = new Map();
    /** 加载失败的目录名 → 原因 */
    this.errors = {};
    /** 依赖安装结果：插件目录名 → { ok, message } */
    this.depResults = {};
    this.starting = null;
    this.stopped = false;
  }

  // ================================================================ venv

  /** venv 是否已就绪 */
  get venvReady() {
    return fs.existsSync(venvPythonPath());
  }

  /**
   * 确定用哪个 Python 解释器。
   *
   * 优先顺序：用户指定 > 共享 venv > 系统 python。
   */
  resolvePython() {
    if (this.pythonPath && fs.existsSync(this.pythonPath)) return this.pythonPath;
    if (this.venvReady) return venvPythonPath();
    return process.platform === 'win32' ? 'python' : 'python3';
  }

  /**
   * 确保共享 venv 存在（不存在就建）。
   *
   * 用 `python -m venv` 而不是 virtualenv：标准库自带，少一个依赖。
   */
  async ensureVenv() {
    if (this.venvReady) return { ok: true, path: venvPythonPath() };
    if (this.pythonPath && fs.existsSync(this.pythonPath)) {
      // 用户明确指定了解释器，就尊重它，不建 venv
      return { ok: true, path: this.pythonPath, skipped: '使用自定义解释器' };
    }

    this.log('info', `正在创建 Python 虚拟环境（${VENV_DIR}）…`);
    try {
      fs.mkdirSync(path.dirname(VENV_DIR), { recursive: true });
      const res = await runProcess(
        this.#systemPython(),
        ['-m', 'venv', VENV_DIR],
        { timeoutMs: 120_000 },
      );
      if (res.code !== 0) {
        return {
          ok: false,
          error: `创建 venv 失败（退出码 ${res.code}）：${tail(res.stderr) || tail(res.stdout)}`,
        };
      }
      if (!this.venvReady) {
        return { ok: false, error: `venv 创建后仍找不到解释器：${venvPythonPath()}` };
      }
      this.log('info', 'Python 虚拟环境已就绪');
      return { ok: true, path: venvPythonPath() };
    } catch (err) {
      return { ok: false, error: `创建 venv 失败：${err?.message ?? err}` };
    }
  }

  #systemPython() {
    return process.platform === 'win32' ? 'python' : 'python3';
  }

  // ================================================================ 依赖

  #readDepsState() {
    try {
      if (!fs.existsSync(DEPS_STATE)) return {};
      const raw = JSON.parse(fs.readFileSync(DEPS_STATE, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  #writeDepsState(state) {
    try {
      writeJsonAtomic(DEPS_STATE, state);
    } catch (err) {
      this.log('warn', `写入依赖安装记录失败：${err?.message ?? err}`);
    }
  }

  /**
   * 安装某插件目录的 requirements.txt。
   *
   * 用「requirements 内容哈希」做幂等：改过内容才会重装。
   */
  async installRequirements(pluginDir, { force = false } = {}) {
    const reqFile = path.join(pluginDir, 'requirements.txt');
    const label = path.basename(pluginDir);

    if (!fs.existsSync(reqFile)) return { ok: true, skipped: '没有 requirements.txt' };

    let content;
    try {
      content = fs.readFileSync(reqFile, 'utf8');
    } catch (err) {
      return { ok: false, error: `读取 requirements.txt 失败：${err?.message ?? err}` };
    }

    const lines = content
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    if (lines.length === 0) return { ok: true, skipped: 'requirements.txt 为空' };

    const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
    const state = this.#readDepsState();
    if (!force && state[label] === hash) {
      return { ok: true, skipped: '依赖未变化，跳过安装' };
    }

    if (!this.autoInstall) {
      return { ok: false, error: `插件 ${label} 需要依赖但自动安装已关闭：${lines.join(', ')}` };
    }

    this.log('info', `正在为插件 ${label} 安装依赖：${lines.join(', ')}`);

    const python = this.resolvePython();
    // 先升级 pip 并确保 setuptools 存在：老 venv 里 pip 过旧会误报「No matching distribution」
    await runProcess(python, ['-m', 'pip', 'install', '--upgrade', 'pip', '--quiet', '--disable-pip-version-check'], {
      timeoutMs: 120_000,
    });

    const res = await runProcess(
      python,
      ['-m', 'pip', 'install', '-r', reqFile, '--disable-pip-version-check'],
      { timeoutMs: PIP_TIMEOUT_MS },
    );

    if (res.code !== 0) {
      const detail = tail(res.stderr) || tail(res.stdout) || `退出码 ${res.code}`;
      this.log('error', `插件 ${label} 依赖安装失败：${detail}`);
      return {
        ok: false,
        error: `依赖安装失败：${detail}`,
        packages: lines,
      };
    }

    state[label] = hash;
    this.#writeDepsState(state);
    this.log('info', `插件 ${label} 依赖已安装（${lines.length} 个包）`);
    return { ok: true, installed: lines, hash };
  }

  /**
   * 批量处理依赖：先建 venv，再逐个插件装。
   *
   * @returns {Promise<{ ok: boolean, results: Record<string, object>, venvError?: string }>}
   */
  async prepareDependencies(dirs) {
    const results = {};

    // 先看有没有插件真的需要依赖；都不需要就不必建 venv
    const needDeps = dirs.filter((d) => fs.existsSync(path.join(d, 'requirements.txt')));
    if (needDeps.length === 0) return { ok: true, results };

    const venv = await this.ensureVenv();
    if (!venv.ok) {
      for (const dir of needDeps) results[path.basename(dir)] = { ok: false, error: venv.error };
      return { ok: false, results, venvError: venv.error };
    }

    for (const dir of needDeps) {
      const label = path.basename(dir);
      try {
        results[label] = await this.installRequirements(dir);
      } catch (err) {
        results[label] = { ok: false, error: err?.message ?? String(err) };
      }
    }

    this.depResults = { ...this.depResults, ...results };
    return { ok: Object.values(results).every((r) => r.ok), results };
  }

  // ================================================================ 进程

  /**
   * 启动宿主并加载插件。
   *
   * @param {string[]} dirs 插件目录（绝对路径）
   * @returns {Promise<{ plugins: object[], errors: Record<string,string> }>}
   */
  async start(dirs) {
    this.dirs = [...dirs];
    this.stopped = false;

    // 依赖先装好，否则宿主 import 会失败
    const depOut = await this.prepareDependencies(this.dirs);
    if (depOut.venvError) {
      return { plugins: [], errors: { __venv__: depOut.venvError }, depResults: depOut.results };
    }

    // 依赖装失败的插件不交给宿主（否则只会得到一个含糊的 ImportError）
    const brokenByDeps = Object.entries(depOut.results)
      .filter(([, r]) => !r.ok)
      .map(([label]) => label);

    const usable = this.dirs.filter((d) => !brokenByDeps.includes(path.basename(d)));
    const errors = {};
    for (const label of brokenByDeps) {
      errors[label] = depOut.results[label].error || '依赖安装失败';
    }

    if (usable.length === 0) {
      return { plugins: [], errors, depResults: depOut.results };
    }

    this.#spawn();

    let init;
    try {
      init = await this.#request('initialize', { dirs: usable }, STARTUP_TIMEOUT_MS);
    } catch (err) {
      this.#killHost();
      return {
        plugins: [],
        errors: { ...errors, __host__: `宿主启动失败：${err?.message ?? err}` },
        depResults: depOut.results,
      };
    }

    const result = init ?? {};
    this.plugins.clear();
    for (const p of result.plugins ?? []) {
      if (p?.name) this.plugins.set(p.name, p);
    }
    this.errors = { ...errors, ...(result.errors ?? {}) };

    return {
      plugins: [...this.plugins.values()],
      errors: this.errors,
      depResults: depOut.results,
    };
  }

  /** 启动子进程（不含 initialize） */
  #spawn() {
    this.#killHost();

    const python = this.resolvePython();
    const env = {
      ...process.env,
      // 让宿主能 import qqbot 这个 SDK 包
      PYTHONPATH: [SDK_DIR, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    };

    this.log('info', `启动 Python 插件宿主（${python}）`);
    const child = spawn(python, [HOST_SCRIPT], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;

    this.stdoutBuf = '';

    child.stdout?.on('data', (chunk) => this.#onStdout(chunk));
    // 宿主的 stderr 是诊断信息（含插件 print），转进日志而不是协议
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t) this.log('debug', t);
      }
    });

    child.on('exit', (code, signal) => {
      // 关键：只清理「自己这一个」进程。
      // 超时重启时会先杀旧进程再起新进程，而 kill 之后的 exit 事件是**异步**到达的；
      // 不做这个判断，旧进程的 exit 回调就会把 this.proc（此时已是新进程）清成 null，
      // 表现为「重启后一直报 宿主未运行」。
      if (this.proc !== child) return;

      this.proc = null;
      const reason = `Python 宿主已退出（code=${code ?? '-'}${signal ? `, signal=${signal}` : ''}）`;
      // 所有等待中的请求都失败，避免调用方一直挂着
      this.#failPending(reason);
      if (!this.stopped) this.log('warn', reason);
    });

    child.on('error', (err) => {
      if (this.proc !== child) return;
      this.log('error', `无法启动 Python 宿主：${err?.message ?? err}`);
      this.#failPending(`无法启动 Python 宿主：${err?.message ?? err}`);
    });
  }

  /** 按行切分 stdout，逐条解析 JSON-RPC */
  #onStdout(chunk) {
    this.stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        // 出现非 JSON 说明 stdout 保护失效了（理论上宿主已把 print 改道）
        this.log('warn', `Python 宿主输出非协议内容：${line.slice(0, 200)}`);
        continue;
      }

      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new PyPluginError(
          String(msg.error.message ?? 'Python 侧返回错误'),
          { kind: 'rpc', detail: String(msg.error.message ?? '') },
        ));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  #failPending(reason) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new PyPluginError(reason, { kind: 'host-down' }));
      this.pending.delete(id);
    }
  }

  /** 发一条 JSON-RPC 请求 */
  #request(method, params, timeoutMs) {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new PyPluginError('Python 宿主未运行', { kind: 'host-down' }));
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`;
    const timeout = Math.max(1000, timeoutMs ?? this.timeoutMs);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 超时说明插件可能死循环：杀掉宿主，下次调用会重启
        this.log('error', `${method} 超时（${timeout}ms），正在重启 Python 宿主`);
        this.#killHost();
        reject(new PyPluginError(`${method} 超时（${timeout}ms）`, { kind: 'timeout' }));
      }, timeout);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(payload);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new PyPluginError(`写入宿主失败：${err?.message ?? err}`, { kind: 'host-down' }));
      }
    });
  }

  #killHost() {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.kill();
    } catch { /* 已经退了 */ }
  }

  /**
   * 宿主不在时自动重启并重新加载插件。
   *
   * 只在「之前已经 start 过」时重启 —— 否则会变成一个没人管的孤儿进程。
   */
  async #ensureHost() {
    if (this.proc?.stdin?.writable) return;
    if (this.dirs.length === 0) {
      throw new PyPluginError('Python 桥接尚未启动', { kind: 'not-started' });
    }
    if (this.starting) {
      await this.starting;
      return;
    }
    this.log('info', 'Python 宿主不在运行，正在重启并重新加载插件…');
    this.starting = this.start(this.dirs).finally(() => { this.starting = null; });
    await this.starting;
  }

  // ================================================================ 调用

  /**
   * 执行命令。
   *
   * @param {{ plugin: string, command: string, arg?: string, text?: string, convId?: string,
   *           scope?: string, targetId?: string, label?: string, userId?: string,
   *           userName?: string, config?: object }} params
   * @returns {Promise<{ ok: boolean, actions: object[], error?: string }>}
   */
  async invokeCommand(params) {
    await this.#ensureHost();
    const result = await this.#request('invoke_command', params);
    return {
      ok: Boolean(result?.ok),
      actions: Array.isArray(result?.actions) ? result.actions : [],
      ...(result?.error ? { error: String(result.error) } : {}),
    };
  }

  /**
   * 执行工具，返回给模型的字符串。
   */
  async invokeTool(params) {
    await this.#ensureHost();
    const result = await this.#request('invoke_tool', params);
    const content = String(result?.content ?? '');
    if (!result?.ok) {
      return {
        content: content || `工具执行失败：${result?.error ?? '未知错误'}`,
        actions: Array.isArray(result?.actions) ? result.actions : [],
        ok: false,
      };
    }
    return {
      content,
      actions: Array.isArray(result?.actions) ? result.actions : [],
      ok: true,
    };
  }

  /** 广播消息钩子 */
  async messageHook(params) {
    await this.#ensureHost();
    const result = await this.#request('message_hook', params);
    return {
      handled: Boolean(result?.handled),
      by: String(result?.by ?? ''),
      actions: Array.isArray(result?.actions) ? result.actions : [],
    };
  }

  /** 重载单个插件 */
  async reload(name) {
    await this.#ensureHost();
    const result = await this.#request('reload', { plugin: name });
    if (result?.ok && result.plugin?.name) {
      this.plugins.set(result.plugin.name, result.plugin);
    }
    return result;
  }

  /** 停止宿主 */
  async stop() {
    this.stopped = true;
    if (!this.proc) return;
    try {
      await this.#request('shutdown', {}, 5000);
    } catch { /* 忽略：下面照样杀进程 */ }
    this.#killHost();
    this.pending.clear();
  }

  /** 供控制台展示的状态快照 */
  status() {
    return {
      running: Boolean(this.proc?.stdin?.writable),
      python: this.resolvePython(),
      venvReady: this.venvReady,
      venvPath: VENV_DIR,
      plugins: [...this.plugins.values()],
      errors: { ...this.errors },
      deps: { ...this.depResults },
    };
  }
}

// ================================================================ 辅助

/** 取输出的最后几行（pip 的报错通常在最末尾，前面全是进度） */
function tail(text) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  const lines = s.split('\n').filter(Boolean);
  return lines.slice(-6).join('\n');
}

/**
 * 跑一个子进程并收集输出。
 *
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function runProcess(command, args, { timeoutMs = 60_000, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };

    let proc;
    try {
      // 不传 shell：Windows 上 shell 会把带空格的可执行路径拆断
      proc = spawn(command, args, {
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message ?? err) });
      return;
    }

    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* 忽略 */ }
      done(-1);
      stderr += `\n（超时 ${timeoutMs}ms，已终止）`;
    }, timeoutMs);
    timer.unref?.();

    proc.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
    proc.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
    proc.on('error', (err) => {
      stderr += String(err?.message ?? err);
      done(-1);
    });
    proc.on('close', (code) => done(code ?? -1));
  });
}