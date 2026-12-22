/**
 * MCP（Model Context Protocol）客户端。
 *
 * 让机器人能接入外部工具服务（文件系统、数据库、搜索等），
 * 由模型按需调用。协议是 JSON-RPC 2.0，支持两种传输：
 *
 *   stdio —— 启动子进程，用 stdin/stdout 收发（最常见）
 *   http  —— POST 到服务地址（适合已部署的远端 MCP server）
 *
 * 设计取舍
 * ─────────
 * 1. 一个 server 连不上不影响其他 server，也不影响机器人启动。
 * 2. 工具名统一加前缀 `mcp__<serverId>__<toolName>`：
 *    MCP 没有命名空间概念，不加前缀时两个 server 的同名工具会互相覆盖。
 * 3. 连接是懒加载的：只有真的要调工具时才握手，避免启动时就拉起一堆进程。
 */
import { spawn } from 'node:child_process';
import { APP_VERSION_FULL } from './version.mjs';

/** MCP 协议版本（2025-06-18 是当前稳定版） */
const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_NAME = 'qqbot-console';
/** 跟随 package.json，避免每次升版本都要改这里 */
const CLIENT_VERSION = APP_VERSION_FULL;

/** 工具名前缀分隔符 */
const SEP = '__';

/**
 * 把 MCP 原始工具名转成带命名空间的名字。
 * @param {string} serverId
 * @param {string} toolName
 */
export function prefixToolName(serverId, toolName) {
  return `mcp${SEP}${serverId}${SEP}${toolName}`;
}

/** 从带前缀的名字里拆出 serverId 与原始工具名 */
export function parseToolName(fullName) {
  const s = String(fullName ?? '');
  if (!s.startsWith(`mcp${SEP}`)) return null;
  const rest = s.slice(`mcp${SEP}`.length);
  const idx = rest.indexOf(SEP);
  if (idx === -1) return null;
  return { serverId: rest.slice(0, idx), tool: rest.slice(idx + SEP.length) };
}

/** JSON-RPC 错误 */
export class McpError extends Error {
  constructor(message, { code = 0, data = null, serverId = '' } = {}) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.data = data;
    this.serverId = serverId;
  }
}

/**
 * 单个 MCP server 的连接。
 *
 * stdio 模式会在首次使用时启动子进程；http 模式直接发请求。
 */
export class McpConnection {
  /**
   * @param {{ id: string, label?: string, transport: 'stdio'|'http',
   *           command?: string, args?: string[], url?: string }} cfg
   * @param {{ timeoutMs?: number }} [options]
   */
  constructor(cfg, { timeoutMs = 30000 } = {}) {
    this.cfg = cfg;
    this.id = cfg.id;
    this.timeoutMs = timeoutMs;

    this.proc = null;
    this.ready = false;
    this.initError = null;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    /** 最近一次 tools/list 的结果缓存 */
    this.tools = [];
  }

  get transport() {
    return this.cfg.transport === 'http' ? 'http' : 'stdio';
  }

  // ---------------------------------------------------------------- stdio

  /** 启动子进程（只在 stdio 模式） */
  #start() {
    if (this.proc || this.transport !== 'stdio') return;

    const { command, args = [] } = this.cfg;
    if (!command) throw new McpError('stdio 模式缺少 command', { serverId: this.id });

    // Windows 上的坑：shell:true 会把 command 与 args 拼成一整行交给 cmd.exe，
    // 于是带空格的路径（如 "C:\Program Files\nodejs\node.exe"）会被空格拆断。
    //
    // 因此：给了具体路径就直接 spawn（不经 shell）；
    // 只有裸命令名（npx / uvx / python 之类）才用 shell —— 那种情况必须靠 shell
    // 去 PATH 里找，并命中 Windows 的 .cmd / .bat 包装脚本。
    const looksLikePath = /[\\/]/.test(command) || /^[a-zA-Z]:/.test(command);
    const useShell = process.platform === 'win32' && !looksLikePath;

    this.proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
      windowsHide: true,
      // 允许配置补充环境变量（如 MCP server 的 API Key），不覆盖继承的 PATH
      env: { ...process.env, ...(this.cfg.env ?? {}) },
    });

    this.proc.on('error', (err) => {
      this.initError = `启动失败：${err.message}`;
      this.#failAll(new McpError(this.initError, { serverId: this.id }));
    });

    this.proc.on('exit', (code) => {
      this.ready = false;
      this.initError = this.initError ?? `进程退出（code=${code}）`;
      this.#failAll(new McpError(`MCP server ${this.id} 已退出（code=${code}）`, { serverId: this.id }));
    });

    // stderr 是诊断信息，不打到 stdout 以免污染协议流
    this.proc.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) process.stderr.write(`[mcp:${this.id}] ${text}\n`);
    });

    this.proc.stdout?.on('data', (chunk) => this.#onStdout(chunk));
  }

  /** 处理 stdout：按换行切分 JSON-RPC 消息 */
  #onStdout(chunk) {
    this.buffer += chunk.toString('utf8');

    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      try {
        this.#handleMessage(JSON.parse(line));
      } catch {
        // 非 JSON 行（某些 server 会打日志到 stdout）→ 忽略
      }
    }
  }

  /** 处理一条 JSON-RPC 消息 */
  #handleMessage(msg) {
    // 请求（server 主动发起）：目前只支持 ping，其余回「不支持」
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'ping') {
        this.#write({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        this.#write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `未实现的方法：${msg.method}` },
        });
      }
      return;
    }

    if (msg.id === undefined) return; // 通知，忽略

    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    clearTimeout(waiter.timer);

    if (msg.error) {
      waiter.reject(new McpError(msg.error.message ?? '未知错误', {
        code: msg.error.code,
        data: msg.error.data,
        serverId: this.id,
      }));
    } else {
      waiter.resolve(msg.result);
    }
  }

  /** 写一行到子进程 stdin */
  #write(obj) {
    if (!this.proc?.stdin?.writable) throw new McpError('MCP 进程不可写', { serverId: this.id });
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  #failAll(err) {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  // ---------------------------------------------------------------- 请求

  /** 发一个 JSON-RPC 请求并等待结果 */
  async #request(method, params, timeoutOverride) {
    const id = this.nextId++;
    const timeout = timeoutOverride ?? this.timeoutMs;

    const payload = { jsonrpc: '2.0', id, method, params: params ?? {} };

    if (this.transport === 'http') {
      return this.#httpRequest(payload, timeout);
    }

    this.#start();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`${method} 超时（${timeout}ms）`, { serverId: this.id }));
      }, timeout);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#write(payload);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /** HTTP 传输：POST JSON-RPC，响应可能是 JSON 或 SSE */
  async #httpRequest(payload, timeout) {
    const { url } = this.cfg;
    if (!url) throw new McpError('http 模式缺少 url', { serverId: this.id });

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new McpError(`无法连接 MCP server：${err?.message ?? err}`, { serverId: this.id });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new McpError(`MCP server 返回 HTTP ${res.status}`, {
        serverId: this.id,
        data: text.slice(0, 300),
      });
    }

    const contentType = res.headers.get('content-type') ?? '';

    // SSE：从流里找 id 匹配的那条
    if (contentType.includes('text/event-stream')) {
      const text = await res.text();
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data) continue;
        try {
          const msg = JSON.parse(data);
          if (msg.id === payload.id && msg.result !== undefined) return msg.result;
          if (msg.id === payload.id && msg.error) {
            throw new McpError(msg.error.message ?? '未知错误', {
              code: msg.error.code,
              serverId: this.id,
            });
          }
        } catch (err) {
          if (err instanceof McpError) throw err;
        }
      }
      throw new McpError('SSE 响应里没有匹配的结果', { serverId: this.id });
    }

    const json = await res.json().catch(() => null);
    if (json?.error) {
      throw new McpError(json.error.message ?? '未知错误', {
        code: json.error.code,
        serverId: this.id,
      });
    }
    return json?.result;
  }

  // ---------------------------------------------------------------- 握手

  /** 初始化握手（幂等） */
  async connect() {
    if (this.ready) return this;
    if (this.initError) throw new McpError(this.initError, { serverId: this.id });

    const result = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    });

    // 通知服务端「握手完成」（不需要回复）
    this.#notify('notifications/initialized');

    this.serverInfo = result?.serverInfo ?? null;
    this.ready = true;
    return this;
  }

  /** 发通知（不期待回复） */
  #notify(method, params) {
    if (this.transport === 'http') {
      // HTTP 模式的通知直接 fire-and-forget
      const { url } = this.cfg;
      if (!url) return;
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: params ?? {} }),
      }).catch(() => {});
      return;
    }
    this.#start();
    try {
      this.#write({ jsonrpc: '2.0', method, params: params ?? {} });
    } catch {
      /* 进程已退出，忽略 */
    }
  }

  /** 列出工具（带缓存） */
  async listTools() {
    await this.connect();
    const result = await this.#request('tools/list', {});
    this.tools = Array.isArray(result?.tools) ? result.tools : [];
    return this.tools;
  }

  /** 调用工具 */
  async callTool(name, args) {
    await this.connect();
    const result = await this.#request('tools/call', { name, arguments: args ?? {} });
    return result;
  }

  /** 关闭连接 */
  async close() {
    this.#failAll(new McpError('连接已关闭', { serverId: this.id }));
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* 忽略 */
      }
      this.proc = null;
    }
    this.ready = false;
  }
}

/**
 * MCP 管理器：管理多个 server，统一对外暴露工具。
 *
 * 单个 server 失败只影响它自己的工具（会被跳过），不影响其他 server。
 */
export class McpManager {
  /**
   * @param {() => object} getConfig 返回全局配置（用于读 mcp 段）
   * @param {{ log?: (level: string, text: string) => void }} [options]
   */
  constructor(getConfig, { log } = {}) {
    this.getConfig = getConfig;
    this.log = log ?? (() => {});
    /** @type {Map<string, McpConnection>} */
    this.connections = new Map();
    /** 已聚合的工具定义（供模型使用） */
    this.toolDefs = [];
    /** 工具名 → { serverId, tool } */
    this.toolMap = new Map();
    /** 每个 server 的状态（供控制台展示） */
    this.statuses = new Map();
  }

  /** 配置里的 mcp 段 */
  #cfg() {
    return this.getConfig()?.mcp ?? {};
  }

  get enabled() {
    const cfg = this.#cfg();
    return Boolean(cfg.enabled) && Array.isArray(cfg.servers) && cfg.servers.length > 0;
  }

  /**
   * 连接所有启用的 server 并拉取工具列表。
   * 失败的 server 会记录状态但不会抛错。
   */
  async refresh() {
    await this.closeAll();
    this.toolDefs = [];
    this.toolMap.clear();
    this.statuses.clear();

    const cfg = this.#cfg();
    if (!cfg.enabled) {
      this.log('info', 'MCP 未启用，跳过');
      return { ok: true, servers: 0, tools: 0 };
    }

    const servers = Array.isArray(cfg.servers) ? cfg.servers.filter((s) => s.enabled !== false) : [];
    if (servers.length === 0) {
      this.log('info', 'MCP 没有配置任何 server');
      return { ok: true, servers: 0, tools: 0 };
    }

    let toolCount = 0;

    for (const s of servers) {
      const conn = new McpConnection(s, { timeoutMs: cfg.timeoutMs ?? 30000 });
      this.connections.set(s.id, conn);

      try {
        const tools = await conn.listTools();
        const converted = tools
          .filter((t) => t?.name)
          .map((t) => ({
            // 加命名空间前缀，避免不同 server 的同名工具互相覆盖
            name: prefixToolName(s.id, t.name),
            original: t.name,
            serverId: s.id,
            definition: {
              type: 'function',
              function: {
                name: prefixToolName(s.id, t.name),
                description: String(t.description ?? '').slice(0, 1000) || `来自 ${s.label ?? s.id} 的工具`,
                parameters: t.inputSchema ?? { type: 'object', properties: {} },
              },
            },
          }));

        for (const c of converted) {
          this.toolDefs.push(c.definition);
          this.toolMap.set(c.name, { serverId: s.id, tool: c.original });
        }
        toolCount += converted.length;

        this.statuses.set(s.id, {
          id: s.id,
          label: s.label ?? s.id,
          transport: conn.transport,
          connected: true,
          tools: converted.length,
          serverInfo: conn.serverInfo ?? null,
          error: null,
        });
        this.log('info', `MCP 已连接：${s.label ?? s.id}（${converted.length} 个工具）`);
      } catch (err) {
        this.statuses.set(s.id, {
          id: s.id,
          label: s.label ?? s.id,
          transport: conn.transport,
          connected: false,
          tools: 0,
          serverInfo: null,
          error: String(err?.message ?? err),
        });
        // 一个 server 挂了不影响其他
        this.log('error', `MCP 连接失败：${s.label ?? s.id} — ${err?.message ?? err}`);
      }
    }

    return { ok: true, servers: servers.length, tools: toolCount };
  }

  /** 所有 MCP 工具的 definition（喂给模型；未启用时为空） */
  definitions() {
    return this.enabled ? this.toolDefs : [];
  }

  /** 是否是 MCP 工具 */
  has(name) {
    return this.enabled && this.toolMap.has(String(name ?? ''));
  }

  /**
   * 调用 MCP 工具。
   * @returns {Promise<string>} 结果文本（总是返回字符串，失败也返回可读原因）
   */
  async call(fullName, rawArgs) {
    const entry = this.toolMap.get(String(fullName ?? ''));
    if (!entry) return `没有名为 ${fullName} 的工具。`;

    const conn = this.connections.get(entry.serverId);
    if (!conn) return `MCP server ${entry.serverId} 未连接。`;

    let args = {};
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      args = {};
    }

    try {
      const result = await conn.callTool(entry.tool, args);

      // MCP 返回 { content: [{ type:'text', text }], isError? }
      const parts = Array.isArray(result?.content) ? result.content : [];
      const texts = parts
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text);

      if (texts.length > 0) {
        const out = texts.join('\n');
        return result?.isError ? `工具返回错误：${out}` : out;
      }

      // 没有文本内容（可能是图片等）→ 给个说明
      const kinds = parts.map((p) => p?.type).filter(Boolean);
      if (kinds.length > 0) return `工具已执行，返回了 ${kinds.join('、')} 类型的内容（暂不支持展示）。`;
      return '工具已执行，没有返回内容。';
    } catch (err) {
      this.log('warn', `MCP 工具调用失败：${fullName} — ${err?.message ?? err}`);
      return `工具执行失败：${err?.message ?? err}`;
    }
  }

  /** 各 server 状态（供控制台） */
  list() {
    const cfg = this.#cfg();
    const configured = Array.isArray(cfg.servers) ? cfg.servers : [];
    return {
      enabled: Boolean(cfg.enabled),
      servers: configured.map((s) => {
        const st = this.statuses.get(s.id);
        return {
          id: s.id,
          label: s.label ?? s.id,
          transport: s.transport ?? 'stdio',
          enabled: s.enabled !== false,
          connected: Boolean(st?.connected),
          tools: st?.tools ?? 0,
          serverInfo: st?.serverInfo ?? null,
          error: st?.error ?? null,
        };
      }),
    };
  }

  /** 关闭所有连接（进程退出时调用） */
  async closeAll() {
    for (const [, conn] of this.connections) {
      try {
        await conn.close();
      } catch {
        /* 忽略 */
      }
    }
    this.connections.clear();
  }
}