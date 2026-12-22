/**
 * 从 GitHub（或任意 URL）安装插件。
 *
 * 为什么走 tarball 而不是 git clone
 * ───────────────────────────────
 * 不能假设用户装了 git，而且 clone 会带来 .git 目录、子模块、大历史等副作用。
 * GitHub 提供 https://codeload.github.com/<owner>/<repo>/tar.gz/<ref> 直接下压缩包，
 * 只用一个 fetch + 内置 zlib 就能解，零额外依赖。
 *
 * 为什么手写 tar 解析
 * ──────────────────
 * tar 的 ustar 头固定 512 字节，格式极简单；为了这个功能引一个 npm 包不值得。
 * 这里支持普通文件、目录、GNU 长名（typeflag 'L'）与 PAX 扩展头（'x'/'g'），
 * 足以覆盖 GitHub 打出来的包。
 *
 * 安全
 * ────
 * 1. 条目路径必须落在目标目录内（拒绝 ../ 与绝对路径）——压缩包可以是恶意的。
 * 2. 文件数、单文件大小、总解压量都有上限，防止 zip 炸弹。
 * 3. 只写普通文件与目录，忽略符号链接与设备文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PLUGINS_DIR } from './plugins.mjs';

/** 下载超时 */
const FETCH_TIMEOUT_MS = 60000;

/** 安全上限 */
const LIMITS = {
  /** 压缩包最大 30MB */
  maxArchiveBytes: 30 * 1024 * 1024,
  /** 解压后总量上限 120MB */
  maxTotalBytes: 120 * 1024 * 1024,
  /** 单文件上限 20MB */
  maxFileBytes: 20 * 1024 * 1024,
  /** 条目数上限 */
  maxEntries: 4000,
};

/** 我们认识的 ESM 插件入口（与 plugins.mjs 保持一致） */
const JS_ENTRIES = ['index.mjs', 'index.js', 'plugin.mjs'];

/**
 * 解析用户输入的仓库地址。
 *
 * 支持：
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   https://github.com/owner/repo/tree/<branch>/<subdir>
 *   github.com/owner/repo
 *   owner/repo
 *
 * @returns {{ owner: string, repo: string, ref: string, subdir: string } | null}
 */
export function parseRepoUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;

  // owner/repo 简写
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) {
    const [owner, repo] = raw.split('/');
    return { owner, repo: repo.replace(/\.git$/, ''), ref: '', subdir: '' };
  }

  let url;
  try {
    url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;

  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/, '');

  let ref = '';
  let subdir = '';

  // /tree/<branch>/<subdir...> 或 /blob/<branch>/<path>
  if (parts.length >= 4 && (parts[2] === 'tree' || parts[2] === 'blob')) {
    ref = parts[3];
    subdir = parts.slice(4).join('/');
  }

  return { owner, repo, ref, subdir };
}

/**
 * 把一段字节按字符串读出来（遇到 NUL 截断）。
 */
function readString(buf, start, length) {
  let end = start + length;
  for (let i = start; i < start + length; i += 1) {
    if (buf[i] === 0) {
      end = i;
      break;
    }
  }
  return buf.subarray(start, end).toString('utf8');
}

/**
 * 解析 8 进制数值字段。
 */
function readOctal(buf, start, length) {
  const text = readString(buf, start, length).trim();
  if (!text) return 0;
  const n = parseInt(text, 8);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * 解析 PAX 扩展头（key=value 换行分隔），取出其中的 path。
 */
function parsePaxPath(data) {
  const text = data.toString('utf8');
  let pathValue = '';
  let offset = 0;

  while (offset < text.length) {
    // 每条记录形如 "<长度> <key>=<value>\n"
    const spaceIdx = text.indexOf(' ', offset);
    if (spaceIdx === -1) break;
    const len = Number(text.slice(offset, spaceIdx));
    if (!Number.isFinite(len) || len <= 0) break;

    const record = text.slice(spaceIdx + 1, offset + len - 1); // 去掉结尾 \n
    const eq = record.indexOf('=');
    if (eq > 0) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      if (key === 'path') pathValue = value;
    }
    offset += len;
  }

  return pathValue;
}

/**
 * 解析 tar 包。
 *
 * @param {Buffer} buf 解压后的 tar 数据
 * @returns {Array<{ name: string, type: 'file'|'dir', data: Buffer }>}
 */
export function parseTar(buf) {
  const entries = [];
  let offset = 0;
  /** GNU 长名：下一条目使用它 */
  let pendingLongName = '';
  /** PAX 扩展头提供的路径 */
  let pendingPaxPath = '';

  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);

    // 全零块 = 归档结束
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156]) || '0';

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) break; // 截断的包，停止

    const data = buf.subarray(dataStart, dataEnd);

    // PAX 扩展头：影响后续条目
    if (typeflag === 'x' || typeflag === 'g') {
      const paxPath = parsePaxPath(data);
      if (paxPath) pendingPaxPath = paxPath;
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }

    // GNU 长文件名：内容就是下一条目的名字
    if (typeflag === 'L') {
      pendingLongName = readString(data, 0, data.length);
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }

    let name = pendingLongName || pendingPaxPath || (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = '';
    pendingPaxPath = '';

    // 只收普通文件与目录
    const isDir = typeflag === '5';
    const isFile = typeflag === '0' || typeflag === '\0' || typeflag === '';

    if (name && (isFile || isDir)) {
      entries.push({ name, type: isDir ? 'dir' : 'file', data: isDir ? Buffer.alloc(0) : data });
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return entries;
}

/**
 * 判断下载下来的内容是什么类型的插件。
 *
 * @param {Map<string, Buffer>} files 相对路径 → 内容
 * @returns {{ kind: 'esm'|'astrbot'|'unknown', entry: string, reason: string, meta: object }}
 */
export function detectPluginKind(files) {
  const names = [...files.keys()];

  // ESM：有入口文件
  for (const candidate of JS_ENTRIES) {
    if (files.has(candidate)) {
      let meta = {};
      if (files.has('package.json')) {
        try {
          meta = JSON.parse(files.get('package.json').toString('utf8'));
        } catch { /* 忽略坏 package.json */ }
      }
      return { kind: 'esm', entry: candidate, reason: '', meta };
    }
  }

  // AstrBot：Python 插件特征
  const hasMainPy = names.includes('main.py');
  const hasMetadata = names.includes('metadata.yaml') || names.includes('metadata.yml');
  const hasConfSchema = names.includes('_conf_schema.json');
  const hasReq = names.includes('requirements.txt');

  if (hasMainPy && (hasMetadata || hasConfSchema)) {
    let pluginName = '';
    let displayName = '';
    try {
      const yml = (files.get('metadata.yaml') ?? files.get('metadata.yml') ?? Buffer.alloc(0)).toString('utf8');
      pluginName = /^\s*name:\s*(.+)$/m.exec(yml)?.[1]?.trim() ?? '';
      displayName = /^\s*display_name:\s*(.+)$/m.exec(yml)?.[1]?.trim() ?? '';
    } catch { /* 忽略 */ }

    const reqs = hasReq ? files.get('requirements.txt').toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean) : [];

    return {
      kind: 'astrbot',
      entry: 'main.py',
      reason: '这是 AstrBot 的 Python 插件，本程序的插件系统只支持 JavaScript（ESM）模块，无法直接加载。',
      meta: { pluginName, displayName, requirements: reqs },
    };
  }

  return {
    kind: 'unknown',
    entry: '',
    reason: `没找到可识别的插件入口（需要 ${JS_ENTRIES.join(' / ')} 之一）。`,
    meta: {},
  };
}

/**
 * 从 GitHub 下载并解压插件。
 *
 * @param {string} repoInput 仓库地址或 owner/repo
 * @param {{
 *   name?: string,       目标目录名（默认用仓库名）
 *   ref?: string,        分支 / 标签（默认用仓库默认分支）
 *   subdir?: string,     只取仓库里的某个子目录
 *   token?: string,      私有仓库需要 GitHub Token
 *   dir?: string,        插件根目录（默认 PLUGINS_DIR）
 *   overwrite?: boolean, 目标已存在时是否覆盖
 * }} [options]
 * @returns {Promise<{ ok: boolean, name: string, dir: string, kind: string, entry: string,
 *                     fileCount: number, bytes: number, meta: object, warning: string }>}
 */
export async function installFromGitHub(repoInput, options = {}) {
  const parsed = parseRepoUrl(repoInput);
  if (!parsed) {
    throw new Error('无法识别的仓库地址。支持 https://github.com/owner/repo 或 owner/repo 形式。');
  }

  const { owner, repo } = parsed;
  const ref = String(options.ref ?? parsed.ref ?? '').trim();
  const subdir = String(options.subdir ?? parsed.subdir ?? '').trim().replace(/^\/+|\/+$/g, '');
  const rootDir = options.dir ?? PLUGINS_DIR;
  // 目录名：默认用仓库名。做一次白名单校验，防止 ../ 之类
  const rawName = String(options.name ?? '').trim() || repo;
  if (!/^[\w.-]+$/.test(rawName) || rawName === '.' || rawName === '..') {
    throw new Error(`插件名不合法：${rawName}（只能包含字母数字、下划线、点、短横线）`);
  }
  const targetDir = path.join(rootDir, rawName);

  if (fs.existsSync(targetDir) && !options.overwrite) {
    throw new Error(`插件目录已存在：${rawName}。如需覆盖，请勾选「覆盖已存在」。`);
  }

  // 默认分支：用 GitHub API 查（codeload 也支持 HEAD，但显式取更可控）
  let branch = ref;
  if (!branch) {
    branch = await resolveDefaultBranch(owner, repo, options.token);
  }

  // 下载 tarball
  const tarUrl = `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(branch)}`;
  const archive = await download(tarUrl, options.token);

  // 解压
  let entries;
  try {
    entries = parseTar(zlib.gunzipSync(archive));
  } catch (err) {
    throw new Error(`解压失败（可能不是有效的 tar.gz）：${err?.message ?? err}`);
  }

  if (entries.length > LIMITS.maxEntries) {
    throw new Error(`压缩包条目过多（${entries.length}），已拒绝。`);
  }

  // GitHub 的 tarball 顶层是 `<repo>-<ref>/`，先剥掉它
  const topPrefix = entries[0]?.name.split('/')[0] ?? '';
  const stripTop = (name) => (topPrefix && name.startsWith(`${topPrefix}/`) ? name.slice(topPrefix.length + 1) : name);

  // 如果指定了 subdir，只取它下面的内容，并且再剥一层
  const files = new Map();
  let totalBytes = 0;

  for (const entry of entries) {
    let rel = stripTop(entry.name);
    if (!rel || rel === topPrefix) continue;

    if (subdir) {
      if (rel === subdir) continue;
      if (!rel.startsWith(`${subdir}/`)) continue;
      rel = rel.slice(subdir.length + 1);
    }
    if (!rel) continue;

    if (entry.type === 'file') {
      if (entry.data.length > LIMITS.maxFileBytes) {
        throw new Error(`文件过大，已拒绝：${rel}（${entry.data.length} 字节）`);
      }
      totalBytes += entry.data.length;
      if (totalBytes > LIMITS.maxTotalBytes) {
        throw new Error('解压后体积超出上限，已拒绝（可能是异常大的仓库）。');
      }
      files.set(rel, entry.data);
    }
  }

  if (files.size === 0) {
    throw new Error(subdir ? `仓库里没有找到子目录：${subdir}` : '压缩包里没有文件。');
  }

  // 识别插件类型
  const detected = detectPluginKind(files);

  // 写入磁盘（此时才落盘，前面的失败不会留下半成品）
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  // 先统一校验所有目标路径，全部合法才开始写。
  // 否则恶意压缩包会在「写到一半」时抛错，留下半成品目录。
  const resolvedRoot = path.resolve(targetDir);
  const planned = [];
  for (const [rel, data] of files) {
    const abs = path.resolve(path.join(targetDir, rel));
    // 必须落在目标目录内（防 ../ 与绝对路径）
    if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`压缩包含有非法路径，已中止：${rel}`);
    }
    planned.push({ abs, data });
  }

  fs.mkdirSync(targetDir, { recursive: true });
  for (const { abs, data } of planned) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }

  return {
    ok: true,
    name: rawName,
    dir: targetDir,
    kind: detected.kind,
    entry: detected.entry,
    fileCount: files.size,
    bytes: totalBytes,
    meta: detected.meta,
    warning: detected.reason,
    source: `https://github.com/${owner}/${repo}`,
    ref: branch,
    subdir,
  };
}

/** 查默认分支（失败则回落到 main，再回落 master） */
async function resolveDefaultBranch(owner, repo, token) {
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: {
        'user-agent': 'qqbot-console',
        accept: 'application/vnd.github+json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) {
      const json = await res.json();
      if (json?.default_branch) return json.default_branch;
    }
  } catch {
    /* 回落到猜测 */
  }
  return 'main';
}

/** 下载并做大小限制 */
async function download(url, token) {
  let res;
  try {
    res = await fetch(url, {
      headers: {
        'user-agent': 'qqbot-console',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`下载失败：${err?.message ?? err}（检查网络或代理设置）`);
  }

  if (!res.ok) {
    if (res.status === 404) {
      throw new Error('仓库不存在或分支错误（HTTP 404）。私有仓库需要提供 GitHub Token。');
    }
    throw new Error(`下载失败：HTTP ${res.status}`);
  }

  const length = Number(res.headers.get('content-length'));
  if (Number.isFinite(length) && length > LIMITS.maxArchiveBytes) {
    throw new Error(`压缩包过大（${(length / 1024 / 1024).toFixed(1)}MB），已拒绝。`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > LIMITS.maxArchiveBytes) {
    throw new Error(`压缩包过大（${(buf.length / 1024 / 1024).toFixed(1)}MB），已拒绝。`);
  }
  return buf;
}

/** 列出已安装插件目录（供安装页展示与重名检查） */
export function listInstalledDirs(dir = PLUGINS_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
    .map((e) => e.name);
}