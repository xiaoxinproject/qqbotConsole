// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 表情包自测（移植自 anka-afk/astrbot_plugin_meme_manager 的核心机制）。
 *
 * 覆盖重点：
 *  - 标记协议：&&分类&& 的剥离与选中，无效分类的清理
 *  - 代码块保护：围栏块、行内代码、缩进代码、Markdown 链接、反斜杠转义
 *  - 流式安全：半个标记（&&开）不会被推给用户
 *  - 路径安全：分类名与包 ID 的穿越防护
 *  - 包管理：列举、分类扫描、随机取图（避免连续重复）、跨包回落、增删
 *  - 接线：完整回复链路上文字与图片都能正确发出
 *
 * 全部用临时目录与 mock，不联网、不发真实消息。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-meme-'));
process.env.QQBOT_DATA_DIR = dataDir;

const {
  stripMemeMarkers, stripMemeStreaming, MemeStreamFilter, buildMemePrompt,
  isSafeCategoryName, isSafePackId, MemeLibrary,
} = await import(toUrl(P('src/meme.mjs')).href);
const { ReplyEngine } = await import(toUrl(P('src/reply-engine.mjs')).href);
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

const CATS = ['开心', '无语', '生气'];
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

/** 在数据目录里造一个资源包 */
function seedPack(packId, layout, manifest) {
  for (const [category, files] of Object.entries(layout)) {
    const dir = path.join(dataDir, 'memes', packId, 'memes', category);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f), PNG);
  }
  if (manifest) {
    fs.mkdirSync(path.join(dataDir, 'memes', packId), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'memes', packId, 'manifest.json'),
      JSON.stringify(manifest),
      'utf8',
    );
  }
}

// ══════════════════════════════════════════ 一、标记解析

await test('&&分类&&：剥离标记并选中分类', () => {
  assert.deepEqual(stripMemeMarkers('今天真好啊&&开心&&', CATS), { text: '今天真好啊', selections: ['开心'] });
  assert.deepEqual(stripMemeMarkers('&&无语&&这也行', CATS), { text: '这也行', selections: ['无语'] });
});

await test('多个标记去重保序', () => {
  const out = stripMemeMarkers('&&无语&&&&开心&&&&无语&&', CATS);
  assert.deepEqual(out.selections, ['无语', '开心']);
  assert.equal(out.text, '');
});

await test('不存在的分类：标记被清掉且不入选', () => {
  assert.deepEqual(stripMemeMarkers('&&萨达&&嘿', CATS), { text: '嘿', selections: [] });
});

await test('标记独占一行时不留下空行', () => {
  // 模型常把标记单独写一行；剥离后不该多出一个空行
  assert.equal(stripMemeMarkers('说到这个\n&&赞&&\n确实', [...CATS, '赞']).text, '说到这个\n确实');
});

await test('纯文本完全不动', () => {
  assert.deepEqual(stripMemeMarkers('普通一句话', CATS), { text: '普通一句话', selections: [] });
});

await test('方括号模式默认关闭，开启后才认', () => {
  assert.equal(stripMemeMarkers('[开心]嗨', CATS).text, '[开心]嗨');
  assert.deepEqual(
    stripMemeMarkers('[开心]嗨', CATS, { alternative: true }),
    { text: '嗨', selections: ['开心'] },
  );
});

await test('maxSelections 限制入选个数', () => {
  const out = stripMemeMarkers('&&开心&&&&无语&&', CATS, { maxSelections: 1 });
  assert.deepEqual(out.selections, ['开心']);
  // 两个标记都应被剥掉，只是只发第一张图
  assert.equal(out.text, '');
});

// ══════════════════════════════════════════ 二、代码块保护（关键）

await test('围栏代码块里的标记不被误认', () => {
  assert.deepEqual(
    stripMemeMarkers('看代码：\n```\n&&开心&&\n```\n懂了吗', CATS),
    { text: '看代码：\n```\n&&开心&&\n```\n懂了吗', selections: [] },
  );
});

await test('代码块外的标记照常处理', () => {
  const out = stripMemeMarkers('```\n&&开心&&\n```\n好&&无语&&', CATS);
  assert.deepEqual(out.selections, ['无语']);
  assert.match(out.text, /&&开心&&/, '代码块里的应原样保留');
});

await test('波浪号围栏同样保护', () => {
  assert.equal(stripMemeMarkers('~~~\n&&开心&&\n~~~', CATS).selections.length, 0);
});

await test('行内代码里的标记不动', () => {
  assert.deepEqual(
    stripMemeMarkers('写 `&&开心&&` 这样', CATS),
    { text: '写 `&&开心&&` 这样', selections: [] },
  );
});

await test('缩进代码（4 空格或 Tab）里的不动', () => {
  assert.equal(stripMemeMarkers('例：\n    &&开心&&\n完', CATS).selections.length, 0);
  assert.equal(stripMemeMarkers('例：\n\t&&开心&&\n完', CATS).selections.length, 0);
});

await test('Markdown 链接里的不动', () => {
  assert.equal(stripMemeMarkers('见 [&&开心&&](http://x)', CATS).selections.length, 0);
});

await test('反斜杠转义的不动', () => {
  assert.deepEqual(stripMemeMarkers('\\&&开心&&', CATS), { text: '\\&&开心&&', selections: [] });
});

// ══════════════════════════════════════════ 三、流式安全

await test('流式：半个标记不会外泄给用户', () => {
  // 这是最关键的一条：模型边吐字，用户会实时看到
  assert.equal(stripMemeStreaming('好&&开', CATS), '好', '半个标记应先扣住');
  assert.equal(stripMemeStreaming('好&&开心&&', CATS), '好', '闭合后正常剥离');
  assert.equal(stripMemeStreaming('普通文字', CATS), '普通文字');
});

await test('MemeStreamFilter：完整行才输出，半截扣住', () => {
  const f = new MemeStreamFilter(CATS);
  assert.equal(f.feed('今天真好'), '', '还没换行，全部扣住');
  assert.equal(f.feed('啊&&开心&&\n'), '今天真好啊', '完整行才吐');
  assert.equal(f.finish(), '', '没有残留');
  assert.deepEqual(f.selections, ['开心']);
});

// ══════════════════════════════════════════ 四、提示词

await test('分类说明包含名称、描述与用法', () => {
  const p = buildMemePrompt([{ name: '开心', description: '高兴时用' }], { packName: '测试包' });
  assert.match(p, /开心/);
  assert.match(p, /高兴时用/);
  assert.match(p, /&&分类名&&/);
  assert.match(p, /测试包/);
});

await test('没有分类时不生成提示词（避免塞空话）', () => {
  assert.equal(buildMemePrompt([]), '');
});

// ══════════════════════════════════════════ 五、安全校验

await test('非法分类名被拒绝', () => {
  for (const bad of ['', ' ', '../etc', 'a/b', 'a\\b', '.', '..', 'x\u0000y', 'a:b', 'trailing.', ' leading']) {
    assert.equal(isSafeCategoryName(bad), false, `${JSON.stringify(bad)} 不应通过`);
  }
  for (const good of ['开心', 'happy', '悲伤 表情', 'a-1_b.c']) {
    assert.equal(isSafeCategoryName(good), true, `${JSON.stringify(good)} 应通过`);
  }
});

await test('非法包 ID 被拒绝', () => {
  for (const bad of ['', '../x', 'a/b', '.hidden', 'a\u0000', 'a b']) {
    assert.equal(isSafePackId(bad), false, `${JSON.stringify(bad)} 不应通过`);
  }
  assert.equal(isSafePackId('my-pack_1.0'), true);
});

// ══════════════════════════════════════════ 六、包管理

seedPack('pack-a', { 开心: ['1.png', '2.png', '3.png'], 无语: ['1.png', '2.png'], 空目录: [] }, {
  name: '测试包A',
  version: '1.0',
  categories: { 开心: { description: '高兴' } },
});
seedPack('pack-b', { 开心: ['x.png'] });

const lib = new MemeLibrary(path.join(dataDir, 'memes'), { log: () => {} });

await test('列举资源包', () => {
  assert.deepEqual(lib.listPacks().map((p) => p.id), ['pack-a', 'pack-b']);
});

await test('分类扫描：空目录不算分类，描述来自 manifest', () => {
  const cats = lib.listCategories('pack-a');
  assert.deepEqual(cats.map((c) => c.name), ['开心', '无语']);
  assert.equal(cats.find((c) => c.name === '开心').count, 3);
  assert.equal(cats.find((c) => c.name === '开心').description, '高兴');
});

await test('跨包分类去重且图片数累加', () => {
  const cats = lib.availableCategories();
  const happy = cats.find((c) => c.name === '开心');
  assert.ok(happy, '应有「开心」分类');
  assert.equal(happy.count, 4, 'pack-a 的 3 张 + pack-b 的 1 张');
});

await test('随机取图：覆盖多张且都是该分类的', () => {
  const picks = new Set();
  for (let i = 0; i < 60; i += 1) picks.add(lib.pickImage('pack-a', '开心').fileName);
  assert.ok(picks.size > 1, `应该随机到多张，实际 ${picks.size} 张`);
  for (const name of picks) assert.ok(['1.png', '2.png', '3.png'].includes(name));
});

await test('连续两次不会取到同一张（有备选时）', () => {
  const a = lib.pickImage('pack-a', '开心').fileName;
  const b = lib.pickImage('pack-a', '开心').fileName;
  assert.notEqual(a, b);
});

await test('空分类或不存在的分类返回 null', () => {
  assert.equal(lib.pickImage('pack-a', '空目录'), null);
  assert.equal(lib.pickImage('pack-a', '没有这个'), null);
});

await test('跨包取图：按优先顺序，缺失则回落', () => {
  assert.equal(lib.pickByCategory('开心', { packs: ['pack-b', 'pack-a'] }).packId, 'pack-b');
  assert.equal(lib.pickByCategory('无语', { packs: ['pack-b', 'pack-a'] }).packId, 'pack-a');
});

await test('排除分类后取不到', () => {
  assert.equal(lib.pickByCategory('开心', { excludeCategories: ['开心'] }), null);
});

await test('上传：同名自动加序号', () => {
  const first = lib.addImage('pack-a', '开心', '新图.png', PNG);
  const second = lib.addImage('pack-a', '开心', '新图.png', PNG);
  assert.notEqual(first, second, '同名文件不能覆盖');
  assert.ok(fs.existsSync(path.join(dataDir, 'memes', 'pack-a', 'memes', '开心', second)));
});

await test('删除图片与删除包', () => {
  const name = lib.addImage('pack-a', '无语', 'del.png', PNG);
  assert.equal(lib.removeImage('pack-a', '无语', name), true);
  assert.equal(lib.removeImage('pack-a', '无语', name), false, '重复删除返回 false');
  assert.equal(lib.removePack('pack-b'), true);
  assert.deepEqual(lib.listPacks().map((p) => p.id), ['pack-a']);
});

await test('路径穿越被拒绝', () => {
  assert.throws(() => lib.categoryDir('pack-a', '../etc'), /非法|越界/);
  assert.throws(() => lib.packDir('../outside'), /非法|越界/);
  // readImage 会先按扩展名挡掉非图片，再按路径校验；两种拒绝都算安全
  assert.throws(() => lib.readImage('pack-a', '开心', '../secret.txt'), /不是支持|非法|越界/);
  assert.throws(() => lib.readImage('pack-a', '开心', '../secret.png'), /非法|越界/);
});

await test('manifest 损坏时不影响其它包（不抛错）', () => {
  const badPack = path.join(dataDir, 'memes', 'broken-pack');
  fs.mkdirSync(badPack, { recursive: true });
  fs.writeFileSync(path.join(badPack, 'manifest.json'), '{ 不是合法 JSON', 'utf8');
  assert.equal(lib.readManifest('broken-pack'), null);
  assert.ok(lib.listPacks().some((p) => p.id === 'pack-a'), '好包不受影响');
});

// ══════════════════════════════════════════ 七、配置归一化

await test('默认配置：表情包功能关闭', () => {
  assert.equal(DEFAULT_CONFIG.meme.enabled, false);
  assert.equal(DEFAULT_CONFIG.meme.maxPerReply, 1);
  assert.equal(DEFAULT_CONFIG.meme.alternative, false);
  assert.deepEqual(DEFAULT_CONFIG.meme.packs, []);
});

await test('归一化：数值钳制与非法包 ID 过滤', () => {
  const cfg = normalizeConfig({
    meme: { maxPerReply: 99, packs: ['good-pack', '../bad', '.hidden', 'a/b', 'good-pack'] },
  });
  assert.equal(cfg.meme.maxPerReply, 5);
  assert.deepEqual(cfg.meme.packs, ['good-pack'], '非法包 ID 被过滤且去重');
});

await test('归一化：老配置没有 meme 段也能补全', () => {
  const cfg = normalizeConfig({});
  assert.ok(cfg.meme);
  assert.equal(cfg.meme.enabled, false);
});

// ══════════════════════════════════════════ 八、接线（端到端）

/** 造一个能捕获发送内容的引擎 */
function makeEngine({ aiReply, memeCfg = {} }) {
  const sent = [];
  const images = [];
  const streams = [];

  class MockBot extends EventEmitter {
    requireBot() { return this; }
    isRunning() { return true; }
    getStatus() { return { state: 'running', appId: '1', configured: true, lastError: null, bind: {} }; }
    async sendReply(_target, content) {
      sent.push(content);
      return { id: `t${sent.length}`, timestamp: Date.now(), refIdx: '' };
    }
    async sendImageBuffer(_target, buffer) {
      images.push({ bytes: buffer.length });
      return { id: `i${images.length}`, timestamp: Date.now(), refIdx: '' };
    }
    openStream() {
      const s = {
        updates: [], completed: false,
        async update(t) { s.updates.push(t); },
        async complete() { s.completed = true; return { id: 'stream-1', timestamp: Date.now() }; },
        cancel() {},
      };
      streams.push(s);
      return s;
    }
  }

  const bot = new MockBot();
  const config = normalizeConfig({
    ai: { enabled: true, apiKey: 'k', baseUrl: 'http://x', model: 'm' },
    behavior: { historyTurns: 5, maxReplyChars: 500 },
    meme: { enabled: true, ...memeCfg },
  });

  const aiClient = {
    configured: true,
    chat: async ({ stream, onDelta } = {}) => {
      // 模拟真实流式：按块回调 onDelta(delta, all)
      if (stream && typeof onDelta === 'function') {
        const chars = [...aiReply];
        for (let i = 0; i < chars.length; i += 1) onDelta(chars[i], chars.slice(0, i + 1).join(''));
      }
      return { content: aiReply, toolCalls: [] };
    },
  };

  const store = {
    getConfig: () => config,
    getEffectiveConfig: () => config,
    getHistory: () => [],
    getSummary: () => null,
    appendHistory: () => {},
    logMessage: () => {},
  };

  const engine = new ReplyEngine({
    botManager: bot, aiClient, store, memeLibrary: lib,
    events: { bindInbound: false },
  });
  return { engine, sent, images, streams };
}

const mkMsg = (text, scope = 'group') => ({
  kind: scope,
  senderId: 'u1',
  senderName: '测试用户',
  content: text,
  messageId: 'm1',
  rawEventType: scope === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
  replyTarget: { scope, targetId: scope === 'group' ? 'g1' : 'u1' },
  groupOpenid: scope === 'group' ? 'g1' : undefined,
});

await test('核心：群聊回复带标记 → 文字剥离且发出表情图', async () => {
  const { engine, sent, images } = makeEngine({ aiReply: '今天真好啊&&开心&&' });
  await engine.handle(mkMsg('在吗'));
  assert.deepEqual(sent, ['今天真好啊']);
  assert.equal(images.length, 1, '应发出 1 张表情图');
  assert.ok(images[0].bytes > 0, '图片应有真实字节');
});

await test('核心：只发一个表情（无正文）→ 不发明文字，但发图', async () => {
  const { engine, sent, images } = makeEngine({ aiReply: '&&无语&&' });
  await engine.handle(mkMsg('说点什么'));
  assert.deepEqual(sent, [], '不该发一条空消息');
  assert.equal(images.length, 1);
});

await test('核心：私聊流式 → 流式文本已剥标记，图片补发', async () => {
  const { engine, sent, images, streams } = makeEngine({ aiReply: '好呀&&开心&&' });
  await engine.handle(mkMsg('在吗', 'c2c'));
  assert.deepEqual(streams[0].updates.at(-1), '好呀', '流式最后一帧应是剥离后的文本');
  assert.deepEqual(sent, [], '流式成功时不该再普通发送');
  assert.equal(images.length, 1, '流式路径也要补发图片');
});

await test('端到端：代码块里的标记不触发发图', async () => {
  const { engine, images } = makeEngine({ aiReply: '看代码：\n```\n&&开心&&\n```' });
  await engine.handle(mkMsg('给我看代码'));
  assert.equal(images.length, 0);
});

await test('关闭功能时既不发图也不误删标记文字', async () => {
  const { engine, sent, images } = makeEngine({ aiReply: '好啊&&开心&&', memeCfg: { enabled: false } });
  await engine.handle(mkMsg('在吗'));
  assert.equal(images.length, 0);
  assert.match(sent[0], /&&开心&&/, '关闭时应原样保留（不误删）');
});

await test('maxPerReply 限制单条回复的发图数量', async () => {
  const { engine, images } = makeEngine({ aiReply: '&&开心&&&&无语&&', memeCfg: { maxPerReply: 1 } });
  await engine.handle(mkMsg('在吗'));
  assert.equal(images.length, 1, '上限为 1 时只发一张');
});

await test('系统提示词注入分类说明', async () => {
  const { engine } = makeEngine({ aiReply: 'ok' });
  let captured = '';
  engine.aiClient = {
    configured: true,
    chat: async ({ extraSystem }) => {
      captured = extraSystem ?? '';
      return { content: 'ok', toolCalls: [] };
    },
  };
  await engine.handle(mkMsg('在吗'));
  assert.match(captured, /开心/, '应注入分类名');
  assert.match(captured, /&&分类名&&/, '应说明用法');
});

await test('没有资源包时不注入空说明', async () => {
  const emptyLib = new MemeLibrary(path.join(dataDir, 'empty-memes'), { log: () => {} });
  const { engine } = makeEngine({ aiReply: 'ok' });
  engine.memeLibrary = emptyLib;
  let captured = '';
  engine.aiClient = {
    configured: true,
    chat: async ({ extraSystem }) => {
      captured = extraSystem ?? '';
      return { content: 'ok', toolCalls: [] };
    },
  };
  await engine.handle(mkMsg('在吗'));
  assert.doesNotMatch(captured, /可用分类/, '不该塞一段空说明');
});

fs.rmSync(dataDir, { recursive: true, force: true });

console.log(results.join('\n'));
const passed = results.filter((r) => r.startsWith('  PASS')).length;
const failed = results.length - passed;
console.log(`\n表情包：${passed} 通过 / ${failed} 失败`);
// 用 exitCode 而不是 process.exit：真实网络请求后立刻退出会触发 libuv 断言
if (failed > 0) process.exitCode = 1;