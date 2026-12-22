#!/usr/bin/env node
/**
 * QQ Bot 插件结构校验。
 *
 * 用法：
 *   node validate-plugin.mjs <插件目录>
 *   node validate-plugin.mjs <插件目录> --json
 *
 * 设计原则
 * ────────
 * 1. **自包含**：不 import 项目里的任何模块，纯 Node 标准库。
 *    因为本脚本会随 skill 被复制到别处，依赖项目路径就废了。
 * 2. **只做静态校验**：真跑要起实例（见 SKILL.md 第四步），这里只查
 *    「装进去会不会立刻加载失败」——那些错误有明确的规则，能静态判定。
 * 3. **错误信息可照做**：不只说错，还要说怎么改。
 *
 * 退出码：0 = 通过（可能有警告），1 = 有错误，2 = 用法错误。
 */

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const target = args.find((a) => !a.startsWith('--'));

if (!target) {
  console.error('用法：node validate-plugin.mjs <插件目录> [--json]');
  process.exit(2);
}

const dir = path.resolve(target);
if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
  console.error(`目录不存在：${dir}`);
  process.exit(2);
}

/** 校验结果收集 */
const errors = [];
const warnings = [];
const infos = [];

function error(rule, message, fix) {
  errors.push({ rule, message, fix });
}
function warn(rule, message, fix) {
  warnings.push({ rule, message, fix });
}
function info(message) {
  infos.push(message);
}

// ── 源码扫描辅助
//
// 为什么不用正则找数组边界：非贪婪的 `\[([\s\S]*?)\]` 遇到嵌套数组
// （比如 tool 的 `parameters.properties`、`required: [...]`）就会提前截断，
// 于是「handler 在截断范围之外」被误判成「缺 handler」。
// 这里改成括号配对扫描，并跳过注释与字符串，避免被注释里的括号干扰。

/** 构造「跳过注释与字符串」的函数：返回跳过后的位置，没跳过则返回原位置 */
function makeSkipper(src) {
  return (i) => {
    // 单行注释 //...
    if (src[i] === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      return nl === -1 ? src.length : nl + 1;
    }
    // 块注释 /* ... */
    if (src[i] === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      return end === -1 ? src.length : end + 2;
    }
    // Python 单行注释 #...
    if (src[i] === '#') {
      const nl = src.indexOf('\n', i);
      return nl === -1 ? src.length : nl + 1;
    }
    // 字符串（含 Python 三引号）
    const q = src[i];
    if (q === '"' || q === "'" || q === '`') {
      // 三引号
      const triple = src.slice(i, i + 3);
      if (triple === '"""' || triple === "'''") {
        const end = src.indexOf(triple, i + 3);
        return end === -1 ? src.length : end + 3;
      }
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) return j + 1;
        j += 1;
      }
      return src.length;
    }
    return i;
  };
}

/**
 * 取出 `key: [...]` 或 `key=[...]` 的**内部内容**（不含外层括号）。
 *
 * @param {string} src 源码
 * @param {string} keyName 键名，如 'commands' / 'tools'
 * @returns {string|null} 数组内部文本；找不到返回 null
 */
function extractArrayBody(src, keyName) {
  const skip = makeSkipper(src);
  let idx = 0;

  while (idx < src.length) {
    const jumped = skip(idx);
    if (jumped !== idx) { idx = jumped; continue; }

    if (src.startsWith(keyName, idx)) {
      const before = idx > 0 ? src[idx - 1] : '';
      const after = src[idx + keyName.length] ?? '';
      // 前后不能是标识符字符（避免匹配到 myCommands）
      if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) {
        let j = idx + keyName.length;
        // 跳过空白与注释，找分隔符（: 或 =）
        while (j < src.length) {
          const jj = skip(j);
          if (jj !== j) { j = jj; continue; }
          if (/\s/.test(src[j])) { j += 1; continue; }
          break;
        }
        if (src[j] === ':' || src[j] === '=') {
          j += 1;
          // 跳过空白与注释，找左括号
          while (j < src.length) {
            const jj = skip(j);
            if (jj !== j) { j = jj; continue; }
            if (/\s/.test(src[j])) { j += 1; continue; }
            break;
          }
          if (src[j] === '[') {
            // 括号配对
            let depth = 0;
            let k = j;
            while (k < src.length) {
              const kk = skip(k);
              if (kk !== k) { k = kk; continue; }
              const c = src[k];
              if (c === '[') depth += 1;
              else if (c === ']') {
                depth -= 1;
                if (depth === 0) return src.slice(j + 1, k);
              }
              k += 1;
            }
            return null; // 括号没闭合
          }
        }
      }
    }
    idx += 1;
  }
  return null;
}

// ══════════════════════════════════════ 一、入口文件判定
//
// 规则与 src/plugin-install.mjs 的 detectPluginKind 保持一致，
// 否则会出现「本地能跑、控制台装不了」的错配。

const JS_ENTRIES = ['index.mjs', 'index.js', 'plugin.mjs'];
const PY_ENTRIES = ['plugin.py', 'index.py', 'main.py'];

const has = (name) => fs.existsSync(path.join(dir, name));

const jsEntry = JS_ENTRIES.find(has);
const hasMainPy = has('main.py');
const hasMetadata = has('metadata.yaml') || has('metadata.yml');
const hasConfSchema = has('_conf_schema.json');

// AstrBot 特征优先判定（与安装器一致）：main.py + metadata/schema
const looksLikeAstrBot = hasMainPy && (hasMetadata || hasConfSchema);

let kind = 'unknown';
let entry = '';

if (jsEntry) {
  kind = 'js';
  entry = jsEntry;
} else if (looksLikeAstrBot) {
  kind = 'astrbot';
  // 明确说明，而不是含糊的「无法识别」
  error(
    'entry.astrbot',
    '检测到 AstrBot 插件特征（main.py + metadata.yaml/_conf_schema.json）。'
      + '控制台会把它判定为 AstrBot 插件并拒绝加载。',
    '把入口改名为 plugin.py（推荐），或删除 metadata.yaml / _conf_schema.json。'
      + '注意：光删 metadata 不改代码是没用的，AstrBot 插件依赖 astrbot.api.*，那些 import 必须替换。',
  );
} else {
  const pyEntry = PY_ENTRIES.find(has);
  if (pyEntry) {
    kind = 'python';
    entry = pyEntry;
  } else {
    error(
      'entry.missing',
      `找不到入口文件。需要 ${JS_ENTRIES.join(' / ')} 或 ${PY_ENTRIES.join(' / ')} 之一。`,
      `在 ${path.basename(dir)}/ 下创建其中一个文件。`,
    );
  }
}

if (kind === 'python' && entry === 'main.py') {
  warn(
    'entry.mainpy',
    '入口用的是 main.py。虽然当前没有 metadata.yaml 不会被误判为 AstrBot，'
      + '但将来若加入 metadata.yaml 就会立刻被拒载。',
    '建议改名为 plugin.py。',
  );
}

info(`插件目录：${dir}`);
if (entry) info(`入口文件：${entry}（识别为 ${kind === 'js' ? 'JavaScript' : 'Python'} 插件）`);

// ══════════════════════════════════════ 二、JavaScript 插件校验

if (kind === 'js') {
  const filePath = path.join(dir, entry);
  const source = fs.readFileSync(filePath, 'utf8');

  // ---- 2.1 必须是 ESM 且默认导出
  if (!/\bexport\s+default\b/.test(source)) {
    if (/\bmodule\.exports\b/.test(source) || /\bexports\.\w+\s*=/.test(source)) {
      error(
        'js.cjs',
        '用的是 CommonJS 导出（module.exports），本程序只支持 ESM。',
        '改成 `export default definePlugin({ ... })`。',
      );
    } else {
      error(
        'js.exports',
        '没有找到 `export default`。插件必须默认导出一个对象。',
        '在文件末尾写 `export default definePlugin({ name, version, commands, tools });`',
      );
    }
  }

  // ---- 2.2 语法检查（用动态 import 会执行代码，有副作用，所以这里只做粗略检查）
  // 真正的语法检查交给 `node --check`，见下方提示
  info('提示：语法错误请用 `node --check ' + path.join(path.basename(dir), entry) + '` 检查');

  // ---- 2.3 命令定义检查（正则扫描，宁可误报也不漏）
  // 匹配形如 { name: '/xxx', ... handler: ... } 的对象字面量片段
  const commandNameRe = /\bname\s*:\s*(['"`])([^'"`]*)\1/g;
  const names = [...source.matchAll(commandNameRe)].map((m) => m[2]);
  const commandLike = names.filter((n) => n.startsWith('/') || /^[\u4e00-\u9fa5a-zA-Z]/.test(n));

  // 找出「看起来是命令但不是 / 开头」的情况：commands 数组附近的 name
  const commandsBlock = extractArrayBody(source, 'commands');
  // 空数组（commands: []）是合法的，不该报「缺 handler」
  if (commandsBlock !== null && commandsBlock.trim()) {
    const block = commandsBlock;
    const blockNames = [...block.matchAll(/\bname\s*:\s*(['"`])([^'"`]*)\1/g)].map((m) => m[2]);
    for (const n of blockNames) {
      if (!n.startsWith('/')) {
        error(
          'js.cmd.slash',
          `命令名「${n}」没有以 / 开头。`,
          `改成 '/${n}'（别名同理，也必须以 / 开头）。`,
        );
      }
    }
    if (blockNames.length === 0 && block.trim()) {
      warn('js.cmd.dynamic', 'commands 数组里没找到字面量 name，可能是动态生成，无法静态校验。', '确保运行时每个命令的 name 都以 / 开头且 handler 是函数。');
    }
    // handler 存在性：commands 里出现了 name 却没出现 handler，基本可以断定漏了
    if (blockNames.length > 0 && !/handler\s*:/.test(block)) {
      error(
        'js.cmd.handler',
        'commands 里有命令定义但没有 handler 字段，加载会失败。',
        '每个命令都需要 `handler: async (ctx) => {...}`。',
      );
    }
  }

  // ---- 2.4 工具定义检查
  const toolsBlock = extractArrayBody(source, 'tools');
  // 空数组（tools: []）是合法的，不该报「缺 definition/handler」
  if (toolsBlock !== null && toolsBlock.trim()) {
    const block = toolsBlock;
    if (!/definition\s*:/.test(block)) {
      error('js.tool.def', 'tools 里的项缺少 definition。', '每个工具都要写 `definition: { type: "function", function: { name, parameters } }`。');
    }
    if (!/handler\s*:/.test(block)) {
      error('js.tool.handler', 'tools 里的项缺少 handler。', '每个工具都要写 `handler: async (args, ctx) => "结果"`。');
    }
    // 工具名冲突是高发问题（多个插件都叫 search）
    const toolNames = [...block.matchAll(/\bname\s*:\s*(['"`])([^'"`]*)\1/g)].map((m) => m[2]);
    for (const n of toolNames) {
      if (n && !n.includes('_') && n.length < 8) {
        warn(
          'js.tool.name',
          `工具名「${n}」偏通用，容易与其它插件或内置工具冲突（冲突时先加载的生效）。`,
          `建议加插件前缀，如 '${n.replace(/[^a-z0-9]/gi, '')}__${n}' 这种形式。`,
        );
      }
    }
  }

  // ---- 2.5 常见陷阱
  if (/\brequire\s*\(/.test(source)) {
    warn('js.require', '代码里用了 require()。ESM 模块里默认没有 require。', '改用 `import`，或 `import { createRequire } from "node:module"`。');
  }
  if (/\bmodule\.exports\b/.test(source) && /\bexport\s+default\b/.test(source)) {
    warn('js.mixed', '同时用了 module.exports 和 export default。', '只保留 ESM 写法。');
  }
  if (/\bconsole\.log\s*\(/.test(source)) {
    info('代码里有 console.log，运行时会输出到主程序日志（可用，但生产环境建议减少）。');
  }
  // 网络请求是否设超时（常见翻车点）
  if (/\bfetch\s*\(/.test(source) && !/signal\s*:|AbortSignal\.timeout/.test(source)) {
    warn(
      'js.fetch.timeout',
      '用了 fetch 但没看到超时设置。插件内的网络请求必须设超时。',
      '加 `signal: AbortSignal.timeout(25000)`。',
    );
  }
  // 检测硬编码的绝对路径
  const absPathRe = /['"`]([A-Za-z]:[\\/][^'"`]*|\/(?:home|Users|root)\/[^'"`]*)['"`]/;
  const absMatch = absPathRe.exec(source);
  if (absMatch) {
    warn('js.absPath', `发现硬编码的绝对路径：${absMatch[1]}`, '改用相对插件自身目录的位置，或从配置读取。');
  }
}

// ══════════════════════════════════════ 三、Python 插件校验

if (kind === 'python') {
  const filePath = path.join(dir, entry);
  const source = fs.readFileSync(filePath, 'utf8');

  // ---- 3.1 必须有 PLUGIN 变量
  if (!/^PLUGIN\s*=/m.test(source)) {
    error(
      'py.plugin',
      '没有找到模块级的 `PLUGIN = ...` 赋值。宿主靠这个变量找插件。',
      '在文件末尾写 `PLUGIN = define_plugin(name="...", commands=[...])`。',
    );
  }

  // ---- 3.2 必须 import define_plugin
  if (!/from\s+qqbot\s+import|import\s+qqbot/.test(source)) {
    error(
      'py.import',
      '没有 `from qqbot import define_plugin`。',
      '在文件开头写 `from qqbot import define_plugin`（qqbot 是主程序提供的 SDK 包）。',
    );
  }

  // ---- 3.3 不能 import 别的框架
  const frameworks = [
    { re: /\bimport\s+astrbot|from\s+astrbot\b/, name: 'astrbot.api.*' },
    { re: /\bfrom\s+nonebot\b|\bimport\s+nonebot\b/, name: 'nonebot' },
    { re: /\bfrom\s+koishi\b/, name: 'koishi' },
  ];
  for (const fw of frameworks) {
    if (fw.re.test(source)) {
      error(
        'py.framework',
        `代码里 import 了 ${fw.name}。本程序不提供该框架，运行时会 ImportError。`,
        '按 references/porting-guide.md 的映射表把框架 API 替换成本项目的 ctx。',
      );
    }
  }

  // ---- 3.4 命令名必须以 / 开头
  const commandsBlock = extractArrayBody(source, 'commands');
  if (commandsBlock !== null) {
    const block = commandsBlock;
    const nameMatches = [...block.matchAll(/['"]name['"]\s*:\s*['"]([^'"]*)['"]/g)].map((m) => m[1]);
    for (const n of nameMatches) {
      if (!n.startsWith('/')) {
        error('py.cmd.slash', `命令名「${n}」没有以 / 开头。`, `改成 '/${n}'。`);
      }
    }
    if (nameMatches.length === 0 && block.trim()) {
      warn('py.cmd.dynamic', '没找到字面量 name，可能是动态构造，无法静态校验。', '确保每个命令的 name 以 / 开头、handler 可调用。');
    }
  }

  // ---- 3.5 print 调试提醒
  const printMatches = [...source.matchAll(/^\s*print\s*\(/gm)];
  if (printMatches.length > 0) {
    warn(
      'py.print',
      `代码里有 ${printMatches.length} 处 print()。虽然宿主做了 stdout 保护（不会污染协议），但输出会混进主程序日志且不易查看。`,
      '调试期可以用 ctx.reply() 把信息给用户看；长期日志写到 data/ 下的文件。',
    );
  }

  // ---- 3.6 依赖：requirements.txt 里的包名合法性
  if (has('requirements.txt')) {
    const reqText = fs.readFileSync(path.join(dir, 'requirements.txt'), 'utf8');
    const lines = reqText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const suspicious = lines.filter((l) => /^-|^--|file:|git\+|\.whl$|\.tar\.gz$/.test(l));
    if (suspicious.length > 0) {
      warn(
        'py.req.suspicious',
        `requirements.txt 里有非常规条目（${suspicious.length} 条），可能是本地路径或链接，安装时容易失败。`,
        '改用 PyPI 上的标准包名，例如 `requests>=2.31`。',
      );
    }
    info(`requirements.txt 已声明 ${lines.length} 个依赖，安装插件时会自动 pip install。`);
  }

  // ---- 3.7 语法可编译性（提示用户用 py_compile 检查）
  info(`提示：语法错误请用 \`python -m py_compile ${path.join(path.basename(dir), entry)}\` 检查`);
}

// ══════════════════════════════════════ 四、通用检查

// ---- 4.1 密钥泄露风险
const secretPatterns = [
  { re: /\bsk-[A-Za-z0-9]{16,}/, name: '疑似 API Key（sk- 开头）' },
  { re: /\bghp_[A-Za-z0-9]{20,}/, name: '疑似 GitHub Token（ghp_ 开头）' },
  { re: /\bAKID[A-Za-z0-9]{13,}/, name: '疑似腾讯云 SecretId' },
  { re: /['"]?appSecret['"]?\s*[:=]\s*['"][A-Za-z0-9]{16,}['"]/, name: '疑似 AppSecret' },
];
const scanFiles = fs.readdirSync(dir, { withFileTypes: true })
  .filter((e) => e.isFile() && /\.(mjs|js|py|json|txt|md)$/i.test(e.name))
  .map((e) => e.name);
for (const name of scanFiles) {
  const text = fs.readFileSync(path.join(dir, name), 'utf8');
  for (const sp of secretPatterns) {
    if (sp.re.test(text)) {
      error(
        'security.secret',
        `${name} 里有${sp.name}。插件会被分发（安装包或仓库），密钥会泄露。`,
        '把密钥从代码里删掉，改成让用户自己配置。',
      );
    }
  }
}

// ---- 4.2 目录体积提示
let totalBytes = 0;
let fileCount = 0;
function walk(p) {
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue;
    const full = path.join(p, e.name);
    if (e.isDirectory()) walk(full);
    else {
      fileCount += 1;
      totalBytes += fs.statSync(full).size;
    }
  }
}
walk(dir);
if (totalBytes > 5 * 1024 * 1024) {
  warn(
    'size.large',
    `插件目录 ${(totalBytes / 1024 / 1024).toFixed(1)}MB / ${fileCount} 个文件，偏大（安装会慢）。`,
    '检查是否有图片、字体、缓存文件被打进插件；这些放到运行时从外部获取。',
  );
} else {
  info(`目录体积 ${(totalBytes / 1024).toFixed(0)}KB / ${fileCount} 个文件。`);
}

// ---- 4.3 是否误把 node_modules 之类的带进来
for (const bad of ['node_modules', '__pycache__', '.venv', 'venv']) {
  if (has(bad)) {
    warn('cleanup.dir', `目录里有 ${bad}/，不应随插件分发。`, '删掉它，并在 .gitignore 里加一行。');
  }
}

// ---- 4.4 README 建议
if (!has('README.md')) {
  warn('docs.readme', '没有 README.md。', '建议写清：插件做什么、有哪些命令、需要什么配置。');
}

// ══════════════════════════════════════ 输出

if (jsonMode) {
  console.log(JSON.stringify({ ok: errors.length === 0, kind, entry, errors, warnings, infos }, null, 2));
} else {
  console.log('');
  console.log(`校验：${path.basename(dir)}`);
  console.log('─'.repeat(60));

  for (const line of infos) console.log(`  · ${line}`);

  if (warnings.length > 0) {
    console.log('');
    console.log(`警告（${warnings.length}）：不会阻止加载，但建议处理`);
    for (const w of warnings) {
      console.log(`  ⚠ [${w.rule}] ${w.message}`);
      if (w.fix) console.log(`     修复：${w.fix}`);
    }
  }

  if (errors.length > 0) {
    console.log('');
    console.log(`错误（${errors.length}）：这些会导致加载失败或安全问题`);
    for (const e of errors) {
      console.log(`  ✗ [${e.rule}] ${e.message}`);
      if (e.fix) console.log(`     修复：${e.fix}`);
    }
    console.log('');
    console.log('结论：不通过。修掉上面的错误后再安装。');
  } else {
    console.log('');
    console.log(`结论：通过${warnings.length > 0 ? '（有警告）' : ''}。`);
    console.log('');
    console.log('下一步（静态校验不能代替真跑）：');
    console.log('  1. 语法：node --check <入口>  或  python -m py_compile <入口>');
    console.log('  2. 隔离实例真跑：');
    console.log('     QQBOT_DATA_DIR=<临时目录> QQBOT_PLUGINS_DIR=<临时插件目录> \\');
    console.log('       node src/index.mjs --port 8797 --no-auto-start');
    console.log('  3. 逐个命令试一遍，并故意制造一次失败看提示是否友好');
  }
  console.log('');
}

process.exit(errors.length > 0 ? 1 : 0);