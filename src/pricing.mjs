/**
 * 模型参考价模板。
 *
 * 用途
 * ────
 * 让用户在设置里选一个模型，就把「输入 / 输出」单价自动填好，不用自己查、
 * 也不用自己做单位换算。填完仍可手动修改（比如用了自己的折扣或中转站）。
 *
 * 单位说明（重要）
 * ───────────────
 * 各家官网（含千问 AI 平台）普遍按「元 / 百万 tokens」标价，
 * 而本程序配置里存的是「元 / 千 tokens」（字段名 pricePromptPerK）。
 * 两者差 1000 倍，所以模板里统一用 perM 记录原始价，
 * 需要写入配置时用 toPerK() 换算 —— 直接把官网数字填进配置会让费用偏高 1000 倍。
 *
 * 数据来源
 * ────────
 * https://platform.qianwenai.com/pricing/api
 * 抓取时间：2026-10-28。价格会变，这里只是「参考默认值」，用户可随时改。
 */
export const PRICE_SOURCE = {
  url: 'https://platform.qianwenai.com/pricing/api',
  fetchedAt: '2026-10-28',
  currency: 'CNY',
  /** 原始价格的计价单位：元 / 百万 tokens */
  unit: 'perM',
};

/**
 * 参考价表。
 *
 * input / output / cachedInput 均为「元 / 百万 tokens」。
 * cachedInput 是「输入（缓存命中）」价，通常便宜很多；没有就不填。
 *
 * 注意：部分模型按时段（忙时 / 闲时）或上下文长度分档计价。
 * 这里取「常规时段 + 常见上下文」那一档，并在 note 里说明，
 * 避免默认值过于乐观导致费用低估。
 */
export const PRICE_TEMPLATES = [
  // ── 千问（Qwen）
  { model: 'qwen3.8-max', input: 12, output: 36, cachedInput: 1.5 },
  { model: 'qwen3.8-flash', input: 0.8, output: 2.7, cachedInput: 0.1 },
  { model: 'qwen3.8-2.4t-a95b', input: 12, output: 36, cachedInput: 1.5 },
  {
    model: 'qwen3.7-plus',
    input: 2,
    output: 8,
    cachedInput: 0.4,
    note: '按输入 <=256k 档；更长上下文价格更高（¥6/¥24）',
  },
  { model: 'qwen3.7-max', input: 12, output: 36, cachedInput: 2.4 },
  {
    model: 'qwen3.7-flash',
    input: 0.2,
    output: 0.8,
    cachedInput: 0.04,
    note: '按输入 <=32k 档；32k-256k 为 ¥0.6/¥2.4，256k-1m 为 ¥1.2/¥4.8',
  },

  // ── 三方模型
  { model: 'ZHIPU/GLM-5.3-FlashX', input: 2, output: 7, cachedInput: 0.57 },
  { model: 'ZHIPU/GLM-5.3-Flash', input: 0.8, output: 2.8, cachedInput: 0.23 },
  { model: 'ZHIPU/GLM-5.3', input: 8, output: 28, cachedInput: 2 },
  {
    model: 'deepseek-v4.1-flash',
    input: 2,
    output: 8,
    cachedInput: 0.2,
    note: '按忙时（8-22 点）计；闲时（22-8 点）为 ¥1/¥4',
    alt: { label: '闲时价', input: 1, output: 4, cachedInput: 0.1 },
  },
  {
    model: 'deepseek-v4.1-flash-1017',
    input: 2,
    output: 8,
    cachedInput: 0.2,
    note: '按忙时（8-22 点）计；闲时（22-8 点）为 ¥1/¥4',
    alt: { label: '闲时价', input: 1, output: 4, cachedInput: 0.1 },
  },
  {
    model: 'deepseek-v4-pro-0813',
    input: 9,
    output: 27,
    cachedInput: 0.9,
    note: '按忙时（8-22 点）计；闲时（22-8 点）为 ¥4.5/¥13.5',
    alt: { label: '闲时价', input: 4.5, output: 13.5, cachedInput: 0.45 },
  },
  { model: 'kimi/kimi-k3.1-pro-highspeed', input: 26, output: 136, cachedInput: 1.3 },
  { model: 'kimi/kimi-k3.1-pro', input: 13, output: 68, cachedInput: 1.3 },
];

/**
 * 把「元 / 百万 tokens」换成「元 / 千 tokens」。
 * 配置里存的是后者，换算错 1000 倍会让费用统计完全失真。
 */
export function toPerK(perM) {
  const n = Number(perM);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round((n / 1000) * 1e6) / 1e6;
}

/** 反向换算（展示用） */
export function toPerM(perK) {
  const n = Number(perK);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 1000 * 1e4) / 1e4;
}

/**
 * 按模型名查参考价。
 *
 * 先精确匹配，再退回「最长前缀匹配」—— 用户常写带日期或版本后缀的名字
 * （如 deepseek-v4.1-flash-1017），精确匹配不到时前缀匹配更实用。
 *
 * @param {string} model
 * @returns {object|null} 命中的模板项（含 model 字段为模板里的规范名）
 */
export function findPriceTemplate(model) {
  const name = String(model ?? '').trim();
  if (!name) return null;

  // 1) 精确（忽略大小写）
  const lower = name.toLowerCase();
  const exact = PRICE_TEMPLATES.find((t) => t.model.toLowerCase() === lower);
  if (exact) return exact;

  // 2) 最长前缀匹配：避免 "qwen3.7" 抢先匹配掉 "qwen3.7-flash"
  let best = null;
  for (const t of PRICE_TEMPLATES) {
    const key = t.model.toLowerCase();
    if (lower.startsWith(key) && (!best || key.length > best.model.length)) best = t;
  }
  return best;
}

/** 供前端下拉用的列表（按名字排序，带简要说明） */
export function listPriceTemplates() {
  return PRICE_TEMPLATES
    .map((t) => ({
      model: t.model,
      input: t.input,
      output: t.output,
      cachedInput: t.cachedInput ?? null,
      note: t.note ?? '',
      hasAlt: Boolean(t.alt),
    }))
    .sort((a, b) => a.model.localeCompare(b.model));
}

/**
 * 把模板换算成写配置用的值。
 * @param {object} entry 模板项
 * @param {{ alt?: boolean }} [opts] alt=true 时取备用档（如闲时价）
 */
export function templateToConfig(entry, { alt = false } = {}) {
  if (!entry) return { pricePromptPerK: 0, priceCompletionPerK: 0 };
  const src = alt && entry.alt ? entry.alt : entry;
  return {
    pricePromptPerK: toPerK(src.input),
    priceCompletionPerK: toPerK(src.output),
  };
}

/** 一句话描述某模型的价格（给界面上的提示用） */
export function describePrice(entry) {
  if (!entry) return '';
  const parts = [
    `输入 ¥${entry.input}/M`,
    `输出 ¥${entry.output}/M`,
  ];
  if (entry.cachedInput !== undefined) parts.push(`缓存命中 ¥${entry.cachedInput}/M`);
  const base = parts.join('　');
  return entry.note ? `${base}（${entry.note}）` : base;
}