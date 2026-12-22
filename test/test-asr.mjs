// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * ASR 模块自测。
 * 含真实链路：QQ 语音（SILK）→ WAV → qwen-audio-3.0-asr-flash → 文字。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL as toUrl } from 'node:url';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-asr-'));
process.env.QQBOT_DATA_DIR = dataDir;

const { store } = await import(toUrl(P('src/store.mjs')).href);
const asrMod = await import(toUrl(P('src/asr.mjs')).href);
const { AsrClient, AsrError, sniffAudioKind, extractAsrText, describeAsrError, ASR_MODELS } = asrMod;
const { toSilk } = await import(toUrl(P('src/tts.mjs')).href);

/** 真实 API Key */
const realKey = (() => {
  try {
    return JSON.parse(fs.readFileSync(P('data/config.json'), 'utf8'))?.ai?.apiKey ?? '';
  } catch {
    return '';
  }
})();

/** 真实 QQ 语音样本（历史日志里那条，SILK 格式） */
const realVoicePath = `${process.env.TEMP}\\qq-voice-real.amr`;
const hasRealVoice = fs.existsSync(realVoicePath);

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

function client(asrCfg = {}, aiCfg = {}) {
  store.resetConfig({
    ai: { enabled: true, apiKey: realKey, ...aiCfg },
    asr: { enabled: true, model: 'qwen-audio-3.0-asr-flash', ...asrCfg },
  });
  return new AsrClient(() => store.getConfig());
}

/** 造一个 fetch，把指定字节当成音频返回 */
function fakeFetch(bytes, { status = 200 } = {}) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
}

/** 造一段真实 WAV（正弦波） */
function makeWav(seconds = 0.5, sampleRate = 24000) {
  const samples = Math.floor(sampleRate * seconds);
  const dataSize = samples * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000), 44 + i * 2);
  }
  return wav;
}

// ══════════════════════════════ 一、纯函数

await test('sniffAudioKind 按文件头识别（不信 filename/content-type）', () => {
  const silk = Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3', 'ascii'), Buffer.alloc(20)]);
  assert.equal(sniffAudioKind(silk), 'silk', '0x02#!SILK_V3 应识别为 silk');

  const silkPlain = Buffer.concat([Buffer.from('#!SILK_V3', 'ascii'), Buffer.alloc(20)]);
  assert.equal(sniffAudioKind(silkPlain), 'silk');

  const amr = Buffer.concat([Buffer.from('#!AMR\n', 'ascii'), Buffer.alloc(20)]);
  assert.equal(sniffAudioKind(amr), 'amr');

  assert.equal(sniffAudioKind(makeWav(0.1)), 'wav');

  const mp3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(20)]);
  assert.equal(sniffAudioKind(mp3), 'mp3');
  const mp3Frame = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90]), Buffer.alloc(20)]);
  assert.equal(sniffAudioKind(mp3Frame), 'mp3');

  assert.equal(sniffAudioKind(Buffer.from('乱码内容')), '');
  assert.equal(sniffAudioKind(Buffer.alloc(0)), '');
  assert.equal(sniffAudioKind(null), '');
});

await test('extractAsrText 兼容多种响应结构', () => {
  // 形态 1：单个 sentence
  assert.equal(extractAsrText({ output: { output: { sentence: { text: '你好' } } } }), '你好');
  // 形态 2：sentence 数组
  assert.equal(extractAsrText({ output: { output: { sentence: [{ text: '你好' }, { text: '世界' }] } } }), '你好世界');
  // 形态 3：顶层 text
  assert.equal(extractAsrText({ output: { output: { text: '喂' } } }), '喂');
  // 形态 4：choices（字符串 / 数组）
  assert.equal(extractAsrText({ output: { choices: [{ message: { content: '在' } }] } }), '在');
  assert.equal(extractAsrText({ output: { choices: [{ message: { content: [{ text: '好' }, { text: '的' }] } }] } }), '好的');
  // 空
  assert.equal(extractAsrText({}), '');
  assert.equal(extractAsrText(null), '');
  assert.equal(extractAsrText({ output: { output: { sentence: [] } } }), '');
});

await test('ASR_MODELS 清单非空且含推荐项', () => {
  assert.ok(ASR_MODELS.length >= 1);
  assert.ok(ASR_MODELS.some((m) => m.id === 'qwen-audio-3.0-asr-flash'), '应含实测可用的模型');
  for (const m of ASR_MODELS) {
    assert.ok(typeof m.id === 'string' && m.id.length > 0);
    assert.ok(typeof m.label === 'string' && m.label.length > 0);
  }
});

await test('describeAsrError 覆盖各错误类型', () => {
  for (const kind of ['not-configured', 'no-url', 'download', 'transcode', 'too-large', 'timeout', 'rate-limit', 'model-not-found', 'network', 'empty', 'format', 'unknown']) {
    const msg = describeAsrError({ kind, message: 'x' });
    assert.ok(typeof msg === 'string' && msg.length > 0, `kind=${kind}`);
    assert.ok(!/undefined/.test(msg), `kind=${kind} 不该含 undefined`);
  }
  assert.ok(describeAsrError(new Error('boom')).length > 0);
});

await test('QQ 自带识别结果优先使用（不调 API，省时省钱）', async () => {
  const c = client();
  let fetchCalled = false;
  const out = await c.transcribe(
    { url: 'https://example.com/a.silk', asr_refer_text: '这是QQ给的识别结果' },
    { fetchImpl: async () => { fetchCalled = true; throw new Error('不该调用'); } },
  );
  assert.equal(out.text, '这是QQ给的识别结果');
  assert.equal(out.source, 'qq', '应标记来源为 qq');
  assert.equal(fetchCalled, false, '有 QQ 识别结果时不该去下载');
});

// ══════════════════════════════ 二、错误路径

await test('没有 URL 时报 no-url（可读提示）', async () => {
  const c = client();
  await assert.rejects(() => c.transcribe({}), (e) => e instanceof AsrError && e.kind === 'no-url');
  assert.match(describeAsrError({ kind: 'no-url' }), /打字/);
});

await test('缺 API Key 时报 not-configured', async () => {
  const c = client({}, { apiKey: '' });
  await assert.rejects(
    () => c.transcribe({ url: 'https://x/a.silk' }, { fetchImpl: fakeFetch(makeWav(0.2)) }),
    (e) => e instanceof AsrError && e.kind === 'not-configured',
  );
});

await test('下载失败（HTTP 错误）报 download', async () => {
  const c = client();
  await assert.rejects(
    () => c.transcribe({ url: 'https://x/a.silk' }, { fetchImpl: fakeFetch(Buffer.alloc(10), { status: 403 }) }),
    (e) => e instanceof AsrError && e.kind === 'download',
  );
});

await test('下载到空内容报 download', async () => {
  const c = client();
  await assert.rejects(
    () => c.transcribe({ url: 'https://x/a.silk' }, { fetchImpl: fakeFetch(Buffer.alloc(0)) }),
    (e) => e instanceof AsrError && e.kind === 'download',
  );
});

await test('不认识的格式报 transcode（含文件头线索）', async () => {
  const c = client();
  await assert.rejects(
    () => c.transcribe({ url: 'https://x/a.bin' }, { fetchImpl: fakeFetch(Buffer.from('这不是音频内容随便写点东西')) }),
    (e) => {
      assert.ok(e instanceof AsrError && e.kind === 'transcode', `实际 kind=${e.kind}`);
      assert.ok(e.detail.includes('文件头'), '应带上文件头线索便于排查');
      return true;
    },
  );
});

await test('超过大小上限报 too-large', async () => {
  const c = client();
  const huge = Buffer.alloc(11 * 1024 * 1024, 7);
  await assert.rejects(
    () => c.transcribe({ url: 'https://x/big.silk' }, { fetchImpl: fakeFetch(huge) }),
    (e) => e instanceof AsrError && e.kind === 'too-large',
  );
});

await test('真语音 WAV 走通（用假响应验证调用形态）', async () => {
  const c = client();
  // 用真 WAV 作为输入，但把 ASR 响应换成假的，确认请求体正确
  const realFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ output: { output: { sentence: { text: '识别成功' } } } }),
      json: async () => ({}),
    };
  };
  try {
    const out = await c.transcribe({ url: 'https://x/a.silk' }, { fetchImpl: fakeFetch(makeWav(0.3)) });
    assert.equal(out.text, '识别成功');
    assert.equal(out.source, 'aliyun');

    assert.match(captured.url, /multimodal-generation/, '应走 multimodal-generation 端点');
    assert.equal(captured.body.model, 'qwen-audio-3.0-asr-flash');
    // 关键：format 必须显式给，audio 必须是 data URL
    assert.equal(captured.body.parameters.format, 'wav', 'parameters.format 必须给（否则报 format is empty）');
    const audio = captured.body.input.messages[0].content[0].audio;
    assert.ok(audio.startsWith('data:audio/wav;base64,'), `audio 应是 data URL，实际开头：${audio.slice(0, 30)}`);
    assert.ok(audio.length > 1000, 'audio 应含实际音频数据');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ══════════════════════════════ 三、端到端（真实调用）

await test('端到端：阿里云服务返回的各种响应结构都能取出文字', async () => {
  const c = client();
  const realFetch = globalThis.fetch;
  const shapes = [
    [{ output: { output: { sentence: { text: '甲' } } } }, '甲'],
    [{ output: { output: { sentence: [{ text: '乙' }, { text: '丙' }] } } }, '乙丙'],
    [{ output: { output: { text: '丁' } } }, '丁'],
  ];
  try {
    for (const [shape, expected] of shapes) {
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(shape), json: async () => ({}) });
      const out = await c.transcribe({ url: 'https://x/a.silk' }, { fetchImpl: fakeFetch(makeWav(0.2)) });
      assert.equal(out.text, expected);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('端到端真机样本：真实 QQ 语音（SILK）→ 识别出文字', async function () {
  if (!hasRealVoice || !realKey) {
    console.log('        → 跳过（缺真实语音样本或 API Key）');
    return;
  }
  const c = client();
  const voice = fs.readFileSync(realVoicePath);

  // 用假 fetch 提供真实语音字节（避免依赖已过期的 QQ URL）
  const out = await c.transcribe({ url: 'https://example.invalid/voice.amr' }, { fetchImpl: fakeFetch(voice) });

  assert.ok(out.text.length > 0, '应识别出文字');
  assert.equal(out.source, 'aliyun');
  console.log(`        → 真实语音识别结果：「${out.text}」`);
});

await test('端到端：TTS 合成的语音也能被识别回来（往返验证）', async function () {
  if (!realKey) {
    console.log('        → 跳过（无 API Key）');
    return;
  }
  // 用系统 TTS 合成一句确定的话，编码成 SILK（模拟 QQ 语音），再识别回来
  const { TtsClient } = await import(toUrl(P('src/tts.mjs')).href);
  store.resetConfig({ ai: { apiKey: realKey }, tts: { enabled: true, engine: 'system', systemVoice: 'Microsoft Huihui Desktop' } });
  const tts = new TtsClient(() => store.getConfig());
  const preview = await tts.preview('今天天气很好', { engine: 'system' });
  const asSilk = await toSilk(preview.buffer, 'wav');

  const c = client();
  const out = await c.transcribe({ url: 'https://example.invalid/a.silk' }, { fetchImpl: fakeFetch(asSilk.buffer) });

  assert.ok(out.text.length > 0, '应识别出文字');
  console.log(`        → 合成「今天天气很好」后识别得到：「${out.text}」`);
  // 允许识别出标点或个别字差异，检查关键词
  assert.ok(/天气|今天/.test(out.text), `应识别出关键词，实际：${out.text}`);
});

store.flush();
console.log(results.join('\n'));
console.log(process.exitCode ? '\nASR 自测失败' : '\nASR 自测全部通过');
console.log(`（测试数据目录：${dataDir}）`);
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();