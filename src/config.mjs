/**
 * 配置定义、加载与脱敏。
 *
 * 配置文件落在 data/config.json（首次运行自动生成），API Key / AppSecret
 * 等都保存在本地，不参与版本控制。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALIYUN_MODELS, DEFAULT_ALIYUN_MODEL, resolveVoice } from './tts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(HERE, '..');
/** 数据目录：可用环境变量 QQBOT_DATA_DIR 覆盖（便于测试或把数据放到别处） */
export const DATA_DIR = process.env.QQBOT_DATA_DIR
  ? path.resolve(process.env.QQBOT_DATA_DIR)
  : path.join(ROOT, 'data');
export const PUBLIC_DIR = path.join(ROOT, 'public');

export const DEFAULT_CONFIG = {
  /** 控制台监听端口；0 表示随机可用端口 */
  port: 8787,
  /** 默认只监听本机；改为 0.0.0.0 可供局域网访问 */
  host: '127.0.0.1',
  /** 扫码绑定页展示的接入方名称，留空则显示「第三方机器人」 */
  source: '',
  /** 控制台启动后是否自动连接机器人（凭据齐全时） */
  autoStart: true,

  auth: {
    /**
     * 是否启用控制台登录。
     *
     * 默认关闭：本机（127.0.0.1）访问已有 Host/Origin 防护，不必强制登录，
     * 避免升级后被锁在门外。
     *
     * 但只要 host 监听非本机地址（例如 0.0.0.0），就必须开启 —— 见
     * `assertAuthUsable()`，否则局域网内任何人都能操作机器人。
     */
    enabled: false,
    /** scrypt 派生的密码摘要；空 = 尚未设置密码 */
    passwordHash: '',
    /** 每次登录的有效期（小时） */
    sessionHours: 24,
    /** 连续登录失败多少次后暂时锁定 */
    maxFailures: 5,
    /** 锁定时长（分钟） */
    lockMinutes: 10,
  },

  bot: {
    appId: '',
    appSecret: '',
    /** 机器人是否已通过 markdown 权限审核；未审核必须保持 false */
    markdownSupport: false,
    /** 沙箱环境（api.sandbox.qq.com），需要平台侧开通 */
    sandbox: false,
    /** WebSocket 重连预算；-1 表示无限重连 */
    maxReconnectAttempts: -1,
  },

  ai: {
    enabled: false,
    /**
     * 当前使用的提供商 ID（对应 providers 里的 id）。
     * 留空 = 用下方 baseUrl / apiKey / model 这一组「直连配置」。
     */
    providerId: '',
    /**
     * 多提供商：可预设多个 OpenAI 兼容服务，按 id 引用。
     * 每项 { id, label, baseUrl, apiKey, model }。
     * 会话级覆盖可让不同群用不同模型（见 sessionOverrides）。
     */
    providers: [],
    /** 目前仅实现 OpenAI 兼容的 /chat/completions 协议 */
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    systemPrompt:
      '你是一个运行在 QQ 上的机器人助手。回答简洁、口语化，不要使用 Markdown 表格。',
    temperature: 0.7,
    maxTokens: 800,
    /** 携带多少轮历史对话（1 轮 = 一问一答） */
    historyTurns: 6,
    /**
     * 上下文压缩：历史超过这个轮数时，把更早的对话压成一段摘要。
     * 关闭（false）则完全沿用原来的「按 historyTurns 直接截断」行为。
     */
    compress: true,
    /** 触发压缩的阈值（轮）。需大于 historyTurns 才有意义。 */
    compressThreshold: 12,
    /** 压缩时保留最近多少轮原文（其余压成摘要） */
    compressKeepRecent: 6,
    /** 摘要文本长度上限（字），避免摘要本身撑爆上下文 */
    compressMaxChars: 600,
    /**
     * 备用通道：主通道失败时按顺序尝试。
     * 每项形如 { label, baseUrl, apiKey, model }，任一为空则继承主通道的同名字段。
     * 空数组 = 不做故障转移（保持原来的行为）。
     */
    fallbacks: [],
    /**
     * 哪些错误触发故障转移。
     * 默认只转「明显不是内容问题」的：网络、超时、5xx、限流、鉴权。
     * 内容审核之类的错误不该换通道重试（换一家也一样被拒）。
     */
    failoverOn: ['network', 'timeout', 'server', 'rate_limit', 'auth'],
    /** 请求超时（毫秒） */
    timeoutMs: 60000,
    /**
     * 是否记录 token 用量。流式请求需要额外带 stream_options，
     * 个别兼容服务不支持会被拒（程序会自动去掉重试），可用这个开关彻底关掉。
     */
    usageTracking: true,
    /**
     * 计价（元 / 千 token），用于估算费用。
     * 留空则不估算（只显示 token 数）。各家价格不同，需要你按实际填。
     */
    pricePromptPerK: 0,
    priceCompletionPerK: 0,
  },

  behavior: {
    /** 私聊是否自动回复 */
    replyInC2C: true,
    /** 群里被 @ 时是否回复 */
    replyInGroupOnMention: true,
    /** 群里所有消息都回复（需平台开通群聊全量消息权限） */
    replyInGroupAlways: false,
    /** 忽略其他机器人/自己发出的消息，避免回环 */
    ignoreSelfEcho: true,
    /** 相同消息去重窗口（毫秒），重连可能造成重复推送 */
    dedupWindowMs: 5000,
    /** 是否启用内置指令（/help /echo /clear 等） */
    commandsEnabled: true,
    /** 允许模型把话分成多条消息发出（send_message 工具），更像真人 */
    multiMessage: true,
    /** 单条回复的最大字符数，超出会分段发送 */
    maxReplyChars: 1500,
    /**
     * 本地限流：每个会话在 rateWindowSec 秒内最多触发几次 AI 调用。
     * 0 表示不限制单个会话。
     */
    ratePerConv: 10,
    /**
     * 本地限流：全局在 rateWindowSec 秒内最多触发几次 AI 调用。
     * 0 表示不限制总量。用于防止被刷屏时烧掉大量额度。
     */
    rateGlobal: 60,
    /** 限流统计窗口（秒） */
    rateWindowSec: 60,
  },

  images: {
    /** 是否允许机器人发图片（模型可通过工具调用或文本协议触发） */
    enabled: true,
    /**
     * 图片来源（三选一）：
     *   search —— 只从网络搜现成的表情包
     *   generate —— 只用 AI 现场画一张
     *   auto —— 默认搜图；模型明确说「画」时用生图，生图失败回退搜图
     */
    engine: 'auto',
    /** 搜图渠道：auto 表示百度优先、失败回退必应 */
    source: 'auto',
    /** 单张图片大小上限（字节），默认 8MB */
    maxBytes: 8 * 1024 * 1024,
    /** 是否允许模型用文本协议（[image:关键词]）触发发图，兼容不支持工具调用的模型 */
    protocolFallback: true,
    /** 发图后是否让模型再补一句话（更自然，但多一次 AI 调用） */
    followUp: true,
  },

  imageGen: {
    /** AI 画图用的模型（qwen-image 系列走同步端点，wanx 系列走异步端点） */
    model: 'qwen-image-3.0',
    /** 画布尺寸，形如 1024*1024 */
    size: '1024*1024',
    /** 单张生图总超时（毫秒），生图较慢，默认 2 分钟 */
    timeoutMs: 120000,
    /** 生图失败时是否回退去搜图（保证尽量把图发出去） */
    fallbackToSearch: true,
    /** 画图时是否先用一句话告诉用户「正在画」（生图要十几秒，避免干等） */
    notifyWhileGenerating: false,
  },

  vision: {
    /** 用户发图片时，是否让模型「看图」理解内容 */
    enabled: true,
    /** 单张图读取上限（转 base64 后体积会膨胀，别设太大），默认 4MB */
    maxBytes: 4 * 1024 * 1024,
    /** 一次最多处理几张图 */
    maxImages: 3,
  },

  /**
   * 阿里云 DashScope 多模态独立密钥（用于 TTS / ASR / AI 画图）。
   * 留空时自动回退到当前生效的 AI 对话 API Key（兼容旧配置）。
   */
  aliyun: {
    apiKey: '',
  },

  tts: {
    /** 是否允许机器人发语音 */
    enabled: true,
    /** 引擎：system（Windows 自带，离线免费）| aliyun（阿里云 qwen3-tts，音色多） */
    engine: 'system',
    /** 系统引擎音色（留空用系统默认） */
    systemVoice: '',
    /** 系统引擎语速，-10 ~ 10 */
    rate: 0,
    /** 系统引擎音量，0 ~ 100 */
    volume: 100,
    /** 阿里云音色 */
    aliyunVoice: 'Cherry',
    /** 阿里云模型 */
    aliyunModel: 'qwen3-tts-flash',
    /** 单次朗读的文本上限（字），过长就不朗读改为文字 */
    maxChars: 200,
    /** 让模型可以用文本协议 [voice:文本] 触发发声（兼容不支持工具调用的模型） */
    protocolFallback: true,
    /** 语音消息里是否附带文字（有些客户端会同时显示） */
    withText: false,
    /** 发语音后是否让模型再补一句话（更自然，多一次 AI 调用） */
    followUp: true,
  },

  asr: {
    /** 是否识别用户发来的语音（听懂语音） */
    enabled: true,
    /** 识别模型（实测该账号可用 qwen-audio-3.0-asr-flash） */
    model: 'qwen-audio-3.0-asr-flash',
    /** 识别请求超时（毫秒） */
    timeoutMs: 60000,
    /** 识别结果长度上限（字），异常长时截断，避免污染上下文 */
    maxChars: 200,
  },

  audio: {
    /**
     * 单条语音消息的时长上限（秒）。
     *
     * QQ 的语音消息不是任意长度都能发：超过平台限制会被拒，
     * 报「上传音频时长超过限制」。插件发整首歌（3~5 分钟）必然超限。
     *
     * 超限时程序会自动截取前 N 秒并告知用户，而不是直接失败。
     * 默认 60 秒是普遍可用的保守值；若确认账号支持更长可调大。
     */
    maxVoiceSeconds: 60,
  },

  /**
   * 人格库：可保存多套人设，按会话绑定。
   * 留空 activePersonaId 时使用 ai.systemPrompt（保持原有行为）。
   */
  personas: [],
  /** 当前默认人格 ID；会话可单独覆盖 */
  activePersonaId: '',

  // 表情包：AI 在回复里写 &&分类名&&，程序换成对应分类的表情图。
  // 默认关闭 —— 没装任何表情包时开着也没意义，反而会往提示词里塞空说明。
  meme: {
    enabled: false,
    /** 一条回复最多发几张，避免刷屏 */
    maxPerReply: 1,
    /** 是否也认 [分类]（方括号容易误伤正常文字，默认不认） */
    alternative: false,
    /** 是否清掉「填了但不存在的分类」标记（否则会被用户看到） */
    removeInvalid: true,
    /** 是否把可用分类注入系统提示词 */
    injectPrompt: true,
    /** 使用哪些资源包；空数组表示全部 */
    packs: [],
    /** 这些分类不参与随机 */
    excludeCategories: [],
  },

  /** 插件系统：自动扫描 plugins/ 目录 */
  plugins: {
    enabled: true,
    /** 禁用的插件名（目录名） */
    disabled: [],
    /**
     * Python 插件（本程序自己的协议，见 python/qqbot/__init__.py）。
     *
     * 注意：这不是 AstrBot 插件兼容层 —— 那些插件依赖 astrbot.api.*，
     * 本程序不提供那套框架，装了也跑不了（会在插件页明确提示）。
     */
    python: {
      enabled: true,
      /** 自定义 Python 解释器路径；留空则用共享 venv（data/pyenv），再不行用系统 python */
      pythonPath: '',
      /** 单次调用超时（毫秒）；超时会杀掉宿主并重启 */
      invokeTimeoutMs: 15000,
      /** 读到插件的 requirements.txt 是否自动 pip install */
      autoInstall: true,
    },
  },

  /** MCP：外部工具服务 */
  mcp: {
    enabled: false,
    /** 每项 { id, label, transport:'stdio'|'http', command, args, url, enabled } */
    servers: [],
    /** 工具调用总超时（毫秒） */
    timeoutMs: 30000,
  },

  /** 定时任务 */
  cron: {
    enabled: true,
    /** 每项 { id, label, spec, scope, targetId, prompt?, text?, enabled } */
    jobs: [],
  },

  /**
   * 访问控制：黑白名单与违禁词。
   * mode = off 不限制；allow 只允许名单内；deny 拒绝名单内。
   */
  access: {
    /** 名单生效范围：c2c 只看私聊，group 只看群，all 都看 */
    mode: 'off',
    /** 生效范围：all / group / c2c */
    scope: 'all',
    /** 名单（openid 或群 openid） */
    list: [],
    /** 违禁词：命中则不回复（可配置是拦截还是仅记录） */
    bannedWords: [],
    /** 命中违禁词时是否直接拦截（false = 只记日志照常回复） */
    blockBanned: true,
  },

  /** 知识库：文档导入 + 检索注入 */
  knowledge: {
    enabled: false,
    /** 每次提问注入多少条片段 */
    topK: 4,
    /** 片段最小相似度（0~1），低于此值不注入 */
    minScore: 0.15,
    /** 单个片段的字符上限 */
    chunkChars: 500,
    /** 注入内容的总字符上限，避免撑爆上下文 */
    maxInjectChars: 1500,
  },
  // 主动消息：让机器人在没人说话时自己开口。
  // 默认全关 —— 这个能力一旦配错（比如对陌生群发），后果比「不说话」严重得多。
  proactive: {
    enabled: false,
    /** 检查周期（秒） */
    tickSeconds: 30,
    friend: {
      enabled: false,
      /** 白名单：convId（c2c:xxx）或 targetId */
      targets: [],
      minMinutes: 30,
      maxMinutes: 900,
      maxUnanswered: 3,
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
      idleMinutes: 60,
      maxUnanswered: 2,
      quietHours: '1-7',
      prompt: [
        '群里已经安静一段时间了。你可以主动说点什么把话题带起来。',
        '要自然、简短，像群友随手发言，不要像主持人开场白。',
        '只输出你要说的话本身。',
      ].join('\n'),
    },
    maxChars: 120,
    withVoice: false,
  },
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深度合并：patch 覆盖 base，未提供的键保留默认值 */
export function deepMerge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** 把任意输入规整为合法配置（含类型纠正与边界收敛） */
export function normalizeConfig(raw) {
  const cfg = deepMerge(DEFAULT_CONFIG, raw ?? {});

  const port = Number(cfg.port);
  cfg.port = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_CONFIG.port;
  cfg.host = String(cfg.host || DEFAULT_CONFIG.host).trim() || DEFAULT_CONFIG.host;
  cfg.source = String(cfg.source ?? '');
  cfg.autoStart = Boolean(cfg.autoStart);

  cfg.bot.appId = String(cfg.bot.appId ?? '').trim();
  cfg.bot.appSecret = String(cfg.bot.appSecret ?? '').trim();
  cfg.bot.markdownSupport = Boolean(cfg.bot.markdownSupport);
  cfg.bot.sandbox = Boolean(cfg.bot.sandbox);
  const attempts = Number(cfg.bot.maxReconnectAttempts);
  cfg.bot.maxReconnectAttempts = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : -1;

  cfg.ai.enabled = Boolean(cfg.ai.enabled);
  cfg.ai.baseUrl = String(cfg.ai.baseUrl ?? '').trim().replace(/\/+$/, '');
  cfg.ai.apiKey = String(cfg.ai.apiKey ?? '').trim();
  cfg.ai.model = String(cfg.ai.model ?? '').trim();
  cfg.ai.systemPrompt = String(cfg.ai.systemPrompt ?? '');
  cfg.ai.temperature = clampNumber(cfg.ai.temperature, 0, 2, DEFAULT_CONFIG.ai.temperature);
  cfg.ai.maxTokens = clampNumber(cfg.ai.maxTokens, 1, 32000, DEFAULT_CONFIG.ai.maxTokens, true);
  cfg.ai.historyTurns = clampNumber(cfg.ai.historyTurns, 0, 50, DEFAULT_CONFIG.ai.historyTurns, true);
  cfg.ai.compress = Boolean(cfg.ai.compress);
  cfg.ai.compressThreshold = clampNumber(cfg.ai.compressThreshold, 2, 200, DEFAULT_CONFIG.ai.compressThreshold, true);
  cfg.ai.compressKeepRecent = clampNumber(cfg.ai.compressKeepRecent, 1, 100, DEFAULT_CONFIG.ai.compressKeepRecent, true);
  cfg.ai.compressMaxChars = clampNumber(cfg.ai.compressMaxChars, 100, 4000, DEFAULT_CONFIG.ai.compressMaxChars, true);
  // 保留轮数不能超过阈值，否则永远触发不了压缩
  if (cfg.ai.compressKeepRecent >= cfg.ai.compressThreshold) {
    cfg.ai.compressKeepRecent = Math.max(1, cfg.ai.compressThreshold - 1);
  }
  cfg.ai.timeoutMs = clampNumber(cfg.ai.timeoutMs, 1000, 300000, DEFAULT_CONFIG.ai.timeoutMs, true);

  // 备用通道：只保留「有地址或模型」的项，并清掉继承主通道后的空值
  cfg.ai.fallbacks = (Array.isArray(cfg.ai.fallbacks) ? cfg.ai.fallbacks : [])
    .filter((f) => f && typeof f === 'object')
    .slice(0, 5)
    .map((f, i) => ({
      label: String(f.label ?? '').trim().slice(0, 30) || `备用通道 ${i + 1}`,
      baseUrl: String(f.baseUrl ?? '').trim().replace(/\/+$/, ''),
      apiKey: String(f.apiKey ?? '').trim(),
      model: String(f.model ?? '').trim(),
    }))
    // 三项全空等于没配置，直接丢掉
    .filter((f) => f.baseUrl || f.apiKey || f.model);

  const VALID_FAILOVER = ['network', 'timeout', 'server', 'rate_limit', 'auth', 'protocol', 'unknown'];
  cfg.ai.failoverOn = (Array.isArray(cfg.ai.failoverOn) ? cfg.ai.failoverOn : DEFAULT_CONFIG.ai.failoverOn)
    .filter((k) => VALID_FAILOVER.includes(k));

  cfg.ai.usageTracking = Boolean(cfg.ai.usageTracking);
  cfg.ai.pricePromptPerK = clampNumber(cfg.ai.pricePromptPerK, 0, 10000, 0);
  cfg.ai.priceCompletionPerK = clampNumber(cfg.ai.priceCompletionPerK, 0, 10000, 0);

  for (const key of Object.keys(DEFAULT_CONFIG.behavior)) {
    if (typeof DEFAULT_CONFIG.behavior[key] === 'boolean') {
      cfg.behavior[key] = Boolean(cfg.behavior[key]);
    }
  }
  cfg.behavior.dedupWindowMs = clampNumber(cfg.behavior.dedupWindowMs, 0, 60000, 5000, true);
  cfg.behavior.maxReplyChars = clampNumber(cfg.behavior.maxReplyChars, 100, 4000, 1500, true);
  cfg.behavior.ratePerConv = clampNumber(cfg.behavior.ratePerConv, 0, 1000, 10, true);
  cfg.behavior.rateGlobal = clampNumber(cfg.behavior.rateGlobal, 0, 5000, 60, true);
  cfg.behavior.rateWindowSec = clampNumber(cfg.behavior.rateWindowSec, 5, 3600, 60, true);

  cfg.images.enabled = Boolean(cfg.images.enabled);
  cfg.images.engine = ['search', 'generate', 'auto'].includes(cfg.images.engine) ? cfg.images.engine : 'auto';
  cfg.images.source = ['auto', 'baidu', 'bing'].includes(cfg.images.source) ? cfg.images.source : 'auto';
  // QQ 平台图片上限 30MB，留出余量
  cfg.images.maxBytes = clampNumber(cfg.images.maxBytes, 64 * 1024, 25 * 1024 * 1024, 8 * 1024 * 1024, true);
  cfg.images.protocolFallback = Boolean(cfg.images.protocolFallback);
  cfg.images.followUp = Boolean(cfg.images.followUp);

  cfg.imageGen.model = String(cfg.imageGen.model ?? 'qwen-image-3.0') || 'qwen-image-3.0';
  cfg.imageGen.size = String(cfg.imageGen.size ?? '1024*1024') || '1024*1024';
  cfg.imageGen.timeoutMs = clampNumber(cfg.imageGen.timeoutMs, 10000, 600000, 120000, true);
  cfg.imageGen.fallbackToSearch = Boolean(cfg.imageGen.fallbackToSearch);
  cfg.imageGen.notifyWhileGenerating = Boolean(cfg.imageGen.notifyWhileGenerating);

  cfg.vision.enabled = Boolean(cfg.vision.enabled);
  // 转 base64 后体积会膨胀，上限别太大
  cfg.vision.maxBytes = clampNumber(cfg.vision.maxBytes, 64 * 1024, 10 * 1024 * 1024, 4 * 1024 * 1024, true);
  cfg.vision.maxImages = clampNumber(cfg.vision.maxImages, 0, 10, 3, true);

  cfg.aliyun.apiKey = String(cfg.aliyun?.apiKey ?? '').trim();

  cfg.tts.enabled = Boolean(cfg.tts.enabled);
  cfg.tts.engine = ['system', 'aliyun'].includes(cfg.tts.engine) ? cfg.tts.engine : 'system';
  cfg.tts.systemVoice = String(cfg.tts.systemVoice ?? '');
  cfg.tts.rate = clampNumber(cfg.tts.rate, -10, 10, 0, true);
  cfg.tts.volume = clampNumber(cfg.tts.volume, 0, 100, 100, true);
  // 模型必须是清单里的；不在清单里则回落到默认模型
  cfg.tts.aliyunModel = ALIYUN_MODELS.some((m) => m.id === cfg.tts.aliyunModel)
    ? String(cfg.tts.aliyunModel)
    : DEFAULT_ALIYUN_MODEL;
  // 音色必须属于所选模型（实测跨模型混用会被服务端拒绝），不匹配就自动修正
  cfg.tts.aliyunVoice = resolveVoice(cfg.tts.aliyunModel, cfg.tts.aliyunVoice)
    || ALIYUN_MODELS[0].voices[0].id;
  cfg.tts.maxChars = clampNumber(cfg.tts.maxChars, 20, 1000, 200, true);
  cfg.tts.protocolFallback = Boolean(cfg.tts.protocolFallback);
  cfg.tts.withText = Boolean(cfg.tts.withText);
  cfg.tts.followUp = Boolean(cfg.tts.followUp);

  cfg.asr.enabled = Boolean(cfg.asr.enabled);
  cfg.asr.model = String(cfg.asr.model ?? 'qwen-audio-3.0-asr-flash') || 'qwen-audio-3.0-asr-flash';
  cfg.asr.timeoutMs = clampNumber(cfg.asr.timeoutMs, 5000, 300000, 60000, true);
  cfg.asr.maxChars = clampNumber(cfg.asr.maxChars, 20, 2000, 200, true);

  // 语音时长上限：太小会让音频不可用，太大则会被平台拒收
  cfg.audio.maxVoiceSeconds = clampNumber(cfg.audio.maxVoiceSeconds, 5, 3600, 60, true);

  cfg.auth.enabled = Boolean(cfg.auth.enabled);
  cfg.auth.passwordHash = String(cfg.auth.passwordHash ?? '');
  cfg.auth.sessionHours = clampNumber(cfg.auth.sessionHours, 1, 720, 24, true);
  cfg.auth.maxFailures = clampNumber(cfg.auth.maxFailures, 1, 100, 5, true);
  cfg.auth.lockMinutes = clampNumber(cfg.auth.lockMinutes, 1, 1440, 10, true);

  // ---- 多提供商
  cfg.ai.providers = (Array.isArray(cfg.ai.providers) ? cfg.ai.providers : [])
    .filter((p) => p && typeof p === 'object')
    .slice(0, 20)
    .map((p, i) => ({
      id: String(p.id ?? '').trim() || `provider-${i + 1}`,
      label: String(p.label ?? '').trim().slice(0, 40) || `提供商 ${i + 1}`,
      baseUrl: String(p.baseUrl ?? '').trim().replace(/\/+$/, ''),
      apiKey: String(p.apiKey ?? '').trim(),
      model: String(p.model ?? '').trim(),
    }))
    // 没地址也没模型等于没配，丢掉
    .filter((p) => p.baseUrl || p.model);
  // 去重 id（保留第一个）
  {
    const seen = new Set();
    cfg.ai.providers = cfg.ai.providers.filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  }
  const validProviderIds = new Set(cfg.ai.providers.map((p) => p.id));
  cfg.ai.providerId = String(cfg.ai.providerId ?? '').trim();
  // 指向不存在的提供商时清空（回落到直连配置）
  if (cfg.ai.providerId && !validProviderIds.has(cfg.ai.providerId)) {
    cfg.ai.providerId = '';
  }

  // ---- 人格库
  cfg.personas = (Array.isArray(cfg.personas) ? cfg.personas : [])
    .filter((p) => p && typeof p === 'object')
    .slice(0, 50)
    .map((p, i) => {
      const pid = String(p.providerId ?? '').trim();
      return {
        id: String(p.id ?? '').trim() || `persona-${i + 1}`,
        // 名字不做兜底：没名字的人格无法在界面上辨认，直接丢弃（见下方 filter）
        name: String(p.name ?? '').trim().slice(0, 40),
        prompt: String(p.prompt ?? ''),
        // 可选：该人格默认用的提供商（留空或已删除则回落到全局）
        providerId: pid && validProviderIds.has(pid) ? pid : '',
        // 温度：-1 是「不覆盖全局」的哨兵值，必须原样保留。
        // 注意不能直接用 clampNumber(p.temperature, 0, 2, -1)：-1 是有限数值，
        // 会被 clamp 成 0，导致「留空跟随全局」变成「强制 0 度」。
        temperature: normalizePersonaTemperature(p.temperature),
      };
    })
    .filter((p) => p.name);
  {
    const seen = new Set();
    cfg.personas = cfg.personas.filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  }
  cfg.activePersonaId = String(cfg.activePersonaId ?? '').trim();
  if (cfg.activePersonaId && !cfg.personas.some((p) => p.id === cfg.activePersonaId)) {
    cfg.activePersonaId = '';
  }

  // ---- 插件
  cfg.plugins.enabled = Boolean(cfg.plugins.enabled);
  cfg.plugins.disabled = (Array.isArray(cfg.plugins.disabled) ? cfg.plugins.disabled : [])
    .map((n) => String(n ?? '').trim())
    .filter(Boolean)
    .slice(0, 200);

  // ---- Python 插件
  cfg.plugins.python.enabled = cfg.plugins.python.enabled !== false;
  cfg.plugins.python.pythonPath = String(cfg.plugins.python.pythonPath ?? '').trim().slice(0, 500);
  cfg.plugins.python.invokeTimeoutMs = clampNumber(
    cfg.plugins.python.invokeTimeoutMs, 1000, 300000, 15000, true,
  );
  cfg.plugins.python.autoInstall = cfg.plugins.python.autoInstall !== false;

  // ---- MCP
  cfg.mcp.enabled = Boolean(cfg.mcp.enabled);
  cfg.mcp.timeoutMs = clampNumber(cfg.mcp.timeoutMs, 1000, 300000, 30000, true);
  cfg.mcp.servers = (Array.isArray(cfg.mcp.servers) ? cfg.mcp.servers : [])
    .filter((s) => s && typeof s === 'object')
    .slice(0, 20)
    .map((s, i) => ({
      id: String(s.id ?? '').trim() || `mcp-${i + 1}`,
      label: String(s.label ?? '').trim().slice(0, 40) || `MCP ${i + 1}`,
      transport: ['stdio', 'http'].includes(s.transport) ? s.transport : 'stdio',
      command: String(s.command ?? '').trim(),
      args: (Array.isArray(s.args) ? s.args : []).map((a) => String(a ?? '')).slice(0, 50),
      url: String(s.url ?? '').trim(),
      enabled: s.enabled !== false,
    }))
    // stdio 需要 command，http 需要 url
    .filter((s) => (s.transport === 'stdio' ? s.command : s.url));

  // ---- 定时任务
  cfg.cron.enabled = Boolean(cfg.cron.enabled);
  cfg.cron.jobs = (Array.isArray(cfg.cron.jobs) ? cfg.cron.jobs : [])
    .filter((j) => j && typeof j === 'object')
    .slice(0, 100)
    .map((j, i) => ({
      id: String(j.id ?? '').trim() || `job-${i + 1}`,
      label: String(j.label ?? '').trim().slice(0, 60) || `任务 ${i + 1}`,
      spec: String(j.spec ?? '').trim(),
      scope: j.scope === 'group' ? 'group' : 'c2c',
      targetId: String(j.targetId ?? '').trim(),
      prompt: String(j.prompt ?? ''),
      text: String(j.text ?? ''),
      enabled: j.enabled !== false,
    }))
    // 没时间表达式或没目标就没意义
    .filter((j) => j.spec && j.targetId);

  // ---- 访问控制
  cfg.access.mode = ['off', 'allow', 'deny'].includes(cfg.access.mode) ? cfg.access.mode : 'off';
  cfg.access.scope = ['all', 'group', 'c2c'].includes(cfg.access.scope) ? cfg.access.scope : 'all';
  cfg.access.list = (Array.isArray(cfg.access.list) ? cfg.access.list : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .slice(0, 500);
  cfg.access.bannedWords = (Array.isArray(cfg.access.bannedWords) ? cfg.access.bannedWords : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean)
    .slice(0, 500);
  cfg.access.blockBanned = Boolean(cfg.access.blockBanned);

  // ---- 知识库
  cfg.knowledge.enabled = Boolean(cfg.knowledge.enabled);
  cfg.knowledge.topK = clampNumber(cfg.knowledge.topK, 1, 20, 4, true);
  cfg.knowledge.minScore = clampNumber(cfg.knowledge.minScore, 0, 1, 0.15);
  cfg.knowledge.chunkChars = clampNumber(cfg.knowledge.chunkChars, 100, 4000, 500, true);
  cfg.knowledge.maxInjectChars = clampNumber(cfg.knowledge.maxInjectChars, 200, 20000, 1500, true);

  // ---- 主动消息
  cfg.proactive.enabled = Boolean(cfg.proactive.enabled);
  cfg.proactive.tickSeconds = clampNumber(cfg.proactive.tickSeconds, 5, 3600, 30, true);
  cfg.proactive.maxChars = clampNumber(cfg.proactive.maxChars, 10, 2000, 120, true);
  cfg.proactive.withVoice = Boolean(cfg.proactive.withVoice);

  /** 白名单：convId（c2c:xxx / group:xxx）或裸 targetId，去重保序 */
  const normalizeTargets = (raw) => {
    const list = (Array.isArray(raw) ? raw : [])
      .map((s) => String(s ?? '').trim())
      .filter(Boolean);
    return [...new Set(list)].slice(0, 200);
  };

  /** 免打扰时段：只接受 'H-H'（0~24），其余一律视为不启用 */
  const normalizeQuiet = (raw) => {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    const m = text.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    if (!m) return '';
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start < 0 || start > 24 || end < 0 || end > 24) return '';
    if (start === end) return '';
    return `${start}-${end}`;
  };

  for (const key of ['friend', 'group']) {
    const sec = cfg.proactive[key];
    sec.enabled = Boolean(sec.enabled);
    sec.targets = normalizeTargets(sec.targets);
    sec.maxUnanswered = clampNumber(sec.maxUnanswered, 0, 100, key === 'friend' ? 3 : 2, true);
    sec.quietHours = normalizeQuiet(sec.quietHours);
    sec.prompt = String(sec.prompt ?? '').slice(0, 4000);
  }
  // 私聊是「每隔一段时间」，群聊是「安静多久」
  cfg.proactive.friend.minMinutes = clampNumber(cfg.proactive.friend.minMinutes, 1, 10080, 30, true);
  cfg.proactive.friend.maxMinutes = clampNumber(cfg.proactive.friend.maxMinutes, 1, 10080, 900, true);
  // 保证 min <= max，否则随机区间会退化成常量
  if (cfg.proactive.friend.minMinutes > cfg.proactive.friend.maxMinutes) {
    const t = cfg.proactive.friend.minMinutes;
    cfg.proactive.friend.minMinutes = cfg.proactive.friend.maxMinutes;
    cfg.proactive.friend.maxMinutes = t;
  }
  cfg.proactive.group.idleMinutes = clampNumber(cfg.proactive.group.idleMinutes, 1, 10080, 60, true);

  // ---- 表情包
  cfg.meme.enabled = Boolean(cfg.meme.enabled);
  cfg.meme.maxPerReply = clampNumber(cfg.meme.maxPerReply, 0, 5, 1, true);
  cfg.meme.alternative = Boolean(cfg.meme.alternative);
  cfg.meme.removeInvalid = cfg.meme.removeInvalid !== false;
  cfg.meme.injectPrompt = cfg.meme.injectPrompt !== false;
  /** 只留合法包 ID，去重保序 */
  cfg.meme.packs = [...new Set(
    (Array.isArray(cfg.meme.packs) ? cfg.meme.packs : [])
      .map((s) => String(s ?? '').trim())
      .filter((s) => /^[A-Za-z0-9._-]{1,64}$/.test(s) && !s.startsWith('.')),
  )].slice(0, 50);
  /** 排除分类：只留非空单段名 */
  cfg.meme.excludeCategories = [...new Set(
    (Array.isArray(cfg.meme.excludeCategories) ? cfg.meme.excludeCategories : [])
      .map((s) => String(s ?? '').trim())
      .filter((s) => s && !s.includes('/') && !s.includes('\\') && s !== '.' && s !== '..'),
  )].slice(0, 200);

  return cfg;
}

function clampNumber(value, min, max, fallback, integer = false) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : clamped;
}

/**
 * 人格温度的归一化。
 *
 * -1 在这里是哨兵值，表示「不覆盖全局温度」。
 * 不能直接用 clampNumber(value, 0, 2, -1)：-1 是有限数值，
 * 会被 clamp 成 0，于是「留空跟随全局」就变成「强制 0 度」，
 * 用户会以为设置没生效。
 */
function normalizePersonaTemperature(value) {
  if (value === undefined || value === null || value === '') return -1;
  const n = Number(value);
  if (!Number.isFinite(n)) return -1;
  if (n < 0) return -1;
  return Math.min(2, n);
}

/** 脱敏：保留头尾，中间打码 */
export function maskSecret(secret) {
  const s = String(secret ?? '');
  if (!s) return '';
  if (s.length <= 8) return '*'.repeat(s.length);
  return `${s.slice(0, 4)}${'*'.repeat(Math.min(12, s.length - 8))}${s.slice(-4)}`;
}

/** 取阿里云多模态（TTS / ASR / 生图）生效的 API Key：独立配置优先，留空回退到当前生效 AI 密钥 */
export function resolveAliyunApiKey(cfg) {
  return String(cfg?.aliyun?.apiKey ?? '').trim() || String(cfg?.ai?.apiKey ?? '').trim();
}

/** 只把「不敏感」的配置回给前端，密钥类字段一律替换为掩码 */
export function publicConfig(cfg) {
  return {
    ...cfg,
    bot: { ...cfg.bot, appSecret: '', appSecretMask: maskSecret(cfg.bot.appSecret), hasAppSecret: Boolean(cfg.bot.appSecret) },
    aliyun: {
      ...cfg.aliyun,
      apiKey: '',
      apiKeyMask: maskSecret(cfg.aliyun?.apiKey),
      hasApiKey: Boolean(cfg.aliyun?.apiKey),
    },
    ai: {
      ...cfg.ai,
      apiKey: '',
      apiKeyMask: maskSecret(cfg.ai.apiKey),
      hasApiKey: Boolean(cfg.ai.apiKey),
      // 备用通道里也有 apiKey，必须逐个脱敏，否则会明文回传给前端
      fallbacks: (Array.isArray(cfg.ai.fallbacks) ? cfg.ai.fallbacks : []).map((f) => ({
        ...f,
        apiKey: '',
        apiKeyMask: maskSecret(f.apiKey),
        hasApiKey: Boolean(f.apiKey),
      })),
      // 多提供商同样含 apiKey，一并脱敏
      providers: (Array.isArray(cfg.ai.providers) ? cfg.ai.providers : []).map((p) => ({
        ...p,
        apiKey: '',
        apiKeyMask: maskSecret(p.apiKey),
        hasApiKey: Boolean(p.apiKey),
      })),
    },
    // 密码摘要绝不能回传，只告诉前端「有没有设过密码」
    auth: { ...cfg.auth, passwordHash: '', hasPassword: Boolean(cfg.auth.passwordHash) },
  };
}