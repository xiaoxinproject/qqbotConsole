/**
 * 知识库：文档导入 + 检索注入。
 *
 * 为什么不用向量检索（embedding）
 * ─────────────────────────────
 * 向量检索需要额外的 embedding 服务（DashScope / OpenAI 都要单独开通并计费），
 * 而本地控制台的典型用法是「几十份文档、几百个片段」——这个量级下
 * BM25 风格的关键词检索效果已经很接近，且：零依赖、零费用、离线可用、
 * 索引构建是毫秒级。
 *
 * 中文分词的处理
 * ─────────────
 * 中文没有空格，直接按空格切会把整句当一个词，导致检索几乎失效。
 * 这里用「二元组（bigram）」切分：把「知识库检索」切成
 * 知识 / 识库 / 库检 / 检索。这是轻量检索里效果稳定的做法，
 * 不需要词典，也不会因为分词错误漏掉关键词。
 *
 * 打分
 * ─────
 * 用 BM25 的核心思想：词频越高越相关，但要在整篇里做饱和；
 * 稀有词（df 小）权重更大。这里做了简化但保留了这两个关键性质。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 单次检索最多扫多少片段（保护性上限） */
const MAX_SCAN = 20000;

/**
 * 判断是否含中日韩字符（决定要不要做二元组切分）
 */
function hasCJK(text) {
  return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text);
}

/**
 * 把文本切成检索用的词元。
 *
 * 拉丁字母/数字按词切；CJK 按二元组切（单字也保留，便于短查询命中）。
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  const s = String(text ?? '').toLowerCase();
  if (!s) return [];

  const tokens = [];

  // 先按「非字母数字汉字」切出粗略的块
  const chunks = s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

  for (const chunk of chunks) {
    if (hasCJK(chunk)) {
      // CJK：整块也保留（短词如「天气」直接命中），同时加二元组
      if (chunk.length <= 4) tokens.push(chunk);
      for (let i = 0; i < chunk.length - 1; i += 1) {
        tokens.push(chunk.slice(i, i + 2));
      }
      // 单字也保留：查询只有一个字时（如「鱼」）也能命中
      if (chunk.length === 1) tokens.push(chunk);
    } else {
      // 拉丁/数字：整词保留，长词额外切前缀便于部分匹配
      tokens.push(chunk);
    }
  }

  return tokens;
}

/**
 * 把长文本切成片段。
 *
 * 优先在段落/句号处断开，避免把一句话切成两半导致语义断裂。
 * @param {string} text
 * @param {number} chunkChars 目标片段长度
 * @returns {string[]}
 */
export function splitIntoChunks(text, chunkChars = 500) {
  const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!src) return [];

  const limit = Math.max(100, Number(chunkChars) || 500);
  const chunks = [];

  // 先按空行分段，再按句末标点细切
  const paragraphs = src.split(/\n{2,}/);

  let carry = '';

  const flush = () => {
    const t = carry.trim();
    if (t) chunks.push(t);
    carry = '';
  };

  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;

    if (p.length <= limit) {
      // 合并相邻短段，避免碎片过多
      if ((carry + p).length <= limit) {
        carry = carry ? `${carry}\n\n${p}` : p;
      } else {
        flush();
        carry = p;
      }
      continue;
    }

    // 长段落：按句子切
    flush();
    const sentences = p.split(/(?<=[。！？!?；;\n])/);
    let cur = '';
    for (const sent of sentences) {
      if ((cur + sent).length <= limit) {
        cur += sent;
        continue;
      }
      if (cur.trim()) chunks.push(cur.trim());
      // 单句本身就超长：硬切
      if (sent.length > limit) {
        for (let i = 0; i < sent.length; i += limit) {
          chunks.push(sent.slice(i, i + limit).trim());
        }
        cur = '';
      } else {
        cur = sent;
      }
    }
    if (cur.trim()) chunks.push(cur.trim());
  }

  flush();
  return chunks.filter(Boolean);
}

/**
 * 知识库存储 + 检索。
 *
 * 文档与索引都落在 data/knowledge.json，便于备份与人工查看。
 */
export class KnowledgeBase {
  /**
   * @param {string} filePath
   * @param {{ persist?: boolean }} [options]
   */
  constructor(filePath, { persist = true } = {}) {
    this.filePath = filePath;
    this.persist = persist;
    /** @type {{ id: string, title: string, addedAt: number, chars: number, chunks: string[] }[]} */
    this.docs = [];
    /** 片段级倒排索引：token → Set<chunkIndex> */
    this.index = null;
    /** 扁平化后的全部片段（含来源信息） */
    this.chunks = [];
    this.#load();
  }

  // ---------------------------------------------------------------- 持久化

  #load() {
    try {
      if (!this.persist || !fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const json = JSON.parse(raw);
      this.docs = Array.isArray(json.docs) ? json.docs : [];
    } catch {
      // 文件损坏时从空开始，不让知识库拖垮启动
      this.docs = [];
    }
  }

  save() {
    if (!this.persist) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, docs: this.docs }, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      /* 落盘失败不影响内存中的可用性 */
    }
  }

  // ---------------------------------------------------------------- 文档管理

  /**
   * 添加文档。
   * @param {{ title?: string, content: string, chunkChars?: number }} input
   * @returns {{ ok: boolean, id: string, chunks: number, chars: number }}
   */
  addDoc({ title, content, chunkChars = 500 } = {}) {
    const text = String(content ?? '').trim();
    if (!text) throw new Error('文档内容不能为空');

    const name = String(title ?? '').trim() || `未命名文档 ${this.docs.length + 1}`;
    const pieces = splitIntoChunks(text, chunkChars);
    if (pieces.length === 0) throw new Error('文档切分后没有有效内容');

    const id = `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.docs.push({
      id,
      title: name.slice(0, 120),
      content: text,
      addedAt: Date.now(),
      chars: text.length,
      chunks: pieces,
    });

    this.index = null; // 失效，下次检索重建
    this.save();
    return { ok: true, id, chunks: pieces.length, chars: text.length };
  }

  /** 删除文档 */
  removeDoc(id) {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => d.id !== id);
    const removed = this.docs.length !== before;
    if (removed) {
      this.index = null;
      this.save();
    }
    return removed;
  }

  /** 清空 */
  clear() {
    this.docs = [];
    this.index = null;
    this.chunks = [];
    this.save();
  }

  /** 文档列表（不含正文，避免响应过大） */
  list() {
    return this.docs.map((d) => ({
      id: d.id,
      title: d.title,
      addedAt: d.addedAt,
      chars: d.chars ?? d.content?.length ?? 0,
      chunks: d.chunks?.length ?? 0,
    }));
  }

  /** 取单个文档（含正文） */
  get(id) {
    const d = this.docs.find((x) => x.id === id);
    if (!d) return null;
    return { ...d, chunks: d.chunks ?? [] };
  }

  get stats() {
    return {
      docs: this.docs.length,
      chunks: this.docs.reduce((n, d) => n + (d.chunks?.length ?? 0), 0),
      chars: this.docs.reduce((n, d) => n + (d.chars ?? 0), 0),
    };
  }

  // ---------------------------------------------------------------- 索引

  /** 构建倒排索引（惰性，文档变动后重建） */
  #buildIndex() {
    if (this.index) return;

    this.chunks = [];
    const index = new Map();

    for (const doc of this.docs) {
      for (const [i, piece] of (doc.chunks ?? []).entries()) {
        const idx = this.chunks.length;
        this.chunks.push({
          docId: doc.id,
          title: doc.title,
          index: i,
          text: piece,
          // 预存词元与词频，检索时不用重复切
          tokens: tokenize(piece),
        });
        const seen = new Set();
        for (const tk of this.chunks[idx].tokens) {
          if (seen.has(tk)) continue;
          seen.add(tk);
          let set = index.get(tk);
          if (!set) {
            set = new Set();
            index.set(tk, set);
          }
          set.add(idx);
        }
      }
    }

    this.index = index;
  }

  /**
   * 检索。
   *
   * @param {string} query
   * @param {{ topK?: number, minScore?: number, maxChars?: number }} [options]
   * @returns {{ hits: { text: string, title: string, docId: string, score: number }[], usedChars: number }}
   */
  search(query, { topK = 4, minScore = 0.15, maxChars = 1500 } = {}) {
    const q = String(query ?? '').trim();
    if (!q || this.docs.length === 0) return { hits: [], usedChars: 0 };

    this.#buildIndex();
    const qTokens = [...new Set(tokenize(q))];
    if (qTokens.length === 0) return { hits: [], usedChars: 0 };

    const total = this.chunks.length;
    if (total === 0 || total > MAX_SCAN) {
      // 片段过多时不扫（保护内存与延迟），提示改用更精确的查询
      if (total > MAX_SCAN) return { hits: [], usedChars: 0, tooMany: true };
    }

    // 每个 token 的文档频率
    const df = new Map();
    for (const tk of qTokens) {
      df.set(tk, this.index.get(tk)?.size ?? 0);
    }

    // 候选片段：只扫含任一查询词的片段（倒排索引的意义所在）
    const candidates = new Set();
    for (const tk of qTokens) {
      const set = this.index.get(tk);
      if (set) for (const i of set) candidates.add(i);
    }
    if (candidates.size === 0) return { hits: [], usedChars: 0 };

    const avgLen = this.chunks.reduce((n, c) => n + c.tokens.length, 0) / total || 1;
    const k1 = 1.2;
    const b = 0.75;

    const scored = [];
    for (const i of candidates) {
      const chunk = this.chunks[i];
      // 词频
      const tf = new Map();
      for (const tk of chunk.tokens) tf.set(tk, (tf.get(tk) ?? 0) + 1);

      let score = 0;
      let matchedTokens = 0;

      for (const tk of qTokens) {
        const f = tf.get(tk) ?? 0;
        if (f === 0) continue;
        matchedTokens += 1;

        const n = df.get(tk) || 1;
        // BM25 的 IDF（加 1 防止为负）
        const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
        // BM25 的 TF 饱和
        const denom = f + k1 * (1 - b + (b * chunk.tokens.length) / avgLen);
        score += idf * ((f * (k1 + 1)) / denom);
      }

      if (matchedTokens === 0) continue;

      // 归一化：命中比例越高越好，避免长片段靠词多占优
      const coverage = matchedTokens / qTokens.length;
      const finalScore = score * (0.4 + 0.6 * coverage);

      scored.push({ chunk, score: finalScore, coverage });
    }

    scored.sort((a, b2) => b2.score - a.score);

    // 归一化到 0~1，便于用 minScore 配置阈值
    const top = scored[0]?.score || 1;
    const hits = [];
    let usedChars = 0;

    for (const item of scored) {
      const norm = item.score / top;
      if (norm < minScore) continue;
      if (hits.length >= topK) break;

      // 控制注入总量，避免撑爆上下文
      if (usedChars + item.chunk.text.length > maxChars) {
        if (hits.length === 0) {
          // 第一条就超限：截断后仍给出，保证至少有一条参考
          const cut = item.chunk.text.slice(0, maxChars);
          hits.push({
            text: cut,
            title: item.chunk.title,
            docId: item.chunk.docId,
            score: Math.round(norm * 1000) / 1000,
          });
          usedChars += cut.length;
        }
        break;
      }

      hits.push({
        text: item.chunk.text,
        title: item.chunk.title,
        docId: item.chunk.docId,
        score: Math.round(norm * 1000) / 1000,
      });
      usedChars += item.chunk.text.length;
    }

    return { hits, usedChars };
  }
}

/**
 * 把检索结果拼成可注入 system 的文本。
 * 没有命中时返回空串（调用方据此决定是否注入）。
 */
export function formatKnowledge(hits, { maxChars = 1500 } = {}) {
  const list = Array.isArray(hits) ? hits : [];
  if (list.length === 0) return '';

  const lines = [
    '## 参考资料（来自本地知识库，若与问题相关请优先参考；不相关就忽略）',
  ];
  let used = 0;

  for (const [i, h] of list.entries()) {
    const block = `[${i + 1}] 《${h.title}》\n${h.text}`;
    if (used + block.length > maxChars) break;
    lines.push(block);
    used += block.length;
  }

  return lines.length > 1 ? lines.join('\n\n') : '';
}