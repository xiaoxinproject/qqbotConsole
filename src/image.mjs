/**
 * 图片能力：按关键词搜到一张图，并下载成 buffer 交给官方 SDK 上传。
 *
 * 为什么不把 URL 直接交给 QQ：SDK 的 `{ url }` 是让**QQ 服务端**去拉取，
 * 要求 host 在白名单内，且 SDK 自己不下载。搜索出来的图来自各种站点，
 * 直传 URL 极易失败，所以这里统一由本地代下载（也顺便校验大小与真实类型）。
 */
import { randomUUID } from 'node:crypto';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/** QQ 平台图片上限 30MB，这里留出余量 */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** 搜索请求超时 */
const SEARCH_TIMEOUT_MS = 9000;
/** 单张图片下载超时 */
const DOWNLOAD_TIMEOUT_MS = 12000;

const IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
]);

/** 明显不是图片的扩展名，避免下载一堆网页 */
const BAD_EXT = /\.(html?|php|aspx?|jsp|js|css|json|xml|txt|pdf|mp4|mp3|webm|zip|rar|exe)$/i;

export class ImageError extends Error {
  constructor(message, { kind = 'unknown', detail = '' } = {}) {
    super(message);
    this.name = 'ImageError';
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * 搜图 + 下载。
 * @param {string} keyword 关键词，例如「哈哈哈 表情包」
 * @param {{ source?: 'auto'|'baidu'|'bing', maxBytes?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ buffer: Buffer, contentType: string, sourceUrl: string, source: string, bytes: number }>}
 */
export async function fetchMeme(keyword, options = {}) {
  const query = normalizeKeyword(keyword);
  if (!query) throw new ImageError('搜索关键词为空', { kind: 'bad-input' });

  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DOWNLOAD_TIMEOUT_MS;
  const preferred = options.source && options.source !== 'auto' ? options.source : null;

  const attempts = [];
  const errors = [];

  const plan = preferred
    ? [[preferred, SEARCHERS[preferred]]]
    : [['baidu', SEARCHERS.baidu], ['bing', SEARCHERS.bing]];

  for (const [name, search] of plan) {
    if (!search) continue;
    let candidates = [];
    try {
      candidates = await search(query);
    } catch (err) {
      errors.push(`${name} 搜索失败：${err?.message ?? err}`);
      continue;
    }
    if (candidates.length === 0) {
      errors.push(`${name} 没有搜到结果`);
      continue;
    }

    // 打乱候选顺序，避免每次都拿到同一张
    const picked = shuffle(candidates).slice(0, 5);
    for (const url of picked) {
      attempts.push(url);
      try {
        const image = await downloadImage(url, { maxBytes, timeoutMs });
        return { ...image, source: name };
      } catch (err) {
        errors.push(`${name} 下载失败(${hostOf(url)})：${err?.message ?? err}`);
      }
    }
  }

  throw new ImageError(`没能找到可用的图片（关键词：${query}）`, {
    kind: 'not-found',
    detail: errors.slice(0, 6).join('；'),
  });
}

/**
 * 下载一张远程图片并转成 data URL（供多模态模型「看图」使用）。
 * 与发图共用同一套大小/类型校验。
 */
export async function fetchImageAsDataUrl(url, options = {}) {
  const target = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(target)) {
    throw new ImageError('需要 http(s) 图片地址', { kind: 'bad-input' });
  }
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DOWNLOAD_TIMEOUT_MS;

  try {
    const image = await downloadImage(target, { maxBytes, timeoutMs });
    return {
      dataUrl: `data:${image.contentType};base64,${image.buffer.toString('base64')}`,
      contentType: image.contentType,
      bytes: image.bytes,
    };
  } catch (err) {
    throw err instanceof ImageError
      ? err
      : new ImageError(`图片读取失败：${err?.message ?? err}`, { kind: 'unknown', detail: target });
  }
}

/** 只提取 URL，不下载（文本协议回退路径用） */
export async function findImageUrl(keyword, options = {}) {
  const query = normalizeKeyword(keyword);
  if (!query) throw new ImageError('搜索关键词为空', { kind: 'bad-input' });

  const plan = options.source && options.source !== 'auto'
    ? [[options.source, SEARCHERS[options.source]]]
    : [['baidu', SEARCHERS.baidu], ['bing', SEARCHERS.bing]];

  for (const [name, search] of plan) {
    if (!search) continue;
    try {
      const list = await search(query);
      if (list.length > 0) return { url: pick(list), source: name };
    } catch { /* 换下一个源 */ }
  }
  throw new ImageError(`没能找到图片（关键词：${query}）`, { kind: 'not-found' });
}

// ---------------------------------------------------------------- 搜索源

/** 百度图片 JSON 接口：返回百度自家 CDN 直链，最稳 */
async function searchBaidu(query) {
  const url = `https://image.baidu.com/search/acjson?tn=resultjson_com&word=${encodeURIComponent(query)}&pn=0&rn=20&nc=1&ie=utf-8`;
  const res = await fetch(url, {
    headers: { 'user-agent': DEFAULT_UA, referer: 'https://image.baidu.com/' },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('返回内容不是 JSON');
  }
  return extractUrls(json?.data ?? [], ['thumbURL', 'middleURL', 'hoverURL', 'objURL', 'replaceUrl']);
}

/** 必应图片 async 接口：结果更杂，但来源多样（含大量表情包站） */
async function searchBing(query) {
  const url = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=1&count=35&mmasync=1`;
  const res = await fetch(url, {
    headers: { 'user-agent': DEFAULT_UA, accept: 'text/html' },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();

  const found = [];
  // 结果嵌在 m="{...}" 里，murl 是原图直链
  for (const pattern of [/murl&quot;:&quot;(https?:[^&]+?)&quot;/g, /"murl":"(https?:[^"]+?)"/g]) {
    for (const match of html.matchAll(pattern)) found.push(match[1]);
  }
  return dedupe(found);
}

const SEARCHERS = { baidu: searchBaidu, bing: searchBing };

// ---------------------------------------------------------------- 下载

async function downloadImage(url, { maxBytes, timeoutMs }) {
  if (BAD_EXT.test(new URL(url).pathname)) {
    throw new Error('不是一个图片链接');
  }

  const res = await fetch(url, {
    headers: { 'user-agent': DEFAULT_UA, accept: 'image/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const declared = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (declared && !IMAGE_MIME.has(declared)) {
    throw new Error(`返回的不是图片（${declared}）`);
  }

  const declaredLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error(`图片过大（${(declaredLength / 1024 / 1024).toFixed(1)}MB）`);
  }

  const buffer = await readLimited(res, maxBytes);
  if (buffer.length === 0) throw new Error('图片内容为空');

  // 以真实字节为准判断类型，避免站点返回错误的 content-type
  const contentType = sniffImageType(buffer);
  if (!contentType) throw new Error('内容不是可识别的图片格式');

  return { buffer, contentType, sourceUrl: url, bytes: buffer.length };
}

/** 边读边计数，超过上限立刻中止，避免被超大响应拖死 */
async function readLimited(res, maxBytes) {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('图片过大');
    return buf;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try {
        await res.body.cancel();
      } catch { /* 忽略 */ }
      throw new Error(`图片过大（超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB）`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** 按文件头识别图片类型；不认识返回 null */
export function sniffImageType(buffer) {
  if (buffer.length < 12) return null;
  const b = buffer;

  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head6 = b.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';

  // 部分表情包站会包一层 HTML（防盗链页），这里直接判为非图片
  const headText = b.subarray(0, 16).toString('ascii').toLowerCase();
  if (headText.startsWith('<!doctype') || headText.startsWith('<html')) return null;

  return null;
}

// ---------------------------------------------------------------- 工具

function normalizeKeyword(keyword) {
  return String(keyword ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function extractUrls(items, keys) {
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    for (const key of keys) {
      const value = item[key];
      if (typeof value === 'string' && /^https?:\/\//i.test(value)) out.push(value);
      else if (Array.isArray(value)) {
        for (const v of value) {
          if (typeof v === 'string' && /^https?:\/\//i.test(v)) out.push(v);
        }
      }
    }
  }
  return dedupe(out);
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const url of list) {
    const clean = url.replace(/&amp;/g, '&').trim();
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function shuffle(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '?';
  }
}

/** 供日志/去重使用的一次性标识 */
export function newImageToken() {
  return randomUUID();
}