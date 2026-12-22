/**
 * 统一测试运行器。
 *
 * 用法：
 *   node test/run.mjs            # 跑全部（含需要 mock AI 的 e2e）
 *   node test/run.mjs --fast     # 跳过需要联网 / 需要 API Key 的慢用例
 *   node test/run.mjs <名字...>  # 只跑指定的几个（如 test-engine test-tts）
 *
 * 设计要点：
 *  - 自动启动/关闭 mock AI（e2e-images 依赖它），避免「忘了先起服务」导致的假失败
 *  - 每个测试用独立的 QQBOT_DATA_DIR，绝不碰真实 data/
 *  - 汇总 PASS/FAIL，任一失败则退出码非 0
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const fastMode = args.includes('--fast');
const picked = args.filter((a) => !a.startsWith('--'));

/** 测试清单（顺序即执行顺序：先快后慢） */
const SUITES = [
  { file: 'check-config', label: '配置归一化' },
  { file: 'test-imports', label: '模块导入与边界' },
  { file: 'test-auth', label: '登录鉴权' },
  { file: 'test-ratelimit', label: '本地限流' },
  { file: 'test-msg-search', label: '消息搜索/分页' },
  { file: 'test-config-snapshot', label: '配置版本快照' },
  { file: 'test-config-layers', label: '配置分层/多提供商' },
  { file: 'test-persona', label: '人格库/会话绑定' },
  { file: 'test-plugins', label: '插件系统' },
  { file: 'test-pyplug', label: 'Python 插件' },
  { file: 'test-plugin-install', label: 'GitHub 插件安装' },
  { file: 'test-song-plugin', label: '点歌/翻唱插件' },
  { file: 'test-rvc-cover', label: '翻唱音色转换' },
  { file: 'test-mcp', label: 'MCP 接入' },
  { file: 'test-cron', label: '定时任务' },
  { file: 'test-proactive', label: '主动消息' },
  { file: 'test-meme', label: '表情包' },
  { file: 'test-access', label: '访问控制' },
  { file: 'test-knowledge', label: '知识库' },
  { file: 'test-context-compress', label: '上下文压缩' },
  { file: 'test-ai-failover', label: '多渠道故障转移' },
  { file: 'test-usage', label: 'token/费用统计' },
  { file: 'test-pricing', label: '模型计价模板' },
  { file: 'test-ai-tools', label: 'AI 工具调用' },
  { file: 'test-ai', label: 'AI 客户端', optional: true }, // 旧目录遗留，可能不存在
  { file: 'test-engine', label: '回复引擎' },
  { file: 'test-engine-images', label: '引擎发图' },
  { file: 'test-group-chat', label: '群聊修复' },
  { file: 'test-voice-engine', label: '引擎发语音' },
  { file: 'test-imagegen', label: 'AI 画图' },
  { file: 'test-asr', label: '语音识别（含真实调用）', needsKey: true },
  { file: 'test-asr-engine', label: '识别接入链路' },
  { file: 'test-tts-voices', label: '阿里云多音色（含真实调用）', needsKey: true },
  { file: 'test-tts', label: '语音合成（含真实调用）', needsKey: true },
  { file: 'test-silk-to-wav', label: 'SILK 转 WAV' },
  { file: 'test-playground', label: '对话窗口沙盒' },
  { file: 'test-botmanager', label: 'Bot 生命周期' },
  { file: 'test-image', label: '图片搜索下载', needsNet: true },
  { file: 'test-server', label: 'HTTP 服务' },
  { file: 'e2e-images', label: '端到端发图', needsMock: true, needsNet: true },
];

const MOCK_PORT = Number(process.env.MOCK_AI_PORT ?? 8799);

/** 端口是否被占用 */
function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
    s.setTimeout(800, () => { s.destroy(); resolve(false); });
  });
}

function runOne(file, env) {
  return new Promise((resolve) => {
    const full = path.join(HERE, `${file}.mjs`);
    const started = Date.now();
    const child = spawn(process.execPath, [full], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });

    const timer = setTimeout(() => child.kill('SIGKILL'), 300000); // 单套 5 分钟上限

    child.on('close', (code) => {
      clearTimeout(timer);
      const pass = (out.match(/ {2}PASS {2}/g) ?? []).length;
      const fail = (out.match(/ {2}FAIL {2}/g) ?? []).length;
      resolve({
        code,
        out,
        pass,
        fail,
        ms: Date.now() - started,
        ok: code === 0 && fail === 0,
      });
    });
  });
}

/** 启动 mock AI，返回停止函数 */
async function startMockAi() {
  if (await portInUse(MOCK_PORT)) {
    return { stop: () => {}, reused: true };
  }
  const child = spawn(process.execPath, [path.join(HERE, 'mock-ai-tools.mjs')], {
    cwd: ROOT,
    env: { ...process.env, MOCK_AI_PORT: String(MOCK_PORT), MOCK_AI_KEYWORD: '猫 表情包' },
    stdio: 'ignore',
  });
  // 等它真的开始监听
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => { setTimeout(r, 100); });
    if (await portInUse(MOCK_PORT)) break;
  }
  return { stop: () => { try { child.kill(); } catch { /* 忽略 */ } }, reused: false };
}

// ────────────────────────────────────────────── 主流程

const list = picked.length > 0
  ? SUITES.filter((s) => picked.includes(s.file))
  : SUITES;

console.log('='.repeat(64));
console.log(`QQ Bot 测试${fastMode ? '（--fast：跳过联网/真实 Key 用例）' : ''}`);
console.log(`共 ${list.length} 套`);
console.log('='.repeat(64));

let mock = { stop: () => {}, reused: false };
if (list.some((s) => s.needsMock)) {
  mock = await startMockAi();
  console.log(`mock AI: ${mock.reused ? '复用已在运行的服务' : '已启动'} (端口 ${MOCK_PORT})\n`);
}

const rows = [];
let totalPass = 0;
let totalFail = 0;
let skipped = 0;

for (const suite of list) {
  const full = path.join(HERE, `${suite.file}.mjs`);
  if (!fs.existsSync(full)) {
    if (suite.optional) { skipped += 1; continue; }
    rows.push({ ...suite, ok: false, pass: 0, fail: 0, ms: 0, note: '文件不存在' });
    totalFail += 1;
    continue;
  }

  // 每套用独立数据目录，互不污染，也绝不碰真实 data/
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `qqbot-t-${suite.file}-`));
  const env = {
    ...process.env,
    QQBOT_DATA_DIR: dataDir,
    MOCK_AI_PORT: String(MOCK_PORT),
    MOCK_AI_KEYWORD: '猫 表情包',
  };

  const r = await runOne(suite.file, env);
  totalPass += r.pass;
  totalFail += r.fail;

  let note = '';
  if (fastMode && (suite.needsKey || suite.needsNet)) note = '（fast 模式仍执行）';
  rows.push({ ...suite, ...r, note });

  const icon = r.ok ? '✓' : '✗';
  console.log(`${icon} ${suite.label.padEnd(22)} ${String(r.pass).padStart(3)} pass / ${String(r.fail).padStart(2)} fail  (${r.ms}ms)`);
  if (!r.ok) {
    const fails = r.out.split('\n').filter((l) => / {2}FAIL {2}|Error|Cannot find|AssertionError/.test(l));
    for (const l of fails.slice(0, 6)) console.log(`    ${l.trim()}`);
  }

  // 清理该套的临时数据目录
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

mock.stop();

console.log('='.repeat(64));
const suiteFail = rows.filter((r) => !r.ok).length;
console.log(`合计：${rows.length - suiteFail}/${rows.length} 套通过 | 断言 ${totalPass} pass / ${totalFail} fail`);
if (skipped) console.log(`跳过（可选套件缺失）：${skipped}`);
console.log('='.repeat(64));

process.exit(suiteFail > 0 ? 1 : 0);