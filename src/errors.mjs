/**
 * 面向 HTTP 层的错误：带状态码与稳定的错误码，
 * 便于前端区分「参数错误 / 未配置 / 上游失败」并给出可读提示。
 */

export class HttpError extends Error {
  constructor(status, code, message, detail = '') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export const ErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  NOT_FOUND: 'NOT_FOUND',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  BOT_NOT_RUNNING: 'BOT_NOT_RUNNING',
  BOT_ALREADY_RUNNING: 'BOT_ALREADY_RUNNING',
  PLATFORM_AUTH: 'PLATFORM_AUTH',
  PLATFORM_RATE_LIMIT: 'PLATFORM_RATE_LIMIT',
  PLATFORM_ERROR: 'PLATFORM_ERROR',
  AI_AUTH: 'AI_AUTH',
  AI_RATE_LIMIT: 'AI_RATE_LIMIT',
  AI_UPSTREAM: 'AI_UPSTREAM',
  UPSTREAM: 'UPSTREAM',
  INTERNAL: 'INTERNAL',
};

export function badRequest(message, detail = '') {
  return new HttpError(400, ErrorCode.BAD_REQUEST, message, detail);
}

export function notConfigured(message) {
  return new HttpError(409, ErrorCode.NOT_CONFIGURED, message);
}

/**
 * 统一入口：把任意错误转成 HttpError。
 *
 * 先按「AI 错误」（带 kind 字段）识别 —— 否则 AI 上游故障会被误当成
 * QQ 平台故障，返回错误的提示文案；其余再交给 fromBotError。
 */
export function toHttpError(err) {
  if (err instanceof HttpError) return err;
  if (typeof err?.kind === 'string') return fromAiError(err);
  return fromBotError(err);
}

/** 把 AI 客户端的上游错误映射为 HTTP 错误 */
export function fromAiError(err) {
  const detail = err?.detail ? String(err.detail).slice(0, 500) : '';
  switch (err.kind) {
    case 'config':
      return new HttpError(409, ErrorCode.NOT_CONFIGURED, err.message);
    case 'auth':
      return new HttpError(502, ErrorCode.AI_AUTH, 'AI 服务的 API Key 无效或没有权限。', detail);
    case 'rate_limit':
      return new HttpError(429, ErrorCode.AI_RATE_LIMIT, 'AI 服务当前限流，请稍后再试。', detail);
    case 'timeout':
      return new HttpError(504, ErrorCode.AI_UPSTREAM, 'AI 请求超时。', detail);
    case 'aborted':
      return new HttpError(400, ErrorCode.BAD_REQUEST, 'AI 请求已取消。');
    default:
      return new HttpError(502, ErrorCode.AI_UPSTREAM, `AI 服务调用失败：${err.message}`, detail);
  }
}

/**
 * 把上游 HTTP 状态映射为错误类型。
 * 这里只做归类，不尝试猜测具体业务码。
 */
export function classifyError({ status = 0, bizCode } = {}) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429 || bizCode === 50002) return 'rate_limit';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'server';
  if (status === 0) return 'network';
  return 'unknown';
}

/**
 * 把 QQ 平台 SDK 抛出的错误统一转成 HttpError。
 * 兼容 ApiError（httpStatus/bizCode）、GatewayError（code/closeCode）与普通 Error。
 */
export function fromBotError(err) {
  if (err instanceof HttpError) return err;

  const status = Number(err?.httpStatus) || 0;
  const bizCode = Number(err?.bizCode) || 0;
  const kind = classifyError({ status, bizCode });

  const base = err?.bizMessage || err?.message || String(err);
  const path = err?.path ? `（${err.path}）` : '';

  if (err?.code === 'GATEWAY_FATAL_CLOSE') {
    return new HttpError(
      502,
      ErrorCode.PLATFORM_ERROR,
      `QQ 网关拒绝连接（关闭码 ${err.closeCode ?? '未知'}）：${base}`,
      `closeCode=${err.closeCode}`,
    );
  }
  if (err?.code === 'GATEWAY_RETRY_EXHAUSTED') {
    return new HttpError(502, ErrorCode.PLATFORM_ERROR, `重连次数已用尽：${base}`);
  }

  switch (kind) {
    case 'auth':
      return new HttpError(502, ErrorCode.PLATFORM_AUTH, 'QQ 平台鉴权失败，请检查 AppID / AppSecret。', base);
    case 'rate_limit':
      return new HttpError(429, ErrorCode.PLATFORM_RATE_LIMIT, '触发了 QQ 平台频次限制，请稍后再发。', base);
    case 'timeout':
      return new HttpError(504, ErrorCode.PLATFORM_ERROR, `请求 QQ 平台超时${path}`, base);
    case 'server':
      return new HttpError(502, ErrorCode.PLATFORM_ERROR, `QQ 平台返回错误${path}：${base}`, base);
    case 'network':
      return new HttpError(504, ErrorCode.UPSTREAM, `无法连接 QQ 平台${path}：${base}`, base);
    default:
      // 400 一类的业务错误：平台文案常常很含糊（「该服务不支持这种消息类型」
      // 其实可能是被禁言、没权限、或该会话不允许发媒体）。这里翻译成能行动的话。
      return new HttpError(502, ErrorCode.PLATFORM_ERROR, explainPlatformRefusal(base), base);
  }
}

/**
 * 把 QQ 平台的含糊拒绝文案翻译成能照着做的提示。
 * 原始文案一律保留在 details 里，便于排查。
 */
export function explainPlatformRefusal(raw) {
  const text = String(raw ?? '');
  if (/禁言|muted|silence/i.test(text)) {
    return '机器人在这个群被禁言了，发不出消息。请在群设置里解除禁言后再试。';
  }
  if (/不支持这种消息类型|不支持该消息类型|unsupported.*msgtype/i.test(text)) {
    return [
      'QQ 平台拒绝了这条消息，常见原因有三个：',
      '① 机器人被禁言；② 该群/频道没开通发图或发语音的权限；',
      '③ 这个会话本身不允许发这类消息。',
      '可以先用 /echo 测一条普通文本，能通就说明是类型或权限问题。',
    ].join('');
  }
  if (/权限|permission|forbidden/i.test(text)) {
    return `机器人没有该操作的权限：${text}`;
  }
  return text || 'QQ 平台返回了错误但没有说明原因。';
}