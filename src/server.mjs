/**
 * 控制台 HTTP 服务：静态资源 + REST API + SSE 实时事件。
 *
 * 这是本地工具，不做账号鉴权，但保留本地服务应有的最小防护：
 *   - 严格 CSP（前端不写内联脚本）
 *   - Host / Origin 校验，阻断 DNS rebinding 与跨站请求
 *   - 密钥类字段永不回传明文（见 config.publicConfig）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_DIR, publicConfig } from './config.mjs';
import { store } from './store.mjs';
import { HttpError, ErrorCode, badRequest, toHttpError, fromAiError } from './errors.mjs';
import { describeTtsError, ALIYUN_VOICES, ALIYUN_MODELS } from './tts.mjs';
import { validateCron, describeCron } from './cron.mjs';
import { ASR_MODELS, describeAsrError } from './asr.mjs';
import { IMAGE_GEN_MODELS, IMAGE_GEN_SIZES, describeImageGenError, endpointForModel } from './imagegen.mjs';
import { sniffImageType } from './image.mjs';
import { AuthManager, AuthError, SESSION_COOKIE, buildSessionCookie, assertAuthUsable } from './auth.mjs';
import { APP_VERSION, APP_VERSION_FULL } from './version.mjs';
import { installFromGitHub, listInstalledDirs, parseRepoUrl } from './plugin-install.mjs';
import { listPriceTemplates, findPriceTemplate, describePrice, toPerK, PRICE_SOURCE } from './pricing.mjs';
import { AiClient } from './ai.mjs';

/** 路由返回它表示「响应已经自己写过了」，不要再包 JSON */
const SENT = Symbol('response-already-sent');

/** 请求体上限：本地控制台用不到大 body */
const MAX_BODY_BYTES = 1024 * 1024;
/** SSE 心跳间隔 */
const SSE_HEARTBEAT_MS = 25000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

export function createConsoleServer({ botManager, aiClient, ttsClient, asrClient, imageGenClient, playground: playgroundImpl, pluginManager: pluginManagerImpl, mcpManager: mcpManagerImpl, knowledgeBase: knowledgeBaseImpl, getCronScheduler, proactiveChat: proactiveChatImpl, memeLibrary: memeLibraryImpl, engine }) {
  /** 对话窗口（沙盒）；未装配时相关接口返回 409 */
  const playground = playgroundImpl ?? null;
  /** 插件管理器；未装配时插件接口返回 409 */
  const pluginManager = pluginManagerImpl ?? null;
  /** MCP 管理器；未装配时 MCP 接口返回 409 */
  const mcpManager = mcpManagerImpl ?? null;
  /** 知识库；未装配时知识库接口返回 409 */
  const knowledgeBase = knowledgeBaseImpl ?? null;
  /** 主动消息；未装配时相关接口返回 409 */
  const proactiveChat = proactiveChatImpl ?? null;
  /** 表情包库；未装配时表情接口返回 409 */
  const memeLibrary = memeLibraryImpl ?? null;
  /**
   * 定时任务调度器用 getter 注入：
   * 调度器需要 consoleServer.broadcast（运行时回调），而控制台又要暴露调度器接口
   * —— 用 getter 打断这层循环，避免顺序耦合。
   */
  const cronOf = () => (typeof getCronScheduler === 'function' ? getCronScheduler() : null);
  const requirePlayground = () => {
    if (!playground) {
      throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '对话窗口未启用。');
    }
    return playground;
  };
  /** SSE 订阅者 */
  const subscribers = new Set();
  /** 各事件类型的最新值：新连接立刻回放，避免前端空等 */
  const latest = new Map();

  /** 控制台登录鉴权（默认关闭；监听非本机地址时强制要求开启） */
  const authManager = new AuthManager(() => store.getConfig());

  /** 这些路径不需要登录（登录页自身与登录接口） */
  const AUTH_EXEMPT = new Set([
    'GET /api/auth/status',
    'POST /api/auth/login',
    'POST /api/auth/logout',
  ]);

  // ---------------------------------------------------------- 事件汇聚

  const broadcast = (type, data) => {
    latest.set(type, data);
    const frame = `event: ${type}\ndata: ${safeStringify(data)}\n\n`;
    for (const res of subscribers) {
      try {
        res.write(frame);
      } catch {
        subscribers.delete(res);
      }
    }
  };

  botManager.on('status', (status) => broadcast('status', status));
  botManager.on('bind', (bind) => broadcast('bind', bind));
  botManager.on('log', (entry) => broadcast('log', { ...entry, at: Date.now() }));
  botManager.on('interaction', (event) => {
    broadcast('interaction', {
      id: event?.id,
      buttonId: event?.data?.resolved?.button_id ?? '',
      buttonData: event?.data?.resolved?.button_data ?? '',
      userOpenid: event?.user_openid ?? '',
      groupOpenid: event?.group_openid ?? '',
    });
  });

  // ---------------------------------------------------------- 路由表

  const routes = [
    // ---------------------------------------------------------- 登录鉴权
    ['GET', '/api/auth/status', ({ req }) => {
      const state = authManager.state();
      let loggedIn = false;
      if (state.required) {
        try {
          authManager.check(req);
          loggedIn = true;
        } catch {
          loggedIn = false;
        }
      }
      return { ...state, loggedIn };
    }],

    ['POST', '/api/auth/login', ({ body, req, res }) => {
      const password = String(body?.password ?? '');
      try {
        const session = authManager.login(req, password);
        res.setHeader('set-cookie', buildSessionCookie(session.token, { maxAgeSec: session.maxAgeSec }));
        return { ok: true, expiresAt: session.expiresAt };
      } catch (err) {
        if (err instanceof AuthError) {
          const status = err.kind === 'locked' ? 429 : 401;
          if (err.retryAfterSec > 0) res.setHeader('retry-after', String(err.retryAfterSec));
          throw new HttpError(status, ErrorCode.BAD_REQUEST, err.message);
        }
        throw err;
      }
    }],

    ['POST', '/api/auth/logout', ({ req, res }) => {
      authManager.logout(req);
      res.setHeader('set-cookie', buildSessionCookie('', { maxAgeSec: 0 }));
      return { ok: true };
    }],

    ['POST', '/api/auth/password', ({ body }) => {
      const password = String(body?.password ?? '');
      const confirm = body?.confirm === undefined ? password : String(body.confirm);
      if (password !== confirm) throw badRequest('两次输入的密码不一致');
      if (password.length < 6) throw badRequest('密码至少 6 位');

      let hash;
      try {
        hash = authManager.setPassword(password);
      } catch (err) {
        throw badRequest(err?.message ?? '设置密码失败');
      }
      store.updateConfig({ auth: { passwordHash: hash } });
      return { ok: true, auth: authManager.state() };
    }],

    ['GET', '/api/status', () => ({ status: botManager.getStatus(), bind: botManager.getBind(), version: APP_VERSION, versionFull: APP_VERSION_FULL })],

    // AI 用量统计（token 与费用估算）
    ['GET', '/api/usage', ({ query }) => {
      const days = query.get('days') ?? 7;
      return { usage: store.usageSummary(days) };
    }],
    ['DELETE', '/api/usage', () => {
      store.clearUsage();
      return { ok: true };
    }],

    ['GET', '/api/config', () => ({ config: publicConfig(store.getConfig()) })],
    ['PUT', '/api/config', ({ body }) => ({ config: publicConfig(store.updateConfig(sanitizeConfigPatch(body))) })],
    ['POST', '/api/config/reset', ({ body }) => ({ config: publicConfig(store.resetConfig(pickConfigOverrides(body))) })],

    // 配置版本：自动快照在每次改动前生成，这里提供查看与回滚
    ['GET', '/api/config/history', () => ({ snapshots: store.listConfigSnapshots() })],
    ['POST', '/api/config/history', ({ body }) => {
      const reason = String(body?.reason ?? 'manual').slice(0, 20) || 'manual';
      const result = store.createConfigSnapshot(reason);
      if (!result.ok) throw badRequest(`创建快照失败：${result.error ?? '未知原因'}`);
      return { ok: true, skipped: Boolean(result.skipped), file: result.file };
    }],
    ['POST', '/api/config/restore', ({ body }) => {
      const file = String(body?.file ?? '').trim();
      if (!file) throw badRequest('缺少快照文件名（file）');
      const result = store.restoreConfigSnapshot(file);
      if (!result.ok) throw badRequest(result.error ?? '回滚失败');
      return { ok: true, config: publicConfig(result.config) };
    }],

    ['POST', '/api/bot/credentials', ({ body }) => {
      const appId = String(body?.appId ?? '').trim();
      const appSecret = String(body?.appSecret ?? '').trim();
      if (!appId || !appSecret) throw badRequest('appId 与 appSecret 都必须填写。');
      store.updateConfig({ bot: { appId, appSecret } });
      return { ok: true, status: botManager.getStatus() };
    }],
    ['POST', '/api/bot/start', async () => {
      const result = await botManager.start();
      return { ok: true, ...result };
    }],
    ['POST', '/api/bot/stop', async () => ({ ok: true, status: await botManager.stop() })],
    ['POST', '/api/bot/restart', async () => {
      const result = await botManager.restart();
      return { ok: true, ...result };
    }],

    ['POST', '/api/bind/start', async () => ({ bind: await botManager.startBind() })],
    ['POST', '/api/bind/cancel', () => ({ bind: botManager.cancelBind() })],

    ['GET', '/api/messages', ({ query }) => {
      const result = store.queryMessages({
        limit: query.get('limit') ?? 200,
        offset: query.get('offset') ?? 0,
        q: query.get('q') ?? '',
        direction: query.get('direction') ?? '',
      });
      // messages 保持是数组（兼容既有前端与测试），额外给出分页信息
      return { messages: result.messages, total: result.total, hasMore: result.hasMore };
    }],
    ['DELETE', '/api/messages', () => {
      store.clearMessages();
      broadcast('messages-cleared', { at: Date.now() });
      return { ok: true };
    }],

    ['GET', '/api/conversations', () => ({
      conversations: store.getConversations().map((c) => ({
        ...c,
        overrides: store.getConvOverrides(c.id),
      })),
    })],
    ['GET', '/api/conversations/history', ({ query }) => {
      const id = query.get('id') ?? '';
      if (!id) throw badRequest('缺少 id 参数。');
      return { id, history: store.getHistory(id) };
    }],
    // 会话级配置：让不同群/私聊用不同模型、人格或开关
    ['GET', '/api/conversations/overrides', ({ query }) => {
      const id = query.get('id') ?? '';
      if (!id) throw badRequest('缺少 id 参数。');
      return { id, overrides: store.getConvOverrides(id), effective: publicConfig(store.getEffectiveConfig(id)) };
    }],
    ['PUT', '/api/conversations/overrides', ({ body }) => {
      const id = String(body?.id ?? '').trim();
      if (!id) throw badRequest('缺少会话 id。');
      const patch = body?.overrides;
      if (patch !== null && (typeof patch !== 'object' || Array.isArray(patch))) {
        throw badRequest('overrides 必须是对象或 null。');
      }
      // 只允许覆盖这些段：避免误改 bot/auth 等全局安全设置
      const ALLOWED = ['ai', 'behavior', 'images', 'imageGen', 'vision', 'tts', 'asr', 'activePersonaId'];
      const clean = {};
      for (const [k, v] of Object.entries(patch ?? {})) {
        if (ALLOWED.includes(k)) clean[k] = v;
      }
      store.setConvOverrides(id, Object.keys(clean).length > 0 ? clean : null);
      broadcast('conversation', { id });
      return { ok: true, id, overrides: store.getConvOverrides(id) };
    }],
    ['DELETE', '/api/conversations', ({ query }) => {
      const id = query.get('id') ?? '';
      const ok = store.clearHistory(id);
      if (id) broadcast('conversation', { id });
      return { ok };
    }],

    ['POST', '/api/send', async ({ body }) => {
      const result = await botManager.sendMessage({
        scope: body?.scope,
        targetId: body?.targetId,
        msgId: body?.msgId ?? '',
        content: body?.content,
        markdown: Boolean(body?.markdown),
      });
      const record = {
        direction: 'out',
        scope: result.target.scope,
        targetId: result.target.targetId,
        messageId: result.id,
        content: String(body?.content ?? ''),
        mode: 'manual',
        convId: `${result.target.scope}:${result.target.targetId}`,
      };
      store.logMessage(record);
      broadcast('message', record);
      return { ok: true, message: result };
    }],

    ['POST', '/api/send-media', async ({ body }) => {
      const result = await botManager.sendMedia({
        scope: body?.scope,
        targetId: body?.targetId,
        msgId: body?.msgId ?? '',
        kind: body?.kind,
        url: body?.url,
        localPath: body?.localPath,
        base64: body?.base64,
        content: body?.content ?? '',
        fileName: body?.fileName ?? '',
      });
      const record = {
        direction: 'out',
        scope: result.target.scope,
        targetId: result.target.targetId,
        messageId: result.id,
        content: String(body?.content ?? '') || `[${body?.kind ?? 'media'}]`,
        mode: 'media',
        convId: `${result.target.scope}:${result.target.targetId}`,
      };
      store.logMessage(record);
      broadcast('message', record);
      return { ok: true, message: result };
    }],

    ['POST', '/api/recall', async ({ body }) => ({
      ok: true,
      result: await botManager.recall({
        scope: body?.scope,
        targetId: body?.targetId,
        messageId: body?.messageId,
      }),
    })],

    ['POST', '/api/ai/test', async ({ body }) => {
      // 关键：这里必须用「与真实回复完全相同」的配置。
      // 之前用 store.getConfig().ai（原始配置），而回复链路用的是
      // getEffectiveConfig()（提供商展开后）—— 用户在「提供商」页加了 provider 后，
      // 测试走的是一条地址、回复走的是另一条，于是「测试正常、聊天 404」。
      //
      // 注意仍复用注入的 aiClient（而不是 new 一个），否则测试里替换的 mock 会被绕过。
      const eff = store.getEffectiveConfig();
      const usable = typeof aiClient.configuredFor === 'function'
        ? aiClient.configuredFor(eff.ai)
        : aiClient.configured;
      if (!usable) {
        const missing = typeof aiClient.describeMissingFor === 'function'
          ? aiClient.describeMissingFor(eff.ai)
          : aiClient.describeMissing();
        throw new HttpError(409, ErrorCode.NOT_CONFIGURED, `AI 未配置完整：${missing.join('、')}`);
      }

      const prompt = String(body?.message ?? '').trim() || '请回复"连通正常"四个字。';
      const endpoint = `${String(eff.ai.baseUrl ?? '').replace(/\/+$/, '')}/chat/completions`;
      const started = Date.now();

      try {
        const { content } = await aiClient.chat({
          messages: [{ role: 'user', content: prompt }],
          cfg: eff.ai,
        });
        return {
          ok: true,
          reply: content,
          latencyMs: Date.now() - started,
          model: eff.ai.model,
          // 一并回传实际请求的地址，便于用户核对（404 多半是地址不对）
          endpoint,
          provider: eff.ai.providerId
            ? (eff.ai.providers ?? []).find((p) => p.id === eff.ai.providerId)?.label ?? eff.ai.providerId
            : '',
        };
      } catch (err) {
        // 404 通常是 baseUrl 配错（少了 /v1 之类）。这类错误对用户最需要的是
        // 「你到底请求了哪个地址」，单独给一句提示；其余错误沿用统一映射契约
        // （上游 5xx → 502 AI_UPSTREAM、鉴权 → AI_AUTH 等），不直接把上游码透传。
        if (err?.status === 404) {
          throw new HttpError(
            404,
            ErrorCode.AI_UPSTREAM,
            `${err?.message ?? err}\n请求地址：${endpoint}`
            + '\n提示：404 通常是 baseUrl 不对——多数 OpenAI 兼容服务的地址需要带 /v1 后缀。'
            + (eff.ai.providerId ? `\n当前使用的是提供商「${eff.ai.providerId}」，请检查它的 Base URL。` : ''),
          );
        }
        throw fromAiError(err);
      }
    }],

    // 参考价模板：前端用它做「选模型自动填价」
    ['GET', '/api/pricing/templates', () => ({
      source: PRICE_SOURCE,
      // 模板里的价格单位是「元 / 百万 tokens」，换算由前端调用 /api/pricing/match 完成，
      // 避免前端自己算错 1000 倍。
      templates: listPriceTemplates(),
      current: store.getEffectiveConfig().ai.model ?? '',
      currentPrice: {
        promptPerK: store.getEffectiveConfig().ai.pricePromptPerK ?? 0,
        completionPerK: store.getEffectiveConfig().ai.priceCompletionPerK ?? 0,
      },
    })],

    // 按模型名匹配参考价，返回「已换算成 元/千 tokens」的数值
    ['POST', '/api/pricing/match', ({ body }) => {
      const model = String(body?.model ?? '').trim();
      if (!model) throw badRequest('缺少模型名（model）。');
      const entry = findPriceTemplate(model);
      if (!entry) return { ok: true, matched: false };
      return {
        ok: true,
        matched: true,
        model: entry.model,
        // 原样返回「元/百万」便于界面展示，
        // 同时给出「元/千」供直接写入配置
        perM: { input: entry.input, output: entry.output, cachedInput: entry.cachedInput ?? null },
        perK: { promptPerK: toPerK(entry.input), completionPerK: toPerK(entry.output) },
        note: entry.note ?? '',
        alt: entry.alt ?? null,
        description: describePrice(entry),
      };
    }],

    // ---------------------------------------------------------- 语音

    // ---------------------------------------------------------- AI 画图

    ['GET', '/api/imagegen/models', () => ({
      models: IMAGE_GEN_MODELS,
      sizes: IMAGE_GEN_SIZES,
      default: store.getConfig().imageGen?.model ?? IMAGE_GEN_MODELS[0].id,
      enabled: Boolean(store.getConfig().images?.enabled),
      engine: store.getConfig().images?.engine ?? 'auto',
      // 画图复用有效配置（默认提供商优先，否则直连配置）中的 API Key
      hasApiKey: Boolean(String(store.getEffectiveConfig().aliyun?.apiKey ?? '').trim() || String(store.getEffectiveConfig().ai?.apiKey ?? '').trim()),
      hasAliyunKey: Boolean(store.getConfig().aliyun?.apiKey),
    })],

    ['POST', '/api/imagegen/test', async ({ body }) => {
      if (!imageGenClient) {
        throw new HttpError(409, ErrorCode.NOT_CONFIGURED, 'AI 画图未装配。');
      }
      const cfg = store.getConfig().imageGen ?? {};
      const prompt = String(body?.prompt ?? '').trim();
      if (!prompt) throw badRequest('请提供要画的画面描述（prompt）');

      const model = String(body?.model ?? '').trim() || cfg.model;
      const started = Date.now();
      try {
        const image = await imageGenClient.generate(prompt, {
          model,
          size: body?.size ? String(body.size) : cfg.size,
          timeoutMs: cfg.timeoutMs,
        });
        return {
          ok: true,
          model: image.model,
          endpoint: endpointForModel(image.model),
          bytes: image.bytes,
          contentType: image.contentType,
          latencyMs: Date.now() - started,
          // 直接给前端可显示的 data URL，省去再取一次
          dataUrl: `data:${image.contentType};base64,${image.buffer.toString('base64')}`,
        };
      } catch (err) {
        // 试画失败要把可读原因回给前端
        throw new HttpError(502, ErrorCode.UPSTREAM, describeImageGenError(err), err?.message ?? '');
      }
    }],

    // ---------------------------------------------------------- 语音识别

    ['GET', '/api/asr/models', () => ({
      models: ASR_MODELS,
      default: store.getConfig().asr?.model ?? ASR_MODELS[0].id,
      enabled: Boolean(store.getConfig().asr?.enabled),
      // 阿里云 ASR 复用有效配置（默认提供商优先，否则直连配置）中的 API Key
      hasApiKey: Boolean(String(store.getEffectiveConfig().aliyun?.apiKey ?? '').trim() || String(store.getEffectiveConfig().ai?.apiKey ?? '').trim()),
      hasAliyunKey: Boolean(store.getConfig().aliyun?.apiKey),
    })],

    ['POST', '/api/asr/test', async ({ body }) => {
      if (!asrClient) {
        throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '语音识别未装配。');
      }
      const cfg = store.getConfig().asr ?? {};
      if (!cfg.enabled) {
        throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '语音识别当前已关闭。');
      }

      // 允许直接传音频 URL 测试（QQ 语音或任意公网音频）
      const url = String(body?.url ?? '').trim();
      if (!url) {
        throw badRequest('请提供要识别的音频地址（url）');
      }

      const started = Date.now();
      try {
        const result = await asrClient.transcribe(
          {
            url,
            content_type: body?.contentType ? String(body.contentType) : 'voice',
            filename: body?.filename ? String(body.filename) : '',
            asr_refer_text: body?.asrReferText ? String(body.asrReferText) : undefined,
          },
          { model: body?.model || cfg.model },
        );
        return {
          ok: true,
          text: result.text,
          source: result.source,
          latencyMs: Date.now() - started,
          detail: result.detail ?? '',
        };
      } catch (err) {
        // 试听失败要把可读原因回给前端
        throw new HttpError(502, ErrorCode.UPSTREAM, describeAsrError(err), err?.message ?? '');
      }
    }],

    ['GET', '/api/tts/voices', async () => {
      if (!ttsClient) {
        return { engines: [], system: [], aliyun: [], reason: 'TTS 未装配' };
      }
      let system = [];
      let systemError = '';
      try {
        system = await ttsClient.listSystemVoices();
      } catch (err) {
        systemError = err?.message ?? String(err);
      }
      const availability = await ttsClient.available().catch(() => ({ ok: false, reason: '检测失败' }));
      return {
        engines: ['system', 'aliyun'],
        system,
        systemError,
        aliyun: ALIYUN_VOICES,
        aliyunModels: ALIYUN_MODELS,
        platform: process.platform,
        available: availability,
      };
    }],

    ['POST', '/api/tts/preview', async ({ body, res }) => {
      if (!ttsClient) {
        throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '语音功能未装配。');
      }
      const text = String(body?.text ?? '').trim() || '你好，这是一段试听语音。';
      const engine = String(body?.engine ?? store.getConfig().tts.engine ?? 'system');
      const voice = body?.voice ? String(body.voice) : undefined;

      let result;
      try {
        result = await ttsClient.preview(text, {
          engine,
          voice,
          rate: body?.rate,
          volume: body?.volume,
          model: body?.model,
        });
      } catch (err) {
        // 试听失败要把可读原因回给前端
        throw new HttpError(502, ErrorCode.UPSTREAM, describeTtsError(err), err?.message ?? '');
      }

      // 浏览器放不了 SILK，试听直接回原始音频（WAV/MP3）
      res.writeHead(200, {
        'content-type': result.format === 'mp3' ? 'audio/mpeg' : 'audio/wav',
        'content-length': result.buffer.length,
        'cache-control': 'no-store',
        'x-tts-engine': result.engine,
        'x-tts-voice': encodeURIComponent(result.voice ?? ''),
      });
      res.end(result.buffer);
      return SENT;
    }],

    // ---------------------------------------------------------- 对话窗口（沙盒）

    ['POST', '/api/playground/send', async ({ body }) => {
      const pg = requirePlayground();
      try {
        const result = await pg.send({
          kind: body?.kind,
          content: body?.content,
          senderName: body?.senderName,
          attachments: body?.attachments,
        });
        return { ok: true, ...result, stats: pg.stats() };
      } catch (err) {
        throw badRequest(err?.message ?? String(err));
      }
    }],

    ['POST', '/api/playground/clear', () => {
      const pg = requirePlayground();
      pg.clear();
      return { ok: true, stats: pg.stats() };
    }],

    ['GET', '/api/playground/state', () => {
      if (!playground) return { available: false };
      return {
        available: true,
        stats: playground.stats(),
        conversations: playground.getConversations(),
        sent: playground.listSent(),
      };
    }],

    ['GET', '/api/playground/history', ({ query }) => {
      const pg = requirePlayground();
      const id = query.get('id') ?? '';
      if (!id) throw badRequest('缺少 id 参数。');
      return { id, history: pg.getHistory(id) };
    }],

    ['GET', '/api/playground/messages', ({ query }) => {
      const pg = requirePlayground();
      return { messages: pg.listMessages({ limit: query.get('limit') ?? 200 }) };
    }],

    ['GET', '/api/playground/buffer', async ({ query, res }) => {
      const pg = requirePlayground();
      const seq = Number(query.get('seq'));
      const item = pg.listSent().find((s) => s.seq === seq);
      if (!item) throw new HttpError(404, ErrorCode.NOT_FOUND, '没有这条内容。');
      const buffer = pg.getBuffer(seq);
      if (!buffer) throw new HttpError(404, ErrorCode.NOT_FOUND, '该内容没有二进制数据。');

      // 语音是 SILK，浏览器放不了 → 转成 WAV 再回
      if (item.kind === 'voice') {
        const { silkToWav } = await import('./tts.mjs');
        const { wav } = await silkToWav(buffer);
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': wav.length,
          'cache-control': 'no-store',
        });
        res.end(wav);
        return SENT;
      }

      const type = sniffImageType(buffer) ?? 'application/octet-stream';
      res.writeHead(200, {
        'content-type': type,
        'content-length': buffer.length,
        'cache-control': 'no-store',
      });
      res.end(buffer);
      return SENT;
    }],

    // ---- 插件系统
    ['GET', '/api/plugins', () => {
      if (!pluginManager) return { available: false, plugins: [] };
      const pyStatus = typeof pluginManager.pyStatus === 'function'
        ? pluginManager.pyStatus()
        : { available: false };
      return {
        available: true,
        enabled: store.getConfig().plugins?.enabled !== false,
        dir: pluginManager.dir,
        // listAll() 额外带回「装了但跑不了」的目录（如 AstrBot 的 Python 插件），
        // 否则用户在界面上看不到它们，会以为安装失败了。
        plugins: typeof pluginManager.listAll === 'function'
          ? pluginManager.listAll()
          : pluginManager.list(),
        commands: pluginManager.listCommands(),
        // Python 宿主状态：venv 是否就绪、解释器路径、依赖安装结果
        python: pyStatus,
      };
    }],

    ['POST', '/api/plugins/reload', async ({ body }) => {
      if (!pluginManager) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '插件系统未启用。');
      const name = String(body?.name ?? '').trim();

      // 不指定名字 = 全部重新加载
      if (!name) {
        const result = await pluginManager.loadAll();
        broadcast('plugin', { reloaded: 'all', ...result });
        return { ok: true, ...result };
      }

      const out = await pluginManager.reload(name);
      broadcast('plugin', { reloaded: name });
      return { ok: true, ...out };
    }],

    ['PUT', '/api/plugins/disabled', ({ body }) => {
      if (!pluginManager) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '插件系统未启用。');
      const list = Array.isArray(body?.disabled) ? body.disabled : [];
      // 只接受目录名，防止借这个接口写入奇怪内容
      const clean = list
        .map((n) => String(n ?? '').trim())
        .filter((n) => n && /^[\w.-]+$/.test(n))
        .slice(0, 200);
      store.updateConfig({ plugins: { disabled: clean } });
      broadcast('plugin', { disabled: clean });
      return { ok: true, disabled: clean };
    }],

    // 从 GitHub 安装插件。下载 + 解压 + 落盘，不自动启用到运行中的引擎
    // （新插件通常需要改配置，让用户确认后手动「全部重载」更可控）。
    ['POST', '/api/plugins/install', async ({ body }) => {
      if (!pluginManager) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '插件系统未启用。');

      const repo = String(body?.repo ?? '').trim();
      if (!repo) throw badRequest('请填写 GitHub 仓库地址，例如 https://github.com/owner/repo');

      // 先分辨「合法 URL 但不是 GitHub」和「根本看不懂的输入」：
      // 前者要给明确原因（用户只是填错了平台），笼统报「无法识别」会误导。
      const looksLikeUrl = /^https?:\/\//i.test(repo) || /^[\w-]+\.[\w.-]+\//.test(repo);
      const isGithub = /^(https?:\/\/)?(www\.)?github\.com\//i.test(repo);
      if (looksLikeUrl && !isGithub) {
        throw badRequest('目前只支持从 github.com 安装插件。请换成 GitHub 上的仓库地址。');
      }
      if (!isGithub && !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        throw badRequest('无法识别的仓库地址。支持 https://github.com/owner/repo、github.com/owner/repo 或 owner/repo。');
      }

      const parsed = parseRepoUrl(repo);
      if (!parsed) {
        throw badRequest('无法识别的仓库地址。支持 https://github.com/owner/repo、github.com/owner/repo 或 owner/repo。');
      }

      const dir = pluginManager.dir;

      // 目标名：用户没填就用仓库名
      const name = String(body?.name ?? '').trim() || parsed.repo;
      if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') {
        throw badRequest(`插件名不合法：${name}（只能包含字母数字、下划线、点、短横线）`);
      }

      // 重名预检，给出可读提示（避免走到下载完才失败）
      const existing = listInstalledDirs(dir);
      if (existing.includes(name) && !body?.overwrite) {
        throw new HttpError(
          409,
          ErrorCode.CONFLICT,
          `已存在同名插件目录「${name}」。如需覆盖，请勾选「覆盖已安装」。`,
        );
      }

      let result;
      try {
        result = await installFromGitHub(repo, {
          dir,
          name,
          ref: String(body?.ref ?? '').trim(),
          subdir: String(body?.subdir ?? '').trim(),
          token: String(body?.token ?? '').trim(),
          overwrite: Boolean(body?.overwrite),
        });
      } catch (err) {
        // 安装失败统一转成 400，把原因原样带给前端
        throw badRequest(`安装失败：${err?.message ?? err}`);
      }

      const installed = {
        name: result.name,
        dir: result.dir,
        kind: result.kind,
        entry: result.entry,
        fileCount: result.fileCount,
        bytes: result.bytes,
        source: result.source,
        ref: result.ref,
        subdir: result.subdir,
        meta: result.meta,
        warning: result.warning,
      };

      broadcast('plugin', { installed: result.name });

      // AstrBot / 无法识别的插件：已落盘但不会被加载，明确告知原因
      if (result.kind !== 'esm') {
        return {
          ok: true,
          compatible: false,
          installed,
          message: result.warning || '插件已下载，但无法识别为可加载的插件。',
        };
      }

      // ESM 插件：顺手热加载一次，失败也只提示不报错
      let reloadNote = '';
      try {
        await pluginManager.reload(result.name);
        reloadNote = '已自动加载。';
      } catch (err) {
        reloadNote = `已下载，但加载失败：${err?.message ?? err}`;
      }

      return { ok: true, compatible: true, installed, message: reloadNote };
    }],

    // 安装前预览：只取仓库元信息，不落盘
    ['POST', '/api/plugins/install/preview', async ({ body }) => {
      const repo = String(body?.repo ?? '').trim();
      if (!repo) throw badRequest('请填写 GitHub 仓库地址。');
      const parsed = parseRepoUrl(repo);
      if (!parsed) throw badRequest('无法识别的仓库地址。');

      const res = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, {
        headers: {
          'user-agent': 'qqbot-console',
          accept: 'application/vnd.github+json',
          ...(body?.token ? { authorization: `Bearer ${String(body.token).trim()}` } : {}),
        },
        signal: AbortSignal.timeout(20000),
      }).catch((err) => {
        throw badRequest(`查询仓库失败：${err?.message ?? err}`);
      });

      if (res.status === 404) {
        throw new HttpError(404, ErrorCode.NOT_FOUND, '仓库不存在（或私有仓库未提供 Token）。');
      }
      if (!res.ok) throw badRequest(`查询仓库失败：HTTP ${res.status}`);

      const json = await res.json();
      return {
        ok: true,
        owner: parsed.owner,
        repo: parsed.repo,
        fullName: json.full_name ?? `${parsed.owner}/${parsed.repo}`,
        description: json.description ?? '',
        language: json.language ?? '',
        defaultBranch: json.default_branch ?? 'main',
        stars: json.stargazers_count ?? 0,
        updatedAt: json.pushed_at ?? '',
        // 语言能提前提示「这不是 JS 插件」
        likelyIncompatible: String(json.language ?? '').toLowerCase() === 'python',
      };
    }],

    // 已安装插件目录（供安装页做重名提示）
    ['GET', '/api/plugins/installed-dirs', () => {
      if (!pluginManager) return { available: false, dirs: [] };
      return { available: true, dirs: listInstalledDirs(pluginManager.dir) };
    }],

    // ---- MCP（外部工具服务）
    ['GET', '/api/mcp', () => {
      if (!mcpManager) return { available: false, enabled: false, servers: [] };
      return { available: true, ...mcpManager.list() };
    }],

    ['POST', '/api/mcp/refresh', async () => {
      if (!mcpManager) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, 'MCP 未装配。');
      const result = await mcpManager.refresh();
      broadcast('mcp', { refreshed: true, ...result });
      return { ok: true, ...result, ...mcpManager.list() };
    }],

    ['POST', '/api/mcp/call', async ({ body }) => {
      if (!mcpManager) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, 'MCP 未装配。');
      const name = String(body?.name ?? '').trim();
      if (!name) throw badRequest('缺少工具名（name）。');
      if (!mcpManager.has(name)) throw badRequest(`没有名为 ${name} 的 MCP 工具（可能还没连接）。`);
      const out = await mcpManager.call(name, JSON.stringify(body?.arguments ?? {}));
      return { ok: true, result: out };
    }],

    // ---- 定时任务
    ['GET', '/api/cron', () => {
      const cron = cronOf();
      if (!cron) return { available: false, enabled: false, jobs: [], history: [] };
      return { available: true, ...cron.list() };
    }],

    ['POST', '/api/cron/run', async ({ body }) => {
      const cron = cronOf();
      if (!cron) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '定时任务未启用。');
      const id = String(body?.id ?? '').trim();
      if (!id) throw badRequest('缺少任务 id。');
      const out = await cron.runNow(id);
      broadcast('cron', { ran: id });
      return out;
    }],

    // 校验 cron 表达式（供设置页实时提示，不落盘）
    ['POST', '/api/cron/validate', ({ body }) => {
      const spec = String(body?.spec ?? '').trim();
      if (!spec) throw badRequest('缺少 cron 表达式（spec）。');
      const result = validateCron(spec);
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, description: describeCron(spec) };
    }],

    // ---- 主动消息
    ['GET', '/api/proactive', () => {
      const cfg = store.getConfig().proactive ?? {};
      if (!proactiveChat) {
        return { available: false, enabled: false, config: cfg, sessions: [] };
      }
      return {
        available: true,
        enabled: cfg.enabled === true,
        config: cfg,
        sessions: proactiveChat.listStatus(),
      };
    }],

    // 立即触发一次（跳过免打扰与未回复上限，方便调试）
    ['POST', '/api/proactive/run', async ({ body }) => {
      if (!proactiveChat) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '主动消息未装配。');
      const convId = String(body?.convId ?? '').trim();
      if (!convId) throw badRequest('缺少 convId。');
      const out = await proactiveChat.runOnce(convId, 'manual', { force: true });
      broadcast('proactive', { convId, ...out });
      return out;
    }],

    // 重置某个会话的未回复计数与排期（相当于「假装刚聊过」）
    ['POST', '/api/proactive/reset', ({ body }) => {
      if (!proactiveChat) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '主动消息未装配。');
      const convId = String(body?.convId ?? '').trim();
      if (!convId) throw badRequest('缺少 convId。');
      proactiveChat.noteUserMessage(convId);
      broadcast('proactive', { convId, reset: true });
      return { ok: true, session: proactiveChat.listStatus().find((s) => s.convId === convId) ?? null };
    }],

    // ---- 表情包
    ['GET', '/api/meme', () => {
      const cfg = store.getConfig().meme ?? {};
      if (!memeLibrary) {
        return { available: false, enabled: false, config: cfg, packs: [], categories: [] };
      }
      return {
        available: true,
        enabled: cfg.enabled === true,
        config: cfg,
        packs: memeLibrary.listPacks(),
        categories: memeLibrary.availableCategories({
          packs: cfg.packs ?? [],
          excludeCategories: cfg.excludeCategories ?? [],
        }),
      };
    }],

    // 某个包的分类明细（控制台展开时用）
    ['GET', '/api/meme/pack', ({ query }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const packId = String(query?.get?.('id') ?? '').trim();
      if (!packId) throw badRequest('缺少包 id。');
      try {
        const categories = memeLibrary.listCategories(packId).map((c) => ({
          ...c,
          images: memeLibrary.listImages(packId, c.name),
        }));
        return { packId, categories };
      } catch (err) {
        // 非法包 ID 抛的是普通 Error；不转成 HttpError 会被兜底成 504，
        // 让人误以为是网络超时。
        throw new HttpError(400, ErrorCode.BAD_REQUEST, err?.message ?? String(err));
      }
    }],

    // 读一张图（控制台预览用）
    ['GET', '/api/meme/image', ({ query, res }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const packId = String(query?.get?.('pack') ?? '').trim();
      const category = String(query?.get?.('category') ?? '').trim();
      const file = String(query?.get?.('file') ?? '').trim();
      if (!packId || !category || !file) throw badRequest('需要 pack / category / file 三个参数。');

      let buffer;
      try {
        buffer = memeLibrary.readImage(packId, category, file);
      } catch (err) {
        throw new HttpError(404, ErrorCode.NOT_FOUND, `读不到这张图：${err?.message ?? err}`);
      }
      const ext = String(file).toLowerCase().match(/\.(png|jpe?g|gif|webp)$/)?.[1] ?? 'png';
      const type = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
      res.writeHead(200, {
        'content-type': type,
        'content-length': buffer.length,
        // 表情图不会变，可以长缓存；同名文件被替换时 URL 不变，所以只缓存 1 天
        'cache-control': 'private, max-age=86400',
      });
      res.end(buffer);
      return SENT;
    }],

    // 从 GitHub 安装资源包
    ['POST', '/api/meme/install', async ({ body }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const repo = String(body?.repo ?? '').trim();
      if (!repo) throw badRequest('请填写仓库地址（owner/repo 或 https://github.com/owner/repo）。');
      try {
        const out = await memeLibrary.installFromGitHub(repo, {
          packId: String(body?.packId ?? '').trim() || undefined,
          subdir: String(body?.subdir ?? '').trim(),
          ref: String(body?.ref ?? '').trim(),
        });
        broadcast('meme', { installed: out.packId });
        return out;
      } catch (err) {
        throw new HttpError(400, ErrorCode.BAD_REQUEST, err?.message ?? String(err));
      }
    }],

    // 上传一张图到某分类（走 base64，避免引入 multipart 解析）
    ['POST', '/api/meme/upload', ({ body }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const packId = String(body?.packId ?? '').trim();
      const category = String(body?.category ?? '').trim();
      const fileName = String(body?.fileName ?? '').trim();
      const dataUrl = String(body?.dataUrl ?? '');
      if (!packId || !category) throw badRequest('需要 packId 与 category。');
      if (!dataUrl) throw badRequest('缺少图片内容（dataUrl）。');

      const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!match) throw badRequest('图片内容格式不对，应为 data:image/...;base64,...');
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0) throw badRequest('图片内容为空。');
      if (buffer.length > 10 * 1024 * 1024) throw badRequest('单张图片不能超过 10MB。');

      try {
        const saved = memeLibrary.addImage(packId, category, fileName || 'upload.png', buffer);
        broadcast('meme', { uploaded: `${packId}/${category}/${saved}` });
        return { ok: true, fileName: saved };
      } catch (err) {
        throw new HttpError(400, ErrorCode.BAD_REQUEST, err?.message ?? String(err));
      }
    }],

    ['POST', '/api/meme/delete-image', ({ body }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const packId = String(body?.packId ?? '').trim();
      const category = String(body?.category ?? '').trim();
      const fileName = String(body?.fileName ?? '').trim();
      if (!packId || !category || !fileName) throw badRequest('需要 packId / category / fileName。');
      try {
        const ok = memeLibrary.removeImage(packId, category, fileName);
        broadcast('meme', { deleted: `${packId}/${category}/${fileName}` });
        return { ok };
      } catch (err) {
        throw new HttpError(400, ErrorCode.BAD_REQUEST, err?.message ?? String(err));
      }
    }],

    ['POST', '/api/meme/delete-pack', ({ body }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const packId = String(body?.packId ?? '').trim();
      if (!packId) throw badRequest('缺少 packId。');
      try {
        const ok = memeLibrary.removePack(packId);
        broadcast('meme', { removed: packId });
        return { ok };
      } catch (err) {
        throw new HttpError(400, ErrorCode.BAD_REQUEST, err?.message ?? String(err));
      }
    }],

    // 试发：按分类取一张图直接发到指定会话，用来验证链路
    ['POST', '/api/meme/test', async ({ body }) => {
      if (!memeLibrary) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '表情包库未装配。');
      const category = String(body?.category ?? '').trim();
      const scope = body?.scope === 'group' ? 'group' : 'c2c';
      const targetId = String(body?.targetId ?? '').trim();
      if (!category) throw badRequest('缺少分类名。');
      if (!targetId) throw badRequest('缺少 targetId（要发到哪个会话）。');

      const cfg = store.getConfig().meme ?? {};
      const picked = memeLibrary.pickByCategory(category, {
        packs: cfg.packs ?? [],
        excludeCategories: cfg.excludeCategories ?? [],
      });
      if (!picked) {
        throw new HttpError(404, ErrorCode.NOT_FOUND, `分类「${category}」下没有可用图片。`);
      }
      await botManager.sendImageBuffer({ scope, targetId }, picked.buffer);
      return { ok: true, packId: picked.packId, fileName: picked.fileName };
    }],

    // ---- 知识库
    ['GET', '/api/knowledge', () => {
      if (!knowledgeBase) return { available: false, enabled: false, docs: [], stats: { docs: 0, chunks: 0, chars: 0 } };
      return {
        available: true,
        enabled: store.getConfig().knowledge?.enabled === true,
        docs: knowledgeBase.list(),
        stats: knowledgeBase.stats,
      };
    }],

    ['POST', '/api/knowledge/docs', ({ body }) => {
      if (!knowledgeBase) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '知识库未装配。');
      const content = String(body?.content ?? '');
      if (!content.trim()) throw badRequest('文档内容不能为空。');
      const chunkChars = Number(body?.chunkChars) || store.getConfig().knowledge?.chunkChars || 500;
      const result = knowledgeBase.addDoc({
        title: String(body?.title ?? '').trim(),
        content,
        chunkChars,
      });
      broadcast('knowledge', { added: result.id });
      return { ok: true, ...result };
    }],

    ['GET', '/api/knowledge/doc', ({ query }) => {
      if (!knowledgeBase) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '知识库未装配。');
      const id = query.get('id') ?? '';
      if (!id) throw badRequest('缺少 id 参数。');
      const doc = knowledgeBase.get(id);
      if (!doc) throw new HttpError(404, ErrorCode.NOT_FOUND, '没有这篇文档。');
      return { ok: true, doc };
    }],

    ['DELETE', '/api/knowledge/doc', ({ query }) => {
      if (!knowledgeBase) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '知识库未装配。');
      const id = query.get('id') ?? '';
      if (!id) throw badRequest('缺少 id 参数。');
      const removed = knowledgeBase.removeDoc(id);
      if (removed) broadcast('knowledge', { removed: id });
      return { ok: removed };
    }],

    ['DELETE', '/api/knowledge', () => {
      if (!knowledgeBase) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '知识库未装配。');
      knowledgeBase.clear();
      broadcast('knowledge', { cleared: true });
      return { ok: true };
    }],

    // 检索预览：让用户在控制台直接看「问这句会命中什么」，便于调文档
    ['POST', '/api/knowledge/search', ({ body }) => {
      if (!knowledgeBase) throw new HttpError(409, ErrorCode.NOT_CONFIGURED, '知识库未装配。');
      const query = String(body?.query ?? '').trim();
      if (!query) throw badRequest('缺少检索词（query）。');
      const kbCfg = store.getConfig().knowledge ?? {};
      const out = knowledgeBase.search(query, {
        topK: Number(body?.topK) || kbCfg.topK || 4,
        minScore: body?.minScore !== undefined ? Number(body.minScore) : (kbCfg.minScore ?? 0.15),
        maxChars: kbCfg.maxInjectChars ?? 1500,
      });
      return { ok: true, query, hits: out.hits, usedChars: out.usedChars };
    }],
  ];

  const routeMap = new Map(routes.map(([method, p, handler]) => [`${method} ${p}`, handler]));

  // ---------------------------------------------------------- 请求处理

  const handler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      return sendJson(res, 400, { error: { code: ErrorCode.BAD_REQUEST, message: '非法的请求 URL' } });
    }

    const pathname = decodeURIComponent(url.pathname);

    try {
      assertTrustedRequest(req, res);

      // 登录鉴权：只放行登录相关接口，其余（含 SSE 与静态页）都要求已登录
      const routeKey = `${req.method} ${pathname}`;
      if (authManager.required && !AUTH_EXEMPT.has(routeKey)) {
        try {
          authManager.check(req);
        } catch (err) {
          // 静态页放行，由前端展示登录界面（避免刷新时白屏）
          const isStaticDoc = (req.method === 'GET' || req.method === 'HEAD')
            && !pathname.startsWith('/api/');
          if (!isStaticDoc) {
            if (err instanceof AuthError) {
              const status = err.kind === 'locked' ? 429 : 401;
              throw new HttpError(status, ErrorCode.UNAUTHORIZED, err.message);
            }
            throw err;
          }
        }
      }

      if (pathname === '/api/events') {
        return openSse(req, res, latest, subscribers);
      }

      if (pathname.startsWith('/api/')) {
        const handlerFn = routeMap.get(`${req.method} ${pathname}`);
        if (!handlerFn) {
          throw new HttpError(404, ErrorCode.NOT_FOUND, `没有这个接口：${req.method} ${pathname}`);
        }
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJsonBody(req) : null;
        const result = await handlerFn({ body, query: url.searchParams, req, res });
        // 某些接口（如音频试听）会自己写响应
        if (result === SENT) return undefined;
        return sendJson(res, 200, result);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        throw new HttpError(405, ErrorCode.BAD_REQUEST, '静态资源只支持 GET');
      }
      return serveStatic(pathname, res);
    } catch (err) {
      return sendError(res, err);
    }
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => sendError(res, err));
  });

  return {
    server,
    broadcast,
    handler,
    async listen({ port, host }) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      return server.address();
    },
    async close() {
      for (const res of subscribers) {
        try {
          res.end();
        } catch { /* 忽略 */ }
      }
      subscribers.clear();
      if (!server.listening) return;
      // SSE 是长连接，必须主动切断，否则 close() 会一直等待
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---------------------------------------------------------------- 安全

/**
 * 本地服务的两项基本防护：
 *  1. Host 必须是本机地址（默认 bind 127.0.0.1 时），阻断 DNS rebinding；
 *  2. 跨站请求（Origin 与 Host 不同源）一律拒绝，阻断 CSRF 类调用。
 * 明确 bind 到非本机地址（例如 0.0.0.0 局域网共享）时放宽第 1 条，仅保留第 2 条。
 */
function assertTrustedRequest(req, res) {
  const hostHeader = String(req.headers.host ?? '');
  const hostname = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const cfg = store.getConfig();
  const localOnly = isLocalBind(cfg.host);

  if (localOnly && !isLocalHostname(hostname)) {
    throw new HttpError(403, ErrorCode.BAD_REQUEST, `拒绝非本机 Host：${hostHeader}`);
  }

  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      throw new HttpError(403, ErrorCode.BAD_REQUEST, 'Origin 头非法');
    }
    if (originHost !== hostHeader.toLowerCase()) {
      throw new HttpError(403, ErrorCode.BAD_REQUEST, '拒绝跨站请求（Origin 与 Host 不同源）');
    }
  }
  return true;
}

function isLocalBind(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isLocalHostname(hostname) {
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '::1'
    || hostname === '0.0.0.0';
}

// ---------------------------------------------------------------- SSE

function openSse(req, res, latest, subscribers) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');

  // 回放最新状态，前端无需再单独拉一次
  for (const [type, data] of latest) {
    res.write(`event: ${type}\ndata: ${safeStringify(data)}\n\n`);
  }

  subscribers.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, SSE_HEARTBEAT_MS);

  const cleanup = () => {
    clearInterval(heartbeat);
    subscribers.delete(res);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  return undefined;
}

// ---------------------------------------------------------------- 静态资源

function serveStatic(pathname, res) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, relative);

  // 目录穿越防护：解析后必须仍在 public/ 内
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    throw new HttpError(403, ErrorCode.BAD_REQUEST, '非法的资源路径');
  }

  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new HttpError(404, ErrorCode.NOT_FOUND, `静态资源不存在：${pathname}`);
  }
  if (stat.isDirectory()) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, `静态资源不存在：${pathname}`);
  }

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'no-cache',
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  fs.createReadStream(target).pipe(res);
  return undefined;
}

// ---------------------------------------------------------------- 工具

async function readJsonBody(req) {
  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // 继续消费但不保留：先把请求读完，客户端才能拿到 413 而不是 socket hang up
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, ErrorCode.BAD_REQUEST, `请求体过大（上限 ${MAX_BODY_BYTES} 字节）`));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });

  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw badRequest('请求体不是合法 JSON 对象');
  }
}

function sendJson(res, status, payload) {
  if (res.headersSent) return undefined;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
  return undefined;
}

function sendError(res, err) {
  if (res.headersSent) {
    try {
      res.end();
    } catch { /* 忽略 */ }
    return undefined;
  }
  const mapped = toHttpError(err);
  // 业务性错误（HttpError / AI 上游错误）是预期内的，不打堆栈
  const expected = err instanceof HttpError || typeof err?.kind === 'string';
  if (!expected) console.error('[server] 未预期的错误：', err);
  return sendJson(res, mapped.status ?? 500, {
    error: {
      code: mapped.code ?? ErrorCode.INTERNAL,
      message: mapped.message,
      ...(mapped.detail ? { detail: mapped.detail } : {}),
    },
  });
}

/**
 * 配置更新时的两个约定，避免误清空敏感信息：
 *   - appSecret / apiKey 传空字符串 → 视为「不改动」
 *   - 需要真正清空请显式传 null
 */
function sanitizeConfigPatch(body) {
  const patch = body && typeof body === 'object' ? structuredClone(body) : {};
  if (patch.bot && typeof patch.bot === 'object') {
    if (patch.bot.appSecret === '') delete patch.bot.appSecret;
    if (patch.bot.appId === '') delete patch.bot.appId;
  }
  if (patch.aliyun && typeof patch.aliyun === 'object') {
    if (patch.aliyun.apiKey === '') delete patch.aliyun.apiKey;
    else if (patch.aliyun.apiKey === null) patch.aliyun.apiKey = '';
  }
  if (patch.ai && typeof patch.ai === 'object') {
    if (patch.ai.apiKey === '') delete patch.ai.apiKey;

    // 备用通道的密钥同样「留空 = 不修改」。
    // 前端从 publicConfig 拿到的是脱敏值（apiKey 为空），而 deepMerge 对数组是
    // 整体替换 —— 不在这里回填，用户只要保存一次设置就会把备用通道密钥清空。
    if (Array.isArray(patch.ai.fallbacks)) {
      const current = store.getConfig().ai?.fallbacks ?? [];
      patch.ai.fallbacks = patch.ai.fallbacks.map((f, i) => {
        if (!f || typeof f !== 'object') return f;
        const next = { ...f };
        // 显式传 null 表示清空密钥
        if (next.apiKey === null) {
          next.apiKey = '';
          return next;
        }
        // 空或缺失 → 仅当同索引存在且 baseUrl/model 未被替换成别的服务时沿用原密钥
        if (!next.apiKey) {
          const prev = current[i];
          const sameTarget = prev && (String(prev.baseUrl ?? '') === String(next.baseUrl ?? ''));
          if (sameTarget && prev.apiKey) next.apiKey = prev.apiKey;
          else delete next.apiKey;
        }
        return next;
      });
    }

    // 多提供商：严格按 id 找回原密钥，绝不按数组索引兜底，
    // 防止删掉旧提供商后新增项占据同索引而错误继承已删除服务的 API Key。
    if (Array.isArray(patch.ai.providers)) {
      const current = store.getConfig().ai?.providers ?? [];
      const byId = new Map(current.map((p) => [String(p.id ?? ''), p]));
      patch.ai.providers = patch.ai.providers.map((p) => {
        if (!p || typeof p !== 'object') return p;
        const next = { ...p };
        // 显式传 null 表示清空密钥
        if (next.apiKey === null) {
          next.apiKey = '';
          return next;
        }
        if (!next.apiKey) {
          const prevKey = byId.get(String(next.id ?? ''))?.apiKey;
          if (prevKey) next.apiKey = prevKey;
          else delete next.apiKey;
        }
        return next;
      });
    }
  }
  // 安全：密码摘要只能通过 /api/auth/password 设置（那里会做 scrypt 派生），
  // 绝不能允许从通用配置接口直接写入，否则等于绕过密码强度校验。
  if (patch.auth && typeof patch.auth === 'object') {
    delete patch.auth.passwordHash;
    if (Object.keys(patch.auth).length === 0) delete patch.auth;
  }
  return patch;
}

/** 恢复默认时只接受少量「环境相关」覆盖项，其余一律回到默认 */
function pickConfigOverrides(body) {
  const out = {};
  if (!body || typeof body !== 'object') return out;
  if (body.port !== undefined) out.port = body.port;
  if (body.host !== undefined) out.host = body.host;
  if (body.source !== undefined) out.source = body.source;
  return out;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return 'null';
  }
}