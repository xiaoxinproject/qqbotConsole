#!/usr/bin/env node
/**
 * 控制台入口：装配 AI 客户端 / BotManager / 回复引擎 / HTTP 服务并启动。
 *
 * 用法：
 *   node src/index.mjs [--port 8787] [--host 127.0.0.1] [--no-auto-start] [--open]
 *
 * 注意：启动逻辑包在 main() 里，且只在「被直接运行」时调用 ——
 * 这样其他模块 import 本文件时不会意外拉起服务。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR, ROOT } from './config.mjs';
import { store } from './store.mjs';
import { BotManager } from './bot-manager.mjs';
import { AiClient } from './ai.mjs';
import { ReplyEngine } from './reply-engine.mjs';
import { TtsClient } from './tts.mjs';
import { AsrClient } from './asr.mjs';
import { ImageGenClient } from './imagegen.mjs';
import { Playground } from './playground.mjs';
import { PluginManager } from './plugins.mjs';
import { McpManager } from './mcp.mjs';
import { CronScheduler } from './cron.mjs';
import { KnowledgeBase } from './knowledge.mjs';
import { ProactiveChat } from './proactive.mjs';
import { MemeLibrary } from './meme.mjs';
import { PyPluginBridge } from './python-plugin.mjs';
import { createConsoleServer } from './server.mjs';
import { assertAuthUsable } from './auth.mjs';

const HELP = `QQ 机器人控制台

用法：node src/index.mjs [选项]

选项：
  --port <端口>      控制台监听端口（默认取配置，初始 8787）
  --host <地址>      监听地址（默认取配置，初始 127.0.0.1）
  --no-auto-start    启动控制台时不自动连接机器人
  --open             启动后尝试用默认浏览器打开控制台
  --help             显示本帮助

数据目录：${DATA_DIR}
（可用环境变量 QQBOT_DATA_DIR 覆盖）
`;

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.help) {
    console.log(HELP);
    return { ok: true, help: true };
  }

  // ------------------------------------------------------------ 装配

  const botManager = new BotManager();
  // 统一读取有效配置（已展开当前默认提供商的 baseUrl / apiKey / model），
  // 避免定时任务、主动消息、TTS、ASR、AI 画图绕过提供商设置导致密钥/地址不一致。
  const aiClient = new AiClient(() => store.getEffectiveConfig().ai);
  const ttsClient = new TtsClient(() => store.getEffectiveConfig());
  const asrClient = new AsrClient(() => store.getEffectiveConfig());
  const imageGenClient = new ImageGenClient(() => store.getEffectiveConfig());
  // 插件系统：扫描 plugins/ 并加载。单个插件出错不影响整体启动。
  // Python 插件走独立子进程（python/host.py），由 PyPluginBridge 管理。
  const pyPluginBridge = new PyPluginBridge({
    pythonPath: store.getConfig().plugins?.python?.pythonPath ?? '',
    timeoutMs: store.getConfig().plugins?.python?.invokeTimeoutMs ?? 15000,
    autoInstall: store.getConfig().plugins?.python?.autoInstall !== false,
    log: (level, text) => {
      const tag = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'debug';
      if (tag === 'error') console.error(`[python] ${text}`);
      else if (tag === 'warn') console.warn(`[python] ${text}`);
      else console.log(`[python] ${text}`);
    },
  });
  const pluginManager = new PluginManager({
    store,
    pyBridge: pyPluginBridge,
    log: (level, text) => {
      const tag = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
      // 启动阶段还没有 SSE，直接打到控制台；之后由 server 转发
      if (tag === 'error') console.error(`[plugin] ${text}`);
      else if (tag === 'warn') console.warn(`[plugin] ${text}`);
      else console.log(`[plugin] ${text}`);
    },
  });
  // MCP：接入外部工具服务。懒连接，不会拖慢启动。
  const mcpManager = new McpManager(() => store.getConfig(), {
    log: (level, text) => {
      const tag = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
      if (tag === 'error') console.error(`[mcp] ${text}`);
      else if (tag === 'warn') console.warn(`[mcp] ${text}`);
      else console.log(`[mcp] ${text}`);
    },
  });
  // 对话窗口：沙盒，走完整回复链路但不真的发消息
  const playground = new Playground({ aiClient, ttsClient, asrClient, imageGenClient });
  // 知识库：文档与索引都落在 data/knowledge.json（纯本地检索，无额外费用）
  const knowledgeBase = new KnowledgeBase(path.join(DATA_DIR, 'knowledge.json'));
  // 主动消息：没人说话时自己开口。状态落在 data/proactive.json，
  // 重启后接着用原来的未回复计数与下次触发时间，不会一重启就重置。
  const proactiveChat = new ProactiveChat({
    store,
    botManager,
    aiClient,
    dataFile: path.join(DATA_DIR, 'proactive.json'),
    log: (level, text) => {
      if (level === 'error') console.error(`[proactive] ${text}`);
      else if (level === 'warn') console.warn(`[proactive] ${text}`);
      else console.log(`[proactive] ${text}`);
    },
    emit: (type, payload) => {
      if (type === 'proactive') {
        // 主动消息也要进消息日志与 SSE，否则控制台里看不到它发过什么
        const record = {
          direction: 'out',
          scope: payload.scope,
          kind: payload.scope === 'group' ? 'group' : 'c2c',
          senderId: 'proactive',
          senderName: '主动消息',
          targetId: payload.targetId,
          messageId: payload.messageId ?? '',
          content: payload.content,
          mode: 'proactive',
          convId: payload.convId,
          at: payload.at ?? Date.now(),
        };
        store.logMessage(record);
        consoleServer.broadcast('message', record);
      }
    },
  });
  // 表情包：AI 在回复里写 &&分类名&&，这里换成对应分类的图片。
  // 图片落在 data/memes/<包>/memes/<分类>/，资源包可从 GitHub 安装。
  const memeLibrary = new MemeLibrary(path.join(DATA_DIR, 'memes'), {
    log: (level, text) => {
      if (level === 'error') console.error(`[meme] ${text}`);
      else if (level === 'warn') console.warn(`[meme] ${text}`);
      else console.log(`[meme] ${text}`);
    },
  });
  // 调度器要等控制台就绪后才创建（它的 runJob 需要 consoleServer.broadcast），
  // 这里先用 let 占位，控制台通过 getter 延后取值 —— 打破循环依赖。
  let cronScheduler = null;
  const consoleServer = createConsoleServer({
    botManager, aiClient, ttsClient, asrClient, imageGenClient, playground,
    pluginManager, mcpManager, knowledgeBase, proactiveChat, memeLibrary,
    getCronScheduler: () => cronScheduler, engine: null,
  });

  // 回复引擎把事件转成 SSE 推送
  new ReplyEngine({
    botManager,
    aiClient,
    ttsClient,
    asrClient,
    imageGenClient,
    pluginManager,
    mcpManager,
    knowledgeBase,
    proactiveChat,
    memeLibrary,
    events: {
      message: (record) => consoleServer.broadcast('message', record),
      log: (entry) => consoleServer.broadcast('log', { ...entry, at: Date.now() }),
      conversation: (id) => consoleServer.broadcast('conversation', { id }),
    },
  });

  // 插件加载放在引擎装配之后：插件可能要用到已就绪的能力
  const pluginResult = await pluginManager.loadAll();
  if (pluginResult.loaded > 0 || pluginResult.failed > 0) {
    console.log(`[plugin] 加载完成：成功 ${pluginResult.loaded} 个，失败 ${pluginResult.failed} 个`);
  }

  // 定时任务：到点主动推送。text 直接发；prompt 则让 AI 现场生成。
  cronScheduler = new CronScheduler({
    getConfig: () => store.getConfig(),
    log: (level, text) => {
      if (level === 'error') console.error(`[cron] ${text}`);
      else if (level === 'warn') console.warn(`[cron] ${text}`);
      else console.log(`[cron] ${text}`);
    },
    runJob: async (job) => {
      const target = { scope: job.scope, targetId: job.targetId };
      let content = String(job.text ?? '').trim();

      // 配置了 prompt 就让 AI 生成内容（适合「每日早报」这类）
      if (!content && job.prompt) {
        if (!aiClient.configured) throw new Error('任务需要 AI 生成内容，但 AI 未配置完整');
        const res = await aiClient.chat({
          messages: [{ role: 'user', content: job.prompt }],
          stream: false,
        });
        content = String(res?.content ?? '').trim();
      }
      if (!content) throw new Error('任务没有可发送的内容（text 与 prompt 都为空）');

      await botManager.sendMessage({ scope: job.scope, targetId: job.targetId, content });

      // 记进消息日志，便于在控制台看到主动推送
      const record = {
        direction: 'out',
        scope: job.scope,
        kind: job.scope === 'group' ? 'group' : 'c2c',
        senderId: 'cron',
        senderName: `定时任务·${job.label}`,
        targetId: job.targetId,
        messageId: '',
        content,
        mode: 'cron',
        convId: job.scope === 'group' ? `group:${job.targetId}` : `c2c:${job.targetId}`,
        at: Date.now(),
      };
      store.logMessage(record);
      consoleServer.broadcast('message', record);
    },
  });

  const config = store.getConfig();
  const port = args.port ?? config.port;
  const host = args.host ?? config.host;

  // 命令行显式指定时同步写回配置，避免下次启动又变回去
  if (args.port !== undefined && args.port !== config.port) store.updateConfig({ port: args.port });
  if (args.host !== undefined && args.host !== config.host) store.updateConfig({ host: args.host });

  // 安全闸门：监听非本机地址却没开登录鉴权 → 拒绝启动。
  // 否则局域网内任何人都能改配置、发消息、看聊天记录。
  const authCheck = assertAuthUsable({ host, auth: store.getConfig().auth });
  if (!authCheck.ok) {
    console.error(`\n[console] 为安全起见已拒绝启动：\n${authCheck.message}\n`);
    return { ok: false, reason: 'auth-required' };
  }

  // ------------------------------------------------------------ 优雅退出

  let shuttingDown = false;
  const shutdown = async (reason, code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[console] 收到 ${reason}，正在退出…`);
    try {
      await botManager.stop();
    } catch { /* 忽略 */ }
    try {
      cronScheduler.stop();
    } catch { /* 忽略 */ }
    try {
      proactiveChat.stop();
    } catch { /* 忽略 */ }
    try {
      await mcpManager.closeAll();
    } catch { /* 忽略 */ }
    try {
      await pluginManager.unloadAll();
    } catch { /* 忽略 */ }
    try {
      await consoleServer.close();
    } catch { /* 忽略 */ }
    store.flush();
    process.exit(code);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('uncaughtException', (err) => {
    console.error('[console] 未捕获异常：', err);
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[console] 未处理的 Promise 拒绝：', reason);
  });

  // ------------------------------------------------------------ 监听

  let address;
  try {
    address = await consoleServer.listen({ port, host });
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      console.error(`\n[console] 端口 ${port} 已被占用。\n可以换一个端口启动：node src/index.mjs --port ${port + 1}\n`);
    } else {
      console.error(`\n[console] 无法监听 ${host}:${port} —— ${err?.message ?? err}\n`);
    }
    return { ok: false, error: err, address: null, adminUrl: null };
  }

  const adminUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}/`;

  console.log(`
QQ 机器人控制台已启动
  控制台：${adminUrl}
  数据目录：${DATA_DIR}
  机器人：${config.bot.appId ? `已绑定 ${config.bot.appId}` : '尚未绑定（可在控制台扫码绑定）'}
  AI 对话：${aiClient.configured ? `已启用（${config.ai.model}）` : '未启用'}
`);

  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.log(`  注意：监听在 ${host}，局域网内其他设备也能访问控制台。\n`);
  }

  if (args.open) openBrowser(adminUrl);

  consoleServer.broadcast('log', { level: 'info', text: `控制台已启动（${ROOT}）`, at: Date.now() });

  // 定时任务调度器：控制台就绪后再启动（它要往 SSE 推消息）
  if (config.cron?.enabled !== false) {
    cronScheduler.start();
    const jobCount = Array.isArray(config.cron?.jobs) ? config.cron.jobs.filter((j) => j.enabled !== false).length : 0;
    if (jobCount > 0) console.log(`[cron] 已启用 ${jobCount} 个定时任务\n`);
  } else {
    console.log('[cron] 定时任务已关闭（config.cron.enabled = false）\n');
  }

  // 主动消息：控制台就绪后再启动（它要通过 SSE 广播发出去的消息）
  {
    const proactiveCfg = config.proactive ?? {};
    if (proactiveCfg.enabled) {
      proactiveChat.start();
      const targets = [
        ...(proactiveCfg.friend?.enabled ? proactiveCfg.friend.targets ?? [] : []),
        ...(proactiveCfg.group?.enabled ? proactiveCfg.group.targets ?? [] : []),
      ];
      console.log(`[proactive] 主动消息已启用，会话目标 ${targets.length} 个\n`);
      if (targets.length === 0) {
        console.warn('[proactive] 已开启但没有配置任何会话目标，不会发出任何消息。\n');
      }
    } else {
      console.log('[proactive] 主动消息已关闭（config.proactive.enabled = false）\n');
    }
  }

  // ------------------------------------------------------------ 自动连接机器人

  const shouldAutoStart = !args.noAutoStart && config.autoStart;

  if (!shouldAutoStart) {
    console.log('[console] 已跳过自动连接（--no-auto-start）。可在控制台点击「启动」。\n');
  } else if (!config.bot.appId || !config.bot.appSecret) {
    console.log('[console] 尚未绑定机器人，跳过自动连接。请在控制台完成扫码绑定。\n');
    consoleServer.broadcast('log', { level: 'warn', text: '尚未绑定机器人，已跳过自动连接', at: Date.now() });
  } else {
    // 后台连接，不阻塞控制台可用
    botManager
      .start()
      .then(({ ready, status }) => {
        if (ready) console.log(`[console] 机器人已连接（${status.appId}）\n`);
        else console.log(`[console] 机器人仍在连接中（当前状态：${status.state}），可在控制台查看日志。\n`);
      })
      .catch((err) => {
        console.error(`[console] 自动连接失败：${err?.message ?? err}`);
        console.error('[console] 控制台仍可使用，请在「设置」里检查凭据后手动启动。\n');
      });
  }

  return { ok: true, botManager, aiClient, consoleServer, adminUrl, address };
}

// ---------------------------------------------------------------- 工具

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--no-auto-start') out.noAutoStart = true;
    else if (arg === '--open') out.open = true;
    else if (arg === '--port' || arg === '-p') {
      const raw = argv[++i];
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        throw new Error(`--port 需要一个 0-65535 的整数，收到：${raw}`);
      }
      out.port = value;
    } else if (arg === '--host') {
      const value = argv[++i];
      if (!value) throw new Error('--host 需要一个地址');
      out.host = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}（用 --help 查看用法）`);
    }
  }
  return out;
}

function openBrowser(target) {
  const { platform } = process;
  const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = platform === 'win32' ? ['/c', 'start', '', target] : [target];
  import('node:child_process')
    .then(({ spawn }) => {
      const child = spawn(command, cmdArgs, { detached: true, stdio: 'ignore' });
      child.on('error', () => { /* 打不开就算了，不影响服务 */ });
      child.unref();
    })
    .catch(() => { /* 忽略 */ });
}

// 只有被直接运行时才启动（import 本文件不会拉起服务）
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    await main();
  } catch (err) {
    console.error(`[console] 启动失败：${err?.message ?? err}`);
    process.exit(1);
  }
}