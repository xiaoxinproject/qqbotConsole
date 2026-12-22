/**
 * 文生图（AI 画图）：把一段画面描述生成图片。
 *
 * 阿里云有**两套端点**，按模型自动选择：
 *   1. **同步**（`multimodal-generation`）：qwen-image 系列走这里，一次请求直接返回图片。
 *      返回路径：`output.choices[0].message.content[].image`
 *   2. **异步**（`text2image/image-synthesis`）：wanx 系列走这里，先拿 task_id 再轮询。
 *      返回路径：`output.results[].url`
 *
 * 踩过的坑：把 qwen-image 类型的模型发到异步端点，会报
 * `InvalidParameter url error`（不是"模型不存在"，而是端点不对）。
 */
import { sniffImageType } from './image.mjs';

const ALIYUN_BASE = 'https://dashscope.aliyuncs.com/api/v1';
const SYNC_URL = `${ALIYUN_BASE}/services/aigc/multimodal-generation/generation`;
const ASYNC_SUBMIT_URL = `${ALIYUN_BASE}/services/aigc/text2image/image-synthesis`;
const TASK_URL = (id) => `${ALIYUN_BASE}/tasks/${id}`;

/** 实测该账号可用的生图模型 */
export const IMAGE_GEN_MODELS = [
  { id: 'qwen-image-3.0', label: 'qwen-image-3.0（推荐）', endpoint: 'sync' },
  { id: 'qwen-image-3.0-pro', label: 'qwen-image-3.0-pro（质量更高）', endpoint: 'sync' },
  { id: 'qwen-image-2.1-turbo', label: 'qwen-image-2.1-turbo（更快）', endpoint: 'sync' },
  { id: 'wanx2.1-t2i-turbo', label: 'wanx2.1-t2i-turbo（经典，较慢）', endpoint: 'async' },
  { id: 'wanx2.1-t2i-plus', label: 'wanx2.1-t2i-plus（经典，质量高）', endpoint: 'async' },
];

/** 常用尺寸 */
export const IMAGE_GEN_SIZES = ['1024*1024', '1280*720', '720*1280', '1024*768', '768*1024'];

/** 按模型名推断端点（wanx 系列是异步的） */
export function endpointForModel(model) {
  return /^wanx/i.test(String(model ?? '')) ? 'async' : 'sync';
}

export class ImageGenError extends Error {
  constructor(message, { kind = 'unknown', detail = '' } = {}) {
    super(message);
    this.name = 'ImageGenError';
    this.kind = kind;
    this.detail = detail;
  }
}

export class ImageGenClient {
  /** @param {() => any} getConfig 取当前配置（需含 ai.apiKey 与 imageGen 段） */
  constructor(getConfig) {
    this.getConfig = getConfig;
  }

  get cfg() {
    return this.getConfig().imageGen ?? {};
  }

  /** 生图需要 API Key（复用「AI 对话」里的那个） */
  get configured() {
    const c = this.getConfig();
    return Boolean(String(c.aliyun?.apiKey ?? '').trim() || String(c.ai?.apiKey ?? '').trim());
  }

  /**
   * 生成一张图片。
   * @param {string} prompt 画面描述（中文即可）
   * @param {{ model?: string, size?: string, maxBytes?: number, timeoutMs?: number,
   *           signal?: AbortSignal, fetchImpl?: Function, pollIntervalMs?: number }} [options]
   * @returns {Promise<{ buffer: Buffer, contentType: string, sourceUrl: string,
   *   source: 'generated', model: string, bytes: number, latencyMs: number }>}
   */
  async generate(prompt, options = {}) {
    const text = String(prompt ?? '').trim();
    if (!text) throw new ImageGenError('画面描述为空', { kind: 'bad-input' });

    const rootCfg = this.getConfig();
    const apiKey = String(rootCfg.aliyun?.apiKey ?? '').trim() || String(rootCfg.ai?.apiKey ?? '').trim();
    if (!apiKey) {
      throw new ImageGenError('AI 画图需要 API Key，请在「设置 → 语音与图像」填写阿里云独立密钥，或配置默认 AI 提供商密钥', { kind: 'not-configured' });
    }

    const cfg = this.cfg;
    const model = options.model || cfg.model || 'qwen-image-3.0';
    const size = options.size || cfg.size || '1024*1024';
    const timeoutMs = Number(options.timeoutMs ?? cfg.timeoutMs) > 0 ? Number(options.timeoutMs ?? cfg.timeoutMs) : 120000;
    const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 8 * 1024 * 1024;
    const fetchImpl = options.fetchImpl ?? fetch;
    const started = Date.now();

    const endpoint = endpointForModel(model);
    const url = endpoint === 'async'
      ? await this.#submitAsync({ apiKey, model, prompt: text, size, timeoutMs, fetchImpl, pollIntervalMs: options.pollIntervalMs })
      : await this.#requestSync({ apiKey, model, prompt: text, size, timeoutMs, fetchImpl, signal: options.signal });

    const image = await this.#download(url, { maxBytes, fetchImpl, timeoutMs });

    return {
      ...image,
      source: 'generated',
      model,
      latencyMs: Date.now() - started,
    };
  }

  /** 同步端点：qwen-image 系列 */
  async #requestSync({ apiKey, model, prompt, size, timeoutMs, fetchImpl, signal }) {
    let res;
    try {
      res = await fetchImpl(SYNC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          input: { messages: [{ role: 'user', content: [{ text: prompt }] }] },
          parameters: { size, n: 1 },
        }),
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw wrapNetwork(err, '画图');
    }

    const raw = await res.text().catch(() => '');
    const json = parseJson(raw, '画图');
    if (!res.ok) throw mapUpstreamError(res.status, json, raw, model, '画图');

    // 图片藏在 choices[0].message.content 数组里的 image 字段
    const content = json?.output?.choices?.[0]?.message?.content;
    const list = Array.isArray(content) ? content : content ? [content] : [];
    const url = list.map((c) => c?.image).find((u) => typeof u === 'string' && u.startsWith('http'));

    if (!url) {
      throw new ImageGenError('画图服务没有返回图片', {
        kind: 'no-image',
        detail: JSON.stringify(json).slice(0, 300),
      });
    }
    return url;
  }

  /** 异步端点：wanx 系列（提交 + 轮询） */
  async #submitAsync({ apiKey, model, prompt, size, timeoutMs, fetchImpl, pollIntervalMs }) {
    let res;
    try {
      res = await fetchImpl(ASYNC_SUBMIT_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          // 异步端点必须带这个头
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify({ model, input: { prompt }, parameters: { size, n: 1 } }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      throw wrapNetwork(err, '画图');
    }

    const raw = await res.text().catch(() => '');
    const json = parseJson(raw, '画图');
    if (!res.ok) throw mapUpstreamError(res.status, json, raw, model, '画图');

    const taskId = json?.output?.task_id;
    if (!taskId) {
      throw new ImageGenError('画图服务没有返回任务号', { kind: 'no-image', detail: raw.slice(0, 300) });
    }

    // 轮询直到成功（实测 turbo 约 19 秒）
    const deadline = Date.now() + timeoutMs;
    const interval = Number(pollIntervalMs) > 0 ? Number(pollIntervalMs) : 3000;
    while (Date.now() < deadline) {
      await sleep(interval);

      let pollRes;
      try {
        pollRes = await fetchImpl(TASK_URL(taskId), {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(20000),
        });
      } catch (err) {
        throw wrapNetwork(err, '画图');
      }

      const pollRaw = await pollRes.text().catch(() => '');
      const pollJson = parseJson(pollRaw, '画图');
      if (!pollRes.ok) throw mapUpstreamError(pollRes.status, pollJson, pollRaw, model, '画图');

      const out = pollJson?.output ?? {};
      const status = out.task_status;

      if (status === 'SUCCEEDED') {
        const url = (out.results ?? []).map((r) => r?.url).find((u) => typeof u === 'string' && u.startsWith('http'));
        if (!url) {
          throw new ImageGenError('画图完成但没有返回图片', { kind: 'no-image', detail: pollRaw.slice(0, 300) });
        }
        return url;
      }
      if (status === 'FAILED' || status === 'CANCELED') {
        const message = out.message ?? out.code ?? '未知原因';
        throw new ImageGenError(`画图失败：${message}`, { kind: 'upstream', detail: pollRaw.slice(0, 300) });
      }
      // RUNNING / PENDING → 继续等
    }

    throw new ImageGenError('画图超时（服务生成太慢）', { kind: 'timeout' });
  }

  /** 下载生成好的图片（OSS 临时链接，需立即取回） */
  async #download(url, { maxBytes, fetchImpl, timeoutMs }) {
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { 'user-agent': 'qqbot-console/0.1.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.min(timeoutMs, 30000)),
      });
    } catch (err) {
      throw wrapNetwork(err, '下载图片');
    }
    if (!res.ok) {
      throw new ImageGenError(`下载生成的图片失败：HTTP ${res.status}`, { kind: 'download' });
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new ImageGenError('下载到的图片是空的', { kind: 'download' });
    if (buffer.length > maxBytes) {
      throw new ImageGenError(`生成的图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB）`, { kind: 'too-large' });
    }

    const contentType = sniffImageType(buffer);
    if (!contentType) {
      throw new ImageGenError('生成结果不是可识别的图片格式', { kind: 'format' });
    }

    return { buffer, contentType, sourceUrl: url, bytes: buffer.length };
  }

  /** 用配置里现有的 Key 探测某模型是否可用（控制台用） */
  async test(prompt = '一只橘猫在窗台上晒太阳', options = {}) {
    const started = Date.now();
    const image = await this.generate(prompt, { ...options, maxBytes: options.maxBytes ?? 8 * 1024 * 1024 });
    return {
      ok: true,
      model: image.model,
      bytes: image.bytes,
      contentType: image.contentType,
      latencyMs: Date.now() - started,
      // 便于前端预览：给出本地可显示的形式
      dataUrl: `data:${image.contentType};base64,${image.buffer.toString('base64')}`,
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function parseJson(raw, action) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ImageGenError(`${action}服务返回了非 JSON 内容`, { kind: 'protocol', detail: String(raw).slice(0, 300) });
  }
}

function wrapNetwork(err, action) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new ImageGenError(`${action}超时`, { kind: 'timeout' });
  }
  return new ImageGenError(`连接${action}服务失败：${err?.message ?? err}`, { kind: 'network' });
}

/** 把上游错误码映射成可读的中文提示 */
function mapUpstreamError(status, json, raw, model, action) {
  const code = String(json?.code ?? `HTTP ${status}`);
  const message = String(json?.message ?? '');

  if (status === 429 || /Throttling|RateQuota/i.test(code)) {
    return new ImageGenError(`${action}触发限流，请稍后再试`, { kind: 'rate-limit', detail: message });
  }
  if (/Model not exist/i.test(message)) {
    return new ImageGenError(`${action}模型「${model}」不可用（账号可能未开通）`, { kind: 'model-not-found', detail: message });
  }
  if (/DataInspectionFailed|content.*(policy|violat)|敏感/i.test(`${code} ${message}`)) {
    return new ImageGenError('这个画面描述没有通过内容审核', { kind: 'content-filter', detail: message });
  }
  if (/url error/i.test(message)) {
    // 这个报错通常是端点选错了（把同步模型发到异步端点）
    return new ImageGenError(`${action}模型「${model}」用错了调用端点`, { kind: 'wrong-endpoint', detail: message });
  }
  if (status === 401 || status === 403 || /InvalidApiKey|AccessDenied/i.test(code)) {
    return new ImageGenError(`${action}鉴权失败，请检查 API Key`, { kind: 'auth', detail: message });
  }
  return new ImageGenError(`${action}失败：${message || code}`, { kind: 'upstream', detail: String(raw).slice(0, 300) });
}

/** 给用户看的中文提示 */
export function describeImageGenError(err) {
  const kind = typeof err?.kind === 'string' ? err.kind : '';
  switch (kind) {
    case 'not-configured':
      return '我还不会画图（缺 API Key），可以先给你找一张现成的。';
    case 'bad-input':
      return '没说要画什么，我就画不出来啦。';
    case 'content-filter':
      return '这个画面我没法画，换个说法试试？';
    case 'rate-limit':
      return '画图的服务有点忙，等会儿再画。';
    case 'model-not-found':
      return '画图的模型不可用，请在控制台「图片」里换一个。';
    case 'wrong-endpoint':
      return '画图模型配置有问题（用了不支持的端点），请在控制台检查。';
    case 'timeout':
      return '画图太慢了，超时了，再试一次吧。';
    case 'auth':
      return '画图鉴权失败，请检查 API Key。';
    case 'too-large':
    case 'download':
    case 'format':
    case 'no-image':
    case 'network':
    case 'protocol':
    case 'upstream':
      return '画图没成功，稍后我再试试。';
    default:
      return '画图失败了。';
  }
}