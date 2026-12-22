// —— 测试根目录（由 import.meta.url 推导，避免硬编码绝对路径）——
import { fileURLToPath as __toPath } from 'node:url';
import { dirname as __pathDirname, resolve as __pathResolve, join as __pathJoin } from 'node:path';
const ROOT = __pathResolve(__pathDirname(__toPath(import.meta.url)), '..');
/** 拼出相对仓库根的真实路径 */
const P = (...segs) => __pathJoin(ROOT, ...segs);

/**
 * 验证 silkToWav：SILK → WAV（浏览器播放用）。
 */
import assert from 'node:assert/strict';
import { pathToFileURL as toUrl } from 'node:url';

const tts = await import(toUrl(P('src/tts.mjs')).href);
const { toSilk, silkToWav, TtsError } = tts;

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`  PASS  ${name}`);
  } catch (err) {
    results.push(`  FAIL  ${name}\n        ${err.message}`);
    process.exitCode = 1;
  }
}

/** 造一段真实语音：系统 TTS → PCM → SILK */
function makeWav(seconds = 0.6, sampleRate = 24000) {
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
  // 填一段正弦波，避免全静音（更能验证解码）
  for (let i = 0; i < samples; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
    wav.writeInt16LE(v, 44 + i * 2);
  }
  return wav;
}

await test('真实往返：WAV → SILK → WAV 都能还原', async () => {
  const wav = makeWav(0.8);
  const silk = await toSilk(wav, 'wav');
  assert.ok(silk.buffer.length > 0, '应产出 SILK');

  const back = await silkToWav(silk.buffer);
  assert.ok(Buffer.isBuffer(back.wav), '应返回 Buffer');
  assert.ok(back.wav.length > 1000, `还原的 WAV 应够大，实际 ${back.wav.length}`);
  assert.equal(back.wav.subarray(0, 4).toString('ascii'), 'RIFF', '应是 WAV');
  assert.equal(back.wav.subarray(8, 12).toString('ascii'), 'WAVE');
  // 采样率写在 24 字节处
  assert.equal(back.wav.readUInt32LE(24), 24000, '采样率应为 24000');
  console.log(`        → WAV ${wav.length}B → SILK ${silk.buffer.length}B → 还原 WAV ${back.wav.length}B（${back.durationMs}ms）`);
});

await test('还原后的时长大致吻合（±30%）', async () => {
  const wav = makeWav(1.0);
  const silk = await toSilk(wav, 'wav');
  const back = await silkToWav(silk.buffer);
  assert.ok(back.durationMs > 700 && back.durationMs < 1300, `时长应接近 1000ms，实际 ${back.durationMs}ms`);
});

await test('空/非法输入被拒绝', async () => {
  await assert.rejects(() => silkToWav(Buffer.alloc(0)), (e) => e instanceof TtsError && e.kind === 'transcode');
  await assert.rejects(() => silkToWav(null), (e) => e instanceof TtsError);
  await assert.rejects(() => silkToWav(Buffer.from('不是 SILK 的随便什么内容')), (e) => e instanceof TtsError);
});

await test('原始 SILK（带 \\x02#!SILK_V3 头）可直接解码', async () => {
  const wav = makeWav(0.5);
  const silk = await toSilk(wav, 'wav');
  const magic = silk.buffer.subarray(0, 10).toString('hex');
  console.log(`        → 原始头：${magic} ("${silk.buffer.subarray(1, 10).toString('ascii')}")`);

  // 官方 SDK 生成的 SILK 自带 0x02 + '#!SILK_V3'，silk-wasm 期望的就是它
  assert.equal(silk.buffer[0], 0x02, '应以 0x02 开头');
  assert.equal(silk.buffer.subarray(1, 10).toString('ascii'), '#!SILK_V3', '应含 SILK_V3 标识');

  const back = await silkToWav(silk.buffer);
  assert.ok(back.wav.length > 0, '应能解码');
});

await test('AMR 头（#!AMR\\n）会被正确剥离', async () => {
  const wav = makeWav(0.5);
  const silk = await toSilk(wav, 'wav');

  // 模拟 QQ 侧可能带的 AMR 头：在 SILK 前拼上 '#!AMR\n'
  const withAmr = Buffer.concat([Buffer.from('#!AMR\n', 'ascii'), silk.buffer]);
  const back = await silkToWav(withAmr);
  assert.ok(back.wav.length > 0, '剥掉 AMR 头后应能解码');

  // 还原结果应与不带 AMR 头时一致
  const plain = await silkToWav(silk.buffer);
  assert.equal(back.wav.length, plain.wav.length, '剥头与否结果应一致');
});

await test('核心：maxDurationSec 会截断超长音频（防「时长超限」）', async () => {
  // 造 3 秒音频，截到 1 秒
  const wav = makeWav(3);
  const full = await toSilk(wav, 'wav');
  assert.ok(full.duration > 2500, `完整音频应约 3 秒，实际 ${full.duration}ms`);
  assert.equal(full.truncated, false, '不传上限时不该标记截断');

  const cut = await toSilk(wav, 'wav', { maxDurationSec: 1 });
  assert.ok(cut.duration <= 1100, `截断后应约 1 秒，实际 ${cut.duration}ms`);
  assert.equal(cut.truncated, true, '应标记 truncated');
  assert.ok(cut.originalSec >= 2.5, `应记录原始时长，实际 ${cut.originalSec}`);
  assert.ok(cut.buffer.length < full.buffer.length, '截断后 SILK 应更小');
});

await test('上限大于音频长度时不截断', async () => {
  const wav = makeWav(0.5);
  const out = await toSilk(wav, 'wav', { maxDurationSec: 9999 });
  assert.equal(out.truncated, false, '音频比上限短时不该标记截断');
});

await test('截断后的音频仍能正常解码回 WAV', async () => {
  const wav = makeWav(3);
  const cut = await toSilk(wav, 'wav', { maxDurationSec: 1 });
  const back = await silkToWav(cut.buffer);
  assert.ok(back.wav.length > 0, '截断后应仍是合法 SILK');
  // WAV 头 44 字节 + 1 秒 24kHz 16bit 单声道 ≈ 48044
  assert.ok(back.wav.length < 60 * 1024, `1 秒音频应远小于 60KB，实际 ${back.wav.length}`);
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsilkToWav 自测失败' : '\nsilkToWav 自测全部通过');
// 不直接 process.exit()：真实网络请求会留下 keep-alive 句柄，
// Windows 上立即退出可能触发 libuv 断言（断言全过却报失败）。
// 改为设置退出码让 Node 自然结束，并留一个 unref 的兜底定时器。
if (process.exitCode === undefined) process.exitCode = 0;
setTimeout(() => process.exit(process.exitCode), 8000).unref();