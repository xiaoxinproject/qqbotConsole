/**
 * 主动消息（Proactive Chat）。
 *
 * 原理参考
 * ────────
 * 移植自 AstrBot 的 astrbot_plugin_proactive_chat（Pancakes-Labs，⭐474）。
 * 原插件是 Python 写的九阶段流水线；这里保留**行为等价**的核心机制，
 * 但不照搬它的框架分层（它的 Feature/Stage 注册体系是为插件热插拔设计的，
 * 在本项目里属于过度设计）。
 *
 * 保留下来的关键机制：
 *
 *   GATE     —— 三道闸门：会话启用 / 免打扰时段 / 未回复上限
 *   SCHEDULE —— 私聊在 [min,max] 分钟之间**随机**取间隔，避免整点机器人感
 *   IDLE     —— 群聊不排固定时间，靠「群里安静 N 分钟」触发
 *   REVIEW   —— 生成期间用户发了新消息就**丢弃本次**（见下）
 *   RECORD   —— 发完递增未回复计数；用户一说话就归零
 *
 * REVIEW 这一步是原插件设计里最值得抄的一点：
 * 主动消息要调一次模型（几秒到几十秒），这段时间里用户可能已经回话了。
 * 如果不检查，就会出现「人家刚回你，机器人还在自说自话」的尴尬场面。
 * 所以发送前比对一次「生成开始时的快照」，有变化就整轮丢弃。
 *
 * 安全默认
 * ────────
 * `enabled` 默认 false，且必须显式配置会话目标才可能发出任何消息。
 * 未配置时 tick 只做空转，不会向任何人发消息。
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './atomic-fs.mjs';

/** 中文星期。用程序算，不让模型由日期推星期（模型经常推错）。 */
const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 集群默认配置（与 config.mjs 的 DEFAULTS.proactive 保持一致） */
export const PROACTIVE_DEFAULTS = {
  enabled: false,
  /** 检查周期（秒）。到点判断是否有会话该说话了 */
  tickSeconds: 30,
  friend: {
    enabled: false,
    /** 会话白名单，元素为 convId（如 c2c:xxx）或 targetId */
    targets: [],
    minMinutes: 30,
    maxMinutes: 900,
    maxUnanswered: 3,
    /** 免打扰时段，'1-7' 表示 1:00~7:00；'23-6' 支持跨天；空串表示不启用 */
    quietHours: '1-7',
    prompt: [
      '现在没有人跟你说话。你有想主动说点什么吗？',
      '可以顺着之前的聊天自然接一句，也可以分享此刻的心情或看到的小事。',
      '只输出你要说的话本身，不要解释、不要加前缀、不要分条列点。',
    ].join('\n'),
  },
  group: {
    enabled: false,
    targets: [],
    /** 群里安静多少分钟后主动开口 */
    idleMinutes: 60,
    maxUnanswered: 2,
    quietHours: '1-7',
    prompt: [
      '群里已经安静一段时间了。你可以主动说点什么把话题带起来。',
      '要自然、简短，像群友随手发言，不要像主持人开场白。',
      '只输出你要说的话本身。',
    ].join('\n'),
  },
  /** 单条主动消息最多发多少字（超出会被拆成多条，这里直接截断更自然） */
  maxChars: 120,
  /** 是否用语音发（沿用 tts 配置） */
  withVoice: false,
};

// ══════════════════════════════════════════════════════ 纯函数（便于测试）

/**
 * 是否为免打扰时段。
 *
 * @param {string} spec  形如 '1-7'、'23-6'；空/非法一律视为「不启用免打扰」
 * @param {number} hour  当前小时（0-23）
 * @returns {boolean}
 */
export function isQuietHours(spec, hour) {
  const text = String(spec ?? '').trim();
  if (!text) return false;

  const m = text.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return false;

  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
  if (start < 0 || start > 24 || end < 0 || end > 24) return false;
  if (start === end) return false;

  const h = Number(hour);
  if (!Number.isFinite(h)) return false;

  // 同日区间：1-7 → [1, 7)
  if (start < end) return h >= start && h < end;
  // 跨天区间：23-6 → [23,24) ∪ [0,6)
  return h >= start || h < end;
}

/**
 * 在 [min, max] 分钟之间取一个随机间隔（毫秒）。
 *
 * 原插件就是随机取，不是固定间隔 —— 固定间隔会让机器人显得像定时器。
 *
 * @param {number} minMinutes
 * @param {number} maxMinutes
 * @param {() => number} [rng] 注入随机源，测试用
 */
export function pickIntervalMs(minMinutes, maxMinutes, rng = Math.random) {
  const lo = Math.max(1, Math.round(Number(minMinutes) || 30));
  const hi = Math.max(lo, Math.round(Number(maxMinutes) || 900));
  const span = hi - lo + 1;
  const picked = lo + Math.floor(rng() * span);
  return Math.min(hi, Math.max(lo, picked)) * 60_000;
}

/**
 * 准入判定（GATE）。
 *
 * @param {object} p
 * @param {object|null} p.sessionCfg  私聊或群聊那一段配置
 * @param {number} p.hour             当前小时
 * @param {object} [p.state]          会话状态 { unanswered }
 * @param {boolean} [p.force]         控制台「立即触发」时为 true
 * @returns {{ allow: boolean, reason: string }}
 */
export function decideGate({ sessionCfg, hour, state, force = false } = {}) {
  if (!sessionCfg || !sessionCfg.enabled) return { allow: false, reason: 'disabled' };

  // 手动触发：跳过免打扰与上限，否则用户点「立即触发」却毫无反应会很困惑
  if (force) return { allow: true, reason: 'manual' };

  if (isQuietHours(sessionCfg.quietHours, hour)) {
    return { allow: false, reason: 'quiet_hours' };
  }

  const max = Number(sessionCfg.maxUnanswered ?? 0);
  const unanswered = Number(state?.unanswered ?? 0);
  if (max > 0 && unanswered >= max) {
    return { allow: false, reason: 'max_unanswered' };
  }

  return { allow: true, reason: 'allowed' };
}

/** 带中文星期的时间串，注入给模型，避免它自己推星期推错 */
export function formatNow(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${p2(d.getMonth() + 1)}月${p2(d.getDate())}日`
    + ` ${WEEKDAY_ZH[d.getDay()]} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/**
 * 该不该在「静默」场景下开口（群聊用）。
 *
 * @param {object} p
 * @param {number} p.now
 * @param {number} p.lastUserAt   最后一条用户消息时间
 * @param {number} p.lastBotAt    最后一条机器人消息时间
 * @param {number} p.idleMinutes  安静多久算「可以开口」
 */
export function shouldBreakSilence({ now, lastUserAt, lastBotAt, idleMinutes }) {
  const idleMs = Math.max(1, Number(idleMinutes) || 60) * 60_000;
  // 从「最后一条任意消息」算起：机器人自己刚说过话也要重新等
  const base = Math.max(Number(lastUserAt) || 0, Number(lastBotAt) || 0);
  if (!base) return false;   // 从没说过话的会话不主动开口（避免对陌生群乱发）
  return Number(now) - base >= idleMs;
}

/** 把模型输出压成一条自然的短消息 */
export function tidyReply(text, maxChars = 120) {
  let out = String(text ?? '').trim();
  if (!out) return '';

  // 去掉模型爱加的引号/前缀
  out = out.replace(/^["'「『]+/, '').replace(/["'」』]+$/, '').trim();
  out = out.replace(/^(回复|机器人|我)[:：]\s*/, '');
  // 合并换行：主动消息分很多段会显得吵
  out = out.replace(/\s*\n+\s*/g, ' ').trim();

  const limit = Math.max(1, Number(maxChars) || 120);
  if (out.length > limit) {
    // 尽量在句末截断
    const cut = out.slice(0, limit);
    const lastPunct = Math.max(
      cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'),
      cut.lastIndexOf('，'), cut.lastIndexOf('~'),
    );
    out = lastPunct > limit * 0.5 ? cut.slice(0, lastPunct + 1) : cut;
  }
  return out.trim();
}

// ══════════════════════════════════════════════════════ 主体

export class ProactiveChat {
  /**
   * @param {object} opts
   * @param {object} opts.store        需要 getConfig / getEffectiveConfig
   * @param {object} opts.botManager   需要 sendMessage
   * @param {object} opts.aiClient     需要 chat
   * @param {object} [opts.ttsClient]  需要 synthesize（withVoice 时用）
   * @param {string} opts.dataFile     会话状态落盘路径
   * @param {(level: string, text: string) => void} [opts.log]
   * @param {(type: string, payload: object) => void} [opts.emit]
   * @param {() => number} [opts.now]
   * @param {() => number} [opts.rng]
   */
  constructor({ store, botManager, aiClient, ttsClient = null, dataFile, log, emit, now, rng } = {}) {
    this.store = store;
    this.botManager = botManager;
    this.aiClient = aiClient;
    this.ttsClient = ttsClient;
    this.dataFile = dataFile;
    this.log = log ?? (() => {});
    this.emit = emit ?? (() => {});
    this.now = now ?? (() => Date.now());
    this.rng = rng ?? Math.random;

    /** convId → { unanswered, lastUserAt, lastBotAt, nextAt, sentCount } */
    this.sessions = {};
    this.timer = null;
    this.running = false;
    /** 正在跑的会话，防止 tick 重入 */
    this.busy = new Set();

    this.#load();
  }

  // ---------------------------------------------------------------- 持久化

  #load() {
    try {
      if (!this.dataFile || !fs.existsSync(this.dataFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.dataFile, 'utf8'));
      if (raw && typeof raw.sessions === 'object' && raw.sessions) {
        this.sessions = raw.sessions;
      }
    } catch (err) {
      // 状态文件坏了就重来，不能因为这个让机器人起不来
      this.log('warn', `主动消息状态文件读取失败，已重置：${err?.message ?? err}`);
      this.sessions = {};
    }
  }

  save() {
    if (!this.dataFile) return;
    try {
      writeJsonAtomic(this.dataFile, { sessions: this.sessions });
    } catch (err) {
      this.log('warn', `主动消息状态保存失败：${err?.message ?? err}`);
    }
  }

  #state(convId) {
    if (!this.sessions[convId]) {
      this.sessions[convId] = { unanswered: 0, lastUserAt: 0, lastBotAt: 0, nextAt: 0, sentCount: 0 };
    }
    return this.sessions[convId];
  }

  // ---------------------------------------------------------------- 配置

  getConfig() {
    const cfg = this.store?.getConfig?.() ?? {};
    return { ...PROACTIVE_DEFAULTS, ...(cfg.proactive ?? {}) };
  }

  /** 会话属于私聊还是群聊，并取出对应那段配置 */
  #route(convId) {
    const isGroup = String(convId).startsWith('group:');
    const cfg = this.getConfig();
    const section = isGroup ? cfg.group : cfg.friend;
    return { isGroup, section, cfg };
  }

  /** 该 convId 是否被显式列为目标（避免对陌生会话发消息） */
  #isTargeted(convId, section, targetId) {
    const list = Array.isArray(section?.targets) ? section.targets : [];
    if (list.length === 0) return false;
    return list.includes(convId) || (targetId && list.includes(targetId));
  }

  // ---------------------------------------------------------------- 活跃追踪

  /** 用户说话了：未回复计数归零，并记下活跃时间 */
  noteUserMessage(convId) {
    if (!convId) return;
    const st = this.#state(convId);
    st.unanswered = 0;
    st.lastUserAt = this.now();
    // 用户刚聊完，下一次主动消息从此刻重新计
    const { isGroup, section } = this.#route(convId);
    if (!isGroup) {
      st.nextAt = st.lastUserAt + pickIntervalMs(section.minMinutes, section.maxMinutes, this.rng);
    }
    this.save();
  }

  /** 机器人说话了（主动或被动都算）：用于群聊沉默计时 */
  noteBotMessage(convId) {
    if (!convId) return;
    const st = this.#state(convId);
    st.lastBotAt = this.now();
    this.save();
  }

  /** 控制台读状态用 */
  listStatus() {
    const cfg = this.getConfig();
    const out = [];
    const ids = new Set([
      ...Object.keys(this.sessions),
      ...(cfg.friend?.targets ?? []),
      ...(cfg.group?.targets ?? []),
    ]);
    for (const convId of ids) {
      const st = this.#state(convId);
      const { isGroup, section } = this.#route(convId);
      out.push({
        convId,
        scope: isGroup ? 'group' : 'c2c',
        enabled: Boolean(cfg.enabled && section?.enabled),
        unanswered: st.unanswered,
        maxUnanswered: Number(section?.maxUnanswered ?? 0),
        nextAt: isGroup ? 0 : st.nextAt,
        lastUserAt: st.lastUserAt,
        lastBotAt: st.lastBotAt,
        sentCount: st.sentCount ?? 0,
        targeted: this.#isTargeted(convId, section, ''),
      });
    }
    return out.sort((a, b) => (b.lastUserAt || 0) - (a.lastUserAt || 0));
  }

  // ---------------------------------------------------------------- 生命周期

  start() {
    if (this.timer) return;
    this.running = true;
    const cfg = this.getConfig();
    const interval = Math.max(5, Number(cfg.tickSeconds) || 30) * 1000;
    this.timer = setInterval(() => { void this.tick(); }, interval);
    this.timer.unref?.();
    this.log('info', `主动消息已启动（每 ${interval / 1000} 秒检查一次）`);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.save();
  }

  // ---------------------------------------------------------------- 调度

  /**
   * 扫一遍：找出该说话的会话。
   * 定时器每 tick 调一次；测试里可直接调，无需等定时器。
   */
  async tick() {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    const now = this.now();
    const hour = new Date(now).getHours();

    // 私聊：到点就发（白名单）
    if (cfg.friend?.enabled) {
      for (const convId of cfg.friend.targets ?? []) {
        if (this.busy.has(convId)) continue;
        const st = this.#state(convId);
        const { allow, reason } = decideGate({
          sessionCfg: cfg.friend, hour, state: st,
        });
        if (!allow) {
          if (reason === 'quiet_hours') continue;
          if (reason === 'max_unanswered') continue;
          continue;
        }
        // 首次运行：不立刻说话，先排一个间隔，避免一开机就冒一句
        if (!st.nextAt) {
          st.nextAt = now + pickIntervalMs(cfg.friend.minMinutes, cfg.friend.maxMinutes, this.rng);
          this.save();
          continue;
        }
        if (now < st.nextAt) continue;
        await this.runOnce(convId, 'schedule');
      }
    }

    // 群聊：靠沉默时长驱动
    if (cfg.group?.enabled) {
      for (const convId of cfg.group.targets ?? []) {
        if (this.busy.has(convId)) continue;
        const st = this.#state(convId);
        const { allow } = decideGate({ sessionCfg: cfg.group, hour, state: st });
        if (!allow) continue;
        const idle = shouldBreakSilence({
          now,
          lastUserAt: st.lastUserAt,
          lastBotAt: st.lastBotAt,
          idleMinutes: cfg.group.idleMinutes,
        });
        if (!idle) continue;
        await this.runOnce(convId, 'group_idle');
      }
    }
  }

  /**
   * 执行一次主动消息。
   *
   * @param {string} convId
   * @param {'schedule'|'group_idle'|'manual'} trigger
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean, reason: string, text?: string }>}
   */
  async runOnce(convId, trigger = 'schedule', { force = false } = {}) {
    if (this.busy.has(convId)) return { ok: false, reason: 'busy' };

    const cfg = this.getConfig();
    const { isGroup, section } = this.#route(convId);
    const st = this.#state(convId);
    const hour = new Date(this.now()).getHours();

    const gate = decideGate({ sessionCfg: section, hour, state: st, force });
    if (!gate.allow) {
      this.log('info', `主动消息跳过 ${convId}：${gate.reason}`);
      return { ok: false, reason: gate.reason };
    }
    if (!this.#isTargeted(convId, section, '')) {
      this.log('warn', `主动消息跳过 ${convId}：不在白名单里`);
      return { ok: false, reason: 'not_targeted' };
    }
    if (!this.aiClient?.configured) {
      this.log('warn', '主动消息需要 AI，但 AI 未配置');
      return { ok: false, reason: 'ai_not_configured' };
    }

    this.busy.add(convId);
    const snapshot = {
      lastUserAt: st.lastUserAt,
      unanswered: st.unanswered,
    };

    try {
      const targetId = String(convId).split(':').slice(1).join(':');
      const target = { scope: isGroup ? 'group' : 'c2c', targetId };

      // ── 取历史
      const history = this.#buildHistory(convId);

      // ── 拼提示词：动机模板 + 运行时事实
      const unanswered = Number(st.unanswered) || 0;
      const prompt = String(section.prompt ?? '')
        .replaceAll('{{current_time}}', formatNow(new Date(this.now())))
        .replaceAll('{{unanswered_count}}', String(unanswered));

      const dynamic = [
        '<dynamic_context>',
        `- 当前时间：${formatNow(new Date(this.now()))}`,
        `- 这已是第 ${unanswered + 1} 次主动搭话（对方还没回）`,
        `- 会话场景：${isGroup ? '群聊' : '私聊'}`,
        '</dynamic_context>',
      ].join('\n');

      const messages = [
        ...history,
        { role: 'user', content: `${prompt}\n\n${dynamic}` },
      ];

      // ── 调模型
      const res = await this.aiClient.chat({ messages, stream: false });
      const text = tidyReply(res?.content, cfg.maxChars);

      if (!text) {
        this.log('warn', `主动消息 ${convId} 生成结果为空，本轮放弃`);
        this.#reschedule(convId, isGroup, section);
        return { ok: false, reason: 'empty_response' };
      }

      // ── REVIEW：生成期间用户说话了？那就别再说了
      const fresh = this.#state(convId);
      if (fresh.lastUserAt > snapshot.lastUserAt || fresh.unanswered < snapshot.unanswered) {
        this.log('info', `主动消息 ${convId} 已丢弃：生成期间用户发来了新消息`);
        return { ok: false, reason: 'new_message_during_generation' };
      }

      // ── 发送
      let sent;
      try {
        sent = await this.botManager.sendMessage({ scope: target.scope, targetId, content: text });
      } catch (err) {
        this.log('error', `主动消息发送失败 ${convId}：${err?.message ?? err}`);
        // 发送失败不计数、不存档，排下一次即可
        this.#reschedule(convId, isGroup, section);
        return { ok: false, reason: 'send_failed' };
      }

      // ── 记录
      fresh.unanswered = unanswered + 1;
      fresh.lastBotAt = this.now();
      fresh.sentCount = (fresh.sentCount ?? 0) + 1;
      this.#reschedule(convId, isGroup, section);
      this.save();

      this.log('info', `已向 ${convId} 发出主动消息（第 ${fresh.unanswered} 次未被回复）：${text.slice(0, 40)}`);

      this.emit('proactive', {
        convId,
        scope: target.scope,
        targetId,
        content: text,
        trigger,
        unanswered: fresh.unanswered,
        messageId: sent?.id ?? '',
        at: this.now(),
      });

      // 可选：用语音再说一遍（沿用 tts 配置）
      if (cfg.withVoice && this.ttsClient) {
        try {
          await this.ttsClient.speak?.(target, text);
        } catch (err) {
          this.log('warn', `主动消息语音发送失败：${err?.message ?? err}`);
        }
      }

      return { ok: true, reason: 'sent', text };
    } catch (err) {
      this.log('error', `主动消息执行失败 ${convId}：${err?.message ?? err}`);
      this.#reschedule(convId, isGroup, section);
      return { ok: false, reason: 'error' };
    } finally {
      this.busy.delete(convId);
    }
  }

  /** 私聊排下一次；群聊清掉 nextAt，交给沉默计时 */
  #reschedule(convId, isGroup, section) {
    const st = this.#state(convId);
    if (isGroup) {
      st.nextAt = 0;
    } else {
      st.nextAt = this.now() + pickIntervalMs(section.minMinutes, section.maxMinutes, this.rng);
    }
    this.save();
  }

  /** 从 store 取历史，转成 OpenAI 消息格式（只取文本） */
  #buildHistory(convId) {
    let raw = [];
    try {
      raw = this.store?.getHistory?.(convId) ?? [];
    } catch {
      raw = [];
    }
    const out = [];
    // 只取最近若干轮，主动消息不需要很长的上下文
    const recent = raw.slice(-20);
    for (const m of recent) {
      const role = m?.role;
      const content = typeof m?.content === 'string' ? m.content.trim() : '';
      if (!content) continue;
      if (role === 'user' || role === 'assistant') out.push({ role, content });
    }
    return out;
  }
}