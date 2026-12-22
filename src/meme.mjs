/**
 * 表情包（Meme）系统。
 *
 * 原理参考
 * ────────
 * 移植自 AstrBot 的 meme_manager（anka-afk，⭐491，v5.2.9）的**核心机制**，
 * 而不是它的全部功能。原插件有六大块：标记协议解析、资源广场/云端同步、
 * 语义检索（faiss 向量库）、自动收集、多资源包管理、前端管理页。这里只做
 * 前两块里最有价值的部分：
 *
 *   AI 在回复里写 &&开心&& → 程序剥掉标记 → 从「开心」分类里随机取一张图发出
 *
 * 这套「标记协议」的好处是**不占额外 token、不需要额外模型调用**：
 * 分类提示随系统提示词一次性给出，模型自己决定什么时候用哪类表情。
 * 比让模型调用工具更省，也更容易与流式回复配合。
 *
 * 为什么需要一个有状态的解析器
 * ────────────────────────────
 * 流式回复是「原地改写」直接显示给用户的。如果模型刚吐出 `&&开`，用户屏幕上
 * 就会先闪出 `&&开`、再变成空、最后才正常 —— 很难看。所以需要一个记住
 * 「这一行还没结束」的解析器，把可能是标记开头的尾巴先扣住不发。
 *
 * 代码块保护
 * ──────────
 * 用户在问代码问题时，模型回复的代码里很可能出现 `[foo]`、`&&bar&&` 这类
 * 写法。这些**不能**被当成表情指令。所以解析要跳过：
 *   - 围栏代码块 ``` / ~~~
 *   - 缩进代码（4 空格或 Tab 开头）
 *   - 行内代码 `...`
 *   - Markdown 链接 [文本](地址)
 *   - 反斜杠转义的字符 \&
 *
 * 安全
 * ────
 * 分类名只允许单个路径段（不能有 / \ ..），且解析后必须仍在表情根目录内 ——
 * 否则一个恶意资源包就能让程序去读磁盘任意位置的文件。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './atomic-fs.mjs';
import zlib from 'node:zlib';

import { parseRepoUrl, parseTar } from './plugin-install.mjs';

/** 认作图片的扩展名 */
export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/** 单个分类最多读多少个文件（防止某个目录塞了几万个文件拖慢启动） */
const MAX_FILES_PER_CATEGORY = 5000;

/** 单次下载大小上限（表情包通常是几十 MB，超过这个大概率不对） */
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

/** 默认配置（与 config.mjs 的 DEFAULT_CONFIG.meme 保持一致） */
export const MEME_DEFAULTS = {
  enabled: false,
  /** 一条回复最多发几张，避免刷屏 */
  maxPerReply: 1,
  /** 是否也认 [分类]（圆括号容易误伤正常文字，默认不认） */
  alternative: false,
  /** 是否把「填了但不存在的分类」标记也一并清掉（否则会原样显示给用户） */
  removeInvalid: true,
  /** 是否把可用分类注入系统提示词 */
  injectPrompt: true,
  /** 使用哪些资源包；空数组表示用全部已安装的 */
  packs: [],
  /** 这些分类不参与随机（比如太容易冒犯人的） */
  excludeCategories: [],
};

// ══════════════════════════════════════════════════ 一、标记解析（纯函数部分）

/** 严格标记：&&分类&& */
const STRICT_RE = /&&([^&\r\n]{1,64})&&/g;
/** 方括号标记：[分类] */
const BRACKET_RE = /\[([^[\]\r\n]{1,64})\]/g;
/** 围栏代码块开头 */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
/** Markdown 链接与图片 */
const LINK_RE = /!?\[[^\]\r\n]*\]\([^)\r\n]*\)/g;
/** 行内代码 */
const INLINE_CODE_RE = /(`+)[^\r\n]*?\1/g;

/**
 * 判断某个位置是否被反斜杠转义（奇数个反斜杠）。
 */
export function isEscaped(text, position) {
  let cursor = position;
  while (cursor > 0 && text[cursor - 1] === '\\') cursor -= 1;
  return (position - cursor) % 2 === 1;
}

/**
 * 把文本切成「受保护片段」与「可解析片段」。
 *
 * @param {string} text 完整文本（可含多行）
 * @returns {Array<{ start: number, end: number }>} 受保护的区间（升序、不重叠）
 */
export function findProtectedSpans(text) {
  const src = String(text ?? '');
  const spans = [];

  // ① 围栏代码块（跨行）与缩进代码
  let fence = null;
  let offset = 0;
  for (const line of src.split('\n')) {
    const withNl = line + '\n';
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset += withNl.length;

    const fenceMatch = line.match(FENCE_RE);
    if (fence) {
      spans.push({ start: lineStart, end: lineEnd });
      // 闭合围栏：同种字符、长度不短于开头、且闭合行后面没有别的内容
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const rest = line.slice(fenceMatch[0].length).trim();
        if (marker[0] === fence.char && marker.length >= fence.len && rest === '') {
          fence = null;
        }
      }
      continue;
    }
    if (fenceMatch) {
      const marker = fenceMatch[1];
      // ``` 后面还跟着反引号的不算围栏（那种是行内代码套围栏）
      if (!(marker[0] === '`' && line.slice(fenceMatch[0].length).includes('`'))) {
        fence = { char: marker[0], len: marker.length };
        spans.push({ start: lineStart, end: lineEnd });
        continue;
      }
    }
    if (line.startsWith('    ') || line.startsWith('\t')) {
      spans.push({ start: lineStart, end: lineEnd });
    }
  }

  // ② 行内代码与 Markdown 链接（不跨行）
  for (const re of [INLINE_CODE_RE, LINK_RE]) {
    re.lastIndex = 0;
    for (const m of src.matchAll(re)) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }

  return mergeSpans(spans);
}

/** 合并重叠区间 */
function mergeSpans(spans) {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [{ ...sorted[0] }];
  for (const cur of sorted.slice(1)) {
    const last = out[out.length - 1];
    if (cur.start <= last.end) {
      last.end = Math.max(last.end, cur.end);
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

/** 判断区间是否落在某个受保护片段内 */
function insideProtected(spans, start, end) {
  for (const span of spans) {
    if (span.start >= end) return false;
    if (span.end > start) return true;
  }
  return false;
}

/**
 * 处理一段**完整**文本：剥掉表情标记，返回清理后的文字与选中的分类。
 *
 * @param {string} text
 * @param {Iterable<string>} categories 可用的分类名
 * @param {{ alternative?: boolean, removeInvalid?: boolean, maxSelections?: number }} [options]
 * @returns {{ text: string, selections: string[] }}
 */
export function stripMemeMarkers(text, categories, options = {}) {
  const src = String(text ?? '');
  if (!src) return { text: '', selections: [] };

  const known = new Set(categories ?? []);
  const alternative = Boolean(options.alternative);
  const removeInvalid = options.removeInvalid !== false;
  const maxSelections = Math.max(0, Number(options.maxSelections ?? 0)) || Infinity;

  const protectedSpans = findProtectedSpans(src);
  const selections = [];
  /** 收集要删除的区间 */
  const cuts = [];

  /** 依次尝试两种形式；命中就记录 */
  const tryMatch = (re, kind) => {
    re.lastIndex = 0;
    for (const m of src.matchAll(re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (insideProtected(protectedSpans, start, end)) continue;
      if (isEscaped(src, start)) continue;

      const value = String(m[1] ?? '').trim();
      if (!value) continue;
      const valid = known.has(value);

      if (valid) {
        if (selections.length < maxSelections && !selections.includes(value)) {
          selections.push(value);
        }
        cuts.push({ start, end });
      } else if (removeInvalid && (kind === 'strict' || (alternative && kind === 'bracket'))) {
        // 填了但不存在的分类：也清掉，否则会被用户看到 &&萨达&& 这种东西
        cuts.push({ start, end });
      }
    }
  };

  // 严格标记总是处理；方括号形式只在开启 alternative 时处理
  tryMatch(STRICT_RE, 'strict');
  if (alternative) tryMatch(BRACKET_RE, 'bracket');

  let out = '';
  let cursor = 0;
  const ordered = cuts.sort((a, b) => a.start - b.start);
  for (const cut of ordered) {
    if (cut.start < cursor) continue;

    // 标记独占整行时，把它连同行尾换行一起删掉 ——
    // 否则剥离后会在回复里留下一个突兀的空行（模型经常把标记单独写一行）
    let { start, end } = cut;
    const lineStart = src.lastIndexOf('\n', start - 1) + 1;
    const nlIndex = src.indexOf('\n', end);
    const lineEnd = nlIndex === -1 ? src.length : nlIndex;
    const onlyWhitespaceAround = src.slice(lineStart, start).trim() === ''
      && src.slice(end, lineEnd).trim() === '';
    if (onlyWhitespaceAround) {
      start = lineStart;
      if (nlIndex !== -1) end = nlIndex + 1;
    }

    if (start < cursor) start = cursor;
    out += src.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  out += src.slice(cursor);

  // 清理剥离后留下的空行堆与行尾空白
  out = out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // 去重保序
  return { text: out, selections: [...new Set(selections)] };
}

/**
 * 流式场景专用：剥标记，并**扣住可能是半个标记的尾巴**。
 *
 * 与本文件里 MemeStreamFilter 的区别：那个是有状态的、适合「边收边吐」；
 * 而项目的流式接口给到的是**累积文本**，每次都从头算，所以这里用无状态写法 ——
 * 只处理尾部：如果最后一个 && 之后还没有闭合的 &&，说明标记可能还没写完，
 * 先把这段扣掉不显示，等下一块到达时再决定。
 *
 * 不这么做的话，用户屏幕上会先闪出 `&&开`，再变成空，最后才正常。
 */
export function stripMemeStreaming(text, categories, options = {}) {
  const src = String(text ?? '');
  if (!src) return '';

  // 先做一次常规剥离（完整的标记都在这一步处理掉）
  const { text: clean } = stripMemeMarkers(src, categories, options);

  // 再检查尾部是否残留未闭合的 && 开头
  const protectedSpans = findProtectedSpans(clean);
  let tailStart = -1;
  let idx = clean.lastIndexOf('&&');
  while (idx !== -1) {
    // 从右往左找最后一个「不完整」的 &&：
    // 它之后没有成对的 && 闭合，就说明标记没写完
    const after = clean.indexOf('&&', idx + 2);
    if (after === -1 && !insideProtected(protectedSpans, idx, idx + 2) && !isEscaped(clean, idx)) {
      tailStart = idx;
    }
    break;
  }
  if (tailStart !== -1) {
    return clean.slice(0, tailStart).trimEnd();
  }
  return clean;
}

/**
 * 流式过滤器：边收边吐「可以安全展示」的文本。
 *
 * 与 stripMemeMarkers 的区别：它会把可能是「半个标记」的尾巴扣住，
 * 等下一块到达或调用 finish() 时才决定去留。
 */
export class MemeStreamFilter {
  /**
   * @param {Iterable<string>} categories
   * @param {{ alternative?: boolean, removeInvalid?: boolean }} [options]
   */
  constructor(categories, options = {}) {
    this.categories = new Set(categories ?? []);
    this.alternative = Boolean(options.alternative);
    this.removeInvalid = options.removeInvalid !== false;
    /** 尚未确定去留的尾巴 */
    this.pending = '';
    this.selections = [];
    this.finished = false;
  }

  /** 把新到的文本并入，返回可立即发送的部分 */
  feed(chunk) {
    if (this.finished) throw new Error('MemeStreamFilter 已结束，不能再 feed');
    this.pending += String(chunk ?? '');

    // 只在「最后一个换行」之前做完整处理：完整行不会再有新的标记开头
    const lastNl = this.pending.lastIndexOf('\n');
    if (lastNl < 0) {
      // 整块都还没有换行：可能整块都是「半个标记」，先扣住
      return '';
    }
    const complete = this.pending.slice(0, lastNl + 1);
    this.pending = this.pending.slice(lastNl + 1);
    return this.#consume(complete);
  }

  /** 收尾：把扣住的尾巴按完整规则处理一遍 */
  finish() {
    if (this.finished) return '';
    this.finished = true;
    const rest = this.pending;
    this.pending = '';
    if (!rest) return '';
    return this.#consume(rest);
  }

  /** 处理一段完整文本，累积 selections */
  #consume(text) {
    const { text: clean, selections } = stripMemeMarkers(text, this.categories, {
      alternative: this.alternative,
      removeInvalid: this.removeInvalid,
    });
    for (const s of selections) {
      if (!this.selections.includes(s)) this.selections.push(s);
    }
    return clean;
  }
}

/**
 * 生成注入系统提示词的分类说明。
 *
 * 只列分类名与描述，不列文件名 —— 模型不需要知道具体有哪几张图。
 */
export function buildMemePrompt(categories, { packName = '', prefix = '', suffix = '' } = {}) {
  const list = [...(categories ?? [])];
  if (list.length === 0) return '';

  const lines = list.map((c) => (typeof c === 'string' ? `- ${c}` : `- ${c.name}：${c.description || ''}`));
  return [
    prefix || '',
    `你可以在回复里用表情包。可用分类${packName ? `（来自「${packName}」）` : ''}：`,
    ...lines,
    '用法：在句子任意位置写 &&分类名&&，我发送时会自动换成一张对应的表情图。',
    '要点：',
    '- 只在情绪确实合适时用，不要每句都加；',
    '- 一条回复最多用一两个，多了会刷屏；',
    '- 不要解释这个标记，也不要写在代码块里。',
    suffix || '',
  ].filter(Boolean).join('\n');
}

// ══════════════════════════════════════════════════ 二、资源包管理

/** 分类名是否安全（单个路径段、不含穿越） */
export function isSafeCategoryName(name) {
  const text = String(name ?? '');
  if (!text || text !== text.trim()) return false;
  if (text === '.' || text === '..') return false;
  if (text.includes('/') || text.includes('\\')) return false;
  // Windows 保留字符与结尾的点/空格都会出问题
  if (/[<>:"|?*\u0000-\u001f]/.test(text)) return false;
  if (text.endsWith('.')) return false;
  return path.basename(text) === text;
}

/** 资源包 ID 是否安全 */
export function isSafePackId(id) {
  const text = String(id ?? '');
  if (!text || text !== text.trim()) return false;
  if (text === '.' || text === '..') return false;
  if (text.startsWith('.')) return false;
  if (text.includes('/') || text.includes('\\')) return false;
  if (/[<>:"|?*\u0000-\u001f]/.test(text)) return false;
  return /^[A-Za-z0-9._-]{1,64}$/.test(text);
}

function isImageFile(name) {
  return IMAGE_EXTENSIONS.includes(path.extname(name).toLowerCase());
}

/**
 * 表情包仓库：管理 data/memes/ 下的资源包。
 *
 * 目录结构：
 *   data/memes/<packId>/manifest.json
 *   data/memes/<packId>/memes/<分类>/<图片>
 */
export class MemeLibrary {
  /**
   * @param {string} root 表情根目录（通常是 data/memes）
   * @param {{ log?: (level: string, text: string) => void }} [options]
   */
  constructor(root, { log } = {}) {
    this.root = path.resolve(root);
    this.log = log ?? (() => {});
    /** packId → 上次使用的文件名（避免连着发同一张） */
    this.lastPick = new Map();
    /** 分类缓存：packId → { categories: [{name, description, count}], at } */
    this.cache = new Map();
  }

  // ---------------------------------------------------------------- 打包/读盘

  /** 确保根目录存在 */
  ensureRoot() {
    fs.mkdirSync(this.root, { recursive: true });
  }

  /** 某个包的目录，带越界校验 */
  packDir(packId) {
    if (!isSafePackId(packId)) throw new Error(`非法的资源包 ID：${packId}`);
    const dir = path.resolve(this.root, packId);
    const rel = path.relative(this.root, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`资源包路径越界：${packId}`);
    }
    return dir;
  }

  /** 某个包的图片根目录 */
  memesDir(packId) {
    return path.join(this.packDir(packId), 'memes');
  }

  /** 某个分类的目录，带越界校验 */
  categoryDir(packId, category) {
    if (!isSafeCategoryName(category)) throw new Error(`非法的分类名：${category}`);
    const base = path.resolve(this.memesDir(packId));
    const dir = path.resolve(base, category);
    const rel = path.relative(base, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`分类路径越界：${category}`);
    }
    return dir;
  }

  /** 读 manifest，坏文件不让它拖垮整体 */
  readManifest(packId) {
    const file = path.join(this.packDir(packId), 'manifest.json');
    try {
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      return raw;
    } catch (err) {
      this.log('warn', `资源包 ${packId} 的 manifest.json 无法解析：${err?.message ?? err}`);
      return null;
    }
  }

  writeManifest(packId, manifest) {
    this.ensureRoot();
    const dir = this.packDir(packId);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, 'manifest.json'), manifest);
    this.cache.delete(packId);
  }

  /** 列出所有已安装的资源包 */
  listPacks() {
    this.ensureRoot();
    const out = [];
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!isSafePackId(entry.name)) continue;
      const packId = entry.name;
      const manifest = this.readManifest(packId) ?? {};
      const cats = this.listCategories(packId);
      out.push({
        id: packId,
        name: String(manifest.name ?? packId),
        version: String(manifest.version ?? ''),
        description: String(manifest.description ?? ''),
        categories: cats.length,
        images: cats.reduce((sum, c) => sum + c.count, 0),
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 列出某个包的所有分类（带图片数与描述） */
  listCategories(packId) {
    const cached = this.cache.get(packId);
    if (cached && Date.now() - cached.at < 5000) return cached.categories;

    const dir = this.memesDir(packId);
    const categories = [];
    try {
      if (fs.existsSync(dir)) {
        const manifest = this.readManifest(packId) ?? {};
        const described = manifest.categories ?? {};
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (!isSafeCategoryName(entry.name)) {
            this.log('warn', `跳过非法分类目录：${entry.name}`);
            continue;
          }
          const files = this.listImages(packId, entry.name);
          if (files.length === 0) continue; // 空目录不算分类
          const meta = described[entry.name];
          categories.push({
            name: entry.name,
            description: String(
              (meta && typeof meta === 'object' ? meta.description : meta) ?? '',
            ),
            count: files.length,
          });
        }
      }
    } catch (err) {
      this.log('warn', `读取资源包 ${packId} 的分类失败：${err?.message ?? err}`);
    }

    categories.sort((a, b) => a.name.localeCompare(b.name));
    this.cache.set(packId, { categories, at: Date.now() });
    return categories;
  }

  /** 列出某个分类下的图片文件名 */
  listImages(packId, category) {
    const dir = this.categoryDir(packId, category);
    try {
      if (!fs.existsSync(dir)) return [];
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && isImageFile(e.name))
        .map((e) => e.name)
        .slice(0, MAX_FILES_PER_CATEGORY);
    } catch {
      return [];
    }
  }

  /** 读一张图片的字节 */
  readImage(packId, category, fileName) {
    if (!isImageFile(fileName)) throw new Error(`不是支持的图片：${fileName}`);
    const dir = this.categoryDir(packId, category);
    const file = path.resolve(dir, fileName);
    const rel = path.relative(dir, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`图片路径越界：${fileName}`);
    }
    return fs.readFileSync(file);
  }

  // ---------------------------------------------------------------- 取图

  /**
   * 从某分类随机取一张图。
   *
   * 会尽量避免「连着两次同一张」—— 表情包同一个分类里常有多张，
   * 连续发同一张很容易被看出来是随机挑的。
   *
   * @returns {{ packId: string, category: string, fileName: string, buffer: Buffer } | null}
   */
  pickImage(packId, category) {
    const files = this.listImages(packId, category);
    if (files.length === 0) return null;

    const key = `${packId}\u0000${category}`;
    const last = this.lastPick.get(key);
    let candidates = files;
    if (files.length > 1 && last) {
      const filtered = files.filter((f) => f !== last);
      if (filtered.length > 0) candidates = filtered;
    }

    const fileName = candidates[crypto.randomInt(candidates.length)];
    this.lastPick.set(key, fileName);
    return {
      packId,
      category,
      fileName,
      buffer: this.readImage(packId, category, fileName),
    };
  }

  /**
   * 按分类名在多个包里找图：先按优先顺序找，都没有就全局随机。
   *
   * @param {string} category
   * @param {{ packs?: string[], excludeCategories?: string[] }} [options]
   */
  pickByCategory(category, { packs = [], excludeCategories = [] } = {}) {
    if (!isSafeCategoryName(category)) return null;
    if (excludeCategories.includes(category)) return null;

    const targets = packs.length > 0 ? packs.filter(isSafePackId) : this.listPacks().map((p) => p.id);
    for (const packId of targets) {
      const cats = this.listCategories(packId);
      if (!cats.some((c) => c.name === category)) continue;
      const picked = this.pickImage(packId, category);
      if (picked) return picked;
    }
    return null;
  }

  /** 可用的全部分类（跨包去重，用于注入提示词） */
  availableCategories({ packs = [], excludeCategories = [] } = {}) {
    const targets = packs.length > 0 ? packs.filter(isSafePackId) : this.listPacks().map((p) => p.id);
    const seen = new Map();
    for (const packId of targets) {
      for (const cat of this.listCategories(packId)) {
        if (excludeCategories.includes(cat.name)) continue;
        const existing = seen.get(cat.name);
        if (existing) {
          // 同名分类可能出现在多个包里，图片数要累加（控制台显示用）
          existing.count += cat.count;
          if (!existing.description && cat.description) existing.description = cat.description;
        } else {
          seen.set(cat.name, { name: cat.name, description: cat.description, count: cat.count });
        }
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------------------------------------------------------------- 写入

  /** 往某分类加一张图（用于控制台上传） */
  addImage(packId, category, fileName, buffer) {
    if (!isSafeCategoryName(category)) throw new Error(`非法的分类名：${category}`);
    if (!isImageFile(fileName)) throw new Error(`不是支持的图片格式：${fileName}`);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('图片内容为空');

    const dir = this.categoryDir(packId, category);
    fs.mkdirSync(dir, { recursive: true });

    // 同名就加序号，不覆盖已有文件
    const ext = path.extname(fileName);
    const stem = path.basename(fileName, ext).replace(/[^\w\u4e00-\u9fa5.-]/g, '_').slice(0, 60) || 'image';
    let target = path.join(dir, `${stem}${ext}`);
    let index = 1;
    while (fs.existsSync(target)) {
      target = path.join(dir, `${stem}_${index}${ext}`);
      index += 1;
      if (index > 9999) throw new Error('同名文件过多，无法保存');
    }
    fs.writeFileSync(target, buffer);
    this.cache.delete(packId);
    return path.basename(target);
  }

  /** 删除一张图 */
  removeImage(packId, category, fileName) {
    const dir = this.categoryDir(packId, category);
    const file = path.resolve(dir, fileName);
    const rel = path.relative(dir, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('图片路径越界');
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    this.cache.delete(packId);
    return true;
  }

  /** 删除整个资源包 */
  removePack(packId) {
    const dir = this.packDir(packId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    this.cache.delete(packId);
    return true;
  }

  // ---------------------------------------------------------------- 从 GitHub 安装

  /**
   * 从 GitHub 仓库安装表情包。
   *
   * 仓库结构要求（宽松匹配，不强制）：
   *   memes/<分类>/<图片>      ← 也可以直接在根目录下放分类
   *   manifest.json            ← 可选
   *
   * @param {string} repoInput owner/repo 或其 URL
   * @param {{ packId?: string, subdir?: string, ref?: string }} [options]
   * @returns {Promise<{ packId: string, categories: number, images: number, skipped: string[] }>}
   */
  async installFromGitHub(repoInput, { packId, subdir = '', ref = '' } = {}) {
    const repo = parseRepoUrl(repoInput);
    if (!repo || !repo.owner || !repo.repo) {
      throw new Error('无法识别的仓库地址。支持 https://github.com/owner/repo 或 owner/repo。');
    }

    const branch = ref || repo.ref || 'main';
    const url = `https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/refs/heads/${branch}`;
    this.log('info', `正在下载表情包：${repo.owner}/${repo.repo}@${branch}`);

    const res = await fetch(url, {
      headers: { 'user-agent': 'qqbot-console', accept: 'application/gzip' },
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new Error(`下载失败（HTTP ${res.status}）。请确认仓库存在且分支是 ${branch}。`);
    }

    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length > MAX_ARCHIVE_BYTES) {
      throw new Error(`压缩包过大（${(raw.length / 1024 / 1024).toFixed(1)}MB），已放弃。`);
    }

    // 解 gzip 后再解 tar
    let tarBuf;
    try {
      tarBuf = zlib.gunzipSync(raw);
    } catch (err) {
      throw new Error(`压缩包解压失败：${err?.message ?? err}`);
    }
    const entries = parseTar(tarBuf);
    if (entries.length === 0) throw new Error('压缩包里没有文件。');

    // GitHub 的 tarball 顶层是 "repo-branch/"，统一剥掉
    const topDirs = new Set(entries.map((e) => e.name.split('/')[0]));
    const prefix = topDirs.size === 1 ? `${[...topDirs][0]}/` : '';
    const strip = (name) => (name.startsWith(prefix) ? name.slice(prefix.length) : name);

    // 找到 memes/ 目录：优先用 subdir/memes，其次根 memes，再次 subdir 本身
    const wanted = subdir ? `${subdir}/` : '';
    const candidates = [`${wanted}memes/`, `${wanted}`, 'memes/', ''];
    let base = null;
    for (const cand of candidates) {
      const has = entries.some((e) => strip(e.name).startsWith(cand) && e.type === 'file' && isImageFile(strip(e.name)));
      if (has) { base = cand; break; }
    }
    if (base === null) throw new Error('仓库里没找到图片文件（期望 memes/<分类>/<图片> 结构）。');

    // 只看 base 下的 分类/图片
    const images = [];
    const skipped = [];
    for (const entry of entries) {
      if (entry.type !== 'file') continue;
      const rel = strip(entry.name);
      if (!rel.startsWith(base)) continue;
      const rest = rel.slice(base.length);
      const parts = rest.split('/').filter(Boolean);

      // manifest.json 单独处理
      if (parts.length === 1 && parts[0] === 'manifest.json') continue;
      // 只接受 分类/文件 两层
      if (parts.length !== 2) continue;

      const [category, fileName] = parts;
      if (!isSafeCategoryName(category)) {
        skipped.push(`${category}/${fileName}（非法分类名）`);
        continue;
      }
      if (!isImageFile(fileName)) continue;
      images.push({ category, fileName, data: entry.data });
    }

    if (images.length === 0) throw new Error('仓库里没有可用的图片（需要 分类/图片 两层结构）。');

    // 决定 packId：优先用 manifest.id，其次仓库名
    const manifestEntry = entries.find((e) => strip(e.name) === `${base}manifest.json`);
    let manifest = null;
    if (manifestEntry) {
      try {
        manifest = JSON.parse(manifestEntry.data.toString('utf8'));
      } catch { /* 坏 manifest 就当没有 */ }
    }

    const finalId = packId
      || (manifest && isSafePackId(manifest.id) ? manifest.id : '')
      || (isSafePackId(repo.repo) ? repo.repo : '')
      || `pack-${Date.now()}`;

    if (!isSafePackId(finalId)) throw new Error(`资源包 ID 不合法：${finalId}`);

    // 全部校验通过后才落盘：避免一个坏包留下半成品目录
    const memesRoot = this.memesDir(finalId);
    fs.mkdirSync(memesRoot, { recursive: true });

    let written = 0;
    for (const img of images) {
      const dir = path.join(memesRoot, img.category);
      fs.mkdirSync(dir, { recursive: true });
      let target = path.join(dir, img.fileName);
      if (fs.existsSync(target)) {
        const ext = path.extname(img.fileName);
        const stem = path.basename(img.fileName, ext);
        let i = 1;
        while (fs.existsSync(target)) {
          target = path.join(dir, `${stem}_${i}${ext}`);
          i += 1;
        }
      }
      fs.writeFileSync(target, img.data);
      written += 1;
    }

    // 写 manifest：保留原包元信息，补上实际存在的分类
    const categories = this.listCategories(finalId);
    this.writeManifest(finalId, {
      id: finalId,
      name: String(manifest?.name ?? `${repo.owner}/${repo.repo}`),
      version: String(manifest?.version ?? ''),
      description: String(manifest?.description ?? ''),
      source: `${repo.owner}/${repo.repo}`,
      categories: Object.fromEntries(
        categories.map((c) => {
          const described = manifest?.categories?.[c.name];
          const desc = described && typeof described === 'object' ? described.description : described;
          return [c.name, { description: String(desc ?? '') }];
        }),
      ),
      installedAt: Date.now(),
    });

    this.cache.delete(finalId);
    this.log('info', `表情包已安装：${finalId}（${categories.length} 个分类，${written} 张图）`);
    return { packId: finalId, categories: categories.length, images: written, skipped };
  }
}