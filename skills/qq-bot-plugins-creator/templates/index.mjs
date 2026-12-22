/**
 * QQ Bot 控制台插件模板（JavaScript）。
 *
 * 用法
 * ────
 * 1. 把本文件复制到 plugins/<你的插件名>/index.mjs
 * 2. 改 name / version / description
 * 3. 删掉用不到的扩展点（commands / tools / hooks 保留空数组即可）
 * 4. 校验：node <skill目录>/scripts/validate-plugin.mjs plugins/<你的插件名>
 * 5. 在控制台「插件」页点「全部重载」
 *
 * 三条硬规则（不满足会加载失败）
 * ─────────────────────────────
 * - 必须 `export default`
 * - 命令名与别名都必须以 `/` 开头
 * - handler 必须是函数
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { definePlugin } from '../../src/plugins.mjs';

// ---------------------------------------------------------------- 配置
//
// 插件的私有配置放在同目录 config.json（不存在就用下面的默认值）。
// 为什么不放主程序 config.json：那样每加一个插件都要改主程序源码。
//
// 注意：config.json 会被打进安装包。密钥不要放这里 —— 会泄露，且用户重装时
// 会被你的默认值覆盖。

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(HERE, 'config.json');

const DEFAULTS = {
  /** 请求超时（毫秒）。必须设，否则会拖住整条回复链路 */
  timeoutMs: 25000,
  /** 单次返回的最大条数 */
  limit: 5,
};

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULTS };
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    // 配置写坏了也要能用 —— 插件不该因为一个坏 JSON 就彻底不可用
    return { ...DEFAULTS };
  }
}

// ---------------------------------------------------------------- 工具函数

/**
 * 带超时的 fetch。
 *
 * 不使用超时的 fetch 是这类插件最常见的翻车点：目标站点卡住时，
 * 用户的 `/命令` 会一直没反应，直到主程序或平台超时。
 */
async function fetchWithTimeout(url, opts = {}) {
  const { timeoutMs = 25000, ...rest } = opts;
  return fetch(url, {
    ...rest,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// ---------------------------------------------------------------- 命令实现
//
// 写法要点：
// - 每个对外调用都要 try/catch，把技术错误翻译成用户能懂的话
// - 出错用 return ctx.reply(...)，避免异常冒泡（虽然框架会兜，但提示不友好）
// - 参数直接用 ctx.arg，不用自己从 ctx.text 里切命令

/**
 * 示例命令：把参数原样回显。
 * @param {object} ctx 见 references/plugin-api.md
 */
async function handleEcho(ctx) {
  const arg = String(ctx.arg ?? '').trim();
  if (!arg) {
    return ctx.reply('用法：/echo <文本>');
  }
  await ctx.reply(arg);
}

/**
 * 示例命令：演示「调用外部接口 + 错误处理 + 超时」。
 * 这里用一个公开的占位接口，你可以换成自己的。
 */
async function handleDemo(ctx) {
  const keyword = String(ctx.arg ?? '').trim();
  if (!keyword) {
    return ctx.reply('用法：/demo <关键词>');
  }

  const cfg = loadConfig();
  await ctx.reply(`正在查询「${keyword}」…`);

  let data;
  try {
    const res = await fetchWithTimeout(
      `https://httpbin.org/get?q=${encodeURIComponent(keyword)}`,
      { timeoutMs: cfg.timeoutMs },
    );
    if (!res.ok) {
      throw new Error(`接口返回 HTTP ${res.status}`);
    }
    data = await res.json();
  } catch (err) {
    // 关键：区分「超时」和「其它失败」，给用户的提示才有用
    const reason = err?.name === 'TimeoutError' || /timeout|aborted/i.test(err?.message ?? '')
      ? `请求超时（${cfg.timeoutMs}ms）`
      : (err?.message ?? String(err));
    return ctx.reply(`查询失败：${reason}`);
  }

  await ctx.reply(`查到 ${Object.keys(data ?? {}).length} 个字段`);
}

// ---------------------------------------------------------------- 插件定义

export default definePlugin({
  // 名字建议与目录名一致，便于在控制台辨认与禁用
  name: 'my-plugin',
  version: '1.0.0',
  description: '一句话说明这个插件做什么',
  author: '你的名字',

  // ── 命令扩展点：用户发 /xxx 触发
  commands: [
    {
      name: '/echo',
      aliases: ['/重复'],
      description: '原样返回参数',       // 会出现在 /help 里
      handler: handleEcho,
    },
    {
      name: '/demo',
      description: '演示调用外部接口',
      handler: handleDemo,
    },
  ],

  // ── AI 工具扩展点：模型可主动调用
  //
  // 什么时候该做成工具而不是命令？
  //   命令：用户明确知道要发 /xxx
  //   工具：用户说「帮我查一下 xxx」，模型自己决定调用
  //
  // 注意：工具名要加前缀避免与其它插件冲突（比如都叫 search 就会打架）。
  tools: [
    {
      definition: {
        type: 'function',
        function: {
          name: 'myplugin_lookup',
          description: '查某个关键词的信息。用户想了解某样东西时可以调用。',
          parameters: {
            type: 'object',
            properties: {
              keyword: { type: 'string', description: '要查的关键词' },
            },
            required: ['keyword'],
          },
        },
      },
      /**
       * @param {object} args 模型给的参数（已 JSON.parse；解析失败时是 {}）
       * @param {object} ctx  与命令的 ctx 相同
       * @returns {Promise<string>} 返回给模型看的字符串
       */
      handler: async (args, ctx) => {
        const keyword = String(args?.keyword ?? '').trim();
        if (!keyword) return '没有给出关键词。';

        // 工具里同样要兜住错误 —— 抛出去虽然不会崩，但模型会收到一句难懂的话
        try {
          const cfg = loadConfig();
          const res = await fetchWithTimeout(
            `https://httpbin.org/get?q=${encodeURIComponent(keyword)}`,
            { timeoutMs: cfg.timeoutMs },
          );
          if (!res.ok) return `查询失败：接口返回 HTTP ${res.status}`;
          return `关键词「${keyword}」查询完成。`;
        } catch (err) {
          return `查询失败：${err?.message ?? err}`;
        }
      },
    },
  ],

  // ── 钩子扩展点
  hooks: {
    /**
     * 插件加载后调用。有 5 秒超时，超时视为加载失败。
     * 适合做：建目录、加载缓存、检查依赖。
     */
    onLoad: async (api) => {
      api.log('info', `配置：${JSON.stringify(loadConfig())}`);
    },

    /**
     * 插件卸载 / 热重载前调用。
     * 适合做：关连接、落盘未保存的状态。
     */
    onUnload: async () => {
      // 这里没状态要保存，留空即可
    },

    /**
     * 每条入站消息都会走这里。
     *
     * 返回 true  = 我处理了，后续插件与 AI 都不再执行
     * 返回 false = 不处理，继续往下走
     *
     * 默认返回 false。只有明确要「拦截」时才返回 true ——
     * 比如「检测到违禁词就直接拒绝，不交给 AI」。
     */
    onMessage: async (msg, ctx) => {
      // 示例：什么都不拦
      return false;
    },
  },
});