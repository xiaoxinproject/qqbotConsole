/**
 * 点歌 / 翻唱插件。
 *
 * 原理参考
 * ────────
 * 借鉴了 AstrBot 的 matsuko_cover 插件（点歌 → 选音色 → 转换 → 发送音频）的
 * 交互思路，但**换了实现方式**：原插件依赖自建的 RVC/SVC（Gradio）推理服务，
 * 这里不做音色克隆，改成两条零依赖的路径：
 *
 *   点歌 —— 搜到原曲，直接把 mp3 转成 SILK 发出去
 *   翻唱 —— 取歌词，用机器人**当前配置的音色**（系统 SAPI / 阿里云 TTS）唱出来
 *
 * 这样不需要部署任何推理服务、不需要显卡，装好就能用；
 * 代价是「翻唱」是合成音色朗读歌词，不是真正的声线克隆。
 *
 * 音源
 * ────
 * 使用网易云音乐的公开接口（搜索 / 歌词 / 外链跳转）。
 * 这些是网页端在用的接口，随时可能变化；失败时给可读提示，不阻塞机器人。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * 配置文件路径。
 *
 * 允许用 QQBOT_SONG_CONFIG 覆盖 —— 测试需要它：自动化测试会改
 * rvcBaseUrl 等字段来验证双轨逻辑，不能去动用户真实的 config.json。
 */
const CONFIG_FILE = process.env.QQBOT_SONG_CONFIG
  ? path.resolve(process.env.QQBOT_SONG_CONFIG)
  : path.join(HERE, 'config.json');

/** 请求头：不带 UA 会被网易云挡掉 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const HEADERS = { 'user-agent': UA, referer: 'https://music.163.com/' };

/** 默认配置（可被 config.json 覆盖） */
const DEFAULTS = {
  /** 翻唱最多唱多少字（TTS 太长会很慢，且 QQ 语音有上限） */
  coverMaxChars: 120,
  /** 一次最多候选几首 */
  searchLimit: 5,
  /** 点歌音频最大体积（MB），超过就不发（转码也慢） */
  maxAudioMB: 16,
  /** 下载与接口超时（毫秒） */
  timeoutMs: 25000,
  /** 翻唱时把歌词连起来用的分隔符 */
  joiner: '，',

  // ── 翻唱音色转换（RVC / SVC）
  //
  // 为什么需要它：TTS 只会把歌词平铺念出来，没有旋律。真正的「翻唱」
  // 必须保留原唱的音高曲线与节奏，只替换音色 —— 那是 voice conversion
  // （RVC / SVC / so-vits-svc 这类），不是 TTS。
  //
  // 插件本身不做推理（那要 torch + 几 GB 模型），而是调一个本地推理服务。
  // 服务不可用时降级为 TTS 念词，并明确告诉用户原因。
  /** 推理服务地址，如 http://127.0.0.1:6767 ；留空 = 只用 TTS 念词 */
  rvcBaseUrl: '',
  /** 音色标识（服务端 /voices 列出的 id 或模型名） */
  rvcVoice: '',
  /**
   * 零样本参考音频的本地路径。
   * 走零样本方案（如 SoulX-SVCVC）时可给一段 10~30 秒的清唱/说话音频，
   * 服务端据此克隆音色，不需要预先训练 .pth 模型。
   * 留空则用 rvcVoice 指定的已有音色。
   */
  rvcReferenceAudio: '',
  /** 升降调（半音）。RVC/SVC 范围 -12~12，SoulX-SVCVC 可到 -36~36 */
  rvcPitchShift: 0,
  /**
   * 推理超时（毫秒）。人声分离 + 变声 + 混音很慢，
   * 8GB 显卡上翻唱 60 秒通常要 30~90 秒，所以默认给足 5 分钟。
   */
  rvcTimeoutMs: 300000,
  /** 服务不可用时是否回退到 TTS 念词（否则直接报错） */
  rvcFallbackToTts: true,
};

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULTS };
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    // 配置写坏了也用默认值，不让插件因此不可用
    return { ...DEFAULTS };
  }
}

/** 带超时的 fetch */
async function fetchWithTimeout(url, { timeoutMs = 25000, redirect = 'follow' } = {}) {
  return fetch(url, {
    headers: HEADERS,
    redirect,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * 搜索歌曲。
 * @returns {Promise<Array<{id:number|string, name:string, artists:string, album:string}>>}
 */
async function searchSongs(keyword, limit = 5, timeoutMs = 25000) {
  const q = String(keyword ?? '').trim();
  if (!q) return [];

  const url = 'https://music.163.com/api/search/get/web'
    + `?csrf_token=&s=${encodeURIComponent(q)}&type=1&offset=0&total=true&limit=${limit}`;

  const res = await fetchWithTimeout(url, { timeoutMs });
  if (!res.ok) throw new Error(`搜索失败（HTTP ${res.status}）`);

  const json = await res.json();
  const songs = json?.result?.songs;
  if (!Array.isArray(songs)) return [];

  return songs.map((s) => ({
    id: s.id,
    name: String(s.name ?? '').trim(),
    artists: (s.artists ?? []).map((a) => a.name).filter(Boolean).join('/'),
    album: String(s.album?.name ?? '').trim(),
  }));
}

/**
 * 取歌词（原始 LRC，含时间轴）。
 */
async function fetchLyric(songId, timeoutMs = 25000) {
  const url = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(songId)}&lv=-1&tv=-1`;
  const res = await fetchWithTimeout(url, { timeoutMs });
  if (!res.ok) throw new Error(`取歌词失败（HTTP ${res.status}）`);
  const json = await res.json();
  return String(json?.lrc?.lyric ?? '');
}

/**
 * 清洗 LRC：去时间轴、去制作信息、去空行。
 * @returns {string[]} 逐句歌词
 */
function cleanLyric(raw) {
  const metaPattern = /^(作词|作曲|编曲|制作人|混音|母带|录音|出品|监制|统筹|发行|OP|SP|词|曲)\s*[:：]/i;

  return String(raw ?? '')
    .split('\n')
    .map((line) => line
      // 去掉 [00:12.345] 这类时间轴（可能一行多个）
      .replace(/\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '')
      .trim())
    .filter(Boolean)
    // 去掉「作词 : xxx」这类元信息行
    .filter((line) => !metaPattern.test(line))
    // 跳过纯符号行
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
}

/**
 * 取歌曲音频。
 * 走外链跳转接口，最终会 302 到 CDN 上的真实 mp3。
 */
async function fetchAudio(songId, timeoutMs = 25000) {
  const url = `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(songId)}.mp3`;
  const res = await fetchWithTimeout(url, { timeoutMs });

  if (!res.ok) throw new Error(`获取音频失败（HTTP ${res.status}）`);

  const type = res.headers.get('content-type') ?? '';
  const buf = Buffer.from(await res.arrayBuffer());

  // 这个接口在歌曲受限时不会报错，而是返回一个极小的占位内容
  if (buf.length < 50 * 1024) {
    throw new Error('这首歌拿不到音频（可能因为版权限制或无版权）');
  }
  if (!type.includes('audio') && !type.includes('octet-stream')) {
    throw new Error(`拿到的不是音频（${type || '未知类型'}）`);
  }

  return buf;
}

/** 按字数截取歌词（不切断句子） */
function takeLyricWithin(lines, maxChars, joiner) {
  const picked = [];
  let used = 0;

  for (const line of lines) {
    // 单句太长就跳过，避免一句话就把额度用光
    if (line.length > maxChars) continue;
    if (used + line.length + joiner.length > maxChars) break;
    picked.push(line);
    used += line.length + joiner.length;
  }

  return picked.join(joiner);
}

/** 拼一个好看的搜索结果列表 */
function formatSongList(songs) {
  return songs
    .map((s, i) => `${i + 1}. ${s.name}${s.artists ? ` — ${s.artists}` : ''}`)
    .join('\n');
}

export default {
  name: 'song-cover',
  version: '1.2.0',
  description: '点歌与翻唱：有音色转换服务时保留原唱调子只换音色（真翻唱），否则降级为朗读歌词；也可发送原唱音频',
  author: 'qqbot-console',

  commands: [
    {
      // 默认行为改成「翻唱」：用户说「点歌」是想听机器人唱，
      // 而不是听原唱。想要原唱用 /原唱。
      name: '/点歌',
      aliases: ['/点播', '/song', '/唱'],
      description: '用机器人的音色唱一段（想要原唱请用 /原唱）',
      handler: async (ctx) => {
        const cfg = loadConfig();
        const keyword = String(ctx.arg ?? '').trim();

        if (!keyword) {
          await ctx.reply(
            '用法：/点歌 歌曲名\n'
            + '会用当前设置的音色把歌词唱出来。\n'
            + '想听原唱请用：/原唱 歌曲名',
          );
          return;
        }

        await ctx.reply(`准备唱「${keyword}」…`);

        let songs;
        try {
          songs = await searchSongs(keyword, cfg.searchLimit, cfg.timeoutMs);
        } catch (err) {
          await ctx.reply(`搜索失败：${err?.message ?? err}`);
          return;
        }

        if (songs.length === 0) {
          await ctx.reply(`没找到「${keyword}」，换个关键词试试。`);
          return;
        }

        await singSong(ctx, songs[0], cfg);
      },
    },

    {
      // 原唱：直接发网易云的 mp3
      name: '/原唱',
      aliases: ['/原曲', '/original'],
      description: '发送歌曲原唱音频',
      handler: async (ctx) => {
        const cfg = loadConfig();
        const keyword = String(ctx.arg ?? '').trim();

        if (!keyword) {
          await ctx.reply('用法：/原唱 歌曲名\n例如：/原唱 晴天');
          return;
        }

        await ctx.reply(`正在找「${keyword}」的原唱…`);

        let songs;
        try {
          songs = await searchSongs(keyword, cfg.searchLimit, cfg.timeoutMs);
        } catch (err) {
          await ctx.reply(`搜索失败：${err?.message ?? err}`);
          return;
        }

        if (songs.length === 0) {
          await ctx.reply(`没找到「${keyword}」，换个关键词试试。`);
          return;
        }

        const song = songs[0];
        const label = `${song.name}${song.artists ? ` - ${song.artists}` : ''}`;

        let audio;
        try {
          audio = await fetchAudio(song.id, cfg.timeoutMs);
        } catch (err) {
          // 第一首拿不到就试下一首，避免「明明搜到了却发不出」
          const fallback = songs[1];
          if (fallback) {
            try {
              audio = await fetchAudio(fallback.id, cfg.timeoutMs);
              await ctx.reply(`${label} 拿不到音频，换成下一首。`);
              return await sendSong(ctx, fallback, audio, cfg);
            } catch { /* 落到下面的提示 */ }
          }
          await ctx.reply(`「${label}」拿不到音频：${err?.message ?? err}`);
          return;
        }

        await sendSong(ctx, song, audio, cfg);
      },
    },

    {
      name: '/翻唱',
      aliases: ['/cover'],
      description: '用机器人的音色把歌词唱出来（与 /点歌 相同）',
      handler: async (ctx) => {
        const cfg = loadConfig();
        const keyword = String(ctx.arg ?? '').trim();

        if (!keyword) {
          await ctx.reply('用法：/翻唱 歌曲名\n会用当前配置的音色把歌词唱出来（不是声线克隆）。');
          return;
        }

        await ctx.reply(`准备唱「${keyword}」…`);

        let songs;
        try {
          songs = await searchSongs(keyword, cfg.searchLimit, cfg.timeoutMs);
        } catch (err) {
          await ctx.reply(`搜索失败：${err?.message ?? err}`);
          return;
        }

        if (songs.length === 0) {
          await ctx.reply(`没找到「${keyword}」。`);
          return;
        }

        await singSong(ctx, songs[0], cfg);
      },
    },

    {
      name: '/歌词',
      aliases: ['/lyric'],
      description: '查看歌词',
      handler: async (ctx) => {
        const cfg = loadConfig();
        const keyword = String(ctx.arg ?? '').trim();

        if (!keyword) {
          await ctx.reply('用法：/歌词 歌曲名');
          return;
        }

        let songs;
        try {
          songs = await searchSongs(keyword, cfg.searchLimit, cfg.timeoutMs);
        } catch (err) {
          await ctx.reply(`搜索失败：${err?.message ?? err}`);
          return;
        }

        if (songs.length === 0) {
          await ctx.reply(`没找到「${keyword}」。`);
          return;
        }

        const song = songs[0];
        let lines;
        try {
          const raw = await fetchLyric(song.id, cfg.timeoutMs);
          lines = cleanLyric(raw);
        } catch (err) {
          await ctx.reply(`取歌词失败：${err?.message ?? err}`);
          return;
        }

        if (lines.length === 0) {
          await ctx.reply(`「${song.name}」没有歌词。`);
          return;
        }

        // 一次别刷屏，先给开头部分
        const head = lines.slice(0, 12).join('\n');
        const more = lines.length > 12 ? `\n…（共 ${lines.length} 句）` : '';
        await ctx.reply(`${song.name}${song.artists ? ` - ${song.artists}` : ''}\n\n${head}${more}`);
      },
    },

    {
      // 排障用：翻唱不对时，用户第一个该问的是「到底走的是哪条路」
      name: '/翻唱状态',
      aliases: ['/coverstatus'],
      description: '检查音色转换服务是否可用（翻唱只会念词时用它排查）',
      handler: async (ctx) => {
        const cfg = loadConfig();
        const lines = [];

        if (!cfg.rvcBaseUrl) {
          lines.push('音色转换：**未配置**');
          lines.push('');
          lines.push('当前 /翻唱 与 /点歌 都是「TTS 念词」—— 只会把歌词平铺读出来，');
          lines.push('没有旋律，所以听起来不像唱歌。');
          lines.push('');
          lines.push('要真正跟着调子唱，需要：');
          lines.push('1. 在本地起一个音色转换服务（RVC / SVC / so-vits-svc 这类）');
          lines.push('2. 在本插件 config.json 里填 rvcBaseUrl 与 rvcVoice');
          lines.push('');
          lines.push('原理：TTS 是「文字→语音」，它不知道旋律；');
          lines.push('RVC/SVC 是「语音→语音」，保留原唱的音高与节奏，只换音色。');
          await ctx.reply(lines.join('\n'));
          return;
        }

        lines.push(`音色转换服务：${cfg.rvcBaseUrl}`);
        lines.push(`音色：${cfg.rvcVoice || '（未指定）'}`);
        lines.push(`升降调：${cfg.rvcPitchShift ?? 0} 半音`);
        if (cfg.rvcReferenceAudio) {
          lines.push(`参考音频：${cfg.rvcReferenceAudio}`);
        }
        lines.push('');

        const probe = await probeRvcService(cfg.rvcBaseUrl);
        if (probe.ok) {
          lines.push('✓ 服务就绪，/翻唱 会走真·音色转换');
          if (probe.voices?.length) {
            const names = probe.voices
              .slice(0, 10)
              .map((v) => (typeof v === 'string' ? v : (v.name || v.id)))
              .filter(Boolean);
            lines.push(`可用音色（${probe.voices.length} 个）：${names.join('、')}${probe.voices.length > 10 ? ' …' : ''}`);
          }
        } else {
          lines.push(`✗ 服务不可用：${probe.error}`);
          lines.push('');
          lines.push(cfg.rvcFallbackToTts
            ? '/翻唱 会降级为「TTS 念词」，并且每次都会说明原因。'
            : '已关闭降级，/翻唱 会直接报错。');
          lines.push('');
          lines.push('常见原因：服务没启动、端口不对、模型未加载。');
        }

        await ctx.reply(lines.join('\n'));
      },
    },
  ],

  tools: [
    {
      definition: {
        type: 'function',
        function: {
          name: 'play_song',
          description: '用户想听某首歌、点名要某首歌时调用：搜索这首歌并「唱」出来。配置了音色转换服务时会保留原唱的音高与节奏只换音色（真正跟着调子）；否则降级为朗读歌词。keyword 传歌名（可带歌手）。',
          parameters: {
            type: 'object',
            properties: {
              keyword: { type: 'string', description: '歌名，例如「晴天」或「周杰伦 晴天」' },
            },
            required: ['keyword'],
          },
        },
      },
      handler: async (args, ctx) => {
        const cfg = loadConfig();
        const keyword = String(args?.keyword ?? '').trim();
        if (!keyword) return '没有给出歌名。';

        const songs = await searchSongs(keyword, cfg.searchLimit, cfg.timeoutMs);
        if (songs.length === 0) return `没搜到「${keyword}」。`;

        const song = songs[0];
        const label = `《${song.name}》${song.artists ? `（${song.artists}）` : ''}`;
        const ok = await singSong(ctx, song, cfg);
        return ok ? `已用机器人音色唱了${label}。` : `找到了${label}，但没能唱出来。`;
      },
    },

    {
      definition: {
        type: 'function',
        function: {
          name: 'play_original_song',
          description: '用户明确要听**原唱**（"我要听原唱""放原版""听歌手本人唱的"）时调用：搜索并发送原曲音频。',
          parameters: {
            type: 'object',
            properties: {
              keyword: { type: 'string', description: '歌名，例如「晴天」' },
            },
            required: ['keyword'],
          },
        },
      },
      handler: async (args, ctx) => {
        const cfg = loadConfig();
        const keyword = String(args?.keyword ?? '').trim();
        if (!keyword) return '没有给出歌名。';

        const songs = await searchSongs(keyword, cfg.searchLimit, cfg.timeoutMs);
        if (songs.length === 0) return `没搜到「${keyword}」。`;

        const song = songs[0];
        const label = `《${song.name}》${song.artists ? `（${song.artists}）` : ''}`;
        try {
          const audio = await fetchAudio(song.id, cfg.timeoutMs);
          const ok = await sendSong(ctx, song, audio, cfg);
          return ok ? `已发送原唱${label}。` : `找到了${label}但发送失败。`;
        } catch (err) {
          return `找到了${label}，但拿不到原唱音频：${err?.message ?? err}`;
        }
      },
    },
  ],

  hooks: {
    onLoad: (api) => {
      const cfg = loadConfig();
      api.log('info', `点歌插件已就绪（翻唱上限 ${cfg.coverMaxChars} 字，音源：网易云）`);
    },
  },
};

/**
 * ── 音色转换（RVC / SVC）客户端 ─────────────────────────────
 *
 * 为什么需要这一层
 * ────────────────
 * TTS 只会把文字平铺念出来，没有旋律。真正的翻唱必须保留**原唱的音高
 * 曲线与节奏**，只替换音色 —— 那是 voice conversion（RVC / SVC /
 * so-vits-svc 这类模型做的事），不是 TTS。
 *
 * 参考实现是 AstrBot 的 matsuko_cover：它用 Gradio client 调本地推理
 * 服务的 /convert，参数含歌曲、音色、target_separation、pitch_shift 等。
 *
 * 本插件不内置推理（那需要 torch + CUDA + 几 GB 模型 + 人声分离模型），
 * 而是通过 HTTP 调一个**本地推理服务**。约定如下：
 *
 *   GET  {base}/health
 *        → 200 {"ok":true, "voices":[...]}    服务就绪
 *   POST {base}/convert
 *        请求 JSON:
 *          {
 *            "audio_base64": "...",     // 原曲音频字节
 *            "voice": "xxx",            // 音色 id / 模型名
 *            "reference_audio_path": "",// 零样本方案：参考音频本地路径
 *            "pitch_shift": 0,          // 升降调（半音）
 *            "max_seconds": 60,         // 只要前 N 秒
 *            "format": "mp3"
 *          }
 *        响应：音频二进制（Content-Type: audio/*）
 *              或 JSON {"audio_base64": "..."} / {"audio_url": "..."}
 *
 * 这样任何后端（RVCSVC-API、SVCVC-API-SVF、自建 so-vits-svc 服务）
 * 只要套一层薄适配就能接进来，插件不必绑死某一个实现。
 */

/** 健康检查超时要短 —— 服务没起时不该让用户干等 */
const RVC_PROBE_TIMEOUT_MS = 2500;

/**
 * 探测推理服务是否可用。
 * @returns {Promise<{ok: boolean, voices?: Array, error?: string}>}
 */
async function probeRvcService(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, error: '未配置推理服务地址' };

  try {
    const res = await fetch(`${base}/health`, {
      signal: AbortSignal.timeout(RVC_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, error: `服务返回 HTTP ${res.status}` };

    const data = await res.json().catch(() => ({}));
    if (data && data.ok === false) {
      return { ok: false, error: String(data.error ?? '服务自报未就绪') };
    }
    return { ok: true, voices: Array.isArray(data?.voices) ? data.voices : [] };
  } catch (err) {
    const name = err?.name ?? '';
    if (name === 'TimeoutError' || /timeout|aborted/i.test(err?.message ?? '')) {
      return { ok: false, error: `健康检查超时（${RVC_PROBE_TIMEOUT_MS}ms）` };
    }
    return { ok: false, error: `连不上推理服务：${err?.message ?? err}` };
  }
}

/**
 * 调推理服务做音色转换。
 *
 * @param {object} p
 * @param {string} p.baseUrl
 * @param {Buffer} p.audio       原曲音频字节
 * @param {string} p.voice       音色 id
 * @param {string} [p.referenceAudioPath] 零样本参考音频
 * @param {number} [p.pitchShift]
 * @param {number} [p.maxSeconds] 只要前 N 秒（QQ 语音 60 秒上限）
 * @param {number} [p.timeoutMs]
 * @returns {Promise<{ok: boolean, audio?: Buffer, format?: string, error?: string}>}
 */
async function convertVoice({
  baseUrl, audio, voice, referenceAudioPath = '', pitchShift = 0, maxSeconds = 60, timeoutMs = 300000,
}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, error: '未配置推理服务地址' };
  if (!Buffer.isBuffer(audio) || audio.length === 0) {
    return { ok: false, error: '原曲音频为空，无法转换' };
  }

  const payload = {
    audio_base64: audio.toString('base64'),
    voice: String(voice ?? ''),
    pitch_shift: Number(pitchShift) || 0,
    max_seconds: Math.max(1, Number(maxSeconds) || 60),
    format: 'mp3',
  };
  if (referenceAudioPath) payload.reference_audio_path = String(referenceAudioPath);

  const budget = Math.max(5000, Number(timeoutMs) || 300000);

  let res;
  try {
    res = await fetch(`${base}/convert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(budget),
    });
  } catch (err) {
    const name = err?.name ?? '';
    if (name === 'TimeoutError' || /timeout|aborted/i.test(err?.message ?? '')) {
      // 超时是最常见的情况：分离 + 变声 + 混音在 8GB 卡上要几十秒
      return { ok: false, error: `推理超时（超过 ${Math.round(budget / 1000)} 秒）` };
    }
    return { ok: false, error: `请求推理服务失败：${err?.message ?? err}` };
  }

  if (!res.ok) {
    // 尽量把服务端给的原因带出来，否则只剩状态码没法排查
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch { /* 忽略 */ }
    return { ok: false, error: `推理服务返回 HTTP ${res.status}${detail ? `：${detail}` : ''}` };
  }

  const type = String(res.headers.get('content-type') ?? '').toLowerCase();

  // ① 直接回音频
  if (type.startsWith('audio/') || type.includes('octet-stream')) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return { ok: false, error: '推理服务返回了空音频' };
    return { ok: true, audio: buf, format: type.includes('wav') ? 'wav' : 'mp3' };
  }

  // ② 回 JSON（含 audio_base64 或 audio_url）
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, error: '推理服务返回了无法识别的内容（既不是音频也不是 JSON）' };
  }

  if (data && data.ok === false) {
    return { ok: false, error: String(data.error ?? '推理失败（服务未说明原因）') };
  }

  if (typeof data?.audio_base64 === 'string' && data.audio_base64) {
    const buf = Buffer.from(data.audio_base64, 'base64');
    if (buf.length === 0) return { ok: false, error: '推理服务返回的 base64 音频为空' };
    return { ok: true, audio: buf, format: data.format === 'wav' ? 'wav' : 'mp3' };
  }

  if (typeof data?.audio_url === 'string' && data.audio_url) {
    try {
      const dl = await fetch(data.audio_url, { signal: AbortSignal.timeout(60000) });
      if (!dl.ok) return { ok: false, error: `下载转换结果失败（HTTP ${dl.status}）` };
      const buf = Buffer.from(await dl.arrayBuffer());
      if (buf.length === 0) return { ok: false, error: '转换结果音频为空' };
      return { ok: true, audio: buf, format: 'mp3' };
    } catch (err) {
      return { ok: false, error: `下载转换结果失败：${err?.message ?? err}` };
    }
  }

  return { ok: false, error: '推理服务返回的 JSON 里没有 audio_base64 或 audio_url' };
}

/**
 * 用机器人当前配置的音色把某首歌「唱」出来。
 *
 * 执行策略（双轨）
 * ───────────────
 * 1. 配了推理服务且服务就绪 → 下载原曲 → 音色转换 → 发结果
 *    （**真正跟着调子**，因为音高与节奏来自原唱）
 * 2. 服务不可用 / 转换失败 → 降级为 TTS 念词，并说明为什么降级
 *
 * 为什么不静默降级：用户听到「念词」会以为功能坏了。说明原因才知道
 * 该去起服务、还是该换配置。
 *
 * 抽成公共函数是因为 /点歌 与 /翻唱 现在是同一个行为，
 * 免得两处各写一遍、以后改一处漏一处。
 *
 * @returns {Promise<boolean>} 是否成功发出
 */
async function singSong(ctx, song, cfg) {
  const label = `${song.name}${song.artists ? ` - ${song.artists}` : ''}`;

  // ── 第一轨：音色转换（能跟着调子）
  if (cfg.rvcBaseUrl) {
    const probe = await probeRvcService(cfg.rvcBaseUrl);

    if (probe.ok) {
      // 先说清楚在做什么：推理要几十秒，不给提示会以为卡死了
      await ctx.reply(`🎵《${label}》\n正在做音色转换，需要一会儿（通常 30~90 秒）…`);

      let audio = null;
      try {
        audio = await fetchAudio(song.id, cfg.timeoutMs);
      } catch (err) {
        // 原曲拿不到就没法转换，但还能退到 TTS 念词
        await ctx.reply(`原曲音频取不到（${err?.message ?? err}），改用念词版。`);
      }

      if (audio) {
        const result = await convertVoice({
          baseUrl: cfg.rvcBaseUrl,
          audio,
          voice: cfg.rvcVoice,
          referenceAudioPath: cfg.rvcReferenceAudio,
          pitchShift: cfg.rvcPitchShift,
          // QQ 语音上限 60 秒；只转这一段，省时间也省显存
          maxSeconds: 60,
          timeoutMs: cfg.rvcTimeoutMs,
        });

        if (result.ok) {
          return sendSong(ctx, song, result.audio, cfg);
        }

        await ctx.reply(`音色转换失败：${result.error}`);
        if (!cfg.rvcFallbackToTts) return false;
        await ctx.reply('改用念词版。');
      }
    } else {
      // 服务没起 —— 这是最常见的情况，要说清楚而不是静默降级
      ctx.log?.('warn', `音色转换服务不可用：${probe.error}`);
      if (!cfg.rvcFallbackToTts) {
        await ctx.reply(`推理服务不可用（${probe.error}），无法翻唱。`);
        return false;
      }
      await ctx.reply(`推理服务不可用（${probe.error}），这次改用念词。`);
    }
  }

  // ── 第二轨：TTS 念词（降级路径）
  let lines;
  try {
    const raw = await fetchLyric(song.id, cfg.timeoutMs);
    lines = cleanLyric(raw);
  } catch (err) {
    await ctx.reply(`取歌词失败：${err?.message ?? err}`);
    return false;
  }

  if (lines.length === 0) {
    await ctx.reply(`「${label}」没有可用的歌词，换个版本试试。`);
    return false;
  }

  const text = takeLyricWithin(lines, cfg.coverMaxChars, cfg.joiner);
  if (!text) {
    await ctx.reply(`「${label}」的歌词太长，截不出合适的一段。`);
    return false;
  }

  // 先报出实际唱的是哪首：搜索是模糊匹配，用户点的关键词可能命中别的版本，
  // 不说明的话「怎么唱的不是我要的那首」就无从判断。
  await ctx.reply(`🎵《${label}》`);

  // sendVoice 内部走 TTS 合成，音色取该会话生效的配置
  const ok = await ctx.sendVoice(text);
  if (!ok) {
    await ctx.reply(`没能唱出来（可能是语音功能未开启或合成失败）。歌词是：\n${text}`);
  }
  return ok;
}

/**
 * 把音频发给用户。
 * @returns {Promise<boolean>}
 */
async function sendSong(ctx, song, audio, cfg) {
  const limitMb = Number(cfg.maxAudioMB) || 16;
  const sizeMb = audio.length / 1024 / 1024;

  if (sizeMb > limitMb) {
    await ctx.reply(`《${song.name}》有 ${sizeMb.toFixed(1)}MB，超过 ${limitMb}MB 上限，太大了发不出来。`);
    return false;
  }

  // sendAudio 会自己嗅探格式并转成 SILK（QQ 只认 SILK）
  return ctx.sendAudio(audio, { name: `${song.name}${song.artists ? ` - ${song.artists}` : ''}` });
}