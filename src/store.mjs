/**
 * 本地持久化：配置、AI 会话历史、消息日志。
 *
 * 全部落在 data/ 目录下，纯 JSON / JSONL 文件，便于人工查看与备份。
 * 写入采用「临时文件 + rename」保证不出现半截文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, normalizeConfig, deepMerge, DEFAULT_CONFIG } from './config.mjs';

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const SESSION_FILE = path.join(DATA_DIR, 'sessions.json');
const MESSAGE_FILE = path.join(DATA_DIR, 'messages.jsonl');
/** 配置版本快照目录 */
const CONFIG_HISTORY_DIR = path.join(DATA_DIR, 'config-history');
/** AI 用量统计 */
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');

/** 消息日志在内存中保留的上限 */
const MESSAGE_BUFFER_LIMIT = 2000;
/** 磁盘上消息日志超过该行数时自动裁剪 */
const MESSAGE_FILE_LIMIT = 20000;
/** 最多保留多少个配置快照 */
const CONFIG_HISTORY_LIMIT = 30;

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function writeJsonAtomic(filePath, value) {
  ensureDataDir();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------- 配置快照

/**
 * 快照文件命名：时间戳（含毫秒）+ 原因 + 唯一后缀。
 *
 * 必须带毫秒与唯一后缀：只精确到秒时，同一秒内连续保存会**同名覆盖**，
 * 导致回滚拿到被覆盖后的错误快照、快照数量也永远是 1。
 */
let snapshotCounter = 0;

function snapshotFileName(at, reason) {
  const d = new Date(at);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
    + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    + `-${pad(d.getMilliseconds(), 3)}`;
  const safe = String(reason ?? 'change').replace(/[^\w\u4e00-\u9fa5-]/g, '').slice(0, 20) || 'change';
  // 计数器兜底：极端情况下（同一毫秒）也能保证唯一
  snapshotCounter = (snapshotCounter + 1) % 10000;
  return `${stamp}-${safe}-${pad(snapshotCounter, 4)}.json`;
}

/** 读一个快照文件（损坏返回 null） */
function readSnapshot(file) {
  try {
    const raw = fs.readFileSync(path.join(CONFIG_HISTORY_DIR, file), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 列出全部快照（新的在前），只读元信息 + 配置本体 */
function listSnapshots() {
  let files = [];
  try {
    files = fs.readdirSync(CONFIG_HISTORY_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const file of files) {
    const data = readSnapshot(file);
    if (!data) continue;
    const stat = (() => {
      try { return fs.statSync(path.join(CONFIG_HISTORY_DIR, file)); } catch { return null; }
    })();
    out.push({
      file,
      at: Number(data.__snapshotAt) || stat?.mtimeMs || 0,
      reason: String(data.__reason ?? ''),
      bytes: stat?.size ?? 0,
      config: data,
    });
  }
  out.sort((a, b) => b.at - a.at);
  return out;
}

/**
 * 保存一份配置快照。
 * 若与最近一份内容完全相同则跳过，避免反复保存同一份配置。
 */
function saveSnapshot(config, reason = 'change') {
  try {
    ensureDataDir();
    fs.mkdirSync(CONFIG_HISTORY_DIR, { recursive: true });

    // 只跟「最新一份」比较：不要全量解析历史快照（那是 30 个文件的开销，
    // 而 updateConfig 会频繁调用这里）。
    const latest = latestSnapshotName();
    if (latest) {
      const prev = readSnapshot(latest);
      if (prev) {
        const prevClean = { ...prev };
        delete prevClean.__snapshotAt;
        delete prevClean.__reason;
        if (JSON.stringify(prevClean) === JSON.stringify(config)) {
          return { ok: true, skipped: true, file: latest };
        }
      }
    }

    const payload = { ...config, __snapshotAt: Date.now(), __reason: reason };
    const file = snapshotFileName(payload.__snapshotAt, reason);
    writeJsonAtomic(path.join(CONFIG_HISTORY_DIR, file), payload);

    // 超出上限时删掉最旧的（只在写入后检查一次）
    pruneSnapshots();
    return { ok: true, skipped: false, file };
  } catch (err) {
    console.error('[store] 保存配置快照失败:', err.message);
    return { ok: false, error: err.message };
  }
}

/** 文件名按字典序即为时间序（YYYYMMDD-HHMMSS-...），取最后一个 */
function latestSnapshotName() {
  try {
    const files = fs.readdirSync(CONFIG_HISTORY_DIR).filter((f) => f.endsWith('.json')).sort();
    return files[files.length - 1] ?? '';
  } catch {
    return '';
  }
}

/** 超出上限时删掉最旧的几个 */
function pruneSnapshots() {
  try {
    const files = fs.readdirSync(CONFIG_HISTORY_DIR).filter((f) => f.endsWith('.json')).sort();
    if (files.length <= CONFIG_HISTORY_LIMIT) return;
    for (const old of files.slice(0, files.length - CONFIG_HISTORY_LIMIT)) {
      try { fs.unlinkSync(path.join(CONFIG_HISTORY_DIR, old)); } catch { /* 忽略 */ }
    }
  } catch {
    /* 裁剪失败不影响主流程 */
  }
}

/**
 * 带防抖的 JSON 文件存储：读一次、内存持有、写时合并。
 */
class JsonFileStore {
  constructor(filePath, defaults) {
    this.filePath = filePath;
    this.defaults = defaults;
    this.data = structuredClone(defaults);
    this.timer = null;
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.data = deepMerge(structuredClone(this.defaults), parsed);
    } catch {
      this.data = structuredClone(this.defaults);
    }
    return this.data;
  }

  /** 防抖保存（300ms 内的多次调用合并为一次落盘） */
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 300);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      writeJsonAtomic(this.filePath, this.data);
    } catch (err) {
      console.error(`[store] 写入 ${path.basename(this.filePath)} 失败:`, err.message);
    }
  }
}

/**
 * 消息日志：内存环形缓冲 + 磁盘 JSONL 追加。
 */
class MessageLog {
  constructor(filePath) {
    this.filePath = filePath;
    this.buffer = [];
    this.seq = 0;
    this.load();
  }

  load() {
    try {
      const lines = fs.readFileSync(this.filePath, 'utf8').split('\n');
      const recent = lines.slice(-MESSAGE_BUFFER_LIMIT);
      for (const line of recent) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed);
          if (entry && typeof entry.seq === 'number') this.seq = Math.max(this.seq, entry.seq);
          this.buffer.push(entry);
        } catch {
          /* 跳过损坏行 */
        }
      }
      if (this.buffer.length > MESSAGE_BUFFER_LIMIT) {
        this.buffer = this.buffer.slice(-MESSAGE_BUFFER_LIMIT);
      }
    } catch {
      this.buffer = [];
    }
  }

  append(entry) {
    const record = { seq: ++this.seq, ts: Date.now(), ...entry };
    this.buffer.push(record);
    if (this.buffer.length > MESSAGE_BUFFER_LIMIT) {
      this.buffer.splice(0, this.buffer.length - MESSAGE_BUFFER_LIMIT);
    }
    try {
      ensureDataDir();
      fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      this.compactIfNeeded();
    } catch (err) {
      console.error('[store] 追加消息日志失败:', err.message);
    }
    return record;
  }

  /** 文件过大时保留最后 MESSAGE_FILE_LIMIT 行 */
  compactIfNeeded() {
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size < 4 * 1024 * 1024) return;
      const lines = fs.readFileSync(this.filePath, 'utf8').split('\n').filter(Boolean);
      if (lines.length <= MESSAGE_FILE_LIMIT) return;
      writeJsonAtomicLines(this.filePath, lines.slice(-MESSAGE_FILE_LIMIT));
    } catch {
      /* 裁剪失败不影响主流程 */
    }
  }

  /**
   * 查询消息（支持关键词搜索与分页）。
   *
   * 注意 `list()` 保持返回数组不变（大量调用方依赖），此方法额外给出总数与是否还有更多。
   * @param {{ limit?: number, offset?: number, q?: string, direction?: 'in'|'out' }} [opts]
   *   offset 表示「从末尾往前跳过多少条」，0 = 最新一页（便于前端「加载更多」）。
   * @returns {{ messages: object[], total: number, hasMore: boolean }}
   */
  query({ limit = 200, offset = 0, q = '', direction = '' } = {}) {
    const n = Math.max(1, Math.min(MESSAGE_BUFFER_LIMIT, Number(limit) || 200));
    const skip = Math.max(0, Number(offset) || 0);
    const keyword = String(q ?? '').trim().toLowerCase();
    const dir = direction === 'in' || direction === 'out' ? direction : '';

    // 先过滤，再从末尾切片（最新在前，符合「加载更多」的直觉）
    let matched = this.buffer;
    if (dir) matched = matched.filter((m) => m.direction === dir);
    if (keyword) {
      matched = matched.filter((m) => {
        const haystack = [
          m.content,
          m.senderName,
          m.targetId,
          m.mode,
          m.imageSource,
          m.voiceText,
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(keyword);
      });
    }

    const total = matched.length;
    const end = Math.max(0, total - skip);
    const start = Math.max(0, end - n);
    const messages = matched.slice(start, end);
    return { messages, total, hasMore: start > 0 };
  }

  list({ limit = 200 } = {}) {
    return this.query({ limit }).messages;
  }

  clear() {
    this.buffer = [];
    try {
      ensureDataDir();
      fs.writeFileSync(this.filePath, '', 'utf8');
    } catch (err) {
      console.error('[store] 清空消息日志失败:', err.message);
    }
  }
}

function writeJsonAtomicLines(filePath, lines) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
  fs.renameSync(tmp, filePath);
}

class Store {
  constructor() {
    this.configStore = new JsonFileStore(CONFIG_FILE, DEFAULT_CONFIG);
    this.configStore.data = normalizeConfig(this.configStore.data);
    this.sessionStore = new JsonFileStore(SESSION_FILE, { conversations: {} });
    this.messages = new MessageLog(MESSAGE_FILE);
    /** AI 用量：按「日期 + 模型」聚合，保留最近 60 天 */
    this.usageStore = new JsonFileStore(USAGE_FILE, { days: {} });
  }

  // ---------- AI 用量统计 ----------

  /**
   * 记录一次 AI 调用用量。
   * @param {{ model?: string, promptTokens?: number, completionTokens?: number,
   *           totalTokens?: number, estimated?: boolean, kind?: string,
   *           cost?: number, channel?: string }} usage
   */
  recordUsage(usage) {
    const day = new Date().toISOString().slice(0, 10);
    const days = this.usageStore.data.days ?? (this.usageStore.data.days = {});
    const bucket = days[day] ?? (days[day] = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, models: {} });

    const model = String(usage?.model ?? '') || 'unknown';
    const p = Math.max(0, Number(usage?.promptTokens) || 0);
    const c = Math.max(0, Number(usage?.completionTokens) || 0);
    const t = Math.max(0, Number(usage?.totalTokens) || (p + c));
    const cost = Math.max(0, Number(usage?.cost) || 0);

    bucket.calls += 1;
    bucket.promptTokens += p;
    bucket.completionTokens += c;
    bucket.totalTokens += t;
    bucket.cost += cost;

    const m = bucket.models[model] ?? (bucket.models[model] = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0 });
    m.calls += 1;
    m.promptTokens += p;
    m.completionTokens += c;
    m.totalTokens += t;
    m.cost += cost;

    // 只保留最近 60 天，避免无限增长
    const keys = Object.keys(days).sort();
    if (keys.length > 60) {
      for (const old of keys.slice(0, keys.length - 60)) delete days[old];
    }

    this.usageStore.save();
    return bucket;
  }

  /** 取用量汇总：today / 最近 N 天 / 全部 */
  usageSummary(days = 7) {
    const all = this.usageStore.data.days ?? {};
    const today = new Date().toISOString().slice(0, 10);
    const n = Math.max(1, Math.min(60, Number(days) || 7));
    const recentKeys = Object.keys(all).sort().slice(-n);

    const sum = (keys) => {
      const out = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0 };
      for (const k of keys) {
        const b = all[k];
        if (!b) continue;
        out.calls += Number(b.calls) || 0;
        out.promptTokens += Number(b.promptTokens) || 0;
        out.completionTokens += Number(b.completionTokens) || 0;
        out.totalTokens += Number(b.totalTokens) || 0;
        out.cost += Number(b.cost) || 0;
      }
      out.cost = Math.round(out.cost * 1e4) / 1e4;
      return out;
    };

    return {
      today: sum([today]),
      recent: sum(recentKeys),
      recentDays: n,
      allTime: sum(Object.keys(all)),
      // 按日期倒序，供前端画趋势
      daily: Object.keys(all).sort().reverse().slice(0, n).map((d) => ({ date: d, ...all[d] })),
    };
  }

  clearUsage() {
    this.usageStore.data.days = {};
    this.usageStore.save();
    return true;
  }

  // ---------- 配置 ----------

  getConfig() {
    return this.configStore.data;
  }

  updateConfig(patch) {
    // 改动前先给「当前」配置留一份快照，这样能回滚到改动前
    saveSnapshot(this.configStore.data, 'before-update');
    const merged = normalizeConfig(deepMerge(this.configStore.data, patch ?? {}));
    this.configStore.data = merged;
    this.configStore.save();
    return merged;
  }

  /** 恢复出厂配置，可同时带上若干覆盖项（GUI 的「恢复默认」用它） */
  resetConfig(patch) {
    saveSnapshot(this.configStore.data, 'before-reset');
    this.configStore.data = normalizeConfig(deepMerge(structuredClone(DEFAULT_CONFIG), patch ?? {}));
    this.configStore.save();
    return this.configStore.data;
  }

  /** 配置快照列表（新的在前） */
  listConfigSnapshots() {
    return listSnapshots().map((s) => ({
      file: s.file,
      at: s.at,
      reason: s.reason,
      bytes: s.bytes,
      // 只回少量摘要信息，避免把整份配置（含密钥）全量传给前端
      summary: {
        port: s.config.port,
        host: s.config.host,
        aiModel: s.config.ai?.model ?? '',
        aiEnabled: Boolean(s.config.ai?.enabled),
        ttsEngine: s.config.tts?.engine ?? '',
        asrModel: s.config.asr?.model ?? '',
        imageEngine: s.config.images?.engine ?? '',
      },
    }));
  }

  /** 手动创建一份快照 */
  createConfigSnapshot(reason = 'manual') {
    return saveSnapshot(this.configStore.data, reason);
  }

  /**
   * 回滚到某个快照。
   * 回滚前会先给当前配置留一份快照，避免「回滚后又想取消」没法退。
   */
  restoreConfigSnapshot(file) {
    const name = path.basename(String(file ?? ''));
    const data = readSnapshot(name);
    if (!data) return { ok: false, error: '快照不存在或已损坏' };

    saveSnapshot(this.configStore.data, 'before-restore');

    // 去掉快照自带的元信息后再合并，避免写进配置文件
    const clean = { ...data };
    delete clean.__snapshotAt;
    delete clean.__reason;

    this.configStore.data = normalizeConfig(clean);
    this.configStore.save();
    return { ok: true, config: this.configStore.data };
  }

  /** 应用退出前把待写内容落盘 */
  flush() {
    this.configStore.flush();
    this.sessionStore.flush();
  }

  // ---------- AI 会话历史 ----------

  getConversations() {
    const convs = this.sessionStore.data.conversations ?? {};
    return Object.entries(convs).map(([id, conv]) => ({
      id,
      scope: conv.scope ?? 'c2c',
      targetId: conv.targetId ?? '',
      label: conv.label ?? id,
      turns: Math.floor((conv.messages?.length ?? 0) / 2),
      updatedAt: conv.updatedAt ?? 0,
    }));
  }

  getHistory(convId) {
    return this.sessionStore.data.conversations?.[convId]?.messages ?? [];
  }

  /**
   * 取会话的上下文摘要（早期对话被压缩后的结果）。
   * @returns {{ text: string, upTo: number, at: number } | null}
   *   upTo 表示摘要已覆盖到第几条消息（该索引之前的原文可以不再发送）。
   */
  getSummary(convId) {
    const s = this.sessionStore.data.conversations?.[convId]?.summary;
    if (!s || !s.text) return null;
    return { text: String(s.text), upTo: Number(s.upTo) || 0, at: Number(s.at) || 0 };
  }

  /** 写入会话摘要 */
  setSummary(convId, text, upTo) {
    const list = this.sessionStore.data.conversations;
    const conv = list?.[convId];
    if (!conv) return false;
    conv.summary = { text: String(text ?? ''), upTo: Math.max(0, Number(upTo) || 0), at: Date.now() };
    this.sessionStore.save();
    return true;
  }

  /** 清掉摘要（清空历史时一起清） */
  clearSummary(convId) {
    const conv = this.sessionStore.data.conversations?.[convId];
    if (!conv || !conv.summary) return false;
    delete conv.summary;
    this.sessionStore.save();
    return true;
  }

  /**
   * 只保留最近 N 条消息（压缩后丢掉已被摘要覆盖的原文）。
   * @param {number} keepMessages 保留最后多少条
   */
  truncateHistory(convId, keepMessages) {
    const conv = this.sessionStore.data.conversations?.[convId];
    if (!conv) return false;
    const keep = Math.max(0, Number(keepMessages) || 0);
    const list = conv.messages ?? [];
    if (list.length <= keep) return false;
    conv.messages = keep > 0 ? list.slice(-keep) : [];
    this.sessionStore.save();
    return true;
  }

  /** 追加一轮对话，并按 turns 上限裁剪 */
  appendHistory(convId, { scope, targetId, label }, entries, maxTurns) {
    const convs = this.sessionStore.data.conversations;
    if (!convs) this.sessionStore.data.conversations = {};
    const list = this.sessionStore.data.conversations;
    const prev = list[convId] ?? { scope, targetId, label, messages: [], updatedAt: 0 };
    prev.scope = scope ?? prev.scope;
    prev.targetId = targetId ?? prev.targetId;
    prev.label = label ?? prev.label;
    prev.messages = [...(prev.messages ?? []), ...entries];
    const keep = Math.max(0, Number(maxTurns) || 0) * 2;
    if (keep > 0 && prev.messages.length > keep) {
      prev.messages = prev.messages.slice(-keep);
    } else if (keep === 0) {
      prev.messages = [];
    }
    prev.updatedAt = Date.now();
    list[convId] = prev;
    this.sessionStore.save();
    return prev;
  }

  clearHistory(convId) {
    const list = this.sessionStore.data.conversations;
    if (!list) return false;
    if (convId) {
      if (!list[convId]) return false;
      delete list[convId];
    } else {
      this.sessionStore.data.conversations = {};
    }
    this.sessionStore.save();
    return true;
  }

  // ---------- 会话级配置覆盖 ----------

  /**
   * 取某个会话的配置覆盖（未设置时返回空对象）。
   * 覆盖只允许「局部差异」，例如某个群单独换模型 / 换人格 / 关掉发图。
   */
  getConvOverrides(convId) {
    const conv = this.sessionStore.data.conversations?.[convId];
    return conv?.overrides && typeof conv.overrides === 'object' ? conv.overrides : {};
  }

  /**
   * 写入会话级覆盖。
   * patch 为 null 或 {} 表示清除。
   */
  setConvOverrides(convId, patch) {
    if (!convId) return false;
    const list = this.sessionStore.data.conversations;
    if (!list) this.sessionStore.data.conversations = {};
    const convs = this.sessionStore.data.conversations;

    if (!patch || (typeof patch === 'object' && Object.keys(patch).length === 0)) {
      const conv = convs[convId];
      if (!conv?.overrides) return false;
      delete conv.overrides;
      this.sessionStore.save();
      return true;
    }

    // 会话可能还不存在（还没聊过），建一个占位
    const prev = convs[convId] ?? {
      scope: convId.startsWith('group:') ? 'group' : 'c2c',
      targetId: convId.split(':')[1] ?? '',
      label: convId,
      messages: [],
      updatedAt: Date.now(),
    };
    prev.overrides = structuredClone(patch);
    prev.overridesUpdatedAt = Date.now();
    convs[convId] = prev;
    this.sessionStore.save();
    return true;
  }

  clearConvOverrides(convId) {
    return this.setConvOverrides(convId, null);
  }

  /**
   * 取「实际生效」的配置 = 全局配置 + 会话覆盖 + 人格 + 提供商解析。
   *
   * 为什么单独一个方法：getConfig() 保持返回全局配置不变（很多地方依赖它，
   * 且控制台设置页要展示的就是全局值）；只有真正处理某条消息时才需要叠加
   * 会话差异。这样既实现了个性化，又不会让配置来源变得难以推理。
   *
   * @param {string} [convId] 会话 ID（c2c:xxx / group:xxx）；不传则只做全局解析
   */
  getEffectiveConfig(convId) {
    const base = this.getConfig();
    const overrides = convId ? this.getConvOverrides(convId) : {};
    const hasOverrides = overrides && Object.keys(overrides).length > 0;

    // 有覆盖时重新跑一次归一化：既能把局部 patch 补全，也能 clamp 掉非法值
    let cfg = hasOverrides ? normalizeConfig(deepMerge(base, overrides)) : base;

    // 人格：会话级 > 全局默认。人格可带自己的提供商与温度。
    const personaId = String(overrides?.activePersonaId ?? cfg.activePersonaId ?? '').trim();
    const persona = personaId ? (cfg.personas ?? []).find((p) => p.id === personaId) : null;
    if (persona) {
      // 优先级：会话显式设置 > 人格自带 > 全局。
      // 注意 cfg 此刻已经是「叠了会话覆盖」的结果，所以要用 overrides 里是否
      // **显式**给了 providerId 来判断，否则人格会把会话的选择盖掉。
      const sessionProviderId = String(overrides?.ai?.providerId ?? '').trim();
      cfg = {
        ...cfg,
        ai: {
          ...cfg.ai,
          systemPrompt: persona.prompt || cfg.ai.systemPrompt,
          providerId: sessionProviderId || persona.providerId || cfg.ai.providerId,
          ...(Number(persona.temperature) >= 0 ? { temperature: persona.temperature } : {}),
        },
      };
    }

    // 提供商：把选中的那一项展开成 baseUrl / apiKey / model
    const providerId = String(cfg.ai.providerId ?? '').trim();
    const provider = providerId ? (cfg.ai.providers ?? []).find((p) => p.id === providerId) : null;
    if (provider) {
      cfg = {
        ...cfg,
        ai: {
          ...cfg.ai,
          baseUrl: provider.baseUrl || cfg.ai.baseUrl,
          apiKey: provider.apiKey || cfg.ai.apiKey,
          model: provider.model || cfg.ai.model,
        },
      };
    }

    return cfg;
  }

  // ---------- 消息日志 ----------

  logMessage(entry) {
    return this.messages.append(entry);
  }

  listMessages(opts) {
    return this.messages.list(opts);
  }

  /** 带搜索与分页的消息查询（返回 { messages, total, hasMore }） */
  queryMessages(opts) {
    return this.messages.query(opts);
  }

  clearMessages() {
    this.messages.clear();
  }
}

export const store = new Store();
export { MESSAGE_BUFFER_LIMIT };