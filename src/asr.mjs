/**
 * 语音识别（ASR）：把用户发来的语音转成文字。
 *
 * 两条路径，优先走第一条：
 *   1. **QQ 自带识别**（`asr_refer_text`）：平台在某些场景会直接给识别结果，免费且零延迟。
 *      但实测经常为空，不能依赖。
 *   2. **阿里云 ASR**（`qwen-audio-3.0-asr-flash`）：下载 QQ 的语音、转成 WAV、调 API。
 *
 * 关于音频格式：QQ 入站语音的 filename 常是 `.amr`、content-type 甚至标称 `audio/mp3`，
 * 但**实际内容是 SILK**（文件头 `\x02#!SILK_V3`）。所以这里按**文件头**判断格式，
 * 不信 filename 与 content-type —— 这是实测踩过的坑。
 */
import { silkToWav } from './tts.mjs';

/** 阿里云 ASR 端点（multimodal-generation） */
const ALIYUN_ASR_URL =
  'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

/** 实测你账号可用的 ASR 模型 */
export const ASR_MODELS = [
  { id: 'qwen-audio-3.0-asr-flash', label: 'qwen-audio-3.0-asr-flash（推荐）' },
  { id: 'fun-asr-flash-2026-06-15', label: 'fun-asr-flash（阿里自研）' },
];

/** 下载音频的超时与上限 */
const DOWNLOAD_TIMEOUT_MS = 20000;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export class AsrError extends Error {
  constructor(message, { kind = 'unknown', detail = '' } = {}) {
    super(message);
    this.name = 'AsrError';
    this.kind = kind;
    this.detail = detail;
  }
}

export class AsrClient {
  constructor(getConfig) {
    /** @type {() => any} */
    this.getConfig = getConfig;
  }

  get cfg() {
    return this.getConfig().asr ?? {};
  }

  get configured() {
    const cfg = this.cfg;
    if (!cfg.enabled) return false;
    // 阿里云 ASR 需要 AI 的 API Key
    const c = this.getConfig();
    return Boolean(String(c.aliyun?.apiKey ?? '').trim() || String(c.ai?.apiKey ?? '').trim());
  }

  /**
   * 把一条入站语音转成文字。
   * @param {{ url?: string, content_type?: string, filename?: string, asr_refer_text?: string,
   *           voice_wav_url?: string }} attachment QQ 消息里的语音附件
   * @param {{ fetchImpl?: Function }} [options]
   * @returns {Promise<{ text: string, source: 'qq'|'aliyun', durationMs?: number, detail?: string }>}
   */
  async transcribe(attachment, options = {}) {
    const att = attachment ?? {};

    // ── 1. QQ 自带识别（免费，优先）
    const qqText = String(att.asr_refer_text ?? '').trim();
    if (qqText) {
      return { text: qqText, source: 'qq' };
    }

    // ── 2. 统一取到音频字节
    const audio = await this.#obtainAudio(att, options);

    // ── 3. 交给阿里云识别
    const result = await this.#aliyunAsr(audio.wav, options);
    return { ...result, source: 'aliyun', detail: `音频来自 ${audio.origin}` };
  }

  /** 下载 / 转码，统一产出 WAV */
  async #obtainAudio(att, options = {}) {
    // QQ 有时会直接给转好的 WAV，优先用它
    const wavUrl = String(att.voice_wav_url ?? '').trim();
    const primaryUrl = wavUrl || String(att.url ?? '').trim();

    if (!primaryUrl) {
      throw new AsrError('这条语音没有可用的下载地址', { kind: 'no-url' });
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    let raw;
    try {
      const res = await fetchImpl(primaryUrl, {
        headers: { 'user-agent': 'qqbot-console/0.1.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new AsrError(`下载语音失败：HTTP ${res.status}`, { kind: 'download' });
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) {
        throw new AsrError('下载到的语音是空的', { kind: 'download' });
      }
      if (buf.length > MAX_AUDIO_BYTES) {
        throw new AsrError(`语音过大（${(buf.length / 1024 / 1024).toFixed(1)}MB）`, { kind: 'too-large' });
      }
      raw = buf;
    } catch (err) {
      if (err instanceof AsrError) throw err;
      throw new AsrError(`下载语音失败：${err?.message ?? err}`, { kind: 'download' });
    }

    // ── 按文件头判断真实格式（不信 filename / content-type）
    const kind = sniffAudioKind(raw);
    if (kind === 'wav') {
      return { wav: raw, origin: 'QQ 提供的 WAV' };
    }
    if (kind === 'silk') {
      try {
        const { wav } = await silkToWav(raw);
        return { wav, origin: 'QQ 语音（SILK 转 WAV）' };
      } catch (err) {
        throw new AsrError(`语音解码失败：${err?.message ?? err}`, { kind: 'transcode' });
      }
    }
    if (kind === 'mp3') {
      // MP3 交给 SDK 的解码器转成 SILK 再转 WAV 太绕；直接用 mp3→pcm→wav
      try {
        const { wasmDecodeMp3ToPCM } = await import('@tencent-connect/qqbot-nodejs/protocol');
        const pcm = Buffer.from(await wasmDecodeMp3ToPCM(new Uint8Array(raw), 24000));
        return { wav: pcmToWav(pcm, 24000), origin: 'QQ 语音（MP3 转 WAV）' };
      } catch (err) {
        throw new AsrError(`MP3 解码失败：${err?.message ?? err}`, { kind: 'transcode' });
      }
    }

    throw new AsrError(`不认识的语音格式（${kind || '未知'}）`, {
      kind: 'transcode',
      detail: `文件头：${raw.subarray(0, 12).toString('hex')}`,
    });
  }

  /** 调阿里云 ASR */
  async #aliyunAsr(wav, options = {}) {
    const cfg = this.cfg;
    const rootCfg = this.getConfig();
    const apiKey = String(rootCfg.aliyun?.apiKey ?? '').trim() || String(rootCfg.ai?.apiKey ?? '').trim();
    if (!apiKey) {
      throw new AsrError('语音识别需要 API Key，请在「设置 → 语音与图像」填写阿里云独立密钥，或配置默认 AI 提供商密钥', { kind: 'not-configured' });
    }

    const model = options.model ?? cfg.model ?? 'qwen-audio-3.0-asr-flash';
    const maxChars = Number(cfg.maxChars) > 0 ? Number(cfg.maxChars) : 200;

    const body = {
      model,
      input: {
        messages: [{
          role: 'user',
          content: [
            // 实测：audio 必须是 data URL；parameters.format 必须显式给，否则报 format is empty
            { audio: `data:audio/wav;base64,${wav.toString('base64')}` },
          ],
        }],
      },
      parameters: { format: 'wav' },
    };

    let res;
    try {
      res = await fetch(ALIYUN_ASR_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 60000),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError') {
        throw new AsrError('语音识别超时', { kind: 'timeout' });
      }
      throw new AsrError(`连接语音识别服务失败：${err?.message ?? err}`, { kind: 'network' });
    }

    const raw = await res.text().catch(() => '');
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new AsrError('语音识别返回了非 JSON 内容', { kind: 'protocol', detail: raw.slice(0, 300) });
    }

    if (!res.ok) {
      const code = json?.code ?? `HTTP ${res.status}`;
      const message = json?.message ?? '';
      if (String(code).includes('Throttling') || res.status === 429) {
        throw new AsrError('语音识别触发限流，请稍后再试', { kind: 'rate-limit', detail: message });
      }
      if (/Model not exist/i.test(message)) {
        throw new AsrError(`语音识别模型「${model}」不可用（账号可能未开通）`, { kind: 'model-not-found', detail: message });
      }
      if (/format is empty|UNSUPPORTED_FORMAT/i.test(`${code} ${message}`)) {
        throw new AsrError('语音格式不被识别服务接受', { kind: 'format', detail: message });
      }
      throw new AsrError(`语音识别失败：${message || code}`, { kind: 'aliyun', detail: raw.slice(0, 300) });
    }

    const text = extractAsrText(json);
    if (!text) {
      throw new AsrError('没有识别出内容（可能没人说话）', { kind: 'empty' });
    }
    if (text.length > maxChars * 3) {
      // 识别结果异常长时截断，避免污染上下文
      return { text: text.slice(0, maxChars * 3) };
    }
    return { text };
  }
}

/** 从阿里云 ASR 响应里取识别文本（结构与字段名有多种形态） */
export function extractAsrText(json) {
  const out = json?.output?.output ?? json?.output ?? {};

  // 常见形态 1：sentence 数组（含 text）
  const sentence = out.sentence ?? json?.output?.sentence;
  if (Array.isArray(sentence)) {
    const joined = sentence.map((s) => s?.text ?? '').filter(Boolean).join('');
    if (joined) return joined.trim();
  }
  // 形态 2：单个 sentence 对象
  if (sentence && typeof sentence === 'object' && sentence.text) {
    return String(sentence.text).trim();
  }
  // 形态 3：顶层 text
  if (typeof out.text === 'string' && out.text.trim()) {
    return out.text.trim();
  }
  // 形态 4：choices（多模态通用结构）
  const content = out.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const joined = content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).filter(Boolean).join('');
    if (joined.trim()) return joined.trim();
  }

  return '';
}

/** 按文件头判断音频类型（QQ 的 filename/content-type 不可信，实测曾标 .amr 实为 SILK） */
export function sniffAudioKind(buffer) {
  if (!buffer || buffer.length < 6) return '';

  // SILK：0x02 + '#!SILK_V3'，或直接 '#!SILK_V3'（无 0x02 前缀）
  if (buffer[0] === 0x02 && buffer.subarray(1, 9).toString('ascii') === '#!SILK_V') return 'silk';
  if (buffer.subarray(0, 6).toString('ascii') === '#!SILK') return 'silk';

  // AMR
  if (buffer.subarray(0, 5).toString('ascii') === '#!AMR') return 'amr';

  // WAV
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WAVE') return 'wav';

  // MP3
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3';
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3';

  // 其它
  if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac';
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';

  return '';
}

/** s16le PCM → WAV（MP3 解码后封装用） */
function pcmToWav(pcm, sampleRate) {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 给用户看的简短中文提示 */
export function describeAsrError(err) {
  const kind = typeof err?.kind === 'string' ? err.kind : '';
  switch (kind) {
    case 'not-configured':
      return '语音识别还没配置好（缺少 API Key）。';
    case 'no-url':
      return '这条语音我拿不到，麻烦你打字说一下。';
    case 'download':
      return '这条语音下载失败了，麻烦你打字说一下。';
    case 'transcode':
      return '这段语音我解不开，麻烦你打字说一下。';
    case 'too-large':
      return '这段语音太长了，麻烦你打字说一下。';
    case 'timeout':
      return '语音识别超时了，麻烦你再说一次。';
    case 'rate-limit':
      return '语音识别有点忙，等一下再说。';
    case 'model-not-found':
      return '语音识别模型不可用，请在控制台「语音识别」里换一个。';
    case 'network':
      return '连不上语音识别服务。';
    case 'empty':
      return '没听清你说什么。';
    case 'format':
      return '这段语音的格式识别不了，麻烦你打字说一下。';
    default:
      return '语音识别失败了，麻烦你打字说一下。';
  }
}