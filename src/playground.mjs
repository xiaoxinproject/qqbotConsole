/**
 * 对话窗口（沙盒）。
 *
 * 目的：在控制台里模拟一个用户跟机器人对话，用来调试人设、音色、触发规则。
 *
 * 设计要点：
 *   - 走**完整的回复链路**（ReplyEngine 决策 → AI → 发图/发语音/分条），
 *     所以看到的就是真实效果，而不是另写一套简化逻辑。
 *   - 唯一被替换的是「发给 QQ」这一步：改成记录。因此不会真的发消息。
 *   - AI / 搜图 / 语音合成都用真实实现（需要联网），能验证端到端效果。
 *   - 会话历史与消息记录存在内存里，不污染真实的 data/。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';
import { store as realStore } from './store.mjs';
import { ReplyEngine } from './reply-engine.mjs';

/** 沙盒上限，避免长时间使用把内存撑大 */
const MAX_MESSAGES = 500;
const MAX_CONVERSATIONS = 60;

/**
 * 沙盒数据的落盘文件。
 *
 * 刻意与真实对话数据（messages.jsonl / sessions.json）**分开**：
 * 这样「对话窗口不会污染真实聊天记录」的语义依然成立，
 * 同时沙盒自己的调试记录能在重启后回看。
 */
const PLAYGROUND_FILE = path.join(DATA_DIR, 'playground.json');

/**
 * 沙盒 store：配置读写走真实 store（这样对话窗口用的就是当前设置），
 * 会话历史与消息日志写在独立的 playground.json 里（不混入真实数据）。
 */
export class PlaygroundStore {
  #messages = [];
  #conversations = new Map();
  #seq = 0;
  #filePath = PLAYGROUND_FILE;
  #saveTimer = null;
  #persist = true;

  constructor({ filePath = PLAYGROUND_FILE, persist = true } = {}) {
    this.#filePath = filePath;
    this.#persist = persist;
    if (persist) this.#load();
  }

  /** 从磁盘恢复（文件不存在或损坏都不影响启动） */
  #load() {
    try {
      const raw = fs.readFileSync(this.#filePath, 'utf8');
      const data = JSON.parse(raw);
      if (Array.isArray(data?.messages)) {
        this.#messages = data.messages.slice(-MAX_MESSAGES);
        this.#seq = Number(data.seq) || this.#messages.length;
      }
      if (Array.isArray(data?.conversations)) {
        for (const [id, conv] of data.conversations) {
          if (id && conv) this.#conversations.set(id, conv);
        }
      }
    } catch {
      /* 首次运行 / 文件损坏 → 从空开始 */
    }
  }

  /** 防抖落盘：连续操作只写一次，且 unref 不阻塞退出 */
  #scheduleSave() {
    if (!this.#persist) return;
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.saveNow();
    }, 300);
    if (typeof this.#saveTimer.unref === 'function') this.#saveTimer.unref();
  }

  /** 立刻写盘 */
  saveNow() {
    if (!this.#persist) return;
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
    }
    try {
      fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
      const payload = {
        savedAt: Date.now(),
        seq: this.#seq,
        messages: this.#messages,
        conversations: [...this.#conversations.entries()],
      };
      const tmp = `${this.#filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.#filePath);
    } catch (err) {
      console.error('[playground] 保存沙盒记录失败:', err.message);
    }
  }

  // ---- 配置：直接用真实配置
  getConfig() {
    return realStore.getConfig();
  }

  // ---- 会话级配置：沙盒会话没有独立覆盖，直接用全局生效配置
  // （ReplyEngine 的 handle() 会调用 getEffectiveConfig(convId)，
  //   缺了它沙盒整条链路会崩 —— 与之前缺 getSummary 是同一类问题）
  getEffectiveConfig(convId) {
    return realStore.getEffectiveConfig(convId);
  }

  getConvOverrides(convId) {
    return {};
  }

  setConvOverrides() {
    return false;
  }

  clearConvOverrides() {
    return false;
  }

  updateConfig(patch) {
    return realStore.updateConfig(patch);
  }

  resetConfig(patch) {
    return realStore.resetConfig(patch);
  }

  flush() {
    this.saveNow();
  }

  // ---- 消息日志：内存 + 独立文件
  logMessage(entry) {
    const record = { seq: ++this.#seq, ts: Date.now(), playground: true, ...entry };
    this.#messages.push(record);
    if (this.#messages.length > MAX_MESSAGES) {
      this.#messages.splice(0, this.#messages.length - MAX_MESSAGES);
    }
    this.#scheduleSave();
    return record;
  }

  listMessages({ limit = 200 } = {}) {
    const n = Math.max(1, Math.min(MAX_MESSAGES, Number(limit) || 200));
    return this.#messages.slice(-n);
  }

  clearMessages() {
    this.#messages = [];
    this.#scheduleSave();
  }

  // ---- 会话历史：内存（接口形状与 store.mjs 保持一致，便于前端复用）
  getConversations() {
    return [...this.#conversations.entries()].map(([id, conv]) => ({
      id,
      scope: conv.scope ?? 'c2c',
      targetId: conv.targetId ?? '',
      label: conv.label ?? id,
      turns: Math.floor((conv.messages?.length ?? 0) / 2),
      updatedAt: conv.updatedAt ?? 0,
    }));
  }

  getHistory(convId) {
    return this.#conversations.get(convId)?.messages ?? [];
  }

  appendHistory(convId, { scope, targetId, label }, entries, maxTurns) {
    const prev = this.#conversations.get(convId) ?? { scope, targetId, label, messages: [], updatedAt: 0 };
    prev.scope = scope ?? prev.scope;
    prev.targetId = targetId ?? prev.targetId;
    prev.label = label ?? prev.label;
    prev.messages = [...(prev.messages ?? []), ...entries];
    const keep = Math.max(0, Number(maxTurns) || 0) * 2;
    if (keep > 0 && prev.messages.length > keep) prev.messages = prev.messages.slice(-keep);
    else if (keep === 0) prev.messages = [];
    prev.updatedAt = Date.now();
    this.#conversations.set(convId, prev);

    // 会话数量上限
    if (this.#conversations.size > MAX_CONVERSATIONS) {
      const oldest = [...this.#conversations.entries()].sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0))[0];
      if (oldest) this.#conversations.delete(oldest[0]);
    }
    this.#scheduleSave();
    return prev;
  }

  clearHistory(convId) {
    if (convId) {
      const ok = this.#conversations.delete(convId);
      this.#scheduleSave();
      return ok;
    }
    this.#conversations.clear();
    this.#scheduleSave();
    return true;
  }

  // ---- 上下文摘要：与 store.mjs 保持同一套接口（ReplyEngine 的压缩逻辑会调用）
  getSummary(convId) {
    const s = this.#conversations.get(convId)?.summary;
    if (!s || !s.text) return null;
    return { text: String(s.text), upTo: Number(s.upTo) || 0, at: Number(s.at) || 0 };
  }

  setSummary(convId, text, upTo) {
    const conv = this.#conversations.get(convId);
    if (!conv) return false;
    conv.summary = { text: String(text ?? ''), upTo: Math.max(0, Number(upTo) || 0), at: Date.now() };
    this.#scheduleSave();
    return true;
  }

  clearSummary(convId) {
    const conv = this.#conversations.get(convId);
    if (!conv || !conv.summary) return false;
    delete conv.summary;
    this.#scheduleSave();
    return true;
  }

  truncateHistory(convId, keepMessages) {
    const conv = this.#conversations.get(convId);
    if (!conv) return false;
    const keep = Math.max(0, Number(keepMessages) || 0);
    const list = conv.messages ?? [];
    if (list.length <= keep) return false;
    conv.messages = keep > 0 ? list.slice(-keep) : [];
    this.#scheduleSave();
    return true;
  }

  /** 供前端展示统计 */
  stats() {
    return {
      messages: this.#messages.length,
      conversations: this.#conversations.size,
    };
  }
}

/**
 * 沙盒 botManager：接口与真实 BotManager 一致，但「发送」只记录。
 * 这样 ReplyEngine 无需改动即可跑在沙盒里。
 */
class PlaygroundBot {
  constructor({ onSend }) {
    this.onSend = onSend;
    this.sentCount = 0;
  }

  /** ReplyEngine 会调用；沙盒不绑定真实消息事件（由 construct 时 bindInbound:false 控制） */
  on() {
    return this;
  }

  requireBot() {
    return this;
  }

  isRunning() {
    // 沙盒始终「在线」，否则发送会被 409 拦截
    return true;
  }

  getStatus() {
    const status = realStore.getConfig();
    return {
      state: 'playground',
      configured: true,
      appId: status.bot?.appId || '（沙盒）',
      sandbox: false,
      markdownSupport: Boolean(status.bot?.markdownSupport),
      lastError: null,
      bind: { status: 'idle' },
    };
  }

  async sendReply(target, content) {
    this.sentCount += 1;
    this.onSend({ kind: 'text', target, content });
    return { id: `pg-${this.sentCount}`, timestamp: Date.now(), refIdx: '' };
  }

  async sendImageBuffer(target, buffer) {
    this.sentCount += 1;
    this.onSend({ kind: 'image', target, buffer });
    return { id: `pg-${this.sentCount}`, timestamp: Date.now() };
  }

  async sendVoiceBuffer(target, silkBuffer, opts = {}) {
    this.sentCount += 1;
    this.onSend({ kind: 'voice', target, buffer: silkBuffer, text: opts.text ?? '' });
    return { id: `pg-${this.sentCount}`, timestamp: Date.now() };
  }

  /** C2C 流式：沙盒里把它当「一次会多次改写的文本」，最终以 complete 定稿 */
  openStream(target) {
    const updates = [];
    const self = this;
    return {
      target,
      updates,
      completed: false,
      cancelled: false,
      async update(text) {
        if (!self.sentCount) self.sentCount = 0;
        updates.push(text);
      },
      async complete() {
        this.completed = true;
        // 流式的最终文本才算「发出去」
        const finalText = updates.length > 0 ? updates[updates.length - 1] : '';
        if (finalText) {
          self.sentCount += 1;
          self.onSend({ kind: 'text', target, content: finalText, streamed: true });
        }
        return { id: `pg-s${self.sentCount}`, timestamp: Date.now() };
      },
      cancel() {
        this.cancelled = true;
      },
    };
  }
}

/**
 * 对话窗口：模拟用户发消息，跑完整链路，收集「会发出去的东西」。
 */
export class Playground {
  constructor({ aiClient, ttsClient, asrClient, imageClient, imageGenClient, store: storeImpl }) {
    // 允许注入 store（测试用独立文件，避免用例间共用同一份落盘记录）
    this.store = storeImpl ?? new PlaygroundStore();
    this.bot = new PlaygroundBot({ onSend: (item) => this.#recordSend(item) });
    this.aiClient = aiClient;
    this.ttsClient = ttsClient;
    this.asrClient = asrClient;
    this.imageGenClient = imageGenClient;

    // 沙盒自己收集「发送」结果，用于回显给前端
    this.#sent = [];

    this.engine = new ReplyEngine({
      botManager: this.bot,
      aiClient,
      ttsClient,
      asrClient,
      imageClient,
      imageGenClient,
      store: this.store,
      events: {
        // 不接管真实 botManager 的消息事件
        bindInbound: false,
        log: (entry) => this.#logs.push({ ...entry, at: Date.now() }),
        // 消息与会话记录已由 store 落内存，这里不再重复推送
        message: () => {},
        conversation: () => {},
      },
    });

    this.#logs = [];
  }

  #sent = [];
  #logs = [];
  #lastSentIndex = 0;

  #recordSend(item) {
    this.#sent.push({
      seq: this.#sent.length + 1,
      at: Date.now(),
      kind: item.kind,
      scope: item.target?.scope ?? '',
      targetId: item.target?.targetId ?? '',
      content: item.content ?? '',
      text: item.text ?? '',
      streamed: Boolean(item.streamed),
      bytes: item.buffer ? item.buffer.length : 0,
      // 图片/语音在内存里，前端另走接口取
      hasBuffer: Boolean(item.buffer),
    });
    // 缓冲的二进制另存，供前端取回试听/预览
    if (item.buffer) this.#buffers.set(this.#sent.length, item.buffer);
  }

  #buffers = new Map();

  /** 取第 n 条「发送」缓存的二进制（图片/SILK） */
  getBuffer(seq) {
    return this.#buffers.get(Number(seq)) ?? null;
  }

  /**
   * 模拟用户发一条消息，跑完整链路。
   * @param {{ kind?: 'c2c'|'group', content?: string, senderName?: string,
   *           groupOpenid?: string, attachments?: Array<{content_type:string,url:string}> }} input
   * @returns {Promise<{ sent: object[], logs: object[], conversation: object, history: object[] }>}
   */
  async send(input = {}) {
    const kind = input.kind === 'group' ? 'group' : 'c2c';
    const content = String(input.content ?? '');
    const attachments = Array.isArray(input.attachments) ? input.attachments : [];

    if (!content.trim() && attachments.length === 0) {
      throw new Error('请输入内容或附上一张图片');
    }

    const senderId = kind === 'group' ? 'pg-member-1' : 'pg-user-1';
    const groupOpenid = 'pg-group-1';
    const targetId = kind === 'group' ? groupOpenid : senderId;
    const messageId = `pg-msg-${randomUUID()}`;

    const msg = {
      rawEventType: kind === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      kind,
      senderId,
      senderName: String(input.senderName ?? (kind === 'group' ? '测试群友' : '测试用户')),
      content,
      messageId,
      timestamp: new Date().toISOString(),
      attachments,
      ...(kind === 'group' ? {
        groupOpenid,
        mentions: [{ is_you: true }],
      } : {}),
      // 群聊里带上 @ 标记，模拟真实入站消息
      replyTarget: {
        scope: kind,
        targetId,
        msgId: `pg-trigger-${messageId}`,
      },
    };
    if (kind === 'group' && !msg.content.includes('<@')) {
      msg.content = `<@!bot> ${content}`;
    }

    const beforeSent = this.#sent.length;
    const beforeLogs = this.#logs.length;

    await this.engine.handle(msg);

    // 等异步收尾（如「发图后补一句话」）落地
    await this.#settle();

    const convId = kind === 'group' ? `group:${groupOpenid}` : `c2c:${senderId}`;

    return {
      sent: this.#sent.slice(beforeSent),
      logs: this.#logs.slice(beforeLogs),
      conversation: this.store.getConversations().find((c) => c.id === convId) ?? null,
      history: this.store.getHistory(convId),
    };
  }

  /** 等待在途任务结束（回复链路里有多段 async） */
  async #settle(quietMs = 150, maxMs = 30000) {
    const start = Date.now();
    let lastCount = this.bot.sentCount;
    let stableSince = Date.now();

    while (Date.now() - start < maxMs) {
      await new Promise((r) => setTimeout(r, 40));
      if (this.bot.sentCount !== lastCount) {
        lastCount = this.bot.sentCount;
        stableSince = Date.now();
        continue;
      }
      // 连续静默一段时间且没有新增日志，认为结束
      if (Date.now() - stableSince >= quietMs && this.#logs.length === this.#lastLogCount) {
        return;
      }
      this.#lastLogCount = this.#logs.length;
    }
  }

  #lastLogCount = 0;

  stats() {
    return {
      ...this.store.stats(),
      sent: this.#sent.length,
      buffered: this.#buffers.size,
    };
  }

  listMessages(opts) {
    return this.store.listMessages(opts);
  }

  listSent() {
    return this.#sent;
  }

  getConversations() {
    return this.store.getConversations();
  }

  getHistory(convId) {
    return this.store.getHistory(convId);
  }

  /** 清空沙盒（消息、会话、已发送、二进制缓存） */
  clear() {
    this.store.clearMessages();
    this.store.clearHistory();
    // 立刻落盘，避免清空后进程被强杀导致旧记录复活
    this.store.saveNow?.();
    this.#sent = [];
    this.#logs = [];
    this.#buffers.clear();
    this.bot.sentCount = 0;
  }
}