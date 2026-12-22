// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 回复引擎「发图」整合自测：不连 QQ、不连 AI、不联网。
 * 重点验收：模型要求发图 → 搜图 → 发送；以及剥离幻觉标签（用户不会再看到 <get_message_images>）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-img-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const engineMod = await import(toUrl(P('src/reply-engine.mjs')).href);
const { ReplyEngine, stripFakeTags, extractImageRequests, keywordFromToolCall, isImageToolCall, splitText } = engineMod;
const { ImageError } = await import(toUrl(P('src/image.mjs')).href);

// ------------------------------------------------------------ mock

class MockBot extends EventEmitter {
  sent = [];
  images = [];
  streams = [];

  requireBot() { return this; }
  isRunning() { return true; }
  getStatus() {
    return { state: 'running', appId: '102000001', configured: true, lastError: null, bind: {} };
  }

  async sendReply(target, content) {
    const id = `msg-${this.sent.length + 1}`;
    this.sent.push({ target, content });
    return { id, timestamp: Date.now(), refIdx: '' };
  }

  async sendImageBuffer(target, buffer, opts = {}) {
    const id = `img-${this.images.length + 1}`;
    this.images.push({ target, buffer, content: opts.content ?? '' });
    return { id, timestamp: Date.now(), upload: { file_uuid: 'fu-1', ttl: 300 } };
  }

  openStream(target) {
    const session = {
      target,
      updates: [],
      completed: false,
      cancelled: false,
      async update(text) { session.updates.push(text); },
      async complete() { session.completed = true; return { id: 'stream-1', timestamp: Date.now() }; },
      cancel() { session.cancelled = true; },
    };
    this.streams.push(session);
    return session;
  }

  emitMessage(msg) { this.emit('message', msg); }
}

/** 可编排的 AI mock：按调用次序返回预设结果 */
class MockAi {
  constructor(script = []) {
    this.script = script.slice();
    this.calls = [];
    this.configured = true;
  }

  describeMissing() { return []; }

  async chat(params) {
    this.calls.push(params);
    const next = this.script.length > 0 ? this.script.shift() : { content: '（默认回复）', toolCalls: [] };
    if (next.throw) throw next.throw;
    // 模拟流式：把 content 逐字回调
    if (params.stream && params.onDelta && next.content) {
      for (const ch of next.content) params.onDelta(ch, next.content);
    }
    return { content: next.content ?? '', toolCalls: next.toolCalls ?? [] };
  }
}

/** 假的搜图 + 看图客户端：固定返回一小段 PNG 字节 */
function fakeImageClient({ fail = false, notFound = false, keywordSeen = [], visionSeen = [], visionFail = false, tag = '' } = {}) {
  return {
    async fetchMeme(keyword, opts) {
      keywordSeen.push(keyword);
      if (notFound) throw new ImageError('没找到', { kind: 'not-found' });
      if (fail) throw new ImageError('下载失败', { kind: 'unknown' });
      return {
        buffer: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 7)]),
        contentType: 'image/png',
        sourceUrl: 'https://example.com/meme.png',
        source: opts?.source ?? 'baidu',
        bytes: 608,
      };
    },
    async fetchImageAsDataUrl(url) {
      visionSeen.push(url);
      if (visionFail) throw new ImageError('读取失败', { kind: 'unknown' });
      return { dataUrl: `data:image/png;base64,AAAA${tag}`, contentType: 'image/png', bytes: 1234 };
    },
  };
}

const events = { messages: [], logs: [], convs: [] };
const sink = {
  message: (r) => events.messages.push(r),
  log: (l) => events.logs.push(l),
  conversation: (c) => events.convs.push(c),
};

function c2cMsg(over = {}) {
  return {
    rawEventType: 'C2C_MESSAGE_CREATE',
    kind: 'c2c',
    senderId: 'user-openid-1',
    senderName: '小明',
    content: '你好',
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    timestamp: new Date().toISOString(),
    replyTarget: { scope: 'c2c', targetId: 'user-openid-1', msgId: 'trigger-1' },
    ...over,
  };
}

function groupMsg(over = {}) {
  return {
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    kind: 'group',
    senderId: 'member-1',
    senderName: '小红',
    groupOpenid: 'group-1',
    content: '<@!1> 你好',
    messageId: `g-${Math.random().toString(36).slice(2)}`,
    timestamp: new Date().toISOString(),
    mentions: [{ is_you: true }],
    replyTarget: { scope: 'group', targetId: 'group-1', msgId: 'trigger-g1' },
    ...over,
  };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
  await new Promise((r) => setTimeout(r, 25));
}

async function setup({ ai, image, config = {}, emit = false }) {
  store.resetConfig({ ai: { enabled: true }, ...config });
  store.clearHistory();
  store.clearMessages();
  const bot = new MockBot();
  const aiClient = ai ?? new MockAi();
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient,
    imageClient: image ?? fakeImageClient(),
    events: sink,
  });
  bot.sent.length = 0;
  return { bot, engine, aiClient, emit };
}

/** 只替换看图能力、保留假搜图的注入器 */
function visionOnly(vision) {
  return { ...fakeImageClient(), ...vision };
}

const IMG_TC = (keyword, id = 'call_1') => ({
  id,
  type: 'function',
  name: 'send_image',
  arguments: JSON.stringify({ keyword }),
});

// ══════════════════════════════ 一、纯函数

await test('stripFakeTags 剥离成对/自闭合/别名工具标签与下划线占位符', () => {
  assert.equal(stripFakeTags('<get_message_images>哈哈哈</get_message_images>'), '哈哈哈');
  assert.equal(stripFakeTags('好的！<get_message_images/>完成'), '好的！完成');
  assert.equal(stripFakeTags('<image>猫</image>'), '猫');
  assert.equal(stripFakeTags('<img src="x" />看图'), '看图');
  assert.equal(stripFakeTags('____'), '');
  assert.equal(stripFakeTags('<picture:abc>'), '');
});

await test('stripFakeTags 不动正常文本（包括正常的 <@ 提及）', () => {
  assert.equal(stripFakeTags('这是一句正常的话'), '这是一句正常的话');
  assert.equal(stripFakeTags('<@!1001> 你好呀'), '<@!1001> 你好呀');
  assert.equal(stripFakeTags('带 <b>加粗</b> 的文本'), '带 <b>加粗</b> 的文本');
});

await test('stripFakeTags 清理剥离后产生的多余空行并 trim', () => {
  assert.equal(stripFakeTags('\n\n<get_message_images>x</get_message_images>\n\n好\n\n\n'), 'x\n\n好');
});

await test('extractImageRequests 识别中英文文本协议', () => {
  assert.deepEqual(extractImageRequests('好呀 [image:哈哈哈 表情包] 给你'), ['哈哈哈 表情包']);
  assert.deepEqual(extractImageRequests('来一张[图片：无语]'), ['无语']);
  assert.deepEqual(extractImageRequests('[img:猫]'), ['猫']);
  assert.deepEqual(extractImageRequests('多个 [image:a] [image:b]'), ['a', 'b']);
  assert.deepEqual(extractImageRequests('普通回复，无请求'), []);
});

await test('keywordFromToolCall 支持多种参数名，坏 JSON 时回退', () => {
  assert.equal(keywordFromToolCall({ name: 'send_image', arguments: '{"keyword":"猫猫疑惑"}' }), '猫猫疑惑');
  assert.equal(keywordFromToolCall({ name: 'send_image', arguments: '{"query":"开心"}' }), '开心');
  assert.equal(keywordFromToolCall({ name: 'send_image', arguments: '{"q":"无语"}' }), '无语');
  assert.equal(keywordFromToolCall({ name: 'send_image', arguments: '{bad' }, '用户说哈哈'), '用户说哈哈');
  assert.equal(keywordFromToolCall({ name: 'send_image', arguments: '{}' }, '  '), '');
});

await test('isImageToolCall 识别常见命名', () => {
  for (const n of ['send_image', 'sendImage', 'send_meme', 'send_sticker', 'send_emoji', 'send-picture']) {
    assert.ok(isImageToolCall({ name: n }), `${n} 应识别为发图`);
  }
  assert.ok(!isImageToolCall({ name: 'get_weather' }));
  assert.ok(!isImageToolCall({ name: '' }));
});

await test('isImageToolCall 不把「获取图片」类工具误判成发图（关键）', () => {
  // 这些是「看图 / 列表情」的工具，含 image 但语义是获取，不是发送
  for (const n of ['get_message_images', 'get_sticker_image', 'list_stickers', 'fetch_image', 'query_image', 'search_stickers']) {
    assert.ok(!isImageToolCall({ name: n }), `${n} 是获取类工具，不应被当成发图`);
  }
  // 同时具备发送与图片语义才算：get_xxx 即使含 image 也不算
  assert.ok(isImageToolCall({ name: 'send_sticker' }));
  assert.ok(isImageToolCall({ name: 'reply_with_picture' }));
});

await test('模型调用未实现的工具（如 get_message_images）时：不发图，也不外泄标签', async () => {
  const seen = [];
  const ai = new MockAi([
    { content: '让我看看这张图', toolCalls: [{ id: 'c1', type: 'function', name: 'get_message_images', arguments: '{}' }] },
  ]);
  const { bot } = await setup({ ai, image: fakeImageClient({ keywordSeen: seen }) });

  await bot.emitMessage(c2cMsg({ messageId: 'unimplemented-1', content: '看看这张图' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(seen.length, 0, '不应因为它含 image 就去搜图');
  assert.equal(bot.images.length, 0, '不应发图');
  const delivered = [
    ...bot.sent.map((s) => s.content),
    ...bot.streams.flatMap((s) => s.updates),
  ].join('|');
  assert.ok(delivered.includes('让我看看这张图'), `正常文本应保留，实际：${delivered}`);
  assert.ok(events.logs.some((l) => /未实现/.test(l.text ?? '')), '应当记录「调用未实现工具」');
});

await test('混合工具调用：只对发图工具动手，忽略未实现的那些', async () => {
  const seen = [];
  const ai = new MockAi([
    {
      content: '',
      toolCalls: [
        { id: 'c1', type: 'function', name: 'get_message_images', arguments: '{}' },
        { id: 'c2', type: 'function', name: 'send_image', arguments: JSON.stringify({ keyword: '哈哈哈' }) },
      ],
    },
    { content: '行', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai, image: fakeImageClient({ keywordSeen: seen }) });

  await bot.emitMessage(c2cMsg({ messageId: 'mixed-1' }));
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(seen, ['哈哈哈'], '只应处理真正发图的工具');
  assert.equal(bot.images.length, 1);
});

// ══════════════════════════════ 二、工具调用 → 发图

await test('核心：模型走工具调用时，会真正搜图并发送图片', async () => {
  const seen = [];
  const ai = new MockAi([
    { content: '好嘞，给你来一张', toolCalls: [IMG_TC('哈哈哈 表情包')] },   // 第一轮：要求发图
    { content: '希望你喜欢～', toolCalls: [] },                              // 第二轮：收尾
  ]);
  const { bot } = await setup({ ai, image: fakeImageClient({ keywordSeen: seen }) });

  await bot.emitMessage(c2cMsg({ messageId: 'tc-1', content: '讲个笑话' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(seen, ['哈哈哈 表情包'], '应当用模型给的关键词去搜图');
  assert.equal(bot.images.length, 1, '应当发出 1 张图片');
  assert.ok(bot.images[0].buffer.length > 0, '图片应当有内容');

  // 图片在日志里可区分（mode=image）
  const logged = store.listMessages({ limit: 50 });
  const imageLog = logged.find((m) => m.mode === 'image');
  assert.ok(imageLog, '日志里应当有 mode=image 的记录');
  assert.ok(['auto', 'baidu', 'bing'].includes(imageLog.imageSource), `imageSource 应为有效来源，实际：${imageLog.imageSource}`);
  assert.ok(imageLog.content.includes('哈哈哈'));

  // SSE 也推了图片记录
  assert.ok(events.messages.some((m) => m.mode === 'image'));
});

await test('图片后带 tool 结果请求收尾：模型的补充文本会发出，且请求体含 tool_calls/tool 消息', async () => {
  const ai = new MockAi([
    { content: '来一张', toolCalls: [IMG_TC('开心')] },
    { content: '开心一点！', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({ messageId: 'follow-1' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(ai.calls.length, 2, '应当发生两轮 AI 调用');
  const follow = ai.calls[1];
  assert.equal(follow.stream, false, '收尾轮不需要流式');
  assert.ok(!('tools' in follow) || !follow.tools, '收尾轮不应再带 tools，避免它又要图');

  const toolMsg = follow.messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, '应当带上 tool 结果消息');
  assert.match(toolMsg.content, /已成功发送/);
  const assistantMsg = follow.messages.find((m) => m.role === 'assistant');
  assert.ok(Array.isArray(assistantMsg?.tool_calls), '应当回填 assistant 的 tool_calls');

  // 收尾文本已发出（私聊走流式，看 stream updates 或 sent）
  const outTexts = [
    ...bot.sent.map((s) => s.content),
    ...bot.streams.flatMap((s) => s.updates),
  ].join('|');
  assert.ok(outTexts.includes('开心一点！'), `收尾文本应当发出，实际：${outTexts}`);
});

await test('发图失败（搜不到）→ 给出友好提示，且不影响流程', async () => {
  const ai = new MockAi([{ content: '', toolCalls: [IMG_TC('不存在的东西')] }, { content: '', toolCalls: [] }]);
  const { bot } = await setup({ ai, image: fakeImageClient({ notFound: true }) });

  await bot.emitMessage(c2cMsg({ messageId: 'notfound-1' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(bot.images.length, 0, '不应发出图片');
  const allText = bot.sent.map((s) => s.content).join('|') + '|' + bot.streams.flatMap((s) => s.updates).join('|');
  assert.ok(/没找到/.test(allText), `应当给出没找到的提示，实际：${allText}`);
  assert.ok(events.logs.some((l) => l.level === 'warn'), '应当有 warn 级日志');
});

await test('发图失败（下载异常）→ 给出失败提示', async () => {
  const ai = new MockAi([{ content: '', toolCalls: [IMG_TC('x')] }, { content: '', toolCalls: [] }]);
  const { bot } = await setup({ ai, image: fakeImageClient({ fail: true }) });

  await bot.emitMessage(c2cMsg({ messageId: 'fail-1' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(bot.images.length, 0);
  const allText = bot.sent.map((s) => s.content).join('|') + '|' + bot.streams.flatMap((s) => s.updates).join('|');
  assert.ok(/没发出去|失败/.test(allText), `应当给出失败提示，实际：${allText}`);
});

// ══════════════════════════════ 三、文本协议回退

await test('文本协议：模型输出 [image:关键词] 时也能发图', async () => {
  const seen = [];
  const ai = new MockAi([
    { content: '这个给你 [image:猫猫疑惑]', toolCalls: [] },
    { content: '', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai, image: fakeImageClient({ keywordSeen: seen }) });

  await bot.emitMessage(c2cMsg({ messageId: 'proto-1' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(seen, ['猫猫疑惑'], '应当按协议里的关键词搜图');
  assert.equal(bot.images.length, 1, '应当发出图片');
});

await test('文本协议可关闭：关闭后 [image:x] 不触发发图', async () => {
  const seen = [];
  const ai = new MockAi([{ content: '这个给你 [image:猫]', toolCalls: [] }]);
  const { bot } = await setup({
    ai,
    image: fakeImageClient({ keywordSeen: seen }),
    config: { images: { protocolFallback: false } },
  });

  await bot.emitMessage(c2cMsg({ messageId: 'proto-off' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(seen.length, 0, '关闭后不应搜图');
  assert.equal(bot.images.length, 0);
});

// ══════════════════════════════ 四、幻觉标签剥离（本任务核心验收）

await test('核心验收：模型当作文本输出的 <get_message_images> 不会发给用户', async () => {
  const ai = new MockAi([
    { content: '<get_message_images>哈哈哈哈</get_message_images>', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({ messageId: 'fake-1' }));
  await new Promise((r) => setTimeout(r, 60));

  const delivered = [
    ...bot.sent.map((s) => s.content),
    ...bot.streams.flatMap((s) => s.updates),
  ].join('|');

  assert.ok(!delivered.includes('get_message_images'), `用户不应看到该标签，实际：${delivered}`);
  assert.ok(!delivered.includes('<'), `不应残留尖括号标签，实际：${delivered}`);
  assert.ok(delivered.includes('哈哈哈哈'), '标签里的正文应当保留');

  // 剥离行为要留痕，便于排查
  assert.ok(events.logs.some((l) => /工具标签/.test(l.text ?? '')), '应当记录已剥离标签');
});

await test('模型只输出标签、没有正文时，不发送空消息', async () => {
  const ai = new MockAi([{ content: '<get_message_images></get_message_images>', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({ messageId: 'fake-empty' }));
  await new Promise((r) => setTimeout(r, 60));

  const deliveredCount = bot.sent.length + bot.streams.filter((s) => s.updates.length > 0).length;
  assert.equal(deliveredCount, 0, '不应发出空消息');
  assert.ok(events.logs.some((l) => /无法识别的工具标签/.test(l.text ?? '')));
});

// ══════════════════════════════ 五、开关与回归

await test('图片关闭时：不下发 send_image', async () => {
  const ai = new MockAi([{ content: '好的 [image:猫]', toolCalls: [] }]);
  const { bot } = await setup({
    ai,
    config: { images: { enabled: false }, behavior: { multiMessage: false }, tts: { enabled: false } },
  });

  await bot.emitMessage(c2cMsg({ messageId: 'off-1' }));
  await new Promise((r) => setTimeout(r, 60));

  // 三个能力全关时应不下发任何工具
  const tools = ai.calls[0].tools;
  assert.ok(!tools || tools.length === 0, `全部关闭时不应下发任何工具，实际：${JSON.stringify(tools)}`);
  assert.equal(bot.images.length, 0);
});

await test('只关图片时：不下发 send_image，但其它工具不受影响', async () => {
  const ai = new MockAi([{ content: '普通回复', toolCalls: [] }]);
  const { bot } = await setup({
    ai,
    config: { images: { enabled: false }, behavior: { multiMessage: true }, tts: { enabled: true } },
  });

  await bot.emitMessage(c2cMsg({ messageId: 'off-img-only' }));
  await new Promise((r) => setTimeout(r, 80));

  const names = (ai.calls[0].tools ?? []).map((t) => t.function.name);
  assert.ok(!names.includes('send_image'), `关图片后不应有 send_image，实际：${names}`);
  assert.ok(names.includes('send_voice'), '语音仍应可用');
  assert.equal(bot.images.length, 0);
});

await test('图片开启时：请求确实带上 send_image 工具定义', async () => {
  const ai = new MockAi([{ content: '普通回复', toolCalls: [] }]);
  const { bot } = await setup({ ai, config: { behavior: { multiMessage: false } } });

  await bot.emitMessage(c2cMsg({ messageId: 'on-1' }));
  await new Promise((r) => setTimeout(r, 60));

  const tools = ai.calls[0].tools;
  assert.ok(Array.isArray(tools), '应当传入 tools');
  const names = tools.map((t) => t.function.name);
  assert.ok(names.includes('send_image'), `应包含 send_image，实际：${names}`);
  const imageTool = tools.find((t) => t.function.name === 'send_image');
  assert.ok(imageTool.function.parameters.properties.keyword, '工具应要求 keyword 参数');
});

// ══════════════════════════════ 六、分条发消息（send_message）

await test('send_message 工具按配置下发：multiMessage 关闭时不下发', async () => {
  const ai = new MockAi([{ content: '嗯', toolCalls: [] }]);
  const { bot } = await setup({ ai, config: { behavior: { multiMessage: false, replyInC2C: true } } });
  await bot.emitMessage(c2cMsg({ messageId: 'mm-off' }));
  await new Promise((r) => setTimeout(r, 60));

  const names = (ai.calls[0].tools ?? []).map((t) => t.function.name);
  assert.ok(!names.includes('send_message'), `关闭时不应下发，实际：${names}`);
});

await test('核心：模型调 send_message 时按数组顺序分条发出', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [{ id: 'm1', type: 'function', name: 'send_message', arguments: JSON.stringify({ messages: ['？', '你再说一遍试试'] }) }] },
    { content: '', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({ messageId: 'mm-1' }));
  await new Promise((r) => setTimeout(r, 80));

  const texts = bot.sent.map((s) => s.content);
  assert.deepEqual(texts, ['？', '你再说一遍试试'], `应当按顺序分两条发，实际：${JSON.stringify(texts)}`);

  const logged = store.listMessages({ limit: 30 }).filter((m) => m.mode === 'multi');
  assert.equal(logged.length, 2, '日志应记录两条 multi');
});

await test('send_message 前模型先说了话：前缀也会发出，不丢内容', async () => {
  const ai = new MockAi([
    { content: '好嘞', toolCalls: [{ id: 'm0', type: 'function', name: 'send_message', arguments: JSON.stringify({ messages: ['？', '你再说一遍试试'] }) }] },
    { content: '', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({ messageId: 'mm-prefix' }));
  await new Promise((r) => setTimeout(r, 80));

  const delivered = [
    ...bot.sent.map((s) => s.content),
    ...bot.streams.flatMap((s) => s.updates),
  ];
  assert.ok(delivered.includes('好嘞'), `前缀不能丢，实际：${JSON.stringify(delivered)}`);
  assert.ok(delivered.includes('？') && delivered.includes('你再说一遍试试'), '分条内容都要发出');
});

await test('send_message 参数回退：给单个字符串时也能发', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [{ id: 'm2', type: 'function', name: 'send_message', arguments: JSON.stringify({ messages: '就一句' }) }] },
    { content: '', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });
  await bot.emitMessage(c2cMsg({ messageId: 'mm-2' }));
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(bot.sent.map((s) => s.content), ['就一句']);
});

await test('send_message 参数坏 JSON → 不发空消息', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [{ id: 'm3', type: 'function', name: 'send_message', arguments: '{bad json' }] },
    { content: '', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });
  await bot.emitMessage(c2cMsg({ messageId: 'mm-3' }));
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(bot.sent.length, 0, '不该发出空消息');
});

// ══════════════════════════════ 七、看图（用户发图 → 多模态）

await test('用户发图片时：以多模态 content 数组交给模型，图片转成 data URL', async () => {
  const visionSeen = [];
  const ai = new MockAi([{ content: '这猫真丑', toolCalls: [] }]);
  const { bot } = await setup({ ai, image: fakeImageClient({ visionSeen, tag: 'ZZZ' }) });

  await bot.emitMessage(c2cMsg({
    messageId: 'vis-1',
    content: '看看这只猫',
    attachments: [{ content_type: 'image/png', url: 'https://example.com/cat.png' }],
  }));
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(visionSeen, ['https://example.com/cat.png'], '应当去读取用户发的图');
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content), 'user content 应当是数组（多模态）');
  const parts = userMsg.content;
  assert.ok(parts.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')), '应含 image_url 部分');
  assert.ok(parts.some((p) => p.type === 'text' && p.text.includes('看看这只猫')), '应保留用户文字');
});

await test('用户只发图不发文：仍构造出可用的多模态内容（不空）', async () => {
  const ai = new MockAi([{ content: '哦', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({
    messageId: 'vis-2',
    content: '',
    attachments: [{ content_type: 'image/jpeg', url: 'https://example.com/a.jpg' }],
  }));
  await new Promise((r) => setTimeout(r, 80));

  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content));
  assert.ok(userMsg.content.some((p) => p.type === 'text' && p.text.length > 0), '应有文本占位');
  assert.ok(userMsg.content.some((p) => p.type === 'image_url'));
});

await test('读图失败时不假装看到，改为明确告知模型「看不到」', async () => {
  const ai = new MockAi([{ content: '没看到图', toolCalls: [] }]);
  const { bot } = await setup({ ai, image: fakeImageClient({ visionFail: true }) });

  await bot.emitMessage(c2cMsg({
    messageId: 'vis-3',
    content: '这啥',
    attachments: [{ content_type: 'image/png', url: 'https://example.com/broken.png' }],
  }));
  await new Promise((r) => setTimeout(r, 80));

  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.equal(typeof userMsg.content, 'string', '读图失败应退回纯文本');
  assert.ok(/读取失败|看不到/.test(userMsg.content), `应说明看不到，实际：${userMsg.content}`);
  assert.ok(events.logs.some((l) => l.level === 'warn'), '应有 warn 日志');
});

await test('vision 关闭时不读图，按纯文本处理', async () => {
  const visionSeen = [];
  const ai = new MockAi([{ content: 'ok', toolCalls: [] }]);
  const { bot } = await setup({ ai, image: fakeImageClient({ visionSeen }), config: { vision: { enabled: false } } });

  await bot.emitMessage(c2cMsg({
    messageId: 'vis-off',
    content: '看图',
    attachments: [{ content_type: 'image/png', url: 'https://example.com/c.png' }],
  }));
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(visionSeen.length, 0, '关闭后不应读图');
  const userMsg = ai.calls[0].messages.find((m) => m.role === 'user');
  assert.equal(userMsg.content, '看图');
});

await test('非图片附件（如语音/文件）不当作图片处理', async () => {
  const visionSeen = [];
  const ai = new MockAi([{ content: 'ok', toolCalls: [] }]);
  const { bot } = await setup({ ai, image: fakeImageClient({ visionSeen }) });

  await bot.emitMessage(c2cMsg({
    messageId: 'vis-nonimg',
    content: '这段语音',
    attachments: [{ content_type: 'voice/silk', url: 'https://example.com/v.silk' }],
  }));
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(visionSeen.length, 0, '非图片不应触发读图');
  assert.equal(ai.calls[0].messages.find((m) => m.role === 'user').content, '这段语音');
});

await test('回归：普通文本回复仍走私聊流式，且历史正确写入', async () => {
  const ai = new MockAi([{ content: '这是一段普通回复', toolCalls: [] }]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(c2cMsg({ messageId: 'plain-1', content: '你好' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(bot.images.length, 0);
  assert.equal(bot.streams.length, 1, '私聊应走流式');
  assert.ok(bot.streams[0].completed, '流式应正常 complete');
  const history = store.getHistory('c2c:user-openid-1');
  assert.equal(history.length, 2);
  assert.equal(history[1].content, '这是一段普通回复');
});

await test('回归：群聊不启用流式，图片也能发（工具调用）', async () => {
  const ai = new MockAi([
    { content: '', toolCalls: [IMG_TC('哈哈')] },
    { content: '送你一张', toolCalls: [] },
  ]);
  const { bot } = await setup({ ai });

  await bot.emitMessage(groupMsg({ messageId: 'grp-img-1' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(bot.streams.length, 0, '群聊不支持流式');
  assert.equal(bot.images.length, 1, '群聊也应能发图');
  const texts = bot.sent.map((s) => s.content).join('|');
  assert.ok(/送你一张/.test(texts), `收尾文本应发出，实际：${texts}`);
});

await test('/help 中提到 /image 指令', async () => {
  const { bot } = await setup({});
  // 直接走 handle
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient: new MockAi(),
    imageClient: fakeImageClient(),
    events: sink,
  });
  await engine.handle(c2cMsg({ messageId: 'help-1', content: '/help' }));
  const help = bot.sent.map((s) => s.content).join('\n');
  assert.ok(help.includes('/image'), `帮助里应列出 /image，实际：${help}`);
});

await test('/image 关键词 指令可直接发图', async () => {
  const seen = [];
  const { bot } = await setup({ image: fakeImageClient({ keywordSeen: seen }) });
  const engine = new ReplyEngine({
    botManager: bot,
    aiClient: new MockAi(),
    imageClient: fakeImageClient({ keywordSeen: seen }),
    events: sink,
  });

  await engine.handle(c2cMsg({ messageId: 'cmd-img-1', content: '/image 哈哈哈' }));
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(seen, ['哈哈哈']);
  assert.equal(bot.images.length, 1);
  assert.ok(store.listMessages({ limit: 20 }).some((m) => m.mode === 'image'));
});

await test('splitText 回归：长文本仍按上限切分', () => {
  const long = '这是一句测试文本。'.repeat(60);
  const chunks = splitText(long, 100);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 100));
  assert.equal(chunks.join(''), long);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\n发图整合自测失败' : '\n发图整合自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();