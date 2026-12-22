/**
 * 定时任务：cron 表达式解析 + 主动推送。
 *
 * 为什么自己写解析而不引依赖
 * ─────────────────────────
 * 标准 5 段 cron 的解析逻辑不到 100 行，引入一个第三方包反而多一层版本与安全风险。
 * 而且这里只需要「判断某个时刻是否命中」，不需要完整的调度器特性。
 *
 * 支持的语法
 *   ┌───────── 分钟 (0-59)
 *   │ ┌─────── 小时 (0-23)
 *   │ │ ┌───── 日   (1-31)
 *   │ │ │ ┌─── 月   (1-12)
 *   │ │ │ │ ┌─ 星期 (0-6，0=周日；也接受 SUN-SAT)
 *   │ │ │ │ │
 *   * * * * *
 *
 * 每段支持：`*`、`数字`、`范围 a-b`、`列表 a,b,c`、`步长 星/斜杠n`、`范围+a-b/n`
 *
 * 设计取舍
 * ─────────
 * 1. 用「每分钟检查一次 + 记住上次触发时间」而不是精确 setTimeout 到下一分钟：
 *    前者对系统休眠/时钟漂移更宽容，也不会因为一次长任务堆积多个定时器。
 * 2. 任务执行串行：同一个任务不会并发跑两份（AI 生成可能较慢）。
 * 3. 单个任务失败只记日志，不影响其他任务，也不会让调度器停摆。
 */

/** 各段取值范围 */
const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'weekday', min: 0, max: 6 },
];

/** 星期别名 */
const WEEKDAY_ALIAS = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

/**
 * 解析单个字段为「允许值集合」。
 * @returns {Set<number>}
 */
function parseField(raw, { name, min, max }) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) throw new Error(`${name} 段为空`);

  const out = new Set();

  for (const part of text.split(',')) {
    const piece = part.trim();
    if (!piece) throw new Error(`${name} 段有空的项`);

    // 步长：*/5 或 1-30/2
    let rangePart = piece;
    let step = 1;
    const slash = piece.indexOf('/');
    if (slash !== -1) {
      rangePart = piece.slice(0, slash).trim();
      const stepText = piece.slice(slash + 1).trim();
      step = Number(stepText);
      if (!Number.isInteger(step) || step < 1) {
        throw new Error(`${name} 段的步长不合法：${piece}`);
      }
    }

    let from;
    let to;

    if (rangePart === '*') {
      from = min;
      to = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map((s) => s.trim());
      from = toNumber(a, name, min, max);
      to = toNumber(b, name, min, max);
      if (from > to) throw new Error(`${name} 段范围颠倒：${piece}`);
    } else {
      from = toNumber(rangePart, name, min, max);
      // 单值时，若带步长（如 5/10）按「从 5 开始每 10 个」理解
      to = slash === -1 ? from : max;
    }

    for (let v = from; v <= to; v += step) out.add(v);
  }

  if (out.size === 0) throw new Error(`${name} 段没有有效值`);

  // 星期允许 7 表示周日（部分习惯写法）
  if (name === 'weekday' && out.has(7)) {
    out.delete(7);
    out.add(0);
  }

  return out;
}

/** 把一段文本转成数字，必要时查星期别名 */
function toNumber(text, name, min, max) {
  const t = String(text ?? '').trim().toLowerCase();
  let n;

  if (name === 'weekday' && t in WEEKDAY_ALIAS) {
    n = WEEKDAY_ALIAS[t];
  } else {
    n = Number(t);
  }

  if (!Number.isInteger(n)) throw new Error(`${name} 段不是整数：${text}`);
  // 星期允许 7（周日）这一个例外
  const effectiveMax = name === 'weekday' ? 7 : max;
  if (n < min || n > effectiveMax) {
    throw new Error(`${name} 段超出范围 ${min}-${effectiveMax}：${text}`);
  }
  return n;
}

/**
 * 解析 5 段 cron 表达式。
 * @param {string} spec
 * @returns {{ minute: Set<number>, hour: Set<number>, day: Set<number>, month: Set<number>, weekday: Set<number>,
 *             dayWildcard: boolean, weekdayWildcard: boolean, source: string }}
 */
export function parseCron(spec) {
  const text = String(spec ?? '').trim();
  if (!text) throw new Error('cron 表达式为空');

  const parts = text.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`cron 表达式需要 5 段（分 时 日 月 周），实际 ${parts.length} 段：${text}`);
  }

  const sets = {};
  FIELDS.forEach((f, i) => {
    sets[f.name] = parseField(parts[i], f);
  });

  return {
    ...sets,
    // 「日」和「星期」同时限定时，cron 的标准语义是「或」关系；
    // 需要知道它们是否被显式限定，才能正确实现这个规则。
    dayWildcard: parts[2].trim() === '*',
    monthWildcard: parts[3].trim() === '*',
    weekdayWildcard: parts[4].trim() === '*',
    source: text,
  };
}

/**
 * 判断某个时刻是否命中 cron 表达式。
 * @param {object} parsed parseCron 的返回值
 * @param {Date} date
 */
export function matchesCron(parsed, date) {
  if (!parsed.minute.has(date.getMinutes())) return false;
  if (!parsed.hour.has(date.getHours())) return false;
  if (!parsed.month.has(date.getMonth() + 1)) return false;

  const domHit = parsed.day.has(date.getDate());
  const dowHit = parsed.weekday.has(date.getDay());

  // 标准 cron 规则：日与星期都被限定时取「或」，否则只看被限定的那个
  if (!parsed.dayWildcard && !parsed.weekdayWildcard) return domHit || dowHit;
  if (!parsed.dayWildcard) return domHit;
  if (!parsed.weekdayWildcard) return dowHit;
  return true;
}

/** 校验表达式是否合法（供接口用，返回错误信息而不是抛） */
export function validateCron(spec) {
  try {
    const parsed = parseCron(spec);
    return { ok: true, parsed };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

/**
 * 把 cron 表达式翻译成中文描述，方便界面上确认「我配的对不对」。
 * 只覆盖常见写法，复杂表达式返回原文。
 */
export function describeCron(spec) {
  let parsed;
  try {
    parsed = parseCron(spec);
  } catch {
    return String(spec ?? '');
  }

  const fmtSet = (set, max) => {
    const arr = [...set].sort((a, b) => a - b);
    // 连续区间压缩成 a-b
    const ranges = [];
    let start = arr[0];
    let prev = arr[0];
    for (let i = 1; i < arr.length; i += 1) {
      if (arr[i] === prev + 1) {
        prev = arr[i];
        continue;
      }
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = arr[i];
      prev = arr[i];
    }
    if (start !== undefined) ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
    return ranges.join(',');
  };

  // 全通配
  if (parsed.minute.size === 60 && parsed.hour.size === 24) {
    return '每分钟';
  }
  if (parsed.minute.size === 60) {
    return '每分钟';
  }

  const minuteText = fmtSet(parsed.minute, 59);
  const hourText = fmtSet(parsed.hour, 23);

  const timePart = parsed.hour.size === 24
    ? `每小时第 ${minuteText} 分`
    : `${hourText} 时 ${minuteText} 分`;

  const extras = [];
  if (!parsed.monthWildcard && parsed.month.size !== 12) extras.push(`${fmtSet(parsed.month, 12)} 月`);
  if (!parsed.dayWildcard && parsed.day.size !== 31) extras.push(`${fmtSet(parsed.day, 31)} 日`);

  const WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  if (!parsed.weekdayWildcard && parsed.weekday.size !== 7) {
    extras.push([...parsed.weekday].sort().map((d) => WEEK_CN[d]).join('、'));
  }

  return extras.length > 0
    ? `${extras.join(' ')} ${timePart}`
    : `每天 ${timePart}`;
}

/**
 * 定时任务调度器。
 */
export class CronScheduler {
  /**
   * @param {{
   *   getConfig: () => object,
   *   runJob: (job: object) => Promise<void>,
   *   log?: (level: string, text: string) => void,
   *   now?: () => Date,
   * }} options
   */
  constructor({ getConfig, runJob, log, now } = {}) {
    this.getConfig = getConfig;
    this.runJob = runJob;
    this.log = log ?? (() => {});
    this.now = now ?? (() => new Date());

    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** 上次检查到的「分钟」戳，避免同一分钟重复执行 */
    this.lastCheckMinute = -1;
    /** 每个任务上一次执行时间（毫秒），用于去重与展示 */
    this.lastRuns = new Map();
    /** 正在执行的任务 ID，避免并发跑同一个任务 */
    this.running = new Set();
    /** 最近一次执行结果（供控制台） */
    this.history = [];
    /** 解析缓存：spec 字符串 → 解析结果 */
    this.parseCache = new Map();
  }

  /** 取任务的解析结果（带缓存 + 错误兜底） */
  #parsed(spec) {
    const key = String(spec ?? '');
    if (this.parseCache.has(key)) return this.parseCache.get(key);

    const result = validateCron(key);
    const value = result.ok ? result.parsed : { error: result.error, source: key };
    this.parseCache.set(key, value);
    return value;
  }

  /** 启动轮询 */
  start({ intervalMs = 30000 } = {}) {
    if (this.timer) return this;
    // 对齐到整分钟会更准，但 30 秒轮询已经足够（cron 精度就是分钟）
    this.timer = setInterval(() => this.tick().catch((err) => {
      this.log('error', `定时任务检查出错：${err?.message ?? err}`);
    }), intervalMs);
    this.timer.unref?.();
    this.log('info', '定时任务调度器已启动');
    return this;
  }

  /** 停止轮询 */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 检查一次：命中的任务就执行。
   * 抽成独立方法，便于测试直接调用而不必等真实时间。
   */
  async tick(date = this.now()) {
    const cfg = this.getConfig() ?? {};
    const cron = cfg.cron ?? {};
    if (cron.enabled === false) return { ran: 0, skipped: 0 };

    const jobs = Array.isArray(cron.jobs) ? cron.jobs : [];
    if (jobs.length === 0) return { ran: 0, skipped: 0 };

    const minuteStamp = Math.floor(date.getTime() / 60000);
    // 同一分钟内只判一次（轮询间隔可能短于 60s）
    if (minuteStamp === this.lastCheckMinute) return { ran: 0, skipped: 0 };
    this.lastCheckMinute = minuteStamp;

    let ran = 0;
    let skipped = 0;

    for (const job of jobs) {
      if (job.enabled === false) {
        skipped += 1;
        continue;
      }
      if (!job.spec || !job.targetId) {
        skipped += 1;
        continue;
      }

      const parsed = this.#parsed(job.spec);
      if (parsed.error) {
        this.log('warn', `任务「${job.label}」的 cron 不合法：${parsed.error}`);
        skipped += 1;
        continue;
      }
      if (!matchesCron(parsed, date)) continue;

      // 同一分钟已经跑过就跳过（防止多实例/重复 tick）
      const last = this.lastRuns.get(job.id) ?? 0;
      if (Math.floor(last / 60000) === minuteStamp) continue;

      // 上一个还没跑完就跳过（AI 生成可能很慢）
      if (this.running.has(job.id)) {
        this.log('warn', `任务「${job.label}」上一次还没执行完，跳过本次`);
        skipped += 1;
        continue;
      }

      ran += 1;
      this.lastRuns.set(job.id, date.getTime());
      this.#execute(job).catch(() => {});
    }

    return { ran, skipped };
  }

  /** 执行单个任务 */
  async #execute(job) {
    this.running.add(job.id);
    const at = this.now().toISOString();
    try {
      await this.runJob(job);
      this.#recordHistory({ id: job.id, label: job.label, at, ok: true });
      this.log('info', `定时任务已执行：${job.label}`);
    } catch (err) {
      this.#recordHistory({ id: job.id, label: job.label, at, ok: false, error: String(err?.message ?? err) });
      this.log('error', `定时任务失败：${job.label} — ${err?.message ?? err}`);
    } finally {
      this.running.delete(job.id);
    }
  }

  #recordHistory(entry) {
    this.history.unshift(entry);
    if (this.history.length > 50) this.history.length = 50;
  }

  /** 供控制台展示：任务 + 下次是否已解析成功 */
  list() {
    const cfg = this.getConfig() ?? {};
    const cron = cfg.cron ?? {};
    const jobs = Array.isArray(cron.jobs) ? cron.jobs : [];

    return {
      enabled: cron.enabled !== false,
      running: Boolean(this.timer),
      jobs: jobs.map((j) => {
        const parsed = this.#parsed(j.spec);
        return {
          ...j,
          description: parsed.error ? `表达式有误：${parsed.error}` : describeCron(j.spec),
          valid: !parsed.error,
          lastRun: this.lastRuns.get(j.id) ?? 0,
          isRunning: this.running.has(j.id),
        };
      }),
      history: this.history.slice(0, 20),
    };
  }

  /** 手动触发一次（供控制台「立即执行」） */
  async runNow(jobId) {
    const cfg = this.getConfig() ?? {};
    const jobs = Array.isArray(cfg.cron?.jobs) ? cfg.cron.jobs : [];
    const job = jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`找不到任务：${jobId}`);
    if (this.running.has(job.id)) throw new Error('该任务正在执行中');

    await this.#execute(job);
    return { ok: true, job: job.label };
  }
}