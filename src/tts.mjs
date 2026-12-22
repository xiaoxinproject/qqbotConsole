/**
 * 语音合成（TTS）+ SILK 编码。
 *
 * 两条音色来源：
 *   - system：Windows 自带 SAPI（离线、免费，音色少且偏机械）
 *   - aliyun：阿里云百炼 qwen3-tts-flash（音色多、自然，走 API Key）
 *
 * 为什么最后要转 SILK：QQ 平台的语音消息**只接受 SILK 编码**，
 * 其它格式（mp3/wav）会被拒绝。转换由官方 SDK 的 audio 工具链完成
 * （优先 ffmpeg，无 ffmpeg 时回退 silk-wasm）。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pcmToSilk, parseWavFallback, wasmDecodeMp3ToPCM } from '@tencent-connect/qqbot-nodejs/protocol';

/**
 * 阿里云 TTS 音色库，按**模型分组**。
 *
 * 为什么必须分组：实测音色**不能跨模型混用**，用错会报
 * `InvalidParameter [cosyvoice:]Engine error [411]: TTS speak operation failed`。
 *
 * `endpoint` 决定调用哪个 API —— 两套端点互不兼容（实测）：
 *   - `multimodal`：旧端点（Qwen3-TTS 系列）
 *   - `audio-synth`：新端点（Qwen-Audio 系列，返回 output.audio.url）
 *
 * 音色写法为 `id:中文名`。
 */
const parseVoices = (list) => list.map((s) => {
  const i = s.indexOf(':');
  if (i < 0) return { id: s, label: s };
  return { id: s.slice(0, i), label: s.slice(i + 1) };
});

/** Qwen3-TTS 系列（经典 18 音色） */
const QWEN3_VOICES = [
  'Cherry:Cherry（女·亲和）', 'Serena:Serena（女·温柔）', 'Chelsie:Chelsie（女·沉稳）',
  'Jada:Jada（女·爽朗）', 'Sunny:Sunny（女·活泼）', 'Jennifer:Jennifer（女·成熟）',
  'Katerina:Katerina（女·磁性）', 'Ethan:Ethan（男·标准）', 'Dylan:Dylan（男·年轻）',
  'Nofish:Nofish（男·随性）', 'Ryan:Ryan（男·沉稳）', 'Aiden:Aiden（男·阳光）',
  'Elias:Elias（男·低沉）', 'Li:Li（男·清亮）', 'Marcus:Marcus（男·厚重）',
  'Roy:Roy（男·干练）', 'Peter:Peter（男·平和）', 'Eric:Eric（男·活泼）',
];

/** Qwen-Audio-3.1-TTS-Flash：68 个系统音色（含「乔小娇」） */
const AUDIO_31_FLASH_VOICES = [
  'longanhuan_v3.1:龙安欢', 'longanlingxin_v3.1:龙安灵心', 'longanfengyue_v3.1:龙安风悦',
  'xunanchuan_v3.1:许南川', 'yuxiaoyun_v3.1:于小云', 'qiaoxiaojiao_v3.1:乔小娇',
  'xiaxiaochen_v3.1:夏小晨', 'anmingyuan_v3.1:安明远', 'wenhuaiqing_v3.1:温怀清',
  'anxiaolan_v3.1:安小岚', 'xieshurou_v3.1:谢舒柔', 'baiqinglan_v3.1:白清岚',
  'xuyuyuan_v3.1:许玉远', 'anruorou_v3.1:安若柔', 'wenhuaizhi_v3.1:闻怀之',
  'xiaoxingzhi_v3.1:萧行之', 'guyunshu_v3.1:顾云舒', 'huozhuoshi_v3.1:霍拙石',
  'yeqinghe_v3.1:叶清禾', 'yunhuanhuan_v3.1:云欢欢', 'xuxiaoqiao_v3.1:徐小俏',
  'baianran_v3.1:白安然', 'xuyanchu_v3.1:许言初', 'yezhiqing_v3.1:叶知晴',
  'andi_v3.1:安迪', 'anyuqing_v3.1:安语晴', 'Emily_v3.1:Emily', 'Luna_v3.1:Luna',
  'Eric_v3.1:Eric', 'Luca_v3.1:Luca', 'Abby_v3.1:Abby', 'Annie_v3.1:Annie',
  'Ava_v3.1:Ava', 'Beth_v3.1:Beth', 'Betty_v3.1:Betty', 'Cally_v3.1:Cally',
  'Cindy_v3.1:Cindy', 'Donna_v3.1:Donna', 'Andy_v3.1:Andy', 'Brian_v3.1:Brian',
  'David_v3.1:David', 'longanyuanfei_v3.1:龙安元妃', 'longjielidou_v3.1:龙杰力豆',
  'longanlingxi_v3.1:龙安灵希', 'longhuohuo_v3.1:龙火火', 'longyingtao_v3.1:龙应桃',
  'longanya_v3.1:龙安雅', 'longwan_v3.1:龙婉', 'longxing_v3.1:龙星',
  'longhua_v3.1:龙华', 'longhan_v3.1:龙寒', 'longanzhi_v3.1:龙安智',
  'longzhe_v3.1:龙哲', 'longanyang_v3.1:龙安洋', 'libai_v3.1:李白',
  'longling_v3.1:龙铃', 'longniuniu_v3.1:龙牛牛', 'longshanshan_v3.1:龙闪闪',
  'longpaopao_v3.1:龙泡泡', 'loongstella_v3.1:loongstella', 'longyuan_v3.1:龙媛',
  'longmiao_v3.1:龙妙', 'longsanshu_v3.1:龙三叔', 'longanli_v3.1:龙安莉',
  'longanwen_v3.1:龙安温', 'longanlang_v3.1:龙安朗', 'longxiaoxia_v3.1:龙小夏',
  'longanchong_v3.1:龙安冲',
];

/** Qwen-Audio-3.1-TTS-Plus：4 个旗舰音色 */
const AUDIO_31_PLUS_VOICES = [
  'longanlingxin_v3.1:龙安灵心', 'xunanchuan_v3.1:许南川',
  'longanhuan_v3.1:龙安欢', 'longanfengyue_v3.1:龙安风悦',
];

/** Qwen-Audio-3.0-TTS-Flash：12 个实测可用音色 */
const AUDIO_30_FLASH_VOICES = [
  'longanfengyue:龙安风悦', 'longanyuanfei:龙安元妃', 'longanlingxi:龙安灵希',
  'longanxiaoxin:龙安小昕', 'loongmary:loongmary', 'loongjohn:loongJohn',
  'longanhuan_v3.6:龙安欢', 'longjielidou_v3.6:龙杰力豆', 'longpaopao_v3.6:龙泡泡',
  'longhuohuo_v3.6:龙火火', 'longchuanshu_v3.6:龙川叔', 'loongeva_v3.6:loongeva',
];

/** Qwen-Audio-3.0-TTS-Plus：4 个实测可用音色 */
const AUDIO_30_PLUS_VOICES = [
  'longanlingxin:龙安灵心', 'longanlufeng:龙安鲁风',
  'longanlingxi:龙安灵希', 'longanhuan_v3.6:龙安欢',
];

/** 阿里云 TTS 模型清单（每个模型带自己的音色表与端点） */
export const ALIYUN_MODELS = [
  {
    id: 'qwen3-tts-flash',
    label: 'Qwen3-TTS-Flash（经典）',
    endpoint: 'multimodal',
    voices: parseVoices(QWEN3_VOICES),
  },
  {
    id: 'qwen-audio-3.1-tts-flash',
    label: 'Qwen-Audio-3.1-TTS-Flash（音色最多，68 个）',
    endpoint: 'audio-synth',
    voices: parseVoices(AUDIO_31_FLASH_VOICES),
  },
  {
    id: 'qwen-audio-3.1-tts-plus',
    label: 'Qwen-Audio-3.1-TTS-Plus（旗舰音色）',
    endpoint: 'audio-synth',
    voices: parseVoices(AUDIO_31_PLUS_VOICES),
  },
  {
    id: 'qwen-audio-3.0-tts-flash',
    label: 'Qwen-Audio-3.0-TTS-Flash',
    endpoint: 'audio-synth',
    voices: parseVoices(AUDIO_30_FLASH_VOICES),
  },
  {
    id: 'qwen-audio-3.0-tts-plus',
    label: 'Qwen-Audio-3.0-TTS-Plus',
    endpoint: 'audio-synth',
    voices: parseVoices(AUDIO_30_PLUS_VOICES),
  },
];

/** 默认模型 */
export const DEFAULT_ALIYUN_MODEL = 'qwen3-tts-flash';

/** 兼容旧引用：默认模型（Qwen3-TTS）的音色表 */
export const ALIYUN_VOICES = ALIYUN_MODELS[0].voices;

/** 取某模型的元数据 */
export function aliyunModelInfo(model) {
  return ALIYUN_MODELS.find((m) => m.id === model) ?? null;
}

/** 这个模型走哪套端点（未知模型默认按新端点试） */
export function endpointForModel(model) {
  const info = aliyunModelInfo(model);
  if (info) return info.endpoint;
  return /^qwen-audio/i.test(String(model ?? '')) ? 'audio-synth' : 'multimodal';
}

/**
 * 校正「模型 + 音色」配对：音色不属于该模型时，回落到该模型第一个音色。
 * （实测跨模型混用会直接报错，所以这里必须兜住。）
 */
export function resolveVoice(model, voice) {
  const info = aliyunModelInfo(model);
  if (!info) return voice || ''; // 未知模型：不干预，交给服务端报错
  const wanted = String(voice ?? '').trim();
  if (wanted && info.voices.some((v) => v.id === wanted)) return wanted;
  return info.voices[0]?.id ?? '';
}

/** SAPI 语速 / 音量取值范围 */
export const RATE_MIN = -10;
export const RATE_MAX = 10;

/** 旧端点：Qwen3-TTS 系列（multimodal-generation） */
const ALIYUN_TTS_URL =
  'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

/** 新端点：Qwen-Audio 系列（audio/tts/SpeechSynthesizer，返回 output.audio.url） */
const ALIYUN_TTS_AUDIO_URL =
  'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer';

export class TtsError extends Error {
  constructor(message, { kind = 'unknown', detail = '' } = {}) {
    super(message);
    this.name = 'TtsError';
    this.kind = kind;
    this.detail = detail;
  }
}

/** 系统音色清单缓存（列音色要起一次 PowerShell，比较慢） */
let systemVoicesCache = null;

export class TtsClient {
  constructor(getConfig) {
    /** @type {() => any} */
    this.getConfig = getConfig;
  }

  get cfg() {
    return this.getConfig().tts ?? {};
  }

  /** 当前引擎是否可用 */
  async available() {
    const engine = this.cfg.engine ?? 'system';
    if (engine === 'aliyun') {
      return { ok: true, engine, reason: '' };
    }
    if (process.platform !== 'win32') {
      return { ok: false, engine, reason: '系统语音合成目前仅支持 Windows' };
    }
    return { ok: true, engine, reason: '' };
  }

  /** 列出系统已安装的语音（Windows SAPI） */
  async listSystemVoices() {
    if (systemVoicesCache) return systemVoicesCache;
    if (process.platform !== 'win32') return [];

    const script = [
      'Add-Type -AssemblyName System.Speech',
      '$sp = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      // 用制表符分隔，避免与名称里的字符冲突
      '$sp.GetInstalledVoices() | ForEach-Object { $i = $_.VoiceInfo; "$($i.Name)`t$($i.Culture.Name)`t$($i.Gender)" }',
      '$sp.Dispose()',
    ].join('\n');

    try {
      const stdout = await runPowerShell(script, 30000);
      const voices = [];
      for (const line of stdout.split(/\r?\n/)) {
        const [name, culture, gender] = line.split('\t');
        if (!name) continue;
        voices.push({
          id: name.trim(),
          label: `${name.trim()}（${gender === 'Female' ? '女' : gender === 'Male' ? '男' : '?'}·${(culture || '').trim()}）`,
          culture: (culture || '').trim(),
          gender: (gender || '').trim(),
        });
      }
      systemVoicesCache = voices;
      return voices;
    } catch (err) {
      throw new TtsError(`读取系统音色失败：${err?.message ?? err}`, { kind: 'system-tts' });
    }
  }

  /**
   * 合成语音，返回可直接发送给 QQ 的 SILK。
   * @param {string} text
   * @param {{ engine?: string, voice?: string, rate?: number, volume?: number, model?: string }} [options]
   * @returns {Promise<{ silk: Buffer, format: 'silk', durationMs: number, bytes: number, engine: string, voice: string, sourceBytes: number }>}
   */
  async synthesize(text, options = {}) {
    const clean = normalizeText(text);
    if (!clean) throw new TtsError('要合成的文本为空', { kind: 'bad-input' });

    const cfg = this.cfg;
    const maxChars = Number(cfg.maxChars) > 0 ? Number(cfg.maxChars) : 200;
    if (clean.length > maxChars) {
      throw new TtsError(`文本过长（${clean.length} 字，上限 ${maxChars} 字）`, { kind: 'too-long' });
    }

    const engine = options.engine ?? cfg.engine ?? 'system';

    // ── 1. 先合成成 WAV / MP3 字节
    let audio;
    let voice;
    if (engine === 'aliyun') {
      voice = options.voice ?? cfg.aliyunVoice ?? '';
      audio = await this.#synthesizeAliyun(clean, {
        voice,
        model: options.model ?? cfg.aliyunModel ?? DEFAULT_ALIYUN_MODEL,
      });
    } else if (engine === 'system') {
      if (process.platform !== 'win32') {
        throw new TtsError('系统语音合成目前仅支持 Windows', { kind: 'system-tts' });
      }
      voice = options.voice ?? cfg.systemVoice ?? '';
      audio = await this.#synthesizeSystem(clean, {
        voice,
        rate: options.rate ?? cfg.rate ?? 0,
        volume: options.volume ?? cfg.volume ?? 100,
      });
    } else {
      throw new TtsError(`未知的语音引擎：${engine}`, { kind: 'bad-input' });
    }

    // ── 2. 转成 SILK（QQ 语音唯一接受的格式）
    const silk = await toSilk(audio.buffer, audio.format);

    return {
      silk: silk.buffer,
      format: 'silk',
      durationMs: silk.duration,
      bytes: silk.buffer.length,
      sourceBytes: audio.buffer.length,
      engine,
      // 用实际合成时用的音色：不匹配时程序会自动兜底，值可能与配置不同
      voice: audio.voice || voice || '（系统默认）',
    };
  }

  /** 按引擎合成原始音频（WAV/MP3），供试听使用。不转 SILK。 */
  async preview(text, options = {}) {
    const clean = normalizeText(text) || '你好，这是一段试听语音。';
    const cfg = this.cfg;
    const engine = options.engine ?? cfg.engine ?? 'system';

    if (engine === 'aliyun') {
      const voice = options.voice ?? cfg.aliyunVoice ?? '';
      const audio = await this.#synthesizeAliyun(clean, {
        voice,
        model: options.model ?? cfg.aliyunModel ?? DEFAULT_ALIYUN_MODEL,
      });
      return { buffer: audio.buffer, format: audio.format, engine, voice };
    }

    if (process.platform !== 'win32') {
      throw new TtsError('系统语音合成目前仅支持 Windows', { kind: 'system-tts' });
    }
    const voice = options.voice ?? cfg.systemVoice ?? '';
    const audio = await this.#synthesizeSystem(clean, {
      voice,
      rate: options.rate ?? cfg.rate ?? 0,
      volume: options.volume ?? cfg.volume ?? 100,
    });
    return { buffer: audio.buffer, format: audio.format, engine, voice: voice || '（系统默认）' };
  }

  /** Windows SAPI：文本 → WAV */
  async #synthesizeSystem(text, { voice, rate, volume }) {
    const outPath = path.join(os.tmpdir(), `qqbot-tts-${randomUUID()}.wav`);
    const escaped = (s) => String(s).replace(/'/g, "''");

    const lines = [
      'Add-Type -AssemblyName System.Speech',
      '$ErrorActionPreference = "Stop"',
      '$sp = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    ];
    if (voice) lines.push(`$sp.SelectVoice('${escaped(voice)}')`);
    lines.push(`$sp.Rate = ${clampInt(rate, RATE_MIN, RATE_MAX, 0)}`);
    lines.push(`$sp.Volume = ${clampInt(volume, 0, 100, 100)}`);
    lines.push(`$sp.SetOutputToWaveFile('${escaped(outPath)}')`);
    lines.push(`$sp.Speak('${escaped(text)}')`);
    lines.push('$sp.Dispose()');
    lines.push('Write-Output "OK"');

    try {
      await runPowerShell(lines.join('\n'), 60000);
    } catch (err) {
      safeUnlink(outPath);
      const message = err?.message ?? String(err);
      // PowerShell 的报错文案有多种：Cannot find voice / No matching voice / voice was disabled
      if (/voice/i.test(message) && /(cannot|no matching|not installed|disabled|not found)/i.test(message)) {
        throw new TtsError(`系统语音「${voice}」不可用，请在设置里重新选择`, { kind: 'voice-not-found', detail: message });
      }
      throw new TtsError(`系统语音合成失败：${message}`, { kind: 'system-tts', detail: message });
    }

    try {
      const buffer = fs.readFileSync(outPath);
      if (buffer.length <= 44) throw new Error('生成的音频为空');
      return { buffer, format: 'wav' };
    } catch (err) {
      throw new TtsError(`读取合成结果失败：${err?.message ?? err}`, { kind: 'system-tts' });
    } finally {
      safeUnlink(outPath);
    }
  }

  /** 阿里云 TTS：文本 → WAV（返回临时 URL，需再下载） */
  async #synthesizeAliyun(text, { voice, model }) {
    const cfg = this.getConfig();
    const apiKey = String(cfg.aliyun?.apiKey ?? '').trim() || String(cfg.ai?.apiKey ?? '').trim();
    if (!apiKey) {
      throw new TtsError('阿里云语音需要 API Key，请在「设置 → 语音与图像」填写阿里云独立密钥，或配置默认 AI 提供商密钥', { kind: 'not-configured' });
    }

    const endpoint = endpointForModel(model);
    // 音色必须属于所选模型，否则服务端会直接报错（实测）
    const safeVoice = resolveVoice(model, voice);

    const isNew = endpoint === 'audio-synth';
    const url = isNew ? ALIYUN_TTS_AUDIO_URL : ALIYUN_TTS_URL;
    const body = isNew
      // 新端点：text 直接放在 input 里，音色与格式放 parameters
      ? { model, input: { text }, parameters: { voice: safeVoice, format: 'wav', sample_rate: SILK_SAMPLE_RATE } }
      // 旧端点：音色与文本同级放在 input
      : { model, input: { text, voice: safeVoice } };

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (err) {
      throw new TtsError(`连接阿里云语音服务失败：${err?.message ?? err}`, { kind: 'network' });
    }

    const raw = await res.text().catch(() => '');
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new TtsError(`阿里云语音返回了非 JSON 内容`, { kind: 'protocol', detail: raw.slice(0, 300) });
    }

    if (!res.ok) {
      const code = json?.code ?? `HTTP ${res.status}`;
      const message = json?.message ?? '';
      if (String(code).includes('Throttling') || res.status === 429) {
        throw new TtsError('阿里云语音触发限流，请稍后再试', { kind: 'rate-limit', detail: message });
      }
      // 音色不属于该模型（实测报错形如 `[cosyvoice:]Engine error [411]: TTS speak operation failed`）
      if (/Engine error \[411\]|speak operation failed/i.test(message)) {
        throw new TtsError(
          `阿里云音色「${safeVoice}」不适用于模型「${model}」，请在控制台重新选择音色`,
          { kind: 'voice-not-found', detail: message },
        );
      }
      if (/voice/i.test(message)) {
        throw new TtsError(`阿里云音色「${safeVoice}」不可用：${message}`, { kind: 'voice-not-found', detail: message });
      }
      if (/url error/i.test(message)) {
        throw new TtsError(`阿里云语音模型「${model}」的调用端点不对（该模型不支持这个接口）`, { kind: 'endpoint', detail: message });
      }
      if (/Model not exist/i.test(message)) {
        throw new TtsError(`阿里云语音模型「${model}」不可用（账号可能未开通）`, { kind: 'model-not-found', detail: message });
      }
      throw new TtsError(`阿里云语音合成失败：${message || code}`, { kind: 'aliyun', detail: raw.slice(0, 300) });
    }

    const audioUrl = json?.output?.audio?.url;
    if (!audioUrl) {
      // 有些返回会把音频直接放在 data 里
      const inline = json?.output?.audio?.data;
      if (inline) {
        const buffer = Buffer.from(inline, 'base64');
        if (buffer.length > 0) return { buffer, format: sniffAudioFormat(buffer), voice: safeVoice };
      }
      throw new TtsError('阿里云语音没有返回音频地址', { kind: 'protocol', detail: raw.slice(0, 300) });
    }

    // 下载音频
    let audioRes;
    try {
      audioRes = await fetch(audioUrl, { signal: AbortSignal.timeout(60000) });
    } catch (err) {
      throw new TtsError(`下载阿里云语音失败：${err?.message ?? err}`, { kind: 'network' });
    }
    if (!audioRes.ok) {
      throw new TtsError(`下载阿里云语音失败：HTTP ${audioRes.status}`, { kind: 'network' });
    }

    const buffer = Buffer.from(await audioRes.arrayBuffer());
    if (buffer.length === 0) {
      throw new TtsError('阿里云语音返回了空音频', { kind: 'protocol' });
    }
    // 回传实际使用的音色：可能与请求的不同（不匹配时会自动兜底）
    return { buffer, format: sniffAudioFormat(buffer), voice: safeVoice };
  }
}

// ---------------------------------------------------------------- SILK 转换

/**
 * 把 WAV / MP3 字节转成 SILK。
 * 用官方 SDK 的音频工具链，与它自身发送语音时走的是同一套逻辑。
 *
 * @param {Buffer} buffer 音频字节
 * @param {string} [format] 强制指定格式（默认按文件头嗅探）
 * @param {{ maxDurationSec?: number }} [options]
 *   maxDurationSec：只编码前 N 秒。QQ 的语音消息有时长上限，
 *   整首歌会被平台拒绝（"上传音频时长超过限制"）。
 *   截断必须在**编码前**对 PCM 做，否则白编码整首、耗时又占内存。
 */
export async function toSilk(buffer, format, options = {}) {
  const kind = format ?? sniffAudioFormat(buffer);

  let pcm;
  let sampleRate = SILK_SAMPLE_RATE;

  if (kind === 'wav') {
    // SDK 的 WAV 解析（会处理 fmt/data 块）
    pcm = parseWavFallback(buffer);
    if (!pcm) {
      // 回退：手动解析
      const parsed = parseWavManually(buffer);
      pcm = parsed?.pcm;
      sampleRate = parsed?.sampleRate ?? SILK_SAMPLE_RATE;
    } else {
      sampleRate = readWavSampleRate(buffer) ?? SILK_SAMPLE_RATE;
    }
  } else if (kind === 'mp3') {
    try {
      pcm = Buffer.from(await wasmDecodeMp3ToPCM(new Uint8Array(buffer), SILK_SAMPLE_RATE));
      sampleRate = SILK_SAMPLE_RATE;
    } catch (err) {
      throw new TtsError(`MP3 解码失败：${err?.message ?? err}`, { kind: 'transcode' });
    }
  } else {
    throw new TtsError(`不支持的音频格式（${kind || '未知'}）`, { kind: 'transcode' });
  }

  if (!pcm || pcm.length === 0) {
    throw new TtsError('音频解码后没有数据', { kind: 'transcode' });
  }

  // 关键：SILK 是 24kHz 规格，采样率不一致会让音频变调。
  // 例如系统 TTS 输出 22050Hz，若按原采样率编码、解码时按 24000 解，
  // 语音会被拉长变调，对方听不清、ASR 也识别不出。这里统一重采样到 24000。
  if (sampleRate !== SILK_SAMPLE_RATE) {
    pcm = resamplePcm16(pcm, sampleRate, SILK_SAMPLE_RATE);
    sampleRate = SILK_SAMPLE_RATE;
  }

  // 时长截断：16bit 单声道 → 每秒 sampleRate * 2 字节
  const maxSec = Number(options.maxDurationSec);
  let truncated = false;
  let originalSec = (pcm.length / 2) / sampleRate;

  if (Number.isFinite(maxSec) && maxSec > 0) {
    const maxBytes = Math.floor(maxSec * sampleRate * 2);
    if (pcm.length > maxBytes) {
      pcm = Buffer.from(pcm.subarray(0, maxBytes));
      truncated = true;
    }
  }

  try {
    const result = await pcmToSilk(Buffer.from(pcm), sampleRate);
    if (!result.silkBuffer || result.silkBuffer.length === 0) {
      throw new Error('SILK 编码结果为空');
    }
    return {
      buffer: result.silkBuffer,
      duration: result.duration ?? 0,
      // 供调用方判断是否被截断（要据此提示用户）
      truncated,
      originalSec: Math.round(originalSec * 10) / 10,
    };
  } catch (err) {
    throw new TtsError(
      `SILK 编码失败：${err?.message ?? err}（可安装 ffmpeg 以提升兼容性）`,
      { kind: 'transcode', detail: String(err?.message ?? err) },
    );
  }
}

/** SILK 的采样率规格（QQ 平台与 silk-wasm 都以 24kHz 为准） */
export const SILK_SAMPLE_RATE = 24000;

/**
 * 16bit 单声道 PCM 线性插值重采样。
 * 采样率不匹配会导致音频变调（发出去的语音难听、ASR 识别失败）。
 */
export function resamplePcm16(pcm, fromRate, toRate) {
  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    return pcm;
  }
  if (fromRate === toRate) return pcm;

  const inSamples = Math.floor(pcm.length / 2);
  if (inSamples === 0) return pcm;

  const ratio = toRate / fromRate;
  const outSamples = Math.max(1, Math.round(inSamples * ratio));
  const out = Buffer.alloc(outSamples * 2);

  for (let i = 0; i < outSamples; i += 1) {
    const srcPos = i / ratio;
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(i0 + 1, inSamples - 1);
    const frac = srcPos - i0;

    const s0 = pcm.readInt16LE(Math.min(i0, inSamples - 1) * 2);
    const s1 = pcm.readInt16LE(i1 * 2);
    const value = Math.round(s0 + (s1 - s0) * frac);

    out.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
  }

  return out;
}

/**
 * 把 SILK 还原成 WAV（浏览器放不了 SILK，用于控制台里试听/回放）。
 * 与 toSilk 相反的方向，同样复用官方 SDK 的音频工具链。
 */
export async function silkToWav(silkBuffer) {
  if (!Buffer.isBuffer(silkBuffer) || silkBuffer.length === 0) {
    throw new TtsError('SILK 内容为空', { kind: 'transcode' });
  }
  try {
    const { decode, isSilk } = await import('silk-wasm');
    // 注意：只剥 AMR 头，**不要**剥 '#!SILK_V3' 头 ——
    // silk-wasm 的 decode 期望的正是带该头的完整数据（与官方 SDK 行为一致）
    const stripped = stripAmrOnly(silkBuffer);
    const raw = new Uint8Array(stripped.buffer, stripped.byteOffset, stripped.byteLength);

    if (typeof isSilk === 'function' && !isSilk(raw)) {
      throw new TtsError('内容不是可识别的 SILK', { kind: 'transcode' });
    }

    const sampleRate = 24000;
    const result = await decode(raw, sampleRate);
    const pcm = Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength);
    return { wav: pcmToWavBuffer(pcm, sampleRate), durationMs: result.duration ?? 0 };
  } catch (err) {
    if (err instanceof TtsError) throw err;
    throw new TtsError(`SILK 转 WAV 失败：${err?.message ?? err}`, { kind: 'transcode' });
  }
}

/** 只剥 AMR 头（'#!AMR\n'），SILK 自身的数据头必须保留 */
function stripAmrOnly(buf) {
  const AMR = Buffer.from('#!AMR\n', 'ascii');
  if (buf.length > 6 && buf.subarray(0, 6).equals(AMR)) {
    return buf.subarray(6);
  }
  return buf;
}

/** 把 s16le PCM 包成标准 WAV */
function pcmToWavBuffer(pcm, sampleRate) {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);           // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 按文件头判断音频格式 */
export function sniffAudioFormat(buffer) {
  if (buffer.length < 12) return '';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WAVE') return 'wav';
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3';
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3';
  if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac';
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (buffer.subarray(0, 4).toString('ascii') === '#!SI') return 'silk';
  return '';
}

function readWavSampleRate(buffer) {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ') return buffer.readUInt32LE(offset + 12);
    offset += 8 + size + (size % 2);
  }
  return null;
}

function parseWavManually(buffer) {
  let offset = 12;
  let sampleRate = 24000;
  while (offset + 8 <= buffer.length) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ') sampleRate = buffer.readUInt32LE(offset + 12);
    if (id === 'data') {
      return { pcm: buffer.subarray(offset + 8, offset + 8 + size), sampleRate };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

// ---------------------------------------------------------------- 工具

/** 通过 -EncodedCommand 调 PowerShell，彻底避开中文编码问题 */
function runPowerShell(script, timeoutMs) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          // PowerShell 会把错误包成 CLIXML，这里抽出可读部分，避免用户看到一堆 XML
          const detail = cleanPowerShellError(stderr || err.message);
          reject(new Error(detail));
          return;
        }
        resolve(String(stdout ?? ''));
      },
    );
  });
}

/** 从 PowerShell 的 CLIXML 包装里提取可读的错误信息 */
export function cleanPowerShellError(raw) {
  const text = String(raw ?? '');
  // 优先取 <S S="Error">...</S> 里的内容
  const parts = [];
  const re = /<S S="Error">([\s\S]*?)<\/S>/g;
  for (const m of text.matchAll(re)) {
    parts.push(m[1]);
  }
  let body = parts.length > 0 ? parts.join('') : text;
  // 还原 CLIXML 的换行转义
  body = body.replace(/_x000D__x000A_/g, '\n').replace(/_x000D_/g, '\r');
  // 去掉嵌套的 CLIXML 标记与无关噪音
  body = body
    .replace(/<[^>]+>/g, '')
    .replace(/#<\s*CLIXML/g, '')
    .replace(/^\s*\+.*$/gm, '')            // 去掉 PowerShell 的源代码指引行
    .replace(/\s+/g, ' ')
    .trim();
  return body.slice(0, 300) || 'PowerShell 执行失败';
}

function normalizeText(text) {
  return String(text ?? '')
    // 去掉不能朗读的标记（链接、@、表情占位等）
    .replace(/https?:\/\/\S+/g, '')
    .replace(/<@!?[^>]*>/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch { /* 忽略 */ }
}

/** 给用户看的简短中文提示 */
export function describeTtsError(err) {
  const kind = typeof err?.kind === 'string' ? err.kind : '';
  switch (kind) {
    case 'bad-input':
      return '没有可朗读的内容。';
    case 'too-long':
      return '这段话太长了，我读不完，还是打字给你吧。';
    case 'not-configured':
      return '语音还没配置好（缺少 API Key）。';
    case 'voice-not-found':
      return '所选音色不可用，请在控制台换一个。';
    case 'model-not-found':
      return '语音模型未开通，请在控制台换一个或联系平台开通。';
    case 'rate-limit':
      return '语音服务忙，稍后再试。';
    case 'network':
      return '连不上语音服务，稍后再试。';
    case 'transcode':
      return '语音编码失败（可安装 ffmpeg 提升兼容性）。';
    default:
      return '语音发送失败，请看控制台日志。';
  }
}