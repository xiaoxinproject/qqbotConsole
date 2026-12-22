// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 主动消息自测（移植自 astrbot_plugin_proactive_chat）。
 *
 * 覆盖重点：
 *  - 纯函数：免打扰（含跨天）、随机区间、GATE 三道闸门、群沉默判定、文本清洗
 *  - 配置归一化：默认全关、白名单去重、min/max 自动交换、非法时段清空
 *  - 行为：首次不立即发言、到点发言、用户说话归零、上限暂停、免打扰跳过、
 *          手动触发越过限制、白名单外拒发、生成期间新消息丢弃、发送失败不计数、
 *          群聊沉默触发、状态持久化、损坏文件容错、空回复放弃、占位符替换
 *
 * 全部用注入的 now/rng 控制时间与随机，不依赖真实时钟，跑得飞快。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-proactive-'));
process.env.QQBOT_DATA_DIR = dataDir;

const {
  ProactiveChat, PROACTIVE_DEFAULTS,
  isQuietHours, pickIntervalMs, decideGate, formatNow, shouldBreakSilence, tidyReply,
} = await import(toUrl(P('src/proactive.mjs')).href);

const { normalizeConfig, DEFAULT_CONFIG } = await import(toUrl(P('src/config.mjs')).href);

const results = [];
async function test(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`  PASS  ${name}  (${Date.now() - t}ms)`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

const BASE_TS = 1_700_000_000_000;
const MIN = 60_000;

/** 构造一个可完全控制的 ProactiveChat */
function makeChat({ cfg, aiReply = '在忙吗？', history = [], now = { value: BASE_TS }, rng = () => 0.5 } = {}) {
  const sent = [];
  const botManager = {
    sendMessage: async (payload) => {
      sent.push(payload);
      return { id: `msg-${sent.length}` };
    },
  };
  const aiClient = {
    configured: true,
    chat: async ({ messages }) => {
      aiClient.lastMessages = messages;
      return { content: aiReply };
    },
  };
  const chat = new ProactiveChat({
    store: { getConfig: () => cfg, getHistory: () => history },
    botManager,
    aiClient,
    dataFile: path.join(dataDir, `state-${Math.random().toString(36).slice(2)}.json`),
    now: () => now.value,
    rng,
    log: () => {},
  });
  return { chat, sent, aiClient, now };
}

/** 两段都开、白名单都填的基础配置 */
function baseCfg({ friend = {}, group = {}, top = {} } = {}) {
  return normalizeConfig({
    proactive: {
      enabled: true,
      friend: {
        enabled: true,
        targets: ['c2c:u1'],
        quietHours: '',
        minMinutes: 30,
        maxMinutes: 30,
        ...friend,
      },
      group: {
        enabled: true,
        targets: ['group:g1'],
        quietHours: '',
        idleMinutes: 60,
        ...group,
      },
      ...top,
    },
  });
}

// ══════════════════════════════════════════ 一、纯函数

await test('isQuietHours：同日区间左闭右开', () => {
  assert.equal(isQuietHours('1-7', 3), true);
  assert.equal(isQuietHours('1-7', 1), true, '起点包含');
  assert.equal(isQuietHours('1-7', 7), false, '终点不包含');
  assert.equal(isQuietHours('1-7', 0), false);
});

await test('isQuietHours：跨天区间', () => {
  assert.equal(isQuietHours('23-6', 23), true);
  assert.equal(isQuietHours('23-6', 0), true);
  assert.equal(isQuietHours('23-6', 5), true);
  assert.equal(isQuietHours('23-6', 6), false, '终点不包含');
  assert.equal(isQuietHours('23-6', 12), false);
});

await test('isQuietHours：非法输入一律按「不启用」处理（宁可多说话，不能误阻断）', () => {
  for (const spec of ['', 'abc', '1', '1-', '-7', '5-5', '0-99', 'a-b']) {
    assert.equal(isQuietHours(spec, 3), false, `${JSON.stringify(spec)} 应视为不启用`);
  }
});

await test('pickIntervalMs：区间内随机、对齐整分钟', () => {
  const vals = new Set();
  for (let i = 0; i < 300; i += 1) vals.add(pickIntervalMs(30, 900));
  const arr = [...vals];
  assert.ok(arr.every((v) => v >= 30 * MIN && v <= 900 * MIN), '全部落在区间内');
  assert.ok(arr.every((v) => v % MIN === 0), '对齐到整分钟');
  assert.ok(arr.length > 100, `应该足够随机，实际只有 ${arr.length} 个不同值`);
});

await test('pickIntervalMs：min=max 固定；min>max 自动纠正；非法输入有兜底', () => {
  assert.equal(pickIntervalMs(30, 30), 30 * MIN);
  assert.equal(pickIntervalMs(900, 30), 900 * MIN);
  assert.ok(Number.isFinite(pickIntervalMs(undefined, undefined)));
});

await test('decideGate：三道闸门', () => {
  const on = { enabled: true, quietHours: '1-7', maxUnanswered: 3 };
  assert.deepEqual(decideGate({ sessionCfg: on, hour: 12 }), { allow: true, reason: 'allowed' });
  assert.equal(decideGate({ sessionCfg: on, hour: 3 }).reason, 'quiet_hours');
  assert.equal(decideGate({ sessionCfg: on, hour: 12, state: { unanswered: 3 } }).reason, 'max_unanswered');
  assert.equal(decideGate({ sessionCfg: { enabled: false }, hour: 12 }).reason, 'disabled');
  assert.equal(decideGate({ sessionCfg: null, hour: 12 }).reason, 'disabled');
});

await test('decideGate：上限 0 = 不限；手动触发跳过限制', () => {
  const on = { enabled: true, quietHours: '1-7', maxUnanswered: 0 };
  assert.equal(decideGate({ sessionCfg: on, hour: 12, state: { unanswered: 999 } }).allow, true);
  assert.deepEqual(
    decideGate({ sessionCfg: on, hour: 3, state: { unanswered: 999 }, force: true }),
    { allow: true, reason: 'manual' },
  );
});

await test('shouldBreakSilence：群聊沉默判定', () => {
  const N = BASE_TS;
  assert.equal(shouldBreakSilence({ now: N, lastUserAt: 0, lastBotAt: 0, idleMinutes: 60 }), false, '从没说过话不主动');
  assert.equal(shouldBreakSilence({ now: N, lastUserAt: N - MIN, lastBotAt: 0, idleMinutes: 60 }), false);
  assert.equal(shouldBreakSilence({ now: N, lastUserAt: N - 61 * MIN, lastBotAt: 0, idleMinutes: 60 }), true);
  assert.equal(
    shouldBreakSilence({ now: N, lastUserAt: N - 120 * MIN, lastBotAt: N - MIN, idleMinutes: 60 }),
    false, '机器人刚说完要重新等',
  );
});

await test('tidyReply：清洗模型输出', () => {
  assert.equal(tidyReply('「今天好热啊」'), '今天好热啊', '去包裹引号');
  assert.equal(tidyReply('回复：好的'), '好的', '去前缀');
  assert.equal(tidyReply('第一行\n\n第二行'), '第一行 第二行', '多行合并');
  assert.equal(tidyReply('   '), '', '空输入');
  assert.equal(tidyReply('abcdefghijklmnopqrstuvwxyz', 10), 'abcdefghij', '无标点硬切');
  assert.equal(tidyReply('一二三四五六七八九。后面还有内容', 15), '一二三四五六七八九。', '句末截断');
});

await test('formatNow：星期由程序算，不让模型推', () => {
  assert.equal(formatNow(new Date(2026, 4, 12, 9, 53)), '2026年05月12日 周二 09:53');
});

// ══════════════════════════════════════════ 二、配置归一化

await test('默认配置：三层开关全关、白名单为空（安全默认）', () => {
  assert.equal(DEFAULT_CONFIG.proactive.enabled, false);
  assert.equal(DEFAULT_CONFIG.proactive.friend.enabled, false);
  assert.equal(DEFAULT_CONFIG.proactive.group.enabled, false);
  assert.deepEqual(DEFAULT_CONFIG.proactive.friend.targets, []);
  assert.deepEqual(DEFAULT_CONFIG.proactive.group.targets, []);
});

await test('PROACTIVE_DEFAULTS 与 config 默认值一致（两处不能漂移）', () => {
  assert.equal(PROACTIVE_DEFAULTS.enabled, DEFAULT_CONFIG.proactive.enabled);
  assert.equal(PROACTIVE_DEFAULTS.maxChars, DEFAULT_CONFIG.proactive.maxChars);
  assert.equal(PROACTIVE_DEFAULTS.friend.minMinutes, DEFAULT_CONFIG.proactive.friend.minMinutes);
  assert.equal(PROACTIVE_DEFAULTS.group.idleMinutes, DEFAULT_CONFIG.proactive.group.idleMinutes);
});

await test('归一化：白名单去重去空保序', () => {
  const cfg = normalizeConfig({ proactive: { friend: { targets: ['c2c:a', ' c2c:a ', '', 'c2c:b', null] } } });
  assert.deepEqual(cfg.proactive.friend.targets, ['c2c:a', 'c2c:b']);
});

await test('归一化：min > max 自动交换（否则随机区间退化）', () => {
  const cfg = normalizeConfig({ proactive: { friend: { minMinutes: 900, maxMinutes: 30 } } });
  assert.equal(cfg.proactive.friend.minMinutes, 30);
  assert.equal(cfg.proactive.friend.maxMinutes, 900);
});

await test('归一化：非法免打扰时段被清空', () => {
  for (const bad of ['abc', '5-5', '0-99', '1']) {
    assert.equal(normalizeConfig({ proactive: { friend: { quietHours: bad } } }).proactive.friend.quietHours, '');
  }
  assert.equal(normalizeConfig({ proactive: { friend: { quietHours: '23-6' } } }).proactive.friend.quietHours, '23-6');
  assert.equal(normalizeConfig({ proactive: { friend: { quietHours: '' } } }).proactive.friend.quietHours, '');
});

await test('归一化：数值钳制到合法范围', () => {
  const cfg = normalizeConfig({
    proactive: { tickSeconds: 1, maxChars: 99999, friend: { maxUnanswered: -5 }, group: { idleMinutes: 0 } },
  });
  assert.equal(cfg.proactive.tickSeconds, 5);
  assert.equal(cfg.proactive.maxChars, 2000);
  assert.equal(cfg.proactive.friend.maxUnanswered, 0);
  assert.equal(cfg.proactive.group.idleMinutes, 1);
});

await test('归一化：老配置没有 proactive 段也能补全', () => {
  const cfg = normalizeConfig({});
  assert.ok(cfg.proactive?.friend && cfg.proactive?.group);
  assert.equal(cfg.proactive.enabled, false);
});

// ══════════════════════════════════════════ 三、行为

await test('核心：首次 tick 不立即发言，只排间隔', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg() });
  await chat.tick();
  assert.equal(sent.length, 0, '不能一启动就冒一句');
  assert.equal(chat.sessions['c2c:u1'].nextAt - now.value, 30 * MIN);
});

await test('核心：到点后发言并递增未回复计数', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg() });
  await chat.tick();
  now.value += 30 * MIN + 1000;
  await chat.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].scope, sent[0].targetId], ['c2c', 'u1']);
  assert.equal(chat.sessions['c2c:u1'].unanswered, 1);
});

await test('核心：用户说话后计数归零并重排', async () => {
  const { chat, now } = makeChat({ cfg: baseCfg() });
  chat.sessions['c2c:u1'] = { unanswered: 3, lastUserAt: 0, lastBotAt: 0, nextAt: 0, sentCount: 2 };
  chat.noteUserMessage('c2c:u1');
  assert.equal(chat.sessions['c2c:u1'].unanswered, 0);
  assert.ok(chat.sessions['c2c:u1'].nextAt > now.value);
});

await test('未回复达上限后不再发言', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg({ friend: { maxUnanswered: 2 } }) });
  chat.sessions['c2c:u1'] = {
    unanswered: 2, lastUserAt: now.value, lastBotAt: 0, nextAt: now.value - 1, sentCount: 2,
  };
  await chat.tick();
  assert.equal(sent.length, 0);
});

await test('免打扰时段不发言', async () => {
  const { chat, sent } = makeChat({
    cfg: baseCfg({ friend: { quietHours: '1-7' } }),
    now: { value: new Date(2026, 4, 12, 3, 0, 0).getTime() },
  });
  const t = new Date(2026, 4, 12, 3, 0, 0).getTime();
  chat.sessions['c2c:u1'] = { unanswered: 0, lastUserAt: t, lastBotAt: 0, nextAt: t - 1, sentCount: 0 };
  await chat.tick();
  assert.equal(sent.length, 0, '凌晨 3 点属于 1-7 免打扰');
});

await test('手动触发可越过免打扰与上限', async () => {
  const t = new Date(2026, 4, 12, 3, 0, 0).getTime();
  const { chat, sent } = makeChat({ cfg: baseCfg({ friend: { quietHours: '1-7', maxUnanswered: 1 } }), now: { value: t } });
  chat.sessions['c2c:u1'] = { unanswered: 9, lastUserAt: t, lastBotAt: 0, nextAt: 0, sentCount: 9 };
  const res = await chat.runOnce('c2c:u1', 'manual', { force: true });
  assert.equal(res.ok, true);
  assert.equal(sent.length, 1);
});

await test('不在白名单的会话绝不发言（安全边界）', async () => {
  const { chat, sent } = makeChat({ cfg: baseCfg() });
  const res = await chat.runOnce('c2c:stranger', 'schedule');
  assert.equal(res.reason, 'not_targeted');
  assert.equal(sent.length, 0);
});

await test('核心：生成期间用户发来新消息 → 整轮丢弃（不说自说自话的话）', async () => {
  const { chat, sent, aiClient, now } = makeChat({ cfg: baseCfg() });
  const st = (chat.sessions['c2c:u1'] = {
    unanswered: 0, lastUserAt: now.value, lastBotAt: 0, nextAt: 0, sentCount: 0,
  });
  aiClient.chat = async () => {
    // 模拟：模型还在思考，用户已经回话了
    st.lastUserAt = now.value + 5000;
    return { content: '说点什么' };
  };
  const res = await chat.runOnce('c2c:u1', 'schedule');
  assert.equal(res.reason, 'new_message_during_generation');
  assert.equal(sent.length, 0);
});

await test('发送失败不计数、不存档，只重排', async () => {
  const { chat, now } = makeChat({ cfg: baseCfg() });
  chat.sessions['c2c:u1'] = { unanswered: 0, lastUserAt: now.value, lastBotAt: 0, nextAt: 0, sentCount: 0 };
  chat.botManager.sendMessage = async () => { throw new Error('平台拒绝了'); };
  const res = await chat.runOnce('c2c:u1', 'schedule');
  assert.equal(res.reason, 'send_failed');
  assert.equal(chat.sessions['c2c:u1'].unanswered, 0, '没发出去就不该算「骚扰过对方一次」');
  assert.ok(chat.sessions['c2c:u1'].nextAt > now.value, '但仍要排下一次');
});

await test('群聊靠沉默时长触发', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg() });
  chat.sessions['group:g1'] = {
    unanswered: 0, lastUserAt: now.value - 61 * MIN, lastBotAt: 0, nextAt: 0, sentCount: 0,
  };
  await chat.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].scope, 'group');
});

await test('群聊刚聊过不触发', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg() });
  chat.sessions['group:g1'] = {
    unanswered: 0, lastUserAt: now.value - 5 * MIN, lastBotAt: 0, nextAt: 0, sentCount: 0,
  };
  await chat.tick();
  assert.equal(sent.length, 0);
});

await test('AI 未配置时拒绝且不发送', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg() });
  chat.aiClient.configured = false;
  chat.sessions['c2c:u1'] = { unanswered: 0, lastUserAt: now.value, lastBotAt: 0, nextAt: 0, sentCount: 0 };
  const res = await chat.runOnce('c2c:u1', 'schedule');
  assert.equal(res.reason, 'ai_not_configured');
  assert.equal(sent.length, 0);
});

await test('空回复放弃本轮', async () => {
  const { chat, sent, now } = makeChat({ cfg: baseCfg(), aiReply: '   ' });
  chat.sessions['c2c:u1'] = { unanswered: 0, lastUserAt: now.value, lastBotAt: 0, nextAt: 0, sentCount: 0 };
  const res = await chat.runOnce('c2c:u1', 'schedule');
  assert.equal(res.reason, 'empty_response');
  assert.equal(sent.length, 0);
});

await test('提示词占位符被替换且注入 dynamic_context', async () => {
  const t = new Date(2026, 4, 12, 9, 53).getTime();
  const { chat, aiClient, now } = makeChat({
    cfg: baseCfg({ friend: { prompt: '时间={{current_time}} 第{{unanswered_count}}次' } }),
    now: { value: t },
  });
  chat.sessions['c2c:u1'] = { unanswered: 2, lastUserAt: now.value, lastBotAt: 0, nextAt: 0, sentCount: 2 };
  await chat.runOnce('c2c:u1', 'schedule');
  const last = aiClient.lastMessages.at(-1).content;
  assert.match(last, /2026年05月12日 周二 09:53/);
  assert.match(last, /第2次/);
  assert.match(last, /<dynamic_context>/);
});

await test('历史只带 user/assistant 且有内容的条目', async () => {
  const { chat, aiClient, now } = makeChat({
    cfg: baseCfg(),
    history: [
      { role: 'user', content: '今天好累' },
      { role: 'assistant', content: '那就早点休息' },
      { role: 'user', content: '' },
      { role: 'system', content: '不该出现' },
    ],
  });
  chat.sessions['c2c:u1'] = { unanswered: 0, lastUserAt: now.value, lastBotAt: 0, nextAt: 0, sentCount: 0 };
  await chat.runOnce('c2c:u1', 'schedule');
  const history = aiClient.lastMessages.slice(0, -1);
  assert.deepEqual(history.map((m) => [m.role, m.content]), [
    ['user', '今天好累'], ['assistant', '那就早点休息'],
  ]);
});

await test('总开关关闭时 tick 完全不动作', async () => {
  const cfg = normalizeConfig({ proactive: { enabled: false, friend: { enabled: true, targets: ['c2c:u1'] } } });
  const { chat, sent, now } = makeChat({ cfg });
  chat.sessions['c2c:u1'] = { unanswered: 0, lastUserAt: 0, lastBotAt: 0, nextAt: now.value - 1, sentCount: 0 };
  await chat.tick();
  assert.equal(sent.length, 0);
});

await test('状态持久化：重启后读回', async () => {
  const file = path.join(dataDir, 'persist.json');
  const cfg = baseCfg();
  const first = new ProactiveChat({
    store: { getConfig: () => cfg },
    botManager: { sendMessage: async () => ({ id: 'x' }) },
    aiClient: { configured: true, chat: async () => ({ content: 'x' }) },
    dataFile: file, now: () => BASE_TS, log: () => {},
  });
  first.sessions['c2c:keep'] = { unanswered: 7, lastUserAt: 123, lastBotAt: 456, nextAt: 789, sentCount: 3 };
  first.save();

  const again = new ProactiveChat({
    store: { getConfig: () => cfg },
    botManager: {}, aiClient: {}, dataFile: file, log: () => {},
  });
  assert.deepEqual(again.sessions['c2c:keep'], {
    unanswered: 7, lastUserAt: 123, lastBotAt: 456, nextAt: 789, sentCount: 3,
  });
});

await test('状态文件损坏时重置为空且不抛错', () => {
  const file = path.join(dataDir, 'broken.json');
  fs.writeFileSync(file, '{ 这不是合法 JSON', 'utf8');
  const chat = new ProactiveChat({
    store: { getConfig: () => baseCfg() },
    botManager: {}, aiClient: {}, dataFile: file, log: () => {},
  });
  assert.deepEqual(chat.sessions, {});
});

await test('listStatus 供控制台展示，含白名单与会话类型', () => {
  const { chat, now } = makeChat({ cfg: baseCfg() });
  chat.sessions['c2c:u1'] = { unanswered: 2, lastUserAt: now.value, lastBotAt: 0, nextAt: now.value + MIN, sentCount: 5 };
  const list = chat.listStatus();
  const row = list.find((s) => s.convId === 'c2c:u1');
  assert.ok(row);
  assert.equal(row.scope, 'c2c');
  assert.equal(row.targeted, true);
  assert.equal(row.unanswered, 2);
  assert.equal(row.sentCount, 5);
  assert.equal(row.enabled, true);
});

fs.rmSync(dataDir, { recursive: true, force: true });

console.log(results.join('\n'));
const passed = results.filter((r) => r.startsWith('  PASS')).length;
const failed = results.length - passed;
console.log(`\n主动消息：${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exitCode = 1;