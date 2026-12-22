/**
 * 单个机器人的运行时管理：生命周期、事件转发、扫码绑定、主动发送。
 *
 * 只负责「与 QQ 平台打交道」，不含任何回复策略 —— 回复策略在 ReplyEngine 里。
 */
import { EventEmitter } from 'node:events';
import {
  QQBot,
  FileKVStore,
  kvSessionPersistence,
  MediaFileType,
} from '@tencent-connect/qqbot-nodejs';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import { DATA_DIR } from './config.mjs';
import { store } from './store.mjs';
import { toDataUrl } from './qr.mjs';
import { fromBotError, notConfigured, badRequest, ErrorCode, HttpError } from './errors.mjs';

const SANDBOX_BASE_URL = 'https://sandbox.api.sgroup.qq.com';
const USER_AGENT = 'qqbot-console/0.1.0';

const MEDIA_KINDS = {
  image: MediaFileType.IMAGE,
  voice: MediaFileType.VOICE,
  video: MediaFileType.VIDEO,
  file: MediaFileType.FILE,
};

/** 机器人状态机 */
export const BotState = {
  UNCONFIGURED: 'unconfigured',
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
};

export class BotManager extends EventEmitter {
  #bot = null;
  #abort = null;
  #startPromise = null;
  #state = BotState.STOPPED;
  #startedAt = 0;
  #lastError = null;
  #readyWaiters = [];

  /** 扫码绑定流程状态 */
  #bind = { status: 'idle', url: '', qr: '', error: '', appId: '' };
  #bindStop = null;

  constructor() {
    super();
    this.setMaxListeners(50);
  }

  // ------------------------------------------------------------ 状态

  getStatus() {
    const cfg = store.getConfig();
    const configured = Boolean(cfg.bot.appId && cfg.bot.appSecret);
    return {
      state: this.#resolveState(configured),
      configured,
      startedAt: this.#startedAt,
      uptimeMs: this.#startedAt ? Date.now() - this.#startedAt : 0,
      appId: cfg.bot.appId,
      sandbox: cfg.bot.sandbox,
      markdownSupport: cfg.bot.markdownSupport,
      lastError: this.#lastError ? { code: this.#lastError.code, message: this.#lastError.message } : null,
      bind: { ...this.#bind },
    };
  }

  #resolveState(configured) {
    const active = this.#state === BotState.RUNNING
      || this.#state === BotState.RECONNECTING
      || this.#state === BotState.STARTING;
    if (!configured && !active) return BotState.UNCONFIGURED;
    return this.#state;
  }

  #setState(state) {
    if (this.#state === state) return;
    this.#state = state;
    this.emit('status', this.getStatus());
  }

  #setLastError(err) {
    this.#lastError = err ? { code: err.code ?? ErrorCode.PLATFORM_ERROR, message: err.message } : null;
  }

  get isRunning() {
    return this.#state === BotState.RUNNING
      || this.#state === BotState.RECONNECTING
      || this.#state === BotState.STARTING;
  }

  /** 供 ReplyEngine / 控制台调用；未连接时抛 409 */
  requireBot() {
    if (!this.#bot || !this.isRunning) {
      throw new HttpError(409, ErrorCode.BOT_NOT_RUNNING, '机器人当前未连接，请先在控制台启动。');
    }
    return this.#bot;
  }

  // ------------------------------------------------------------ 生命周期

  async start({ waitReadyMs = 25000 } = {}) {
    if (this.isRunning) return { ready: true, status: this.getStatus() };

    const cfg = store.getConfig();
    if (!cfg.bot.appId || !cfg.bot.appSecret) {
      throw notConfigured('尚未绑定机器人：请先扫码绑定，或手动填写 AppID / AppSecret。');
    }

    await this.#teardown();

    const bot = new QQBot({
      appId: cfg.bot.appId,
      appSecret: cfg.bot.appSecret,
      accountId: cfg.bot.appId,
      markdownSupport: cfg.bot.markdownSupport,
      logger: this.#logger(),
      userAgent: USER_AGENT,
      baseUrl: cfg.bot.sandbox ? SANDBOX_BASE_URL : undefined,
      tokenPrefetch: 'sync',
      ...(cfg.bot.maxReconnectAttempts >= 1
        ? { reconnect: { maxAttempts: cfg.bot.maxReconnectAttempts } }
        : {}),
      sessionPersistence: kvSessionPersistence({
        store: new FileKVStore({ dir: DATA_DIR, fileName: 'session.json' }),
        accountId: cfg.bot.appId,
      }),
    });

    this.#bot = bot;
    this.#abort = new AbortController();
    this.#setLastError(null);
    this.#setState(BotState.STARTING);
    this.#wire(bot);

    this.#startPromise = bot
      .start(this.#abort.signal)
      .then(() => {
        // 正常返回只发生在 stop() / abort 之后
        if (this.#state !== BotState.STOPPED) this.#setState(BotState.STOPPED);
      })
      .catch((err) => {
        const mapped = fromBotError(err);
        this.#setLastError(mapped);
        this.#setState(BotState.ERROR);
        this.emit('log', { level: 'error', text: `启动失败：${mapped.message}` });
        this.emit('status', this.getStatus());
      });

    const ready = await this.#waitForReady(waitReadyMs);
    return { ready, status: this.getStatus() };
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  async stop() {
    const bot = this.#bot;
    try {
      this.#abort?.abort();
      bot?.stop();
    } catch { /* stop 失败也要继续清理 */ }
    await this.#teardown();
    this.#setState(BotState.STOPPED);
    return this.getStatus();
  }

  async #teardown() {
    const pending = this.#startPromise;
    this.#abort?.abort();
    if (pending) {
      // start() 的 promise 会在底层释放后自行 resolve，这里最多等一会儿
      await Promise.race([pending.catch(() => {}), delay(3000)]);
    }
    this.#bot = null;
    this.#abort = null;
    this.#startPromise = null;
    this.#startedAt = 0;
    this.#readyWaiters = [];
  }

  /** 等待 ready / 断开 / 超时；返回是否已就绪 */
  #waitForReady(timeoutMs) {
    if (this.#state === BotState.RUNNING) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#readyWaiters = this.#readyWaiters.filter((w) => w !== waiter);
        resolve(this.#state === BotState.RUNNING);
      }, timeoutMs);
      const waiter = (ok) => {
        clearTimeout(timer);
        resolve(ok || this.#state === BotState.RUNNING);
      };
      this.#readyWaiters.push(waiter);
    });
  }

  #flushReadyWaiters(ok) {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const resolve of waiters) resolve(ok);
  }

  #logger() {
    const emit = (level) => (msg, meta) => {
      const suffix = meta && Object.keys(meta).length ? ` ${safeJson(meta)}` : '';
      console[level === 'error' ? 'error' : 'log'](`[qqbot:${level}] ${msg}${suffix}`);
    };
    return { info: emit('info'), error: emit('error'), warn: emit('warn'), debug: () => {} };
  }

  #wire(bot) {
    bot.on('ready', () => {
      this.#startedAt = Date.now();
      this.#setState(BotState.RUNNING);
      this.#setLastError(null);
      this.emit('log', { level: 'info', text: '机器人已连接 QQ 网关' });
      this.emit('status', this.getStatus());
      this.#flushReadyWaiters(true);
    });

    bot.on('resumed', () => {
      // RESUMED（会话恢复）走的是这条分支，同样要记录启动时间，
      // 否则「运行时长」会一直是 0
      if (!this.#startedAt) this.#startedAt = Date.now();
      this.#setState(BotState.RUNNING);
      this.#setLastError(null);
      this.emit('log', { level: 'info', text: '会话已恢复（RESUMED）' });
      this.emit('status', this.getStatus());
      this.#flushReadyWaiters(true);
    });

    bot.on('disconnected', ({ code, reason, willReconnect } = {}) => {
      const text = `连接断开 code=${code ?? '未知'}${reason ? ` reason=${reason}` : ''} willReconnect=${Boolean(willReconnect)}`;
      this.emit('log', { level: 'warn', text });
      if (willReconnect) {
        this.#setState(BotState.RECONNECTING);
      } else {
        this.#setLastError({ code: ErrorCode.PLATFORM_ERROR, message: text });
        this.#setState(BotState.STOPPED);
      }
      this.#flushReadyWaiters(false);
    });

    bot.on('error', (err) => {
      this.#setLastError(fromBotError(err));
      this.emit('log', { level: 'error', text: `可恢复错误：${err?.message ?? err}` });
      this.emit('status', this.getStatus());
    });

    bot.on('message', (ctx, msg) => {
      this.emit('message', msg);
    });

    bot.on('interaction', (ctx, event) => {
      this.emit('interaction', event);
      bot.acknowledgeInteraction(event.id, 0).catch((err) => {
        this.emit('log', { level: 'error', text: `按钮回调 ACK 失败：${err?.message ?? err}` });
      });
    });
  }

  // ------------------------------------------------------------ 发送

  /** 被动回复（带 msgId）；返回 { id, timestamp, refIdx } */
  async sendReply(target, content, { markdown = false } = {}) {
    const bot = this.requireBot();
    const text = String(content ?? '');
    if (!text.trim()) throw badRequest('回复内容不能为空。');
    try {
      const res = markdown
        ? await bot.sendMarkdown(target, text)
        : await bot.sendText(target, text);
      return normalizeSendResult(res);
    } catch (err) {
      throw fromBotError(err);
    }
  }

  /** 控制台主动发送：按 scope/targetId 投递，可选 msgId 走被动回复窗口 */
  async sendMessage({ scope, targetId, content, msgId = '', markdown = false }) {
    const bot = this.requireBot();
    const target = requireTarget({ scope, targetId, msgId });
    const text = String(content ?? '');
    if (!text.trim()) throw badRequest('消息内容不能为空。');

    try {
      const res = markdown
        ? await bot.sendMarkdown(target, text)
        : await bot.sendText(target, text);
      return { ...normalizeSendResult(res), target };
    } catch (err) {
      throw fromBotError(err);
    }
  }

  /** 发送媒体：kind 决定 fileType，来源三选一（url / localPath / base64） */
  async sendMedia({ scope, targetId, msgId = '', kind, url, localPath, base64, content = '', fileName = '' }) {
    const bot = this.requireBot();
    const target = requireTarget({ scope, targetId, msgId });
    const fileType = MEDIA_KINDS[kind];
    if (!fileType) throw badRequest('kind 只能是 image / voice / video / file。');

    const source = pickMediaSource({ url, localPath, base64 });
    if (!source) throw badRequest('必须且只能提供一种媒体来源：url、localPath 或 base64。');

    try {
      const send = { image: bot.sendImage, voice: bot.sendVoice, video: bot.sendVideo, file: bot.sendFile }[kind];
      const res = await send.call(bot, target, source, {
        content: content || undefined,
        fileName: fileName || undefined,
      });
      const message = res?.message;
      return {
        id: message?.id ?? '',
        timestamp: message?.timestamp ?? Date.now(),
        upload: res?.upload ? { file_uuid: res.upload.file_uuid, ttl: res.upload.ttl } : null,
        target,
      };
    } catch (err) {
      throw fromBotError(err);
    }
  }

  /**
   * 直接用内存里的字节发送图片（供 AI 搜图后调用）。
   * 走 buffer → file_data base64 直传，不需要 URL，也不受 QQ 抓取白名单限制。
   */
  async sendImageBuffer(target, buffer, { content = '' } = {}) {
    const bot = this.requireBot();
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw badRequest('图片内容为空。');
    }
    try {
      const res = await bot.sendImage(target, { buffer }, { content: content || undefined });
      const message = res?.message;
      return {
        id: message?.id ?? '',
        timestamp: message?.timestamp ?? Date.now(),
        upload: res?.upload ? { file_uuid: res.upload.file_uuid, ttl: res.upload.ttl } : null,
      };
    } catch (err) {
      throw fromBotError(err);
    }
  }

  /**
   * 直接用内存里的 SILK 字节发送语音消息。
   * QQ 平台的语音消息只接受 SILK 编码，转换在 tts.mjs 里完成。
   */
  async sendVoiceBuffer(target, silkBuffer, { text = '' } = {}) {
    const bot = this.requireBot();
    if (!Buffer.isBuffer(silkBuffer) || silkBuffer.length === 0) {
      throw badRequest('语音内容为空。');
    }
    try {
      // 不能用 bot.sendVoice：它的第三参数签名只有 onProgress，
      // 传 text 会被无声丢弃，导致「设置里开了附带文字」却始终不生效。
      // sendMedia 支持 content，这里直接走它。
      const res = await bot.sendMedia({
        target,
        fileType: MediaFileType.VOICE,
        buffer: silkBuffer,
        ...(text ? { content: text } : {}),
      });
      const message = res?.message;
      return {
        id: message?.id ?? '',
        timestamp: message?.timestamp ?? Date.now(),
        upload: res?.upload ? { file_uuid: res.upload.file_uuid, ttl: res.upload.ttl } : null,
      };
    } catch (err) {
      throw fromBotError(err);
    }
  }

  /** 撤回自己发过的消息 */
  async recall({ scope, targetId, messageId }) {
    const bot = this.requireBot();
    if (!messageId) throw badRequest('messageId 不能为空。');
    try {
      await bot.recallMessage({ scope, targetId: String(targetId ?? '').trim() }, String(messageId));
      return { ok: true };
    } catch (err) {
      throw fromBotError(err);
    }
  }

  /** C2C 流式会话（仅私聊可用） */
  openStream(target) {
    return this.requireBot().openStream({ target });
  }

  /** 私聊「输入中」提示 */
  sendTyping(target, seconds = 30) {
    return this.requireBot().sendTyping(target, seconds);
  }

  // ------------------------------------------------------------ 扫码绑定

  getBind() {
    return { ...this.#bind };
  }

  /**
   * 启动扫码绑定：返回的 `qr` 是 PNG data URL，前端直接展示。
   * 用户用手机 QQ 扫码后，AppID / AppSecret 自动写入配置。
   */
  async startBind() {
    if (this.#bind.status === 'waiting') return this.getBind();

    this.#bind = { status: 'waiting', url: '', qr: '', error: '', appId: '' };

    this.#bindStop = startQrConnect(
      {
        onSuccess: (credentials) => {
          const cred = credentials[0];
          if (!cred?.appId || !cred?.appSecret) {
            this.#bind = { ...this.#bind, status: 'failed', error: '绑定结果缺少 AppID / AppSecret' };
            this.emit('bind', this.getBind());
            return;
          }
          store.updateConfig({ bot: { appId: cred.appId, appSecret: cred.appSecret } });
          this.#bind = { ...this.#bind, status: 'success', appId: cred.appId, error: '' };
          this.emit('bind', this.getBind());
          this.emit('status', this.getStatus());
          this.emit('log', { level: 'info', text: `扫码绑定成功：AppID ${cred.appId}` });
        },
        onFailure: (err) => {
          const message = err?.message ?? String(err);
          const cancelled = message === '已取消';
          this.#bind = { ...this.#bind, status: cancelled ? 'cancelled' : 'failed', error: cancelled ? '' : message };
          this.emit('bind', this.getBind());
          if (!cancelled) this.emit('log', { level: 'error', text: `扫码绑定失败：${message}` });
        },
        onQrDisplayed: (url) => {
          this.#bind = { ...this.#bind, status: 'waiting', url, error: '' };
          this.emit('bind', this.getBind());
          void this.#renderQr(url);
        },
        onQrExpired: () => {
          this.#bind = { ...this.#bind, status: 'waiting', error: '二维码已过期，已自动刷新' };
          this.emit('bind', this.getBind());
        },
      },
      { displayQrCodeToConsole: false, source: store.getConfig().source },
    );

    return this.#waitFirstQr(5000);
  }

  cancelBind() {
    try {
      this.#bindStop?.();
    } catch { /* 忽略 */ }
    this.#bindStop = null;
    if (this.#bind.status === 'waiting') {
      this.#bind = { ...this.#bind, status: 'cancelled' };
      this.emit('bind', this.getBind());
    }
    return this.getBind();
  }

  /** 等到二维码图片就绪（或流程结束 / 超时），让调用方一次拿到图片 */
  #waitFirstQr(timeoutMs) {
    if (this.#bind.qr) return Promise.resolve(this.getBind());
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.off('bind', onBind);
        resolve(this.getBind());
      };
      const onBind = (b) => {
        if (b.qr || b.status !== 'waiting') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.on('bind', onBind);
    });
  }

  async #renderQr(url) {
    const qr = await this.#safeQr(url);
    // 渲染期间可能已刷新出新二维码，旧图不能覆盖
    if (this.#bind.url !== url) return;
    this.#bind = { ...this.#bind, qr };
    this.emit('bind', this.getBind());
  }

  async #safeQr(url) {
    try {
      return await toDataUrl(url);
    } catch (err) {
      this.emit('log', { level: 'error', text: `二维码渲染失败：${err?.message ?? err}` });
      return '';
    }
  }
}

// ------------------------------------------------------------ 工具函数

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '{}';
  }
}

function requireTarget({ scope, targetId, msgId = '' }) {
  if (scope !== 'c2c' && scope !== 'group') {
    throw badRequest('scope 只能是 c2c（私聊）或 group（群聊）。');
  }
  const id = String(targetId ?? '').trim();
  if (!id) throw badRequest('targetId 不能为空：私聊填用户 openid，群聊填群 openid。');
  return { scope, targetId: id, ...(msgId ? { msgId: String(msgId) } : {}) };
}

function normalizeSendResult(res) {
  return {
    id: res?.id ?? '',
    timestamp: res?.timestamp ?? Date.now(),
    refIdx: res?.ext_info?.ref_idx ?? '',
  };
}

/** 三选一：多给或都不给都视为参数错误 */
function pickMediaSource({ url, localPath, base64 }) {
  const provided = [
    url ? { url: String(url).trim() } : null,
    localPath ? { localPath: String(localPath).trim() } : null,
    base64 ? { buffer: Buffer.from(stripDataUrl(String(base64)), 'base64') } : null,
  ].filter(Boolean);
  return provided.length === 1 ? provided[0] : null;
}

/** 允许前端直接传 data URL，这里剥掉前缀 */
function stripDataUrl(input) {
  const comma = input.indexOf('base64,');
  return comma >= 0 ? input.slice(comma + 7) : input;
}