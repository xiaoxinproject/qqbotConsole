/**
 * OpenAI 兼容的对话客户端。
 *
 * 只依赖 Node 内置 fetch，因此任何暴露 /chat/completions 的服务都能用：
 * OpenAI、DeepSeek、Moonshot、通义、Ollama、one-api 中转等。
 *
 * 支持 function calling（tools）：模型可以要求调用工具（例如发图片）。
 */
import { classifyError } from './errors.mjs';

export class AiError extends Error {
  constructor(message, { status = 0, kind = 'unknown', detail = '' } = {}) {
    super(message);
    this.name = 'AiError';
    this.status = status;
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * 把配置解析成「通道列表」：主通道在前，备用通道按顺序在后。
 * 备用通道里留空的字段（baseUrl / apiKey / model）继承主通道，便于只换其中一项。
 *
 * @returns {Array<{label:string, baseUrl:string, apiKey:string, model:string, isPrimary:boolean}>}
 */
export function resolveChannels(cfg) {
  const primary = {
    label: '主通道',
    baseUrl: String(cfg?.baseUrl ?? '').trim(),
    apiKey: String(cfg?.apiKey ?? '').trim(),
    model: String(cfg?.model ?? '').trim(),
    isPrimary: true,
  };

  const channels = [primary];
  for (const [i, f] of (Array.isArray(cfg?.fallbacks) ? cfg.fallbacks : []).entries()) {
    const rawBase = String(f?.baseUrl ?? '').trim();
    const rawKey = String(f?.apiKey ?? '').trim();
    const rawModel = String(f?.model ?? '').trim();

    // 三项全空 = 用户只加了一行却没填任何东西。
    // 若也继承主通道，就会得到一个「主通道的副本」，白白多打一次请求。
    if (!rawBase && !rawKey && !rawModel) continue;

    const ch = {
      label: String(f?.label ?? '').trim() || `备用通道 ${i + 1}`,
      baseUrl: rawBase || primary.baseUrl,
      apiKey: rawKey || primary.apiKey,
      model: rawModel || primary.model,
      isPrimary: false,
    };
    // 继承后仍不完整的通道没有意义，跳过
    if (!ch.baseUrl || !ch.apiKey || !ch.model) continue;
    channels.push(ch);
  }
  return channels;
}

export class AiClient {
  constructor(getConfig) {
    /** @type {() => import('./config.mjs').DEFAULT_CONFIG['ai']} */
    this.getConfig = getConfig;
    /** 最近一次成功使用的通道（供日志/统计查看） */
    this.lastChannel = null;
  }

  get configured() {
    return this.configuredFor(this.getConfig());
  }

  /** 指定配置是否可用（会话级覆盖时用它判断） */
  configuredFor(cfg) {
    return Boolean(cfg?.enabled && cfg?.apiKey && cfg?.baseUrl && cfg?.model);
  }

  /** 未配置时给出明确原因，供前端展示 */
  describeMissing() {
    return this.describeMissingFor(this.getConfig());
  }

  describeMissingFor(cfg) {
    const missing = [];
    if (!cfg?.enabled) missing.push('ai.enabled 未开启');
    if (!cfg?.apiKey) missing.push('apiKey 未填写');
    if (!cfg?.baseUrl) missing.push('baseUrl 未填写');
    if (!cfg?.model) missing.push('model 未填写');
    return missing;
  }

  /**
   * 发起一次对话。
   *
   * @param {{
   *   messages: Array<{role:string, content:string}>,
   *   signal?: AbortSignal,
   *   stream?: boolean,
   *   onDelta?: (delta: string, full: string) => void,
   *   tools?: Array<object>,
   *   toolChoice?: string | object,
   * }} params
   * @returns {Promise<{ content: string, toolCalls: Array<{id:string,type:string,name:string,arguments:string}> }>}
   *   `content` 是文本回复，`toolCalls` 是模型要求调用的工具（无则空数组）。
   *   两者可能同时存在，也可能只有其一。
   */
  async chat({ messages, signal, stream = false, onDelta, tools, toolChoice, extraSystem, skipSystem = false, cfg: cfgOverride } = {}) {
    // cfgOverride 用于「会话级配置」：不同群可以配不同模型/提供商。
    // 不传时退回全局配置，保持原有行为。
    const cfg = cfgOverride ?? this.getConfig();
    if (!this.configuredFor(cfg)) {
      throw new AiError(`AI 未配置完整：${this.describeMissingFor(cfg).join('、')}`, { kind: 'config' });
    }

    // extraSystem 用于追加「本环境真实可用的工具」说明，
    // 避免模型沿用其它实现（如 openclaw）提示词里的工具名而调用不存在的工具
    const systemContent = extraSystem
      ? `${cfg.systemPrompt}\n\n${extraSystem}`
      : cfg.systemPrompt;

    const channels = resolveChannels(cfg);
    const failoverOn = Array.isArray(cfg.failoverOn) ? cfg.failoverOn : [];
    const errors = [];

    for (const [index, channel] of channels.entries()) {
      try {
        const out = await this.#requestOnce({
          channel, cfg, systemContent, messages, signal, stream, onDelta, tools, toolChoice, skipSystem,
        });
        if (index > 0) {
          // 转移成功：留痕，便于在日志里看到「主通道挂了」
          console.warn(`[ai] 已切换到「${channel.label}」（${channel.model}）`);
        }
        this.lastChannel = { label: channel.label, model: channel.model, baseUrl: channel.baseUrl, index };
        return out;
      } catch (err) {
        errors.push({ channel: channel.label, kind: err?.kind, message: err?.message });

        // 流式已经吐了内容就不能换通道重试，否则用户会收到重复内容
        if (err?.partial) throw err;

        const canFailover = failoverOn.includes(err?.kind)
          && index < channels.length - 1
          && !err?.noFailover;
        if (!canFailover) {
          // 不能转移时，把「所有通道都试过」的上下文带上，便于排查
          if (errors.length > 1) {
            err.detail = `${err.detail ? `${err.detail}\n` : ''}已尝试通道：`
              + errors.map((e) => `${e.channel}(${e.kind ?? '?'})`).join(' → ');
          }
          throw err;
        }
        console.warn(`[ai] 「${channel.label}」失败（${err?.kind ?? '?'}）：${err?.message ?? err}，尝试下一个通道`);
      }
    }

    // 理论上不会到这里（最后一个通道的失败会直接抛出）
    throw new AiError('所有 AI 通道都失败了', { kind: 'network', detail: JSON.stringify(errors) });
  }

  /** 对单个通道发起一次请求 */
  async #requestOnce({ channel, cfg, systemContent, messages, signal, stream, onDelta, tools, toolChoice, skipSystem }) {
    const basePayload = {
      model: channel.model,
      // skipSystem：内部任务（如上下文摘要）用，不注入人设与工具说明，
      // 否则模型会用角色口吻写摘要、甚至把工具清单写进去。
      messages: skipSystem
        ? [...messages]
        : [{ role: 'system', content: systemContent }, ...messages],
      temperature: cfg.temperature,
      max_tokens: cfg.maxTokens,
      stream: Boolean(stream),
      ...(Array.isArray(tools) && tools.length > 0
        ? { tools, tool_choice: toolChoice ?? 'auto' }
        : {}),
    };

    // 流式默认拿不到 usage，需要显式要求（OpenAI 的 stream_options）。
    // 但部分兼容服务不认识这个字段会直接 400，所以失败时去掉它重试一次。
    const wantUsage = Boolean(stream) && cfg.usageTracking !== false;
    const withUsage = wantUsage
      ? { ...basePayload, stream_options: { include_usage: true } }
      : basePayload;

    const res = await this.#send({ channel, cfg, payload: withUsage, stream, signal });

    if (!res.ok) {
      const text = await safeText(res);
      // 服务不认 stream_options → 去掉它重试一次（只是拿不到 usage 而已）
      if (wantUsage && res.status === 400 && /stream_options/i.test(text)) {
        const retry = await this.#send({ channel, cfg, payload: basePayload, stream, signal });
        return this.#finish({ res: retry, stream, onDelta, basePayload });
      }
      throw new AiError(`AI 服务返回 HTTP ${res.status}`, {
        status: res.status,
        kind: classifyError({ status: res.status }),
        detail: text.slice(0, 500),
      });
    }

    return this.#finish({ res, stream, onDelta, basePayload });
  }

  /** 发一次 HTTP 请求（不含业务判断） */
  async #send({ channel, cfg, payload, stream, signal }) {
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await fetch(`${channel.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: stream ? 'text/event-stream' : 'application/json',
          authorization: `Bearer ${channel.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: combined,
      });
    } catch (err) {
      throw toAiError(err, { ...cfg, baseUrl: channel.baseUrl });
    }
  }

  /** 解析响应并附上 usage */
  async #finish({ res, stream, onDelta, basePayload }) {
    if (!res.ok) {
      const text = await safeText(res);
      throw new AiError(`AI 服务返回 HTTP ${res.status}`, {
        status: res.status,
        kind: classifyError({ status: res.status }),
        detail: text.slice(0, 500),
      });
    }

    if (!stream) {
      const data = await res.json().catch(async () => {
        throw new AiError('AI 返回的内容不是合法 JSON', { kind: 'protocol' });
      });
      const message = data?.choices?.[0]?.message;
      const content = typeof message?.content === 'string' ? message.content.trim() : '';
      const toolCalls = normalizeToolCalls(message?.tool_calls);
      if (!content && toolCalls.length === 0) {
        throw new AiError('AI 返回了空回复', {
          kind: 'protocol',
          detail: JSON.stringify(data).slice(0, 500),
        });
      }
      return {
        content,
        toolCalls,
        usage: normalizeUsage(data?.usage, basePayload.model, content),
      };
    }

    return this.#consumeStream(res, onDelta, basePayload.model);
  }

  /** 解析 SSE 流，逐块回调 onDelta，并累积 tool_calls 分片 */
  async #consumeStream(res, onDelta, model = '') {
    if (!res.body) throw new AiError('AI 流式响应没有 body', { kind: 'protocol' });

    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let full = '';
    let sawAny = false;
    let rawUsage = null;
    const acc = new Map();

    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });

        // SSE 以空行分隔事件
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          // usage 通常出现在最后一个事件（stream_options.include_usage 时）
          const eventUsage = extractUsageFromEvent(rawEvent);
          if (eventUsage) rawUsage = eventUsage;

          const { deltas, done } = parseSseEvent(rawEvent);
          for (const delta of deltas) {
            if (typeof delta.content === 'string' && delta.content) {
              sawAny = true;
              full += delta.content;
              onDelta?.(delta.content, full);
            }
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
              sawAny = true;
              accumulateToolCalls(acc, delta.tool_calls);
            }
          }
          if (done) {
            if (!sawAny) throw new AiError('AI 流式响应为空', { kind: 'protocol' });
            return {
              content: full.trim(),
              toolCalls: finalizeToolCalls(acc),
              usage: normalizeUsage(rawUsage, model, full),
            };
          }
        }
      }
    } catch (err) {
      // 关键：已经把内容推送给用户了才出事 —— 这时**不能**故障转移重试，
      // 否则新通道会从头再吐一遍，用户看到重复内容。
      if (sawAny || full) {
        const wrapped = err instanceof AiError
          ? err
          : new AiError(`AI 流式响应中断：${err?.message ?? err}`, { kind: 'network' });
        wrapped.partial = true;
        throw wrapped;
      }
      throw err;
    }

    if (!sawAny) throw new AiError('AI 流式响应在返回内容前结束', { kind: 'protocol' });
    return {
      content: full.trim(),
      toolCalls: finalizeToolCalls(acc),
      usage: normalizeUsage(rawUsage, model, full),
    };
  }
}

const DONE = Symbol('sse-done');

/**
 * 从一段 SSE 事件里取出 usage（stream_options.include_usage 时，usage 在单独的事件里）。
 * @returns {object|null}
 */
function extractUsageFromEvent(rawEvent) {
  for (const line of rawEvent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const json = JSON.parse(data);
      if (json?.usage && typeof json.usage === 'object') return json.usage;
    } catch {
      /* 忽略不完整行 */
    }
  }
  return null;
}

/**
 * 把各家不同的 usage 字段规整成统一结构。
 *
 * 为什么需要：OpenAI 用 prompt_tokens / completion_tokens，
 * 有些兼容服务用 input_tokens / output_tokens，还有的只给 total_tokens。
 * 拿不到时按字符数粗估，便于前端至少有个参考值。
 */
export function normalizeUsage(raw, model = '', text = '') {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let estimated = false;

  if (raw && typeof raw === 'object') {
    promptTokens = n(raw.prompt_tokens ?? raw.input_tokens);
    completionTokens = n(raw.completion_tokens ?? raw.output_tokens);
    totalTokens = n(raw.total_tokens);
  }

  // 完全拿不到 usage 时，用字符数粗估（中文约 1 字 ≈ 1~2 token，这里取保守估计）
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    estimated = true;
    completionTokens = Math.ceil(String(text ?? '').length * 0.75);
    totalTokens = completionTokens;
  } else if (totalTokens === 0) {
    totalTokens = promptTokens + completionTokens;
  }

  return { promptTokens, completionTokens, totalTokens, estimated, model: String(model ?? '') };
}

/**
 * 估算费用。只有内置了几家常见模型的价格，其余需要用户在配置里填单价。
 * @param {object} usage normalizeUsage 的返回
 * @param {{promptPerK?:number, completionPerK?:number}} price 每千 token 单价（元）
 * @returns {number} 元；无法估算返回 0
 */
export function estimateCost(usage, price = {}) {
  const p = Number(price?.promptPerK);
  const c = Number(price?.completionPerK);
  if (!Number.isFinite(p) && !Number.isFinite(c)) return 0;
  const prompt = Number(usage?.promptTokens) || 0;
  const completion = Number(usage?.completionTokens) || 0;
  const cost = (prompt / 1000) * (Number.isFinite(p) ? p : 0)
    + (completion / 1000) * (Number.isFinite(c) ? c : 0);
  return Math.round(cost * 1e6) / 1e6;
}

/**
 * 解析一段 SSE 事件。
 * 返回 { deltas, done }：deltas 是本次事件里的 delta 对象列表，
 * done 表示遇到了 [DONE]。先处理 deltas 再判 done，避免丢掉同一事件里的内容。
 */
function parseSseEvent(rawEvent) {
  const deltas = [];
  let done = false;

  for (const line of rawEvent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') {
      done = true;
      continue;
    }
    try {
      const json = JSON.parse(data);
      const delta = json?.choices?.[0]?.delta;
      if (delta && typeof delta === 'object') deltas.push(delta);
    } catch {
      /* 忽略不完整/非 JSON 行 */
    }
  }

  return { deltas, done };
}

/** 非流式响应里的 tool_calls */
function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((tc, index) => ({
      id: String(tc?.id ?? `call_${index}`),
      type: String(tc?.type ?? 'function'),
      name: String(tc?.function?.name ?? ''),
      arguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : '',
    }))
    .filter((tc) => tc.name);
}

/**
 * 累积流式 tool_calls 分片。
 * OpenAI 协议里同一个工具调用按 index 分片下发，name 与 arguments 都可能被切开，
 * 因此两者都做字符串拼接。
 */
function accumulateToolCalls(acc, list) {
  for (const tc of list) {
    const index = Number.isInteger(tc?.index) ? tc.index : 0;
    const cur = acc.get(index) ?? { id: '', type: 'function', name: '', arguments: '' };
    if (tc.id) cur.id = String(tc.id);
    if (tc.type) cur.type = String(tc.type);
    if (tc.function?.name) cur.name += String(tc.function.name);
    if (typeof tc.function?.arguments === 'string') cur.arguments += tc.function.arguments;
    acc.set(index, cur);
  }
}

function finalizeToolCalls(acc) {
  return [...acc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, tc]) => ({
      id: tc.id || `call_${index}`,
      type: tc.type || 'function',
      name: tc.name,
      arguments: tc.arguments,
    }))
    .filter((tc) => tc.name);
}

function toAiError(err, cfg) {
  if (err?.name === 'TimeoutError') {
    return new AiError(`AI 请求超时（${cfg.timeoutMs}ms）`, { kind: 'timeout' });
  }
  if (err?.name === 'AbortError') {
    return new AiError('AI 请求已取消', { kind: 'aborted' });
  }
  return new AiError(`无法连接 AI 服务：${err?.message ?? err}`, {
    kind: 'network',
    detail: cfg.baseUrl,
  });
}

async function safeText(res) {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/** 把 AiError 转成给用户看的简短中文提示 */
export function describeAiError(err) {
  // 按 kind 字段识别：跨模块副本或错误被重新包装时 instanceof 会失效
  const kind = typeof err?.kind === 'string' ? err.kind : err instanceof AiError ? err.kind : '';
  switch (kind) {
    case 'config':
      return '机器人还没配置好 AI，请在控制台「AI 设置」里填写。';
    case 'auth':
      return 'AI 服务的 API Key 无效或没有权限。';
    case 'rate_limit':
      return 'AI 服务当前限流，请稍后再试。';
    case 'timeout':
      return 'AI 思考超时了，请稍后再试。';
    case 'aborted':
      return 'AI 请求已取消。';
    case 'network':
      return '连不上 AI 服务，请检查 baseUrl 与网络。';
    case 'server':
      return 'AI 服务暂时不可用，请稍后再试。';
    default:
      return 'AI 回复失败，请查看控制台日志。';
  }
}