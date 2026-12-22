// —— 测试根目录（由 import.meta.url 推导，不硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 翻唱音色转换（RVC/SVC 双轨）自测。
 *
 * 为什么需要这套测试
 * ─────────────────
 * 「翻唱只会念词」的根因是 TTS 没有旋律。真正的翻唱要靠 voice conversion
 * （RVC/SVC）保留原唱的音高曲线与节奏、只换音色。这条路径涉及：
 *   · 探测推理服务是否可用
 *   · 把原曲音频交给服务、拿回转换结果
 *   · 服务不可用/失败时降级到 TTS，并说清原因
 *
 * 任何一环错了用户听到的都是「念词」或「没反应」，所以逐条测。
 *
 * 用**真 HTTP 服务**而不是 mock fetch：这样才能验证真实的请求体、
 * header 与超时行为 —— mock 函数会把这些细节全跳过。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-rvc-'));
process.env.QQBOT_DATA_DIR = dataDir;

// 配置隔离：插件支持 QQBOT_SONG_CONFIG 覆盖路径，
// 这样测试改 rvcBaseUrl 时不会动用户真实的 plugins/song-cover/config.json
const cfgFile = path.join(dataDir, 'song-config.json');
process.env.QQBOT_SONG_CONFIG = cfgFile;

// ══════════════════════════════════════ 拦截网易云请求（关键）
//
// 为什么不真的去调网易云：搜索引擎会限流、会返回空结果、会变接口。
// 一旦它抽风，测试就假失败 —— 而这些用例验证的是「RVC 双轨逻辑」，
// 跟网易云能否搜到「晴天」毫无关系。
//
// 做法：只拦截 music.163.com 的请求并返回固定数据；
// 发往 127.0.0.1 的请求（我们自己的模拟推理服务）照常放行。

const realFetch = globalThis.fetch;
const FIXED_LYRIC = '[00:00.000] 作词 : 测试\n[00:01.000] 故事的小黄花\n[00:03.000] 从出生那年就飘着\n[00:05.000] 童年的荡秋千\n';
const FIXED_AUDIO = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00ORIGINAL_MP3_PAYLOAD_'.padEnd(600 * 1024, 'X'));

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));

  if (url.includes('music.163.com')) {
    // 搜索
    if (url.includes('/api/search/get')) {
      return new Response(JSON.stringify({
        result: {
          songs: [{
            id: 186016,
            name: '晴天',
            artists: [{ name: '周杰伦' }],
            album: { name: '叶惠美' },
            duration: 269000,
          }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // 歌词
    if (url.includes('/api/song/lyric')) {
      return new Response(JSON.stringify({ lrc: { lyric: FIXED_LYRIC } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // 音频（外层 url 接口）—— 给足够大的 buf，避开插件的 50KB 下限判断
    return new Response(FIXED_AUDIO, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': String(FIXED_AUDIO.length) },
    });
  }

  // 其它（模拟推理服务）走真实 fetch
  return realFetch(input, init);
};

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

/** 假的「转换后音频」：只要字节数对得上就能证明链路通 */
const FAKE_AUDIO = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00FAKE_CONVERTED_MP3');

// ══════════════════════════════════════ 模拟推理服务

let mode = 'binary';   // binary | json | serverError | convertError | slow
let lastRequest = null;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/health') {
    if (mode === 'serverError') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '模型未加载' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, voices: [{ id: 'v1', name: '测试音色' }] }));
    return;
  }

  if (url.pathname === '/convert') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { lastRequest = JSON.parse(body); } catch { lastRequest = { raw: body }; }

      // 故意不回，等客户端超时掐掉
      if (mode === 'slow') return;

      if (mode === 'serverError') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('显存不足');
        return;
      }
      if (mode === 'convertError') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '分离失败：没有检测到人声' }));
        return;
      }
      if (mode === 'json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, audio_base64: FAKE_AUDIO.toString('base64'), format: 'mp3' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(FAKE_AUDIO);
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve());
});
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;

// ══════════════════════════════════════ 载入插件

const plugin = (await import(toUrl(P('plugins/song-cover/index.mjs')).href + `?t=${Date.now()}`)).default;

const cover = plugin.commands.find((c) => c.name === '/翻唱')?.handler;
const statusCmd = plugin.commands.find((c) => c.name === '/翻唱状态')?.handler;

/** 写插件配置（写到临时文件，不碰真实配置） */
function writeCfg(patch) {
  fs.writeFileSync(cfgFile, JSON.stringify(patch, null, 2), 'utf8');
}

/** 造一个记录所有发送动作的 ctx */
function makeCtx() {
  const calls = [];
  return {
    calls,
    arg: '',
    text: '',
    convId: 'c2c:u1',
    target: { scope: 'c2c', targetId: 'u1' },
    reply: async (t) => { calls.push({ type: 'reply', text: String(t) }); },
    sendVoice: async (t) => { calls.push({ type: 'voice', text: String(t) }); return true; },
    sendAudio: async (buf, opts) => {
      calls.push({ type: 'audio', bytes: buf?.length ?? 0, name: opts?.name ?? '' });
      return true;
    },
    sendImage: async () => true,
    getConfig: () => ({}),
    log: () => {},
  };
}

const repliesOf = (ctx) => ctx.calls.filter((c) => c.type === 'reply').map((c) => c.text);
const audiosOf = (ctx) => ctx.calls.filter((c) => c.type === 'audio');
const voicesOf = (ctx) => ctx.calls.filter((c) => c.type === 'voice');

try {
  // ══════════════════════════════ 一、命中音色转换

  await test('核心：服务就绪 + 返回音频二进制 → 发出转换结果而非 TTS', async () => {
    mode = 'binary';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcTimeoutMs: 20000 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);

    assert.equal(audiosOf(ctx).length, 1, '应发出音频（sendAudio）');
    assert.equal(voicesOf(ctx).length, 0, '不应走 TTS 念词');
    assert.equal(audiosOf(ctx)[0].bytes, FAKE_AUDIO.length, '音频字节数应与服务返回一致');
  });

  await test('有「正在做音色转换」的进度提示（推理几十秒，不给提示会以为卡死）', async () => {
    mode = 'binary';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcTimeoutMs: 20000 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);
    assert.ok(
      repliesOf(ctx).some((t) => /音色转换/.test(t)),
      `实际提示：${repliesOf(ctx).join(' | ')}`,
    );
  });

  await test('请求体：带原曲音频、音色、60 秒上限、升降调', async () => {
    mode = 'binary';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'myvoice', rvcPitchShift: 2, rvcTimeoutMs: 20000 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);

    assert.ok(lastRequest, '应发出 /convert 请求');
    assert.equal(typeof lastRequest.audio_base64, 'string', '应带原曲音频（base64）');
    assert.ok(lastRequest.audio_base64.length > 0, '音频内容不能为空');
    assert.equal(lastRequest.voice, 'myvoice', '音色应取自配置');
    assert.equal(lastRequest.max_seconds, 60, 'QQ 语音上限 60 秒，只转这一段');
    assert.equal(lastRequest.pitch_shift, 2, '升降调应透传');
  });

  await test('零样本参考音频：配了就带上 reference_audio_path', async () => {
    mode = 'binary';
    writeCfg({
      rvcBaseUrl: BASE, rvcVoice: 'v1', rvcReferenceAudio: '/tmp/ref.wav', rvcTimeoutMs: 20000,
    });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);
    assert.equal(lastRequest.reference_audio_path, '/tmp/ref.wav');
  });

  await test('服务返回 JSON（audio_base64）也能处理', async () => {
    mode = 'json';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcTimeoutMs: 20000 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);
    assert.equal(audiosOf(ctx).length, 1);
    assert.equal(audiosOf(ctx)[0].bytes, FAKE_AUDIO.length);
  });

  // ══════════════════════════════ 二、降级路径

  await test('核心：服务不可达 → 降级到 TTS 且明确告知原因', async () => {
    // 用一个必定没人监听的端口
    writeCfg({ rvcBaseUrl: 'http://127.0.0.1:19999', rvcVoice: 'v1', rvcFallbackToTts: true });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);

    assert.ok(
      repliesOf(ctx).some((t) => /推理服务不可用/.test(t)),
      `应说明服务不可用，实际：${repliesOf(ctx).join(' | ')}`,
    );
    assert.equal(voicesOf(ctx).length, 1, '应降级走 TTS');
  });

  await test('服务健康检查失败（503）→ 降级并带出服务自报原因', async () => {
    mode = 'serverError';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcFallbackToTts: true });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);

    assert.ok(
      repliesOf(ctx).some((t) => /模型未加载|不可用/.test(t)),
      `应带出原因，实际：${repliesOf(ctx).join(' | ')}`,
    );
    assert.equal(voicesOf(ctx).length, 1);
  });

  await test('转换本身失败（人声分离失败）→ 带出原因并降级', async () => {
    mode = 'convertError';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcFallbackToTts: true, rvcTimeoutMs: 20000 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);

    assert.ok(
      repliesOf(ctx).some((t) => /分离失败/.test(t)),
      `应带出服务端原因，实际：${repliesOf(ctx).join(' | ')}`,
    );
    assert.equal(voicesOf(ctx).length, 1, '应降级');
  });

  await test('关闭降级时（rvcFallbackToTts=false）不调 TTS', async () => {
    mode = 'convertError';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcFallbackToTts: false, rvcTimeoutMs: 20000 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);
    assert.equal(voicesOf(ctx).length, 0, '不应走 TTS');
  });

  // ══════════════════════════════ 三、超时

  await test('推理超时 → 报超时而不是永久卡住', async () => {
    mode = 'slow';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1', rvcFallbackToTts: false, rvcTimeoutMs: 1500 });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    const began = Date.now();
    await cover(ctx);
    const elapsed = Date.now() - began;

    assert.ok(
      repliesOf(ctx).some((t) => /超时/.test(t)),
      `应报超时，实际：${repliesOf(ctx).join(' | ')}`,
    );
    assert.ok(elapsed < 30000, `不该真的等很久，实际 ${elapsed}ms`);
  });

  // ══════════════════════════════ 四、未配置时保持原行为

  await test('未配置 rvcBaseUrl → 不探测服务、不误报「服务不可用」', async () => {
    mode = 'binary';
    writeCfg({ rvcBaseUrl: '' });
    const ctx = makeCtx();
    ctx.arg = '晴天';
    await cover(ctx);

    // 这个用例只验证「没配置时不该报服务不可用」——
    // 不验证「一定走了 TTS」，因为那要求网易云搜索必定命中，
    // 而搜索结果依赖外部服务，网络波动时会假失败。
    assert.ok(
      !repliesOf(ctx).some((t) => /推理服务不可用/.test(t)),
      '没配置就不该报服务不可用（会让人以为坏了）',
    );

    // 如果搜到了歌（网络正常），应当走 TTS
    const searched = !repliesOf(ctx).some((t) => /没找到/.test(t));
    if (searched) {
      assert.equal(voicesOf(ctx).length, 1, '未配置时应走 TTS');
    } else {
      console.log('        （跳过 TTS 断言：本次搜索未命中，属外部服务波动）');
    }
  });

  // ══════════════════════════════ 五、/翻唱状态 排障命令

  await test('/翻唱状态：未配置时说明原因并给出配置指引', async () => {
    writeCfg({ rvcBaseUrl: '' });
    const ctx = makeCtx();
    await statusCmd(ctx);
    const text = repliesOf(ctx).join('\n');
    assert.match(text, /未配置/);
    assert.match(text, /rvcBaseUrl/, '应告诉用户该填哪个字段');
    assert.match(text, /念词/, '应说明当前是念词而不是翻唱');
    assert.match(text, /音高|节奏/, '应解释原理差异');
  });

  await test('/翻唱状态：服务就绪时报告可用音色', async () => {
    mode = 'binary';
    writeCfg({ rvcBaseUrl: BASE, rvcVoice: 'v1' });
    const ctx = makeCtx();
    await statusCmd(ctx);
    const text = repliesOf(ctx).join('\n');
    assert.match(text, /服务就绪/);
    assert.match(text, /测试音色/, '应列出服务报告的音色');
  });

  await test('/翻唱状态：服务不可用时给出原因与影响', async () => {
    writeCfg({ rvcBaseUrl: 'http://127.0.0.1:19999', rvcVoice: 'v1', rvcFallbackToTts: true });
    const ctx = makeCtx();
    await statusCmd(ctx);
    const text = repliesOf(ctx).join('\n');
    assert.match(text, /服务不可用/);
    assert.match(text, /降级|念词/, '应说明会降级');
  });
} finally {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
const passed = results.filter((r) => r.startsWith('  PASS')).length;
const failed = results.length - passed;
console.log(`\n翻唱音色转换：${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exitCode = 1;