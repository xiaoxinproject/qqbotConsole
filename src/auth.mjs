/**
 * 控制台登录鉴权。
 *
 * 设计要点：
 *  1. **密码只存 scrypt 摘要**，不存明文；比对用 timingSafeEqual 防时序攻击。
 *  2. **会话用 httpOnly Cookie**，不用 Authorization 头 —— 因为 SSE（EventSource）
 *     无法自定义请求头，用 Cookie 才能让 `/api/events` 也跟着受鉴权保护。
 *  3. 连续失败达到上限后**按来源 IP 临时锁定**，防止在线爆破。
 *  4. 默认关闭；但监听非本机地址时**强制要求开启**（见 assertAuthUsable），
 *     否则局域网内任何人都能操作机器人。
 */
import crypto from 'node:crypto';

/** scrypt 参数：N=16384 在普通机器上约 50~80ms，足以拖慢在线爆破 */
const SCRYPT_N = 16384;
const SCRYPT_r = 8;
const SCRYPT_p = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;

export const SESSION_COOKIE = 'qqbot_session';

/** 生成密码摘要，格式：scrypt$N$r$p$salt$hash（都是 hex 或十进制） */
export function hashPassword(password) {
  const pwd = String(password ?? '');
  if (pwd.length < 6) {
    throw new Error('密码至少 6 位');
  }
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = crypto.scryptSync(pwd, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p });
  return `scrypt$${SCRYPT_N}$${SCRYPT_r}$${SCRYPT_p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/** 校验密码；摘要格式非法一律当失败（不抛异常，避免暴露内部结构） */
export function verifyPassword(password, stored) {
  const pwd = String(password ?? '');
  const raw = String(stored ?? '');
  if (!pwd || !raw) return false;

  const parts = raw.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const [, rawN, rawR, rawP, saltHex, hashHex] = parts;
  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;

  let salt;
  let expected;
  try {
    salt = Buffer.from(saltHex, 'hex');
    expected = Buffer.from(hashHex, 'hex');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length === 0) return false;

  let actual;
  try {
    actual = crypto.scryptSync(pwd, salt, expected.length, { N, r, p });
  } catch {
    return false;
  }
  // 长度必须一致才能 timingSafeEqual
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/** 从 Cookie 头里取某个 cookie 的值 */
export function readCookie(req, name) {
  const header = req?.headers?.cookie;
  if (!header) return '';
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      return part.slice(i + 1).trim();
    }
  }
  return '';
}

/** 生成 Set-Cookie 头 */
export function buildSessionCookie(token, { maxAgeSec, secure = false } = {}) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (Number.isFinite(maxAgeSec)) attrs.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export class AuthError extends Error {
  constructor(message, { kind = 'auth', retryAfterSec = 0 } = {}) {
    super(message);
    this.name = 'AuthError';
    this.kind = kind;
    this.retryAfterSec = retryAfterSec;
  }
}

/**
 * 会话与失败计数管理器（纯内存，重启即失效 —— 对本地工具来说这是可接受且更安全的取舍）。
 */
export class AuthManager {
  /** @param {() => any} getConfig 取当前配置（含 auth 段） */
  constructor(getConfig) {
    this.getConfig = getConfig;
    /** token → { createdAt, expiresAt } */
    this.sessions = new Map();
    /** ip → { failures, lockedUntil } */
    this.attempts = new Map();
  }

  get cfg() {
    return this.getConfig().auth ?? {};
  }

  /** 是否已设置密码 */
  get hasPassword() {
    return Boolean(this.cfg.passwordHash);
  }

  /** 是否需要登录（开启鉴权 且 已设密码） */
  get required() {
    return Boolean(this.cfg.enabled) && this.hasPassword;
  }

  /** 设置/修改密码（顺带清空所有旧会话） */
  setPassword(password) {
    const hash = hashPassword(password);
    this.sessions.clear();
    return hash;
  }

  /** 来源 IP（取 req.socket，不用 X-Forwarded-For，避免伪造绕过锁定） */
  static ipOf(req) {
    return String(req?.socket?.remoteAddress ?? 'unknown');
  }

  /** 当前 IP 是否处于锁定中 */
  #checkLock(ip) {
    const rec = this.attempts.get(ip);
    if (!rec || !rec.lockedUntil) return;
    const leftMs = rec.lockedUntil - Date.now();
    if (leftMs > 0) {
      throw new AuthError(
        `登录失败次数过多，请 ${Math.ceil(leftMs / 60000)} 分钟后再试`,
        { kind: 'locked', retryAfterSec: Math.ceil(leftMs / 1000) },
      );
    }
    // 锁已过期，重置计数
    this.attempts.delete(ip);
  }

  #recordFailure(ip) {
    const maxFailures = Number(this.cfg.maxFailures) > 0 ? Number(this.cfg.maxFailures) : 5;
    const lockMinutes = Number(this.cfg.lockMinutes) > 0 ? Number(this.cfg.lockMinutes) : 10;
    const rec = this.attempts.get(ip) ?? { failures: 0, lockedUntil: 0 };
    rec.failures += 1;
    if (rec.failures >= maxFailures) {
      rec.lockedUntil = Date.now() + lockMinutes * 60000;
    }
    this.attempts.set(ip, rec);
    return { failures: rec.failures, maxFailures, locked: Boolean(rec.lockedUntil) };
  }

  /**
   * 登录：校验密码并签发会话。
   * @returns {{ token: string, expiresAt: number, maxAgeSec: number }}
   */
  login(req, password) {
    const ip = AuthManager.ipOf(req);
    this.#checkLock(ip);

    if (!this.hasPassword) {
      throw new AuthError('还没有设置控制台密码', { kind: 'no-password' });
    }

    if (!verifyPassword(password, this.cfg.passwordHash)) {
      const r = this.#recordFailure(ip);
      const left = Math.max(0, r.maxFailures - r.failures);
      throw new AuthError(
        r.locked ? '登录失败次数过多，已暂时锁定' : `密码不正确${left > 0 ? `，还可尝试 ${left} 次` : ''}`,
        { kind: r.locked ? 'locked' : 'bad-password', retryAfterSec: r.locked ? Number(this.cfg.lockMinutes) * 60 : 0 },
      );
    }

    // 成功则清空失败计数
    this.attempts.delete(ip);

    const hours = Number(this.cfg.sessionHours) > 0 ? Number(this.cfg.sessionHours) : 24;
    const maxAgeSec = hours * 3600;
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + maxAgeSec * 1000;
    this.sessions.set(token, { createdAt: Date.now(), expiresAt });
    this.#sweep();
    return { token, expiresAt, maxAgeSec };
  }

  /** 校验请求是否已登录 */
  check(req) {
    if (!this.required) return { ok: true, reason: 'disabled' };

    const token = readCookie(req, SESSION_COOKIE);
    if (!token) throw new AuthError('请先登录', { kind: 'unauthorized' });

    const rec = this.sessions.get(token);
    if (!rec) throw new AuthError('登录已失效，请重新登录', { kind: 'unauthorized' });
    if (rec.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      throw new AuthError('登录已过期，请重新登录', { kind: 'expired' });
    }
    return { ok: true, reason: 'ok' };
  }

  /** 注销当前会话 */
  logout(req) {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) this.sessions.delete(token);
  }

  /** 清掉所有会话（改密码 / 关鉴权时用） */
  clearSessions() {
    this.sessions.clear();
  }

  /** 清理过期会话 */
  #sweep() {
    if (this.sessions.size < 200) return;
    const now = Date.now();
    for (const [token, rec] of this.sessions) {
      if (rec.expiresAt <= now) this.sessions.delete(token);
    }
  }

  /** 给前端/日志用的状态快照 */
  state() {
    return {
      enabled: Boolean(this.cfg.enabled),
      hasPassword: this.hasPassword,
      required: this.required,
      sessionHours: Number(this.cfg.sessionHours) || 24,
      activeSessions: this.sessions.size,
    };
  }
}

/**
 * 监听了非本机地址却没开鉴权 → 直接拒绝启动。
 *
 * 这是本次加固的核心：以前 host 改成 0.0.0.0 后，局域网内任何人
 * 都能改配置、发消息、看聊天记录。
 */
export function assertAuthUsable({ host, auth }) {
  const localOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (localOnly) return { ok: true };
  if (auth?.enabled && auth?.passwordHash) return { ok: true };
  return {
    ok: false,
    message: `监听地址是 ${host}（非本机），局域网内其他设备可以访问控制台。`
      + '\n为避免任何人都能操作你的机器人，必须先设置控制台密码并开启登录：'
      + '\n  1) 先用 127.0.0.1 启动控制台'
      + '\n  2) 在「设置 → 控制台安全」里设置密码并勾选「启用登录」'
      + '\n  3) 再把监听地址改为 0.0.0.0 并保存',
  };
}