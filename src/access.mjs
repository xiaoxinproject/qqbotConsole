/**
 * 访问控制：黑白名单 + 违禁词。
 *
 * 为什么单独一个模块
 * ─────────────────
 * 它是一组纯判断逻辑（给消息与配置，返回「放行 / 拦截 + 原因」），
 * 与「怎么回复」无关。独立出来既便于单测，也不会让 reply-engine 继续膨胀。
 *
 * 设计取舍
 * ─────────
 * 1. 被拦截时**静默不回复**：回了话等于告诉对方「你被拦了」，
 *    反而方便试探规则。只记日志，便于管理员排查。
 * 2. 名单匹配的是 openid：私聊看 senderId，群聊看 groupOpenid
 *    （拦群比逐个拦人更常用，也更省配置）。
 * 3. 违禁词做「包含」匹配，支持配置成只记录不拦截，
 *    便于先观察一段时间再决定是否真的拦。
 */

/**
 * 判断一条消息是否被访问控制放行。
 *
 * @param {{ kind: string, senderId?: string, groupOpenid?: string, senderName?: string }} msg
 * @param {object} accessCfg config.access
 * @returns {{ allowed: boolean, reason: string, matched?: string }}
 *   reason 取值：off / not-listed / listed / out-of-scope
 */
export function checkAccess(msg, accessCfg) {
  const cfg = accessCfg ?? {};
  const mode = cfg.mode ?? 'off';

  // 关闭或无名单 → 一律放行
  if (mode === 'off') return { allowed: true, reason: 'off' };

  const list = Array.isArray(cfg.list) ? cfg.list : [];
  if (list.length === 0) {
    // 开了 allow 却没填名单：这时候全拦会把机器人变成哑巴，容易被误认为故障。
    // 选择「放行」更安全 —— 管理员漏填配置不应导致服务不可用。
    return { allowed: true, reason: 'empty-list' };
  }

  // 生效范围：只在指定类型的会话上检查
  const scope = cfg.scope ?? 'all';
  const kind = msg?.kind === 'group' ? 'group' : msg?.kind === 'c2c' ? 'c2c' : '';
  if (scope !== 'all' && scope !== kind) {
    return { allowed: true, reason: 'out-of-scope' };
  }

  // 群聊按群 openid 判断（拦整个群），私聊按发送者判断
  const id = kind === 'group'
    ? String(msg.groupOpenid ?? '')
    : String(msg.senderId ?? '');

  if (!id) return { allowed: true, reason: 'no-id' };

  const hit = list.find((entry) => String(entry) === id);

  if (mode === 'allow') {
    return hit
      ? { allowed: true, reason: 'listed', matched: hit }
      : { allowed: false, reason: 'not-listed' };
  }

  // mode === 'deny'
  return hit
    ? { allowed: false, reason: 'listed', matched: hit }
    : { allowed: true, reason: 'not-listed' };
}

/**
 * 检查文本是否命中违禁词。
 *
 * @param {string} text
 * @param {object} accessCfg config.access
 * @returns {{ blocked: boolean, matched: string }}
 *   blocked 为 true 时调用方应静默丢弃这条消息。
 *   注意：blockBanned=false 时永远返回 blocked:false，但 matched 仍会给出，
 *   便于调用方记录「观测到但未拦截」。
 */
export function checkBannedWords(text, accessCfg) {
  const cfg = accessCfg ?? {};
  const words = Array.isArray(cfg.bannedWords) ? cfg.bannedWords : [];
  if (words.length === 0) return { blocked: false, matched: '' };

  const content = String(text ?? '');
  if (!content) return { blocked: false, matched: '' };

  // 忽略大小写匹配（英文违禁词常见大小写变体）
  const lower = content.toLowerCase();

  for (const word of words) {
    const w = String(word ?? '').trim();
    if (!w) continue;
    if (lower.includes(w.toLowerCase())) {
      return { blocked: cfg.blockBanned !== false, matched: w };
    }
  }

  return { blocked: false, matched: '' };
}

/**
 * 一次性做完两项检查，返回最终是否放行。
 * 这是给 ReplyEngine 用的入口，避免调用方分别处理两套返回值。
 *
 * @returns {{ allowed: boolean, reason: string }}
 *   reason: access-mode / not-listed / listed / banned-word / (空表示放行)
 */
export function checkMessageAllowed(msg, text, cfg) {
  const access = checkAccess(msg, cfg?.access);
  if (!access.allowed) {
    return { allowed: false, reason: access.reason === 'listed' ? 'listed' : access.reason };
  }

  const banned = checkBannedWords(text, cfg?.access);
  if (banned.blocked) {
    return { allowed: false, reason: 'banned-word', matched: banned.matched };
  }

  return { allowed: true, reason: '' };
}