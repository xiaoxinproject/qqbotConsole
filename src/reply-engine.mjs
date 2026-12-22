/**
 * 回复引擎：把「QQ 入站消息」变成「该不该回、回什么」。
 *
 * 职责：
 *   - 决定是否响应（私聊 / 群 @ / 群全量）
 *   - 内置指令（/help、/echo、/status、/clear、/image）
 *   - AI 对话：私聊走流式（stream_messages），群聊走普通分段发送
 *   - 发图：模型通过 function calling 或文本协议要求发图时，搜图并发送
 *   - 兜底：剥离模型自创的「工具标签」（例如 <get_message_images>），避免漏给用户
 *   - 维护每个会话的历史，写消息日志、推 SSE 事件
 */
import { store } from './store.mjs';
import { describeAiError, estimateCost } from './ai.mjs';
import { fetchMeme, fetchImageAsDataUrl, ImageError } from './image.mjs';
import { describeTtsError, toSilk, sniffAudioFormat } from './tts.mjs';
import { describeAsrError } from './asr.mjs';
import { describeImageGenError } from './imagegen.mjs';
import { checkMessageAllowed } from './access.mjs';
import { formatKnowledge } from './knowledge.mjs';
import { stripMemeMarkers, stripMemeStreaming, buildMemePrompt } from './meme.mjs';

/** 会话 id：私聊按用户，群聊按群 */
function convIdOf(msg) {
  if (msg.kind === 'group') return `group:${msg.groupOpenid ?? msg.replyTarget?.targetId ?? 'unknown'}`;
  return `c2c:${msg.senderId}`;
}

function labelOf(msg) {
  if (msg.kind === 'group') return `群 ${short(msg.groupOpenid ?? msg.replyTarget?.targetId)}`;
  return `私聊 ${msg.senderName || short(msg.senderId)}`;
}

function short(id) {
  const s = String(id ?? '');
  return s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

/**
 * 单条语音消息的默认时长上限（秒）。
 *
 * QQ 的语音消息不是任意长度都能发：超过平台限制会被拒，
 * 报「上传音频时长超过限制」。整首歌（3~5 分钟）必然超限。
 *
 * 这里取 60 秒作为默认值 —— 是普遍可用的保守值。若你的账号确认支持更长，
 * 可改配置 audio.maxVoiceSeconds；超限时会自动截取前 N 秒并提示用户。
 */
export const MAX_VOICE_SECONDS = 60;

/** 发给模型的工具定义（模型据此决定搜什么图） */
export const SEND_IMAGE_TOOL = {
  type: 'function',
  function: {
    name: 'send_image',
    description:
      '当你需要用一张表情包/图片来表达情绪或回应时调用。传入一句简短的中文关键词，系统会去搜索并直接把图片发给用户，你不需要自己提供图片地址。',
    parameters: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description: '用于搜图的关键词，例如「哈哈哈」「无语」「谢啦」「猫猫疑惑」',
        },
      },
      required: ['keyword'],
    },
  },
};

/** 一次发多条消息的工具定义（群聊里更像真人：短句分条发） */
export const SEND_MESSAGE_TOOL = {
  type: 'function',
  function: {
    name: 'send_message',
    description:
      '当你想像真人一样把话分成几条短消息发出时调用（而不是把几句塞进一条）。传入 messages 数组，每个元素是一条独立消息，会按顺序分别发出。注意：不要用空格假装分条，也不要用它发送图片（发图请用 send_image）。',
    parameters: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          items: { type: 'string' },
          description: '按顺序要发出的多条消息，每条尽量简短（例如 ["？", "你再说一遍试试"]）',
        },
      },
      required: ['messages'],
    },
  },
};

/** 发语音的工具定义（让机器人用语音说话） */
export const SEND_VOICE_TOOL = {
  type: 'function',
  function: {
    name: 'send_voice',
    description:
      '当你想用语音说话时调用（例如用户要求你"说句话"、念一段内容，或你想用声音表达情绪）。传入要朗读的文本，系统会合成语音直接发给用户。注意：文本要口语化、简短（建议 100 字以内），不要带 Markdown、链接或表情符号，它们读不出来。',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要朗读的文本，口语化、简短，例如「在的，有什么事」',
        },
      },
      required: ['text'],
    },
  },
};

/** AI 画图的工具定义（让模型描述画面，系统生成并发送） */
export const SEND_DRAW_TOOL = {
  type: 'function',
  function: {
    name: 'draw_image',
    description:
      '当你需要现场画一张图时调用（例如用户要求「画一个…」「生成一张…」，或需要一张搜不到的图）。传入一句中文画面描述，系统会调用 AI 画图并直接把图片发给用户。注意：描述要具体（主体、动作、风格），不要只是情绪词。',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '画面描述，例如「一只橘猫戴着墨镜在沙滩上喝椰汁，卡通风格」',
        },
      },
      required: ['prompt'],
    },
  },
};

/** 按配置组装要下发给模型的工具列表 */
export function buildTools(cfg) {
  const tools = [];
  const engine = cfg.images?.engine ?? 'auto';
  if (cfg.images?.enabled) {
    // search / auto：给「搜图」工具
    if (engine !== 'generate') tools.push(SEND_IMAGE_TOOL);
    // generate / auto：给「画图」工具
    if (engine !== 'search') tools.push(SEND_DRAW_TOOL);
  }
  if (cfg.behavior?.multiMessage) tools.push(SEND_MESSAGE_TOOL);
  if (cfg.tts?.enabled) tools.push(SEND_VOICE_TOOL);
  return tools;
}

/**
 * 生成「本环境真实可用的工具」说明，追加到 system prompt 之后。
 *
 * 为什么需要：从其它实现（如 openclaw）搬来的提示词会教模型使用一批
 * 本程序并不存在的工具（get_message_images / send_sticker / web_search ...），
 * 模型照做后要么被忽略、要么把标签原样吐给用户。这里明确告知边界。
 */
export function buildToolHint(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const names = new Set(tools.map((t) => t.function?.name));

  const lines = ['## 本环境真实可用的工具（请只使用这些）'];
  if (names.has('send_image')) {
    lines.push('- send_image(keyword)：想发一张**现成的**表情包时调用，系统会按关键词搜索并直接把图片发给用户。关键词要短（如「哈哈」「无语」）。');
  }
  if (names.has('draw_image')) {
    lines.push('- draw_image(prompt)：想**现场画一张新图**时调用（用户要求「画一个…」「生成一张…」）。prompt 要具体描述画面（主体、动作、风格），不要只写情绪词。');
  }
  if (names.has('send_message')) {
    lines.push('- send_message(messages)：想把话分成多条短消息发出时调用（数组里每个元素是一条），比把几句塞进一条更像真人。');
  }
  if (names.has('send_voice')) {
    lines.push('- send_voice(text)：想用语音说话时调用（用户让你"说句话"、念一段内容，或你想用声音表达情绪）。文本要口语化、简短（建议 100 字内），不要带 Markdown、链接、表情符号，它们读不出来。');
  }

  lines.push('');
  lines.push('以下工具在本环境**并不存在**，请不要调用，也不要输出类似标签：');
  lines.push('get_message_images、get_sticker_image、list_stickers、send_sticker、collect_sticker、sticker_note、web_search、web_fetch、memory_append、memory_query、memory_remove、send_poke。');
  lines.push('想看用户发来的图片内容时：图片会直接附在消息里，你本身就能看懂，不需要调用任何工具。');

  return lines.join('\n');
}

/** 从 send_image 调用里取出要朗读的语音文本 */
export function voiceTextFromToolCall(toolCall) {
  let args = {};
  try {
    args = JSON.parse(toolCall?.arguments || '{}');
  } catch {
    return '';
  }
  const raw = args.text ?? args.content ?? args.message ?? args.speech ?? args.words ?? '';
  return String(raw).trim().slice(0, 500);
}

/** 这个工具是不是「发语音」请求 */
export function isVoiceToolCall(toolCall) {
  const name = String(toolCall?.name ?? '').toLowerCase().replace(/[-_\s]/g, '');
  if (!name) return false;
  if (VOICE_TOOL_NAMES.has(name)) return true;
  const hasSend = SEND_HINTS.some((hint) => name.includes(hint)) || name === 'speak' || name === 'say';
  const hasVoice = VOICE_TOOL_HINTS.some((hint) => name.includes(hint));
  return hasSend && hasVoice;
}

/** 这个工具是不是「分条发消息」 */
export function isMessageToolCall(toolCall) {
  const name = String(toolCall?.name ?? '').toLowerCase().replace(/[-_\s]/g, '');
  if (!name) return false;
  if (MESSAGE_TOOL_NAMES.has(name)) return true;
  // 名字里带 message 且带 send/reply 语义
  return name.includes('message') && SEND_HINTS.some((hint) => name.includes(hint));
}

/** 从 send_message 调用里取出要发的多条文本 */
export function messagesFromToolCall(toolCall) {
  let args = {};
  try {
    args = JSON.parse(toolCall?.arguments || '{}');
  } catch {
    return [];
  }
  const raw = args.messages ?? args.texts ?? args.items ?? args.content;
  if (Array.isArray(raw)) {
    return raw.map((m) => String(m ?? '').trim()).filter(Boolean).slice(0, 8);
  }
  // 有些模型会回退成单条文本
  return typeof raw === 'string' && raw.trim() ? [raw.trim()] : [];
}

/** 允许的图片请求工具名（查找前会先归一化：去掉 - _ 空格并转小写） */
const IMAGE_TOOL_NAMES = new Set([
  'sendimage',
  'sendemoji',
  'sendmeme',
  'sendsticker',
  'sendpicture',
  'sendphoto',
  'imagemessage',
]);

/** 一次可以发多条消息的工具名（归一化后比对） */
const MESSAGE_TOOL_NAMES = new Set(['sendmessage', 'sendmessages', 'replaymessages', 'replymessage']);

/** 发语音的工具名（归一化后比对） */
const VOICE_TOOL_NAMES = new Set([
  'sendvoice',
  'sendaudio',
  'speak',
  'say',
  'texttospeech',
  'tts',
  'voice',
]);

/** 名字里带这些词表示「语音」语义 */
const VOICE_TOOL_HINTS = ['voice', 'audio', 'speak', 'speech', 'tts', 'voicemessage'];

/** 名字里带这些词表示「图片」语义（与下方的发送语义配合判断，见 isImageToolCall） */
const IMAGE_TOOL_HINTS = ['image', 'meme', 'sticker', 'emoji', 'picture', 'photo'];

/** AI 画图的工具名（归一化后比对） */
const DRAW_TOOL_NAMES = new Set(['drawimage', 'generateimage', 'createimage', 'imagedraw', 'paintimage', 'texttoimage', 't2i']);

/** 名字里带这些词表示「生成 / 绘画」语义 */
const DRAW_TOOL_HINTS = ['draw', 'generate', 'create', 'paint', 'render', 'texttoimage', 't2i', 'gptimage'];

export class ReplyEngine {
  /** @type {Map<string, { at: number, action: string }>} */
  #dedup = new Map();
  /** 正在处理中的会话，避免同一会话并发回复导致串台 */
  #inflight = new Map();
  /** 本地限流：会话 ID → 触发时间戳列表（滑动窗口） */
  #rateConv = new Map();
  /** 本地限流：全局触发时间戳列表（滑动窗口） */
  #rateGlobal = [];
  /** 上下文压缩失败后的冷却：会话 ID → 可重试时间戳 */
  #compressCooldown = new Map();

  constructor({ botManager, aiClient, imageClient, imageGenClient, ttsClient, asrClient, store: storeImpl, events, pluginManager, mcpManager, knowledgeBase, proactiveChat, memeLibrary }) {
    this.botManager = botManager;
    this.aiClient = aiClient;
    /** 可注入，便于测试时替换真实搜图 */
    this.imageClient = imageClient ?? { fetchMeme, fetchImageAsDataUrl };
    /** 可注入，便于测试时替换真实语音合成 */
    this.ttsClient = ttsClient ?? null;
    /** 可注入，便于测试时替换真实语音识别 */
    this.asrClient = asrClient ?? null;
    /** 可注入，便于测试时替换真实 AI 画图 */
    this.imageGenClient = imageGenClient ?? null;
    /** 可注入：对话窗口用沙盒 store 隔离会话与日志，默认用全局单例 */
    this.store = storeImpl ?? store;
    /** 可注入：插件管理器；未注入时插件扩展点全部不生效 */
    this.pluginManager = pluginManager ?? null;
    /** 可注入：MCP 管理器；未注入时 MCP 工具不可用 */
    this.mcpManager = mcpManager ?? null;
    /** 可注入：知识库；未注入或未启用时不做检索注入 */
    this.knowledgeBase = knowledgeBase ?? null;
    /** 可注入：主动消息；未注入时不追踪会话活跃度 */
    this.proactiveChat = proactiveChat ?? null;
    /** 可注入：表情包库；未注入时不处理表情标记 */
    this.memeLibrary = memeLibrary ?? null;
    /** events: { message(record), log(entry), conversation(convId) } 之类的推送回调 */
    this.events = events ?? {};
    // 沙盒（对话窗口）不应挂到真实 botManager 的消息事件上
    if (events?.bindInbound !== false) {
      this.botManager.on('message', (msg) => {
        this.handle(msg).catch((err) => {
          this.#log('error', `处理消息出错：${err?.message ?? err}`);
        });
      });
    }
  }

  // ------------------------------------------------------------ 主流程

  async handle(msg) {
    const convId = convIdOf(msg);
    // 取「会话级生效配置」：允许不同群/私聊单独设模型、人格与各项开关。
    // 没有覆盖时它就是全局配置（getEffectiveConfig 内部会直接返回全局对象）。
    const cfg = this.store.getEffectiveConfig(convId);
    const scope = msg.kind === 'group' ? 'group' : msg.kind === 'c2c' ? 'c2c' : msg.kind;
    const record = {
      direction: 'in',
      scope,
      kind: msg.kind,
      senderId: msg.senderId,
      senderName: msg.senderName ?? '',
      targetId: msg.replyTarget?.targetId ?? msg.groupOpenid ?? msg.senderId,
      messageId: msg.messageId,
      content: msg.content ?? '',
      // 群聊的顶层 attachments 常为空，真附件在 msg_elements 里，故合并两处
      attachments: collectAttachments(msg),
      eventType: msg.rawEventType,
      convId,
    };
    this.store.logMessage(record);
    this.events.message?.(record);

    // 主动消息：用户说话了，未回复计数归零、重新计间隔
    try {
      this.proactiveChat?.noteUserMessage?.(convId);
    } catch (err) {
      this.#log('warn', `主动消息活跃度记录失败：${err?.message ?? err}`);
    }

    // 访问控制：黑白名单 + 违禁词。拦截时静默不回复（回话等于告诉对方规则），
    // 只记日志便于管理员排查。
    const acl = checkMessageAllowed(msg, record.content, cfg);
    if (!acl.allowed) {
      record.handled = 'blocked';
      record.blockReason = acl.reason;
      this.#log(
        'warn',
        acl.reason === 'banned-word'
          ? `消息命中违禁词「${acl.matched}」，已拦截（会话 ${convId}）`
          : `消息被访问控制拦截（${acl.reason}，会话 ${convId}）`,
      );
      return;
    }

    const decision = this.#decide(msg, cfg);
    record.handled = decision.action;
    if (decision.action === 'ignore') return;

    // 同一会话串行处理，避免历史交错
    const prev = this.#inflight.get(convId) ?? Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(() => this.#respond(msg, cfg, decision, record))
      .catch((err) => {
        this.#log('error', `回复失败：${err?.message ?? err}`);
      })
      .finally(() => {
        if (this.#inflight.get(convId) === task) this.#inflight.delete(convId);
      });
    this.#inflight.set(convId, task);
    return task;
  }

  /** 是否响应、以及走哪条路径 */
  #decide(msg, cfg) {
    if (msg.kind !== 'c2c' && msg.kind !== 'group') return { action: 'ignore', reason: 'unsupported-scope' };

    if (cfg.behavior.ignoreSelfEcho && msg.senderIsBot) return { action: 'ignore', reason: 'self-echo' };

    // 去重：重连后平台可能重推同一条消息
    if (cfg.behavior.dedupWindowMs > 0) {
      const key = msg.messageId;
      const now = Date.now();
      const seen = this.#dedup.get(key);
      if (seen && now - seen.at < cfg.behavior.dedupWindowMs) return { action: 'ignore', reason: 'duplicate' };
      this.#dedup.set(key, { at: now, action: 'seen' });
      this.#sweepDedup(now, cfg.behavior.dedupWindowMs);
    }

    if (msg.kind === 'c2c') {
      if (!cfg.behavior.replyInC2C) return { action: 'ignore', reason: 'c2c-disabled' };
      return { action: 'reply', via: 'c2c' };
    }

    const mentioned = isBotMentioned(msg);
    if (cfg.behavior.replyInGroupAlways) return { action: 'reply', via: 'group' };
    if (mentioned && cfg.behavior.replyInGroupOnMention) return { action: 'reply', via: 'group' };
    return { action: 'ignore', reason: mentioned ? 'group-mention-disabled' : 'group-not-mentioned' };
  }

  #sweepDedup(now, windowMs) {
    if (this.#dedup.size < 500) return;
    for (const [key, value] of this.#dedup) {
      if (now - value.at > windowMs) this.#dedup.delete(key);
    }
  }

  /**
   * 本地限流：判断这个会话此刻还能不能触发 AI 调用。
   *
   * 为什么需要：上游限流只能在「已经花掉额度、请求被拒」时才知道；
   * 群里被刷屏时，中途每一句都会真实调用一次模型。本地限流提前挡住。
   *
   * 采用滑动窗口（不是固定窗口），避免窗口边界处翻倍放行。
   * @returns {{ ok: boolean, reason?: string, retryAfterSec?: number }}
   */
  #checkRate(cfg, convId) {
    const perConv = Number(cfg.behavior?.ratePerConv);
    const global = Number(cfg.behavior?.rateGlobal);
    const windowSec = Number(cfg.behavior?.rateWindowSec) > 0 ? Number(cfg.behavior.rateWindowSec) : 60;
    // 两个上限都为 0 = 完全不限流
    if (!(perConv > 0) && !(global > 0)) return { ok: true };

    const now = Date.now();
    const since = now - windowSec * 1000;

    // 全局窗口：清掉过期的，再看是否超限
    if (global > 0) {
      this.#rateGlobal = this.#rateGlobal.filter((t) => t > since);
      if (this.#rateGlobal.length >= global) {
        const oldest = this.#rateGlobal[0];
        return {
          ok: false,
          reason: 'global',
          retryAfterSec: Math.max(1, Math.ceil((oldest + windowSec * 1000 - now) / 1000)),
        };
      }
    }

    // 会话窗口
    if (perConv > 0) {
      const hits = (this.#rateConv.get(convId) ?? []).filter((t) => t > since);
      if (hits.length >= perConv) {
        this.#rateConv.set(convId, hits);
        const oldest = hits[0];
        return {
          ok: false,
          reason: 'conv',
          retryAfterSec: Math.max(1, Math.ceil((oldest + windowSec * 1000 - now) / 1000)),
        };
      }
      hits.push(now);
      this.#rateConv.set(convId, hits);
    } else {
      // 只限全局时也要记一笔会话时间，便于日志排查
      const hits = (this.#rateConv.get(convId) ?? []).filter((t) => t > since);
      hits.push(now);
      this.#rateConv.set(convId, hits);
    }

    if (global > 0) this.#rateGlobal.push(now);

    // 会话表可能随会话数增长，定期清理
    if (this.#rateConv.size > 2000) {
      for (const [key, list] of this.#rateConv) {
        const alive = list.filter((t) => t > since);
        if (alive.length === 0) this.#rateConv.delete(key);
        else this.#rateConv.set(key, alive);
      }
    }

    return { ok: true };
  }

  // ------------------------------------------------------------ 响应

  async #respond(msg, cfg, decision, record) {
    const target = msg.replyTarget;
    if (!target) {
      this.#log('warn', '消息缺少 replyTarget，无法回复（频道/私信场景暂不支持）');
      return;
    }

    const convId = record.convId;
    const label = labelOf(msg);
    // 用户发来的附件分类（合并顶层与 msg_elements，群聊的附件常在后者）
    const attachments = collectAttachments(msg);
    const hasImages = attachments.some(
      (a) => a?.url && String(a.content_type ?? '').startsWith('image/'),
    );
    const voiceAtts = attachments.filter((a) => isVoiceAttachment(a));

    // 语音消息：先转成文字，后续当普通文本消息处理
    let text = stripMentions(msg.content ?? '').trim();
    let voiceText = '';
    if (voiceAtts.length > 0) {
      voiceText = await this.#transcribeVoice(voiceAtts, { target, record });
      if (voiceText && !text) {
        text = voiceText;
        // 记进入站消息，让日志与前端能看到识别结果
        record.content = `[语音] ${voiceText}`;
        record.voiceText = voiceText;
      }
    }

    // 1) 内置指令（语音说出来的也算）
    if (cfg.behavior.commandsEnabled && text.startsWith('/')) {
      const handled = await this.#handleCommand(text, { msg, target, convId, label, record });
      if (handled) return;
    }

    // 2) 完全没有可用内容（没文字、没图片、语音也没识别出）时给个提示
    if (!text && !hasImages) {
      if (voiceAtts.length > 0) {
        // 语音识别已给出具体提示，这里不再重复
        return;
      }
      await this.#reply(target, '我只收到了一段没有文字的消息，说说你想聊什么？', record);
      return;
    }

    // 3) AI 对话
    if (!this.aiClient.configured) {
      await this.#reply(target, '机器人还没配置 AI，请在控制台的「AI 设置」里填写 API Key。', record);
      return;
    }

    await this.#replyWithAi({ msg, target, convId, label, text, record, cfg });
  }

  /**
   * 把语音附件转成文字。
   * 识别失败会直接给用户一句可读提示，返回空串。
   */
  async #transcribeVoice(voiceAtts, { target, record }) {
    if (!this.asrClient) {
      this.#log('warn', '收到语音但未装配语音识别（AsrClient 未注入）');
      await this.#reply(target, '我收到了语音，但语音识别还没启用（可在控制台「设置 → 语音识别」里打开）。', record);
      return '';
    }

    const cfg = this.store.getConfig().asr ?? {};
    if (!cfg.enabled) {
      this.#log('warn', '收到语音但语音识别已关闭');
      await this.#reply(target, '我收到了语音，但语音识别当前已关闭（可在控制台「设置 → 语音识别」里打开）。', record);
      return '';
    }

    // 多条语音：逐条识别后拼接
    const parts = [];
    for (const att of voiceAtts.slice(0, 3)) {
      const started = Date.now();
      try {
        const result = await this.asrClient.transcribe(att, { model: cfg.model });
        if (result?.text) {
          parts.push(result.text);
          this.#log('info', `语音识别成功（来源 ${result.source}，${Date.now() - started}ms）：「${result.text.slice(0, 40)}」`);
        }
      } catch (err) {
        const friendly = describeAsrError(err);
        this.#log('warn', `语音识别失败（${err?.kind ?? ''}）：${err?.message ?? err}`);
        await this.#reply(target, friendly, record);
        return '';
      }
    }

    return parts.join(' ').trim();
  }

  async #handleCommand(text, ctx) {
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd.toLowerCase();
    const arg = rest.join(' ').trim();
    const { target, convId, label, record, msg } = ctx;

    switch (cmd) {
      case '/help':
      case '/?':
        await this.#reply(
          target,
          [
            '可用指令：',
            '/help — 显示这条帮助',
            '/echo <文本> — 原样返回，用于验证链路',
            '/image <关键词> — 直接按关键词发一张表情包',
            '/voice <文本> — 让机器人用语音说这段话',
            '/status — 查看机器人运行状态',
            '/clear — 清空当前会话的上下文记忆',
          ].join('\n'),
          record,
        );
        return true;

      case '/echo':
        await this.#reply(target, arg || '（没有内容）', record);
        return true;

      case '/image':
      case '/img':
      case '/图': {
        if (!this.store.getConfig().images.enabled) {
          await this.#reply(target, '图片功能当前已关闭（可在控制台「设置 → 图片」里开启）。', record);
          return true;
        }
        if (!arg) {
          await this.#reply(target, '用法：/image 关键词，例如 /image 哈哈哈', record);
          return true;
        }
        await this.#deliverImage({ target, keyword: arg, record, reason: 'command' });
        return true;
      }

      case '/voice':
      case '/v':
      case '/语音': {
        const ttsCfg = this.store.getConfig().tts;
        if (!ttsCfg.enabled) {
          await this.#reply(target, '语音功能当前已关闭（可在控制台「设置 → 语音」里开启）。', record);
          return true;
        }
        if (!arg) {
          await this.#reply(target, '用法：/voice 要朗读的文本，例如 /voice 你好呀', record);
          return true;
        }
        await this.#deliverVoice({ target, text: arg, record, reason: 'command' });
        return true;
      }

      case '/status': {
        const status = this.botManager.getStatus();
        const ai = this.aiClient.describeMissing();
        const images = this.store.getConfig().images;
        const ttsCfg = this.store.getConfig().tts;
        const voiceDesc = ttsCfg.enabled
          ? `已开启（${ttsCfg.engine === 'aliyun' ? `阿里云·${ttsCfg.aliyunVoice}` : `系统·${ttsCfg.systemVoice || '默认音色'}`}）`
          : '已关闭';
        await this.#reply(
          target,
          [
            `连接状态：${status.state}`,
            `AppID：${status.appId || '未绑定'}`,
            `AI：${ai.length === 0 ? `已就绪（${this.store.getConfig().ai.model}）` : `未就绪（${ai.join('、')}）`}`,
            `图片：${images.enabled ? `已开启（来源 ${images.source}${images.protocolFallback ? '，兼容文本协议' : ''}）` : '已关闭'}`,
            `语音：${voiceDesc}`,
            `当前会话：${label}`,
            `历史轮数：${Math.floor(this.store.getHistory(convId).length / 2)}`,
          ].join('\n'),
          record,
        );
        return true;
      }

      case '/clear':
        this.store.clearHistory(convId);
        this.events.conversation?.(convId);
        await this.#reply(target, '已清空本会话的上下文记忆。', record);
        return true;

      default: {
        // 插件指令：在「未知指令」之前查，让插件能扩展 /xxx
        if (this.pluginManager?.hasCommand?.(cmd)) {
          try {
            const handled = await this.pluginManager.runCommand(cmd, {
              arg, text, target, convId, label, record, msg,
              reply: (t) => this.#reply(target, t, record),
              sendImage: (keyword) => this.#deliverImage({ target, keyword, record, reason: 'plugin' }),
              sendVoice: (t) => this.#deliverVoice({ target, text: t, record, reason: 'plugin' }),
              // 发送现成音频（不是 TTS 合成）：插件从外部拿到的 mp3/wav 直接发
              sendAudio: (buffer, opts = {}) => this.#deliverAudio({
                target,
                buffer,
                record,
                text: opts.text ?? '',
                name: opts.name ?? '',
              }),
              getConfig: () => this.store.getEffectiveConfig(convId),
            });
            if (handled) return true;
          } catch (err) {
            this.#log('error', `插件指令 ${cmd} 执行失败：${err?.message ?? err}`);
            await this.#reply(target, `指令执行出错：${err?.message ?? err}`, record);
            return true;
          }
        }
        if (msg.kind === 'group') return false; // 群里不认识的 /xxx 交给 AI
        await this.#reply(target, `未知指令：${rawCmd}，发送 /help 查看可用指令。`, record);
        return true;
      }
    }
  }

  // ------------------------------------------------------------ AI 回复

  /**
   * 上下文压缩：历史超过阈值时，把早期对话压成一段摘要。
   *
   * 为什么必须先于 appendHistory 的截断：一旦按 historyTurns 把旧消息裁掉，
   * 原文就永久丢失了，再也压不出摘要。所以压缩只在「还读得到原文」时做。
   *
   * 失败处理：压缩本身要调一次模型，若失败（限流/超时）不应该每轮都重试，
   * 否则会放大故障与费用。失败后按会话冷却一段时间再试。
   *
   * @returns {Promise<string>} 可注入的摘要文本（无摘要返回空串）
   */
  async #maybeCompress(convId, cfg) {
    const ai = cfg.ai ?? {};
    if (!ai.compress) return this.store.getSummary(convId)?.text ?? '';

    const threshold = Number(ai.compressThreshold) > 0 ? Number(ai.compressThreshold) : 12;
    const keepRecent = Number(ai.compressKeepRecent) > 0 ? Number(ai.compressKeepRecent) : 6;
    const maxChars = Number(ai.compressMaxChars) > 0 ? Number(ai.compressMaxChars) : 600;

    const history = this.store.getHistory(convId);
    const turns = Math.floor(history.length / 2);
    if (turns < threshold) return this.store.getSummary(convId)?.text ?? '';

    // 失败冷却：同一会话 5 分钟内不重复尝试
    const coolUntil = this.#compressCooldown.get(convId) ?? 0;
    if (Date.now() < coolUntil) return this.store.getSummary(convId)?.text ?? '';

    const keepMessages = keepRecent * 2;
    const cutIndex = Math.max(0, history.length - keepMessages);
    if (cutIndex <= 0) return this.store.getSummary(convId)?.text ?? '';

    const older = history.slice(0, cutIndex);
    const prevSummary = this.store.getSummary(convId)?.text ?? '';

    // 拼待压缩文本：每条截断，避免把超长消息原样塞进摘要请求
    const transcript = older
      .map((e) => `${e.role === 'user' ? '用户' : '机器人'}：${String(e.content ?? '').slice(0, 300)}`)
      .join('\n');

    const prompt = [
      prevSummary ? `已有的对话摘要：\n${prevSummary}\n` : '',
      `以下是需要并入摘要的新对话：\n${transcript}\n`,
      `请把上面的内容浓缩成不超过 ${maxChars} 字的摘要，保留：用户的称呼/身份、重要事实与偏好、`,
      '已经承诺过的事、进行中的话题。只输出摘要正文，不要加标题或解释。',
    ].filter(Boolean).join('\n');

    try {
      const res = await this.aiClient.chat({
        messages: [{ role: 'user', content: prompt }],
        // 摘要属于内部任务：不注入人设与工具清单，
        // 否则模型会用角色口吻写摘要、甚至把工具清单也写进去
        skipSystem: true,
        // 必须传会话级配置：否则摘要走全局原始配置，而回复走提供商展开后的配置，
        // 两者地址可能不同 —— 配了「提供商」的用户会在这里静默打到错误地址。
        cfg: cfg.ai,
      });
      const text = String(res?.content ?? '').trim().slice(0, maxChars);
      if (!text) throw new Error('摘要为空');
      // 摘要调用也消耗 token，一并记账（kind 便于区分用途）
      this.#recordUsage(res, 'compress');

      this.store.setSummary(convId, text, cutIndex);
      // 原文已经压进摘要，这里把它裁掉，避免既发摘要又发原文
      this.store.truncateHistory(convId, keepMessages);
      this.#compressCooldown.delete(convId);
      this.#log('info', `已压缩上下文（${turns} 轮 → 摘要 ${text.length} 字，保留最近 ${keepRecent} 轮）`);
      return text;
    } catch (err) {
      // 压缩失败不该影响正常回复：退回「不做压缩」，并按会话冷却
      this.#compressCooldown.set(convId, Date.now() + 5 * 60 * 1000);
      this.#log('warn', `上下文压缩失败，本次跳过（5 分钟内不再重试）：${err?.message ?? err}`);
      return prevSummary;
    }
  }

  async #replyWithAi({ target, convId, label, text, record, cfg, msg }) {
    // 本地限流：在被刷屏时提前挡住，避免把额度烧光
    const rate = this.#checkRate(cfg, convId);
    if (!rate.ok) {
      const windowSec = Number(cfg.behavior?.rateWindowSec) || 60;
      const scope = rate.reason === 'global' ? '机器人整体' : '本会话';
      this.#log('warn', `触发本地限流（${scope}，${windowSec}s 内消息过多），已跳过本次 AI 调用`);
      const wait = rate.retryAfterSec > 0 ? `约 ${rate.retryAfterSec} 秒后` : '稍后';
      try {
        await this.#reply(target, `说得太快啦，${scope}每分钟最多回 ${rate.reason === 'global' ? cfg.behavior.rateGlobal : cfg.behavior.ratePerConv} 次，${wait}再聊～`, record);
      } catch { /* 忽略 */ }
      return;
    }

    // 上下文压缩：历史太长时先把早期对话压成摘要。
    // 必须在读 history 与 appendHistory 截断之前做 —— 否则原文被丢掉后
    // 就再也压不出摘要了（那是不可逆的信息损失）。
    const summary = await this.#maybeCompress(convId, cfg);

    // 发送给模型的历史仍然按 historyTurns 裁剪：store 里多留的那些只是为了
    // 「将来还能压缩」，不该真的全发给模型（否则 token 会明显变多）。
    const allHistory = this.store.getHistory(convId);
    const sendTurns = Math.max(0, Number(cfg.ai?.historyTurns) || 0);
    const sliced = sendTurns > 0 ? allHistory.slice(-(sendTurns * 2)) : [];
    const history = sliced.map((entry) => ({ role: entry.role, content: entry.content }));
    // 用户发的图片走多模态（「看图」）；无图时就是普通字符串
    const userContent = await this.#buildUserContent(text, msg, cfg);

    // 知识库：按用户这句话检索本地文档，把相关片段作为参考资料注入。
    // 只在启用且有文档时做；检索是纯本地的，不产生额外 API 费用。
    let knowledgeText = '';
    const kbCfg = cfg.knowledge ?? {};
    if (kbCfg.enabled && this.knowledgeBase) {
      try {
        const { hits } = this.knowledgeBase.search(text, {
          topK: kbCfg.topK ?? 4,
          minScore: kbCfg.minScore ?? 0.15,
          maxChars: kbCfg.maxInjectChars ?? 1500,
        });
        knowledgeText = formatKnowledge(hits, { maxChars: kbCfg.maxInjectChars ?? 1500 });
        if (hits.length > 0) {
          this.#log('info', `知识库命中 ${hits.length} 条片段（${hits.map((h) => h.title).join('、')}）`);
        }
      } catch (err) {
        // 检索失败不该影响正常回复
        this.#log('warn', `知识库检索失败：${err?.message ?? err}`);
      }
    }

    const withSummary = summary
      ? [{ role: 'system', content: `以下是本次对话更早内容的摘要，供你参考：\n${summary}` }, ...history]
      : history;
    const withKnowledge = knowledgeText
      ? [{ role: 'system', content: knowledgeText }, ...withSummary]
      : withSummary;
    const messages = [...withKnowledge, { role: 'user', content: userContent }];

    const started = Date.now();
    const imagesEnabled = cfg.images.enabled;
    const ttsEnabled = Boolean(cfg.tts?.enabled) && Boolean(this.ttsClient);
    // 内置工具 + 插件工具 + MCP 工具。后两者都是外部扩展点。
    const pluginTools = this.pluginManager?.toolDefinitions?.() ?? [];
    const mcpTools = this.mcpManager?.definitions?.() ?? [];
    const toolList = [...buildTools(cfg), ...pluginTools, ...mcpTools];
    // 没有可用工具时不传该字段（部分服务对空 tools 会报错）
    const tools = toolList.length > 0 ? toolList : undefined;
    // 追加真实工具说明，纠正「按旧提示词调用不存在的工具」
    const toolHint = buildToolHint(toolList);
    // 表情包分类说明：只在启用且确实装了包时注入，
    // 否则会往系统提示词里塞一段「没有可用分类」的空话，白占 token。
    const memePrompt = this.#buildMemePromptCached(cfg);
    const extraSystem = [toolHint, memePrompt].filter(Boolean).join('\n\n') || undefined;
    /** 本次可用的表情分类（用于剥离标记）；空表示不做表情处理 */
    const memeCategories = memePrompt ? this.#memeCategories(cfg) : [];
    const canStream = target.scope === 'c2c';

    try {
      // 第一轮：让模型决定是说话还是要求发图
      let spoken = '';
      let toolCalls = [];
      const stream = canStream ? this.#openStream(target) : null;

      try {
        const res = await this.aiClient.chat({
          messages,
          tools,
          extraSystem,
          // 传会话级 ai 配置：不同群可以配不同模型/提供商。
          // 注意 AiClient 收的是 ai 段（与 index.mjs 的 getConfig 一致），不是整份配置。
          cfg: cfg.ai,
          stream: Boolean(stream),
          onDelta: stream
            ? (_delta, all) => this.#pushStream(stream, all, {
              categories: memeCategories,
              alternative: cfg.meme?.alternative === true,
              removeInvalid: cfg.meme?.removeInvalid !== false,
            })
            : undefined,
        });
        spoken = res.content;
        toolCalls = res.toolCalls ?? [];
        // 记录本次调用的 token 用量
        this.#recordUsage(res, 'reply');
      } catch (err) {
        stream?.cancel();
        throw err;
      }

      // 文本协议回退：模型没走「可识别的」工具调用，但用了约定的 [image:关键词] / [voice:文本]
      let protocolKeywords = [];
      let protocolVoices = [];
      if (toolCalls.length === 0) {
        if (imagesEnabled && cfg.images.protocolFallback) protocolKeywords = extractImageRequests(spoken);
        if (ttsEnabled && cfg.tts.protocolFallback) protocolVoices = extractVoiceRequests(spoken);
      }

      // 分类工具调用：
      // - send_voice → 发语音
      // - send_message → 分条发消息
      // - draw_image / 生成语义 → AI 画图
      // - send_image / 同义名 → 搜现成图
      // - 插件注册的工具 → 交给 PluginManager 执行
      // - 其余（如 get_message_images 这类获取类）→ 未实现，忽略并留痕
      const voiceCalls = toolCalls.filter((tc) => isVoiceToolCall(tc));
      const drawCalls = toolCalls.filter(
        (tc) => isDrawToolCall(tc) && !isVoiceToolCall(tc),
      );
      const imageCalls = toolCalls.filter(
        (tc) => isImageToolCall(tc) && !isVoiceToolCall(tc) && !isDrawToolCall(tc),
      );
      const messageCalls = toolCalls.filter(
        (tc) => isMessageToolCall(tc) && !isImageToolCall(tc) && !isDrawToolCall(tc) && !isVoiceToolCall(tc),
      );
      const unclassified = toolCalls.filter(
        (tc) => !isMessageToolCall(tc) && !isImageToolCall(tc) && !isDrawToolCall(tc) && !isVoiceToolCall(tc),
      );
      // 外部工具（插件 / MCP）vs 真正未实现的工具
      const isExternalTool = (name) => Boolean(this.pluginManager?.hasTool?.(name) || this.mcpManager?.has?.(name));
      const pluginCalls = unclassified.filter((tc) => isExternalTool(tc.name));
      const otherCalls = unclassified.filter((tc) => !isExternalTool(tc.name));
      if (otherCalls.length > 0) {
        this.#log('warn', `模型调用了本程序未实现的工具，已忽略：${otherCalls.map((tc) => tc.name).join('、')}`);
      }

      const wantsVoice = voiceCalls.length > 0 || protocolVoices.length > 0;
      const wantsImage = imageCalls.length > 0 || protocolKeywords.length > 0;
      const wantsDraw = drawCalls.length > 0;
      const wantsMessages = messageCalls.length > 0;
      const usesTools = wantsVoice || wantsImage || wantsDraw || wantsMessages || pluginCalls.length > 0;

      // 四个分支：直接文本 / 分条发消息 / 发图 / 文本+发图
      if (!usesTools) {
        const stripped = stripFakeTags(spoken);
        this.#noteTagStripping(spoken, stripped);

        // 剥表情标记。注意这里要在「记录」与「补发图片」之前算好：
        // 流式路径下文字已经推给用户了，只能补发图；非流式路径交给 #deliverText 处理。
        const memeResult = this.#applyMemeMarkers(stripped, cfg);
        const { text: clean, selections } = memeResult;

        // 模型只输出了无法识别的标签、也没有表情 → 不发送空消息
        if (!clean && selections.length === 0) {
          stream?.cancel();
          this.#log('warn', '模型只输出了无法识别的工具标签，已跳过空文本');
          this.#commit(convId, label, text, '');
          return;
        }

        if (stream && (await stream.settled())) {
          if (clean) {
            const sent = await stream.complete().catch(() => null);
            this.#recordOut({
              target,
              record,
              convId,
              content: clean,
              mode: 'stream',
              messageId: sent?.id ?? '',
              latencyMs: Date.now() - started,
            });
          } else {
            // 只发了个表情，没有正文 → 关掉空的流式会话，别留一条空消息
            stream.cancel();
          }
          // 流式只发了文字，表情图在这里补发
          await this.#sendMemeImages({ target, record, cfg, selections });
        } else {
          // 流式不可用（或中途失败）→ 降级为普通发送，保证用户至少能收到。
          // 传 stripped（含标记）而不是 clean，让 #deliverText 自己剥并补图，
          // 否则这里的 selections 就丢了，表情会发不出去。
          stream?.cancel();
          await this.#deliverText(target, stripped, record, cfg);
        }
        this.#commit(convId, label, text, clean || (selections.length > 0 ? `[表情] ${selections.join('、')}` : ''));
        return;
      }

      // 只调了外部工具（插件 / MCP，没同时要图/要语音）：执行后让模型用人话把结果说出来
      if (pluginCalls.length > 0 && !wantsImage && !wantsVoice && !wantsDraw) {
        const prefix = await this.#flushPrefix({ stream, spoken, target, record, convId, cfg, started });

        const toolResults = [];
        for (const tc of pluginCalls) {
          toolResults.push({ id: tc.id, content: await this.#runExternalTool(tc, { target, convId, label, msg, record }) });
        }

        // 把工具结果回填，让模型接着把结果讲给用户
        const followUp = await this.#followUp({ messages, spoken, toolCalls, toolResults, cfg });
        if (followUp) await this.#deliverText(target, followUp, record, cfg);

        this.#commit(convId, label, text, [prefix, followUp].filter(Boolean).join(' ') || '[已执行外部工具]');
        return;
      }

      if (wantsMessages && !wantsImage && !wantsVoice) {
        // 纯分条发消息：先把「已经说出口的那部分」发掉，再逐条发送
        const prefix = await this.#flushPrefix({ stream, spoken, target, record, convId, cfg, started });

        const toolResults = [];
        for (const tc of messageCalls) {
          const parts = messagesFromToolCall(tc);
          for (const part of parts) {
            const sent = await this.botManager.sendReply(target, part);
            this.#recordOut({ target, record, convId, content: part, mode: 'multi', messageId: sent.id });
          }
          toolResults.push({
            id: tc.id,
            content: parts.length > 0 ? `已分 ${parts.length} 条发出。` : '没有可发送的内容。',
          });
        }

        // 有工具调用就回填一次，让模型知道结果（避免它以为没发出去）
        const followUp = await this.#followUp({ messages, spoken, toolCalls, toolResults, cfg });
        if (followUp) await this.#deliverText(target, followUp, record, cfg);

        this.#commit(convId, label, text, [prefix, followUp].filter(Boolean).join(' ') || '[已发送]');
        return;
      }

      // 需要发图 / 发语音（可能同时带分条消息）：先把「已说的那部分」发掉
      const prefix = await this.#flushPrefix({ stream, spoken, target, record, convId, cfg, started });

      // 同一批工具调用里如果还带了分条消息，也一并发出
      for (const tc of messageCalls) {
        for (const part of messagesFromToolCall(tc)) {
          const sent = await this.botManager.sendReply(target, part);
          this.#recordOut({ target, record, convId, content: part, mode: 'multi', messageId: sent.id });
        }
      }

      const toolResults = [];

      // ── 语音
      const voiceReqs = voiceCalls.length > 0
        ? voiceCalls.map((tc) => ({ toolCall: tc, text: voiceTextFromToolCall(tc) || stripFakeTags(spoken) }))
        : protocolVoices.map((t) => ({ toolCall: null, text: t }));

      let sentVoice = false;
      for (const req of voiceReqs) {
        const ok = await this.#deliverVoice({ target, text: req.text, record, reason: 'ai' });
        sentVoice = sentVoice || ok;
        if (req.toolCall) {
          toolResults.push({
            id: req.toolCall.id,
            content: ok ? '已用语音说出。' : '语音发送失败（可能文本过长或语音服务不可用）。',
          });
        }
      }

      // ── 图片（搜现成图 / AI 现场画，两种来源统一处理）
      // 三种模式的映射：
      //   search   —— 一律搜图
      //   generate —— 一律画图
      //   auto     —— 模型调 draw_image 就画，调 send_image 就搜
      const engine = cfg.images.engine ?? 'auto';
      const modeForDraw = engine === 'search' ? 'search' : 'generate';
      const modeForImage = engine === 'generate' ? 'generate' : 'search';

      const requests = [
        ...drawCalls.map((tc) => ({
          toolCall: tc,
          mode: modeForDraw,
          // 画图要的是画面描述，不是搜索关键词
          keyword: drawPromptFromToolCall(tc, text),
        })),
        ...imageCalls.map((tc) => ({
          toolCall: tc,
          mode: modeForImage,
          keyword: keywordFromToolCall(tc, text),
        })),
        ...(imagesEnabled && cfg.images.protocolFallback && protocolKeywords.length > 0
          ? protocolKeywords.map((keyword) => ({
            toolCall: null,
            mode: engine === 'generate' ? 'generate' : 'search',
            keyword,
          }))
          : []),
      ];

      let sentImage = false;
      for (const req of requests) {
        const ok = await this.#deliverImage({
          target, keyword: req.keyword, record, reason: 'ai', mode: req.mode,
        });
        sentImage = sentImage || ok;
        if (req.toolCall) {
          const what = req.mode === 'generate'
            ? `按描述「${req.keyword}」画一张图`
            : `发一张与「${req.keyword}」相关的图片`;
          toolResults.push({
            id: req.toolCall.id,
            content: ok ? `已成功${req.mode === 'generate' ? '画好并发送' : '发送'}。` : `${what}失败。`,
          });
        }
      }

      // 二阶：让模型补一句话收尾（更自然；不带 tools，避免它再要图/要语音）
      let followUp = '';
      const wantFollowUp = (sentImage && cfg.images.followUp) || (sentVoice && cfg.tts?.followUp);
      if ((sentImage || sentVoice) && toolResults.length > 0 && wantFollowUp) {
        followUp = await this.#followUp({ messages, spoken, toolCalls, toolResults, cfg });
        if (followUp) await this.#deliverText(target, followUp, record, cfg);
      }

      const summary = [prefix, followUp].filter(Boolean).join(' ');
      const placeholder = sentVoice ? '[已发送语音]' : '[已发送图片]';
      this.#commit(convId, label, text, summary || placeholder);
    } catch (err) {
      const friendly = describeAiError(err);
      this.#log('error', `AI 回复失败：${err?.message ?? err}`);
      try {
        await this.#reply(target, friendly, record);
      } catch { /* 回复失败就算了 */ }
    }
  }

  /** 打开流式会话；失败则降级为普通发送 */
  #openStream(target) {
    try {
      const session = this.botManager.openStream(target);
      let healthy = true;
      // 记录最后一次 update 的 promise，决定分支前显式 await，
      // 避免依赖微任务时序去猜「是否已经失败」
      let lastUpdate = Promise.resolve();

      return {
        get healthy() {
          return healthy;
        },
        // 用箭头函数保留 this 指向 ReplyEngine，否则访问不到 #log 私有方法
        update: (all) => {
          lastUpdate = Promise.resolve(session.update(all)).catch((err) => {
            healthy = false;
            this.#log('warn', `流式更新中断：${err?.message ?? err}`);
          });
          return lastUpdate;
        },
        /** 等最后一次 update 落地，返回流是否仍然健康 */
        settled: async () => {
          try {
            await lastUpdate;
          } catch { /* 已在 update 里处理 */ }
          return healthy;
        },
        complete: () => (healthy ? session.complete() : Promise.resolve(null)),
        cancel: () => {
          try {
            session.cancel();
          } catch { /* 忽略 */ }
        },
      };
    } catch (err) {
      this.#log('warn', `无法开启流式会话，改用普通发送：${err?.message ?? err}`);
      return null;
    }
  }

  #pushStream(stream, all, meme = {}) {
    if (!stream?.healthy) return;
    // 关键：流式是「原地改写」直接显示给用户的，必须推剥离后的文本，
    // 否则模型自创的 <get_message_images> 之类标签会实时出现在用户手机上。
    let clean = stripFakeTags(all);
    // 表情标记同理要剥；用流式安全版本，避免「&&开」这种半截标记闪出来
    if (meme.categories?.length > 0) {
      clean = stripMemeStreaming(clean, meme.categories, {
        alternative: meme.alternative === true,
        removeInvalid: meme.removeInvalid !== false,
      });
    }
    if (!clean) return;
    // update 是异步的；这里不 await，节流由 SDK 负责
    stream.update(clean);
  }

  /**
   * 构造发给模型的 user 内容。
   * 用户带了图片（QQ 会给图片 URL）时，下载并转成 data URL，
   * 用 OpenAI 多模态的 content 数组形式交给模型「看图」。
   */
  async #buildUserContent(text, msg, cfg) {
    const attachments = collectAttachments(msg).filter(
      (a) => a?.url && String(a.content_type ?? '').startsWith('image/'),
    );
    const vision = cfg.vision ?? {};
    if (!vision.enabled || attachments.length === 0) return text;

    const maxImages = Math.max(0, Number(vision.maxImages) || 0);
    const picked = attachments.slice(0, maxImages);
    const parts = [];
    let loaded = 0;

    for (const att of picked) {
      try {
        const img = await this.imageClient.fetchImageAsDataUrl(att.url, { maxBytes: vision.maxBytes });
        parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        loaded += 1;
      } catch (err) {
        this.#log('warn', `读取用户图片失败，已忽略该图：${err?.message ?? err}`);
      }
    }

    if (loaded === 0) {
      // 一张都没读成功：不要假装看到了图
      const notice = '[用户发了一张图片，但读取失败，你看不到图片内容，不要编造。]';
      return text ? `${text}\n\n${notice}` : notice;
    }

    // 文字在前、图片在后；纯图片消息给一句占位提示，避免空 content
    parts.push({ type: 'text', text: text || '（用户只发了图片，没有文字）' });
    return [{ type: 'text', text: text || '用户发来了图片，请结合图片内容回应。' }, ...parts];
  }

  /**
   * 把「模型已经说出口的那部分」（prefix）发出去。
   * 三条路径：流式已推进过 → 让它正常收尾；没推过 → 取消；流不可用 → 普通发送。
   * 返回是否需要计入最终内容。
   */
  async #flushPrefix({ stream, spoken, target, record, convId, cfg, started }) {
    const prefix = stripFakeTags(spoken);
    this.#noteTagStripping(spoken, prefix);

    if (!prefix) {
      stream?.cancel();
      return '';
    }

    if (stream && (await stream.settled())) {
      // 流式已经把它显示给用户了，直接收尾定稿
      await stream.complete().catch(() => null);
      this.#recordOut({ target, record, convId, content: prefix, mode: 'stream', latencyMs: Date.now() - started });
      return prefix;
    }

    stream?.cancel();
    await this.#deliverText(target, prefix, record, cfg);
    return prefix;
  }

  /** 执行外部工具（插件或 MCP），返回要回填给模型的文本 */
  async #runExternalTool(tc, ctx) {
    const { target, convId, label, msg, record } = ctx;
    try {
      if (this.mcpManager?.has?.(tc.name)) {
        return await this.mcpManager.call(tc.name, tc.arguments);
      }
      if (this.pluginManager?.hasTool?.(tc.name)) {
        return await this.pluginManager.runTool(tc.name, tc.arguments, {
          target, convId, label, msg,
          reply: (t) => this.#reply(target, t, record),
          sendImage: (keyword) => this.#deliverImage({ target, keyword, record, reason: 'plugin' }),
          sendVoice: (t) => this.#deliverVoice({ target, text: t, record, reason: 'plugin' }),
          sendAudio: (buffer, opts = {}) => this.#deliverAudio({
            target,
            buffer,
            record,
            text: opts.text ?? '',
            name: opts.name ?? '',
          }),
          // 与指令 ctx 保持一致：插件可能要用它读当前音色等信息
          getConfig: () => this.store.getEffectiveConfig(convId),
        });
      }
      return `没有名为 ${tc.name} 的工具。`;
    } catch (err) {
      this.#log('warn', `工具 ${tc.name} 执行失败：${err?.message ?? err}`);
      return `工具执行失败：${err?.message ?? err}`;
    }
  }

  /** 带工具结果的收尾请求（失败不影响已发出的图片） */
  async #followUp({ messages, spoken, toolCalls, toolResults, cfg }) {
    try {
      const assistantMessage = {
        role: 'assistant',
        content: stripFakeTags(spoken) || null,
        tool_calls: toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
      const toolMessages = toolResults.map((r) => ({
        role: 'tool',
        tool_call_id: r.id,
        content: r.content,
      }));
      const res = await this.aiClient.chat({
        messages: [...messages, assistantMessage, ...toolMessages],
        stream: false,
        // 与主对话用同一份配置：否则配了「提供商」的用户，
        // 收尾这句会打到全局原始地址上（可能 404）。
        ...(cfg?.ai ? { cfg: cfg.ai } : {}),
      });
      this.#recordUsage(res, 'followUp');
      return stripFakeTags(res.content);
    } catch (err) {
      this.#log('warn', `图片后的收尾回复失败（不影响图片已发出）：${err?.message ?? err}`);
      return '';
    }
  }

  // ------------------------------------------------------------ 发图

  /**
   * 发一张图：走「搜现成图」还是「AI 现场画」，由配置或调用方决定。
   *
   * @param {{ target: object, keyword: string, record: object, reason: string,
   *           mode?: 'search'|'generate' }} params
   *   mode 不传时用配置里的 images.engine。
   * @returns {Promise<boolean>} 是否成功发出
   */
  async #deliverImage({ target, keyword, record, reason, mode }) {
    const cfg = this.store.getConfig();
    const engine = ['search', 'generate'].includes(mode) ? mode : (cfg.images.engine ?? 'auto');

    // ── AI 画图
    if (engine === 'generate') {
      const { ok, err } = await this.#deliverGeneratedImage({ target, prompt: keyword, record, reason });
      if (ok) return true;

      // 生图失败 → 按配置回退搜图（保证尽量把图发出去）
      if (cfg.imageGen?.fallbackToSearch !== false && this.imageClient) {
        this.#log('warn', `画图失败，回退为搜图（原描述「${keyword}」）`);
        return this.#deliverSearchImage({
          target, keyword, record, reason: `${reason}:fallback-from-generate`,
        });
      }

      // 不回退时，明确告诉用户原因
      const friendly = describeImageGenError(err);
      try {
        await this.#reply(target, friendly, record);
      } catch { /* 忽略 */ }
      return false;
    }

    // ── 搜现成图（search / auto 都走这里）
    return this.#deliverSearchImage({ target, keyword, record, reason });
  }

  /** 搜索一张现成的图片并发出去 */
  async #deliverSearchImage({ target, keyword, record, reason, quiet = false }) {
    const cfg = this.store.getConfig();
    const started = Date.now();

    let image;
    try {
      image = await this.imageClient.fetchMeme(keyword, {
        source: cfg.images.source,
        maxBytes: cfg.images.maxBytes,
      });
    } catch (err) {
      if (!quiet) {
        const friendly = err instanceof ImageError && err.kind === 'not-found'
          ? '抱歉，我没找到合适的表情包。'
          : '抱歉，这张图没发出去，稍后再试试。';
        this.#log('warn', `搜图失败（关键词「${keyword}」，来源 ${reason}）：${err?.message ?? err}`);
        try {
          await this.#reply(target, friendly, record);
        } catch { /* 忽略 */ }
      } else {
        this.#log('warn', `搜图失败（静默，关键词「${keyword}」）：${err?.message ?? err}`);
      }
      return false;
    }

    return this.#sendImageBuffer({ target, image, label: `[图片] ${keyword}`, record, started, source: image.source });
  }

  /** AI 画一张图并发出去；失败时不打扰用户（由调用方决定怎么处理） */
  async #deliverGeneratedImage({ target, prompt, record, reason }) {
    const cfg = this.store.getConfig();
    const started = Date.now();

    if (!this.imageGenClient) {
      this.#log('warn', '请求了 AI 画图，但未装配生图客户端');
      return { ok: false, err: { kind: 'not-configured' } };
    }

    // 生图要十几秒，可选先吱一声，避免用户干等
    if (cfg.imageGen?.notifyWhileGenerating) {
      try {
        await this.#reply(target, '我画一下，稍等…', record);
      } catch { /* 忽略 */ }
    }

    let image;
    try {
      image = await this.imageGenClient.generate(prompt, {
        model: cfg.imageGen.model,
        size: cfg.imageGen.size,
        timeoutMs: cfg.imageGen.timeoutMs,
        maxBytes: cfg.images.maxBytes,
      });
    } catch (err) {
      this.#log('warn', `画图失败（描述「${prompt}」，来源 ${reason}）：${err?.message ?? err}`);
      return { ok: false, err };
    }

    const ok = await this.#sendImageBuffer({
      target,
      image,
      label: `[AI画图] ${prompt}`,
      record,
      started,
      source: 'generated',
      extra: { imageModel: image.model },
    });
    return { ok, err: null };
  }

  /** 把图片字节发给用户并记录（搜图与画图共用） */
  async #sendImageBuffer({ target, image, label, record, started, source, extra = {} }) {
    try {
      const sent = await this.botManager.sendImageBuffer(target, image.buffer);
      const outRecord = {
        direction: 'out',
        scope: target.scope,
        targetId: target.targetId,
        messageId: sent.id,
        content: label,
        mode: 'image',
        replyTo: record.messageId,
        latencyMs: Date.now() - started,
        imageUrl: image.sourceUrl,
        imageSource: source,
        bytes: image.bytes,
        ...extra,
        convId: record.convId,
      };
      this.store.logMessage(outRecord);
      this.events.message?.(outRecord);
      this.#log('info', `已发送图片（来源 ${source}，${(image.bytes / 1024).toFixed(0)}KB，耗时 ${Date.now() - started}ms）`);
      return true;
    } catch (err) {
      this.#log('error', `发送图片失败：${err?.message ?? err}`);
      try {
        await this.#reply(target, '图片发送失败了，稍后再试试。', record);
      } catch { /* 忽略 */ }
      return false;
    }
  }

  // ------------------------------------------------------------ 发语音

  /**
   * 合成一段语音并发出去。
   * @param {{ target: object, text: string, record: object, reason: string }} params
   * @returns {Promise<boolean>} 是否成功发出
   */
  async #deliverVoice({ target, text, record, reason, cfg }) {
    // 用「该会话实际生效」的配置，而不是全局配置。
    //
    // 为什么按 record.convId 反查：语音有几条完全不同的触发路径
    // （/voice 指令、插件 ctx.sendVoice、AI 工具调用、模型要求发语音），
    // 其中指令与插件的调用点拿不到当轮的 cfg。统一在这里按会话取生效配置，
    // 才能保证「设置里换了音色 → 各处都跟着变」，不会出现点歌还是旧音色的情况。
    const conf = cfg
      ?? (record?.convId ? this.store.getEffectiveConfig(record.convId) : this.store.getConfig());
    const started = Date.now();
    const spoken = String(text ?? '').trim();

    if (!spoken) {
      this.#log('warn', `语音请求没有文本（来源 ${reason}）`);
      return false;
    }

    if (!this.ttsClient) {
      this.#log('error', '语音客户端未装配（TtsClient 未注入）');
      return false;
    }

    let result;
    try {
      result = await this.ttsClient.synthesize(spoken, {
        engine: conf.tts.engine,
        voice: conf.tts.engine === 'aliyun' ? conf.tts.aliyunVoice : conf.tts.systemVoice,
        rate: conf.tts.rate,
        volume: conf.tts.volume,
        model: conf.tts.aliyunModel,
      });
    } catch (err) {
      const friendly = describeTtsError(err);
      this.#log('warn', `语音合成失败（来源 ${reason}，${err?.kind ?? ''}）：${err?.message ?? err}`);
      // 合成失败时退化为文字，保证用户至少能收到内容
      try {
        await this.#reply(target, `${friendly}\n${spoken}`.trim(), record);
      } catch { /* 忽略 */ }
      return false;
    }

    try {
      const sent = await this.botManager.sendVoiceBuffer(target, result.silk, {
        text: conf.tts.withText ? spoken : '',
      });
      const outRecord = {
        direction: 'out',
        scope: target.scope,
        targetId: target.targetId,
        messageId: sent.id,
        content: `[语音] ${spoken}`,
        mode: 'voice',
        replyTo: record.messageId,
        latencyMs: Date.now() - started,
        voiceEngine: result.engine,
        voiceName: result.voice,
        durationMs: result.durationMs,
        bytes: result.bytes,
        convId: record.convId,
      };
      this.store.logMessage(outRecord);
      this.events.message?.(outRecord);
      this.#log('info', `已发送语音（${result.engine}/${result.voice}，${(result.durationMs / 1000).toFixed(1)}秒，${(result.bytes / 1024).toFixed(0)}KB）`);
      return true;
    } catch (err) {
      this.#log('error', `发送语音失败：${err?.message ?? err}`);
      try {
        await this.#reply(target, `语音发送失败了，我说给你听：\n${spoken}`, record);
      } catch { /* 忽略 */ }
      return false;
    }
  }

  // ------------------------------------------------------------ 发送与记录

  /**
   * 发送一段**现成的**音频（不是 TTS 合成的）。
   *
   * 用途：插件要把外部拿到的音频直接发出去（例如点歌、翻唱结果）。
   * #deliverVoice 只接受文本、内部走 TTS 合成，满足不了这种场景。
   *
   * 流程：识别格式 → 转 SILK（QQ 只认 SILK）→ 发送 → 记日志。
   * 失败时给一句可读提示，不抛出去打断插件。
   *
   * @param {{ target: object, buffer: Buffer, record?: object,
   *           text?: string, name?: string }} params
   *   text 会作为语音消息附带的文字（部分客户端会显示）
   *   name 用于日志与消息记录里标明来源（如「翻唱：晴天」）
   * @returns {Promise<boolean>} 是否成功发出
   */
  async #deliverAudio({ target, buffer, record, text = '', name = '' }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      this.#log('warn', '发送音频失败：内容为空');
      return false;
    }

    // 平台限制：语音消息 20MB 上限，这里留出余量
    const MAX_BYTES = 18 * 1024 * 1024;
    if (buffer.length > MAX_BYTES) {
      this.#log('warn', `发送音频失败：体积过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB）`);
      return false;
    }

    const started = Date.now();
    const kind = sniffAudioFormat(buffer);
    if (!kind) {
      this.#log('warn', '发送音频失败：无法识别的音频格式（需要 mp3 / wav）');
      try {
        await this.#reply(target, '拿到的音频格式不认识（只支持 mp3 / wav），发不出来。', record);
      } catch { /* 忽略 */ }
      return false;
    }

    // 配置里可覆盖上限（极少数账号开通了更长语音时有用）
    const cfgForLimit = this.store.getConfig();
    const maxSec = Number(cfgForLimit.audio?.maxVoiceSeconds) > 0
      ? Number(cfgForLimit.audio.maxVoiceSeconds)
      : MAX_VOICE_SECONDS;

    let silk;
    let duration;
    let truncated = false;
    let originalSec = 0;
    try {
      // 关键：QQ 语音有时长上限，整首歌会被平台拒（"上传音频时长超过限制"）。
      // 这里在**编码前**就截断 PCM，避免白编码整首歌。
      const converted = await toSilk(buffer, kind, { maxDurationSec: maxSec });
      silk = converted.buffer;
      duration = converted.duration;
      truncated = Boolean(converted.truncated);
      originalSec = Number(converted.originalSec) || 0;
    } catch (err) {
      this.#log('warn', `音频转 SILK 失败：${err?.message ?? err}`);
      try {
        await this.#reply(target, `音频转码失败（${kind}）：${err?.message ?? err}`, record);
      } catch { /* 忽略 */ }
      return false;
    }

    if (truncated) {
      // 明确告知被截断，否则用户会以为音频发错了
      this.#log(
        'info',
        `音频超出 ${maxSec} 秒上限（原 ${originalSec} 秒），已截取前 ${maxSec} 秒`,
      );
      if (originalSec > 0) {
        try {
          await this.#reply(
            target,
            `这首有 ${Math.round(originalSec)} 秒，超过 QQ 语音 ${maxSec} 秒上限，先发前 ${maxSec} 秒。`,
            record,
          );
        } catch { /* 忽略 */ }
      }
    }

    try {
      const cfg = this.store.getConfig();
      const sent = await this.botManager.sendVoiceBuffer(target, silk, {
        // 是否附带文字跟 TTS 的设置保持一致，避免两处行为不一致
        text: cfg.tts?.withText ? String(text ?? '').trim() : '',
      });

      const outRecord = {
        direction: 'out',
        scope: target.scope,
        targetId: target.targetId,
        messageId: sent.id,
        content: `[音频] ${name || text || '（无标题）'}`,
        mode: 'audio',
        replyTo: record?.messageId ?? '',
        latencyMs: Date.now() - started,
        durationMs: duration,
        bytes: silk.length,
        convId: record?.convId ?? '',
      };
      this.store.logMessage(outRecord);
      this.events.message?.(outRecord);
      this.#log(
        'info',
        `已发送音频${name ? `（${name}）` : ''}：${(duration / 1000).toFixed(1)} 秒，`
        + `${(silk.length / 1024).toFixed(0)}KB（源 ${kind} ${(buffer.length / 1024 / 1024).toFixed(1)}MB）`,
      );
      return true;
    } catch (err) {
      this.#log('error', `发送音频失败：${err?.message ?? err}`);
      try {
        await this.#reply(target, `音频发送失败：${err?.message ?? err}`, record);
      } catch { /* 忽略 */ }
      return false;
    }
  }

  /**
   * 本次可用的表情分类名列表。
   * 带 5 秒缓存：每次回复都扫一遍目录太浪费，5 秒足够反映控制台的改动。
   */
  #memeCategories(cfg) {
    const memeCfg = cfg.meme ?? {};
    if (!memeCfg.enabled || !this.memeLibrary) return [];
    try {
      return this.memeLibrary
        .availableCategories({
          packs: memeCfg.packs ?? [],
          excludeCategories: memeCfg.excludeCategories ?? [],
        })
        .map((c) => c.name);
    } catch (err) {
      this.#log('warn', `读取表情分类失败：${err?.message ?? err}`);
      return [];
    }
  }

  /** 生成注入系统提示词的表情分类说明；没装包或未启用时返回空串 */
  #buildMemePromptCached(cfg) {
    const memeCfg = cfg.meme ?? {};
    if (!memeCfg.enabled || memeCfg.injectPrompt === false || !this.memeLibrary) return '';
    try {
      const categories = this.memeLibrary.availableCategories({
        packs: memeCfg.packs ?? [],
        excludeCategories: memeCfg.excludeCategories ?? [],
      });
      if (categories.length === 0) return '';
      const packs = memeCfg.packs ?? [];
      return buildMemePrompt(categories, {
        packName: packs.length === 1 ? packs[0] : '',
      });
    } catch (err) {
      this.#log('warn', `生成表情提示失败：${err?.message ?? err}`);
      return '';
    }
  }

  /**
   * 只发送表情图片（不碰文字）。
   *
   * 为什么和文字剥离分开：流式路径下文字已经通过 stream 发给用户了，
   * 这时只能补发图片；如果这里再发一次文字，用户会看到两条重复内容。
   *
   * @param {object} p
   * @param {{ scope: string, targetId: string }} p.target
   * @param {object} p.record
   * @param {object} p.cfg
   * @param {string[]} p.selections 已解析出的分类名
   */
  async #sendMemeImages({ target, record, cfg, selections }) {
    const memeCfg = cfg.meme ?? {};
    if (!memeCfg.enabled || !this.memeLibrary || selections.length === 0) return;

    // 再兜一次上限：调用方可能传进来更多
    const max = Math.max(0, Number(memeCfg.maxPerReply ?? 1)) || 1;
    for (const category of selections.slice(0, max)) {
      try {
        const picked = this.memeLibrary.pickByCategory(category, {
          packs: memeCfg.packs ?? [],
          excludeCategories: memeCfg.excludeCategories ?? [],
        });
        if (!picked) {
          this.#log('warn', `分类「${category}」没有可用图片，已跳过`);
          continue;
        }
        await this.botManager.sendImageBuffer(target, picked.buffer, { content: '' });
        this.#recordOut({
          target,
          record,
          convId: record.convId,
          content: `[表情] ${category} · ${picked.fileName}`,
          mode: 'meme',
          messageId: '',
        });
        this.#log('info', `已发送表情：${category}/${picked.fileName}（包 ${picked.packId}）`);
      } catch (err) {
        this.#log('warn', `发送表情失败（${category}）：${err?.message ?? err}`);
      }
    }
  }

  /**
   * 剥掉表情标记，返回干净文本与要发的分类。
   * 表情功能没启用时原样返回，调用方不必判断。
   */
  #applyMemeMarkers(text, cfg) {
    const memeCfg = cfg.meme ?? {};
    if (!memeCfg.enabled || !this.memeLibrary) return { text, selections: [] };

    const categories = this.#memeCategories(cfg);
    if (categories.length === 0) return { text, selections: [] };

    return stripMemeMarkers(text, categories, {
      alternative: memeCfg.alternative === true,
      removeInvalid: memeCfg.removeInvalid !== false,
      maxSelections: memeCfg.maxPerReply ?? 1,
    });
  }

  /** 普通回复：先剥离模型自创标签与表情标记，再按 maxReplyChars 分段发送 */
  async #deliverText(target, text, record, cfg) {
    const stripped = stripFakeTags(text);
    this.#noteTagStripping(text, stripped);

    // 剥表情标记：文字照常发，图另外补发（顺序上文字在前更自然）
    const { text: clean, selections } = this.#applyMemeMarkers(stripped, cfg);

    if (!clean) {
      // 文字可能全被标记吃掉了（模型只发了个表情）——这时仍要把图发出去
      if (selections.length > 0) {
        await this.#sendMemeImages({ target, record, cfg, selections });
        return '';
      }
      this.#log('warn', '剥离标签后没有可发送的文本，已跳过');
      return '';
    }

    const chunks = splitText(clean, cfg.behavior.maxReplyChars);
    let lastId = '';
    for (const chunk of chunks) {
      const sent = await this.botManager.sendReply(target, chunk);
      lastId = sent.id || lastId;
      this.#recordOut({
        target,
        record,
        convId: record.convId,
        content: chunk,
        mode: 'text',
        messageId: sent.id,
      });
    }

    // 文字发完再补表情图：先文字后图更自然（像真人发完话顺手补张图）
    await this.#sendMemeImages({ target, record, cfg, selections });

    return lastId;
  }

  #recordOut({ target, record, convId, content, mode, messageId = '', latencyMs }) {
    const outRecord = {
      direction: 'out',
      scope: target.scope,
      targetId: target.targetId,
      messageId,
      content,
      mode,
      replyTo: record.messageId,
      convId,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    };
    this.store.logMessage(outRecord);
    this.events.message?.(outRecord);
    // 主动消息：机器人说话了（含被动回复），群聊沉默计时重新开始
    try {
      this.proactiveChat?.noteBotMessage?.(convId);
    } catch { /* 不能因为这个影响正常回复 */ }
    return outRecord;
  }

  async #reply(target, text, record) {
    return this.#deliverText(target, text, record, this.store.getConfig());
  }

  #commit(convId, label, userText, assistantText) {
    const cfg = this.store.getConfig();
    const ai = cfg.ai ?? {};

    // 保留条数：默认按 historyTurns 截断；但启用压缩时必须留得更长，
    // 否则历史永远长不到 compressThreshold，压缩就永远不会触发
    // （这是两个配置项之间一个很隐蔽的冲突）。
    const baseTurns = Math.max(0, Number(ai.historyTurns) || 0);
    const compressTurns = ai.compress
      ? Math.max(0, Number(ai.compressThreshold) || 0) + 2
      : 0;
    const keepTurns = Math.max(baseTurns, compressTurns);

    this.store.appendHistory(
      convId,
      { scope: convId.split(':')[0], targetId: convId.split(':')[1], label },
      [
        { role: 'user', content: userText, at: Date.now() },
        { role: 'assistant', content: assistantText, at: Date.now() },
      ],
      keepTurns,
    );
    this.events.conversation?.(convId);
  }

  #log(level, text) {
    this.events.log?.({ level, text });
    if (level === 'error') console.error(`[reply] ${text}`);
  }

  /**
   * 记录一次 AI 调用的 token 用量与估算费用。
   * 失败绝不影响主流程（统计是附属功能）。
   * @param {object} res aiClient.chat 的返回值（可能带 usage）
   * @param {string} [kind] 用途标记（reply / followUp / compress）
   */
  #recordUsage(res, kind = 'reply') {
    try {
      const usage = res?.usage;
      if (!usage) return;
      const cfg = this.store.getConfig().ai ?? {};
      const cost = estimateCost(usage, {
        promptPerK: cfg.pricePromptPerK,
        completionPerK: cfg.priceCompletionPerK,
      });
      // 沙盒（PlaygroundStore）没有 recordUsage，跳过即可
      if (typeof this.store.recordUsage !== 'function') return;
      this.store.recordUsage({ ...usage, kind, cost });
    } catch {
      /* 统计失败不影响回复 */
    }
  }

  /** 只在确实剥离了内容时留痕，便于排查模型的奇怪输出 */
  #noteTagStripping(raw, clean) {
    if (clean !== String(raw ?? '').trim()) {
      this.#log('warn', '已剥离模型输出中的工具标签（模型把它当成了可用工具，但实际并未提供）');
    }
  }
}

// ------------------------------------------------------------ 纯函数（可测）

/**
 * 剥离模型自创的「工具标签」。
 *
 * 背景：模型有时会以为有工具可用，输出类似 <get_message_images>...</get_message_images>
 * 或 <image>...</image> 的标记，甚至一串下划线占位符。我们并没有提供这些工具，
 * 这些标记对用户没有任何意义，必须清掉，否则会原样发给用户。
 */
export function stripFakeTags(text) {
  return String(text ?? '')
    // 形如 <get_message_images ...>...</get_message_images>、<image/>、<img ...> 等
    .replace(/<\s*\/?\s*[a-z0-9_]*(?:image|images|img|picture|photo|sticker|meme)[a-z0-9_]*\s*[^>]*>/gi, '')
    // 下划线占位符
    .replace(/_{3,}/g, '')
    // 清理因剥离产生的多余空行与空白
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+|\s+$/g, '')
    .trim();
}

/**
 * 文本协议：从回复里取出「请发一张关于 X 的图」这类请求。
 * 约定格式 [image:关键词]，也兼容 [图片:关键词]、[img:关键词]。
 */
export function extractImageRequests(text) {
  const out = [];
  const re = /\[\s*(?:image|img|图片|表情包)\s*[:：]\s*([^\]\n]{1,60})\]/gi;
  for (const match of String(text ?? '').matchAll(re)) {
    const keyword = match[1].trim();
    if (keyword) out.push(keyword);
  }
  return out;
}

/**
 * 文本协议：从回复里取出「请用语音说 X」这类请求。
 * 约定格式 [voice:文本]，也兼容 [语音:文本]、[speak:文本]。
 */
export function extractVoiceRequests(text) {
  const out = [];
  const re = /\[\s*(?:voice|speak|tts|语音)\s*[:：]\s*([^\]\n]{1,300})\]/gi;
  for (const match of String(text ?? '').matchAll(re)) {
    const content = match[1].trim();
    if (content) out.push(content);
  }
  return out;
}

/** 从工具调用里取关键词；参数不是合法 JSON 时回退到用用户原话 */
export function keywordFromToolCall(toolCall, fallbackText = '') {
  let args = {};
  try {
    args = JSON.parse(toolCall?.arguments || '{}');
  } catch {
    args = {};
  }
  const raw = args.keyword ?? args.query ?? args.q ?? args.text ?? args.words ?? '';
  const keyword = String(raw).trim();
  if (keyword) return keyword.slice(0, 40);
  const fallback = String(fallbackText ?? '').trim();
  return fallback.slice(0, 20);
}

/** 名字里带这些词表示「发送」语义 */
const SEND_HINTS = ['send', 'post', 'push', 'share', 'replywith'];

/**
 * 这个工具调用是不是「发图」请求。
 *
 * 必须同时具备「发送」与「图片」两种语义：
 * 像 `get_message_images`（看图）、`get_sticker_image`、`list_stickers`
 * 这类「获取」类工具，容易被误判成发图，导致模型只想看图却发了张随机图出去。
 */
export function isImageToolCall(toolCall) {
  const name = String(toolCall?.name ?? '').toLowerCase().replace(/[-_\s]/g, '');
  if (!name) return false;
  if (IMAGE_TOOL_NAMES.has(name)) return true;

  const hasSend = SEND_HINTS.some((hint) => name.includes(hint));
  const hasImage = IMAGE_TOOL_HINTS.some((hint) => name.includes(hint));
  return hasSend && hasImage;
}

/**
 * 这个工具调用是不是「AI 画图」请求。
 *
 * 与 isImageToolCall（搜现成图）区分开：画图的名字里带「生成/绘画」语义，
 * 且**不含**表情包类词（meme / sticker / emoji），避免把搜图误判成画图。
 */
export function isDrawToolCall(toolCall) {
  const name = String(toolCall?.name ?? '').toLowerCase().replace(/[-_\s]/g, '');
  if (!name) return false;
  if (DRAW_TOOL_NAMES.has(name)) return true;

  const hasDraw = DRAW_TOOL_HINTS.some((hint) => name.includes(hint));
  const hasImage = IMAGE_TOOL_HINTS.some((hint) => name.includes(hint));
  // 明确是表情包类的不算画图
  const isStickerish = /meme|sticker|emoji/.test(name);
  return hasDraw && hasImage && !isStickerish;
}

/** 从 draw_image 调用里取出画面描述 */
export function drawPromptFromToolCall(toolCall, fallbackText = '') {
  let args = {};
  try {
    args = JSON.parse(toolCall?.arguments || '{}');
  } catch {
    args = {};
  }
  const raw = args.prompt ?? args.description ?? args.text ?? args.keyword ?? args.query ?? '';
  const prompt = String(raw).trim();
  if (prompt) return prompt.slice(0, 300);
  return String(fallbackText ?? '').trim().slice(0, 100);
}

/** 群聊里 @机器人 会以 <@!xxx> 或 @xxx 形式出现在 content */
export function stripMentions(content) {
  return String(content ?? '')
    .replace(/<@!?[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 这个附件是不是语音。
 *
 * 注意：QQ 的 `content_type` 与 `filename` 都不可靠 ——
 * 实测见过 filename 是 `.amr`、content_type 是 `voice`，但实际内容是 SILK。
 * 所以这里只用来**初筛**，真正的格式判断在 asr.mjs 里按文件头做。
 */
export function isVoiceAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  const type = String(att.content_type ?? '').toLowerCase();
  if (type === 'voice' || type.startsWith('audio/')) return true;
  const name = String(att.filename ?? '').toLowerCase();
  return /\.(amr|silk|slk|slac|mp3|wav|m4a|ogg)$/.test(name);
}

/**
 * 群里是否 @ 了机器人。
 *
 * 三重判断，按可靠性排序：
 *   1. `rawEventType === 'GROUP_AT_MESSAGE_CREATE'` —— **平台权威信号**。
 *      平台只会在用户确实 @ 了机器人时才推这个事件。
 *      实测这是最可靠的依据：被 @ 的消息里 content 常常**没有** @ 标记
 *      （例如 content 只有 " 唱首儿歌"），只靠扫描 content 会漏判。
 *   2. `mentions[].is_you` —— 部分 payload 会带结构化 @ 列表。
 *   3. content 里的 `<@...>` 标记 —— 兜底（自建/私域场景可能收到全量消息）。
 */
export function isBotMentioned(msg) {
  if (msg?.rawEventType === 'GROUP_AT_MESSAGE_CREATE') return true;

  const mentions = msg?.mentions ?? [];
  if (mentions.some((m) => m?.is_you || m?.bot)) return true;

  return /<@!?[^>]*>/.test(msg?.content ?? '');
}

/**
 * 收集消息里的媒体附件。
 *
 * 为什么要合并多个来源：群聊消息的顶层 `attachments` **经常是空的**
 * （实测群里发语音时 `attachments: []`），真正的附件藏在
 * `msg_elements[].attachments` 里。只读顶层会漏掉群里的图片与语音。
 */
export function collectAttachments(msg) {
  const out = [];
  const seen = new Set();

  const push = (list) => {
    for (const a of list ?? []) {
      if (!a || typeof a !== 'object') continue;
      const url = a.url ?? a.voice_wav_url ?? '';
      const key = `${a.content_type ?? ''}|${url}|${a.filename ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        content_type: a.content_type,
        url: a.url,
        filename: a.filename,
        // 语音相关字段（部分 payload 会带识别结果或转好的 WAV）
        voice_wav_url: a.voice_wav_url,
        asr_refer_text: a.asr_refer_text,
      });
    }
  };

  push(msg?.attachments);
  for (const el of msg?.msgElements ?? []) push(el?.attachments);

  return out;
}

/** 按长度切分，尽量在换行 / 句号处断开 */
export function splitText(text, limit) {
  const input = String(text ?? '').trim();
  const max = Math.max(50, Number(limit) || 1500);
  if (input.length <= max) return input ? [input] : [];

  const chunks = [];
  let rest = input;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('. '), window.lastIndexOf('！'), window.lastIndexOf('？'));
    if (cut < max * 0.5) cut = max;
    else cut += 1;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export { convIdOf, labelOf };