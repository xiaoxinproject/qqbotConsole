/**
 * 控制台前端逻辑：视图切换、SSE 实时更新、设置读写、主动发送。
 * 无框架、无构建；严格 CSP 下不使用内联脚本。
 */
import { fmtTime, fmtSize, fmtError, debounce, escapeHtml } from './utils.js';
import { mountPages } from './pages.js';

// ---------------------------------------------------------------- 状态

const state = {
  status: null,
  bind: null,
  config: null,
  messages: [],
  /** 消息查询：关键词、已加载条数、总数、是否还有更多 */
  msgQuery: '',
  msgOffset: 0,
  msgTotal: 0,
  msgHasMore: false,
  /** 配置版本快照列表 */
  snapshots: [],
  /** AI 用量统计 */
  usage: null,
  conversations: [],
  activeConv: null,
  history: [],
  logs: [],
  unread: 0,
  sending: false,
  /** 语音：已加载的音色清单与当前配置 */
  tts: null,
  ttsVoices: null,
  ttsAudio: null,
  /** 语音识别：模型清单与当前配置 */
  asr: null,
  asrModels: null,
  /** AI 画图：模型清单与当前配置 */
  imageGen: null,
  imageGenModels: null,
  /** 模型参考价模板 */
  priceTemplates: null,
  /** 对话窗口 */
  pg: { turns: [], sentSeq: 0, audio: null },
};

const $ = (id) => document.getElementById(id);
const VIEWS = [
  'dashboard', 'messages', 'conversations', 'playground',
  'plugins', 'providers', 'knowledge', 'cron', 'proactive', 'meme', 'personas', 'logs',
  'settings',
];

/**
 * 新增页面（插件/提供商/知识库/定时/人格/日志）的加载器。
 * 声明放在顶部：showView() 会读它，写成「后面再声明」容易踩 TDZ。
 * 真正的实现由文件末尾的 mountPages() 填充。
 */
const extraLoaders = {};

// ---------------------------------------------------------------- 视图切换

function showView(name) {
  for (const view of VIEWS) {
    $(`view-${view}`)?.classList.toggle('is-active', view === name);
  }
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.classList.toggle('is-active', btn.dataset.view === name);
  }
  if (name === 'messages') {
    state.unread = 0;
    renderUnread();
  }
  if (name === 'playground') {
    // 对话窗口：加载音色清单与沙盒状态
    renderPlaygroundChat();
    loadVoices().then(() => renderPlaygroundVoices()).catch(() => {});
    loadPlaygroundState().catch(() => {});
  }
  if (name === 'settings') {
    loadConfig();
    // 音色清单要单独拉一次（需要调用系统 SAPI / 读取内置清单）
    loadVoices().then(() => { renderTtsModels(); renderVoiceOptions(); }).catch(() => {});
    // 识别模型清单也要拉一次
    loadAsrModels().then(() => renderAsrModels()).catch(() => {});
    // 画图模型清单
    loadImageGenModels().then(() => renderImageGenOptions()).catch(() => {});
    // 配置版本快照
    loadSnapshots().catch(() => {});
    // 模型参考价模板（用于「选模型自动填价」）
    loadPriceTemplates()
      .then((data) => {
        renderPriceTemplateOptions();
        // 价格还是空的、但模型能匹配到参考价时，自动填一次，省得用户手动点
        const p = Number($('cfg-ai-price-prompt')?.value) || 0;
        const c = Number($('cfg-ai-price-completion')?.value) || 0;
        const model = $('cfg-ai-model')?.value?.trim();
        if (p === 0 && c === 0 && model && data) applyPriceForModel(model, true).catch(() => {});
      })
      .catch(() => {});
  }
  // 新增页面：插件 / 提供商 / 知识库 / 定时 / 人格 / 日志
  const loader = extraLoaders[name];
  if (loader) {
    try {
      loader(name === 'logs' ? state : undefined);
    } catch (err) {
      toast(`${name}-toast`, `加载失败：${err.message}`, 'error');
    }
  }
}

$('nav')?.addEventListener('click', (event) => {
  const btn = event.target.closest('.nav-item');
  if (btn?.dataset.view) showView(btn.dataset.view);
});

function renderUnread() {
  const badge = $('nav-msg-badge');
  if (!badge) return;
  badge.hidden = state.unread === 0;
  badge.textContent = String(state.unread);
}

// ---------------------------------------------------------------- 提示

function toast(slotId, message, kind = 'info', timeoutMs = 4000) {
  const slot = $(slotId);
  if (!slot) return;
  slot.textContent = '';
  const div = document.createElement('div');
  div.className = `toast ${kind}`;
  div.textContent = message;
  slot.appendChild(div);
  if (timeoutMs > 0) {
    setTimeout(() => {
      if (div.parentNode === slot) div.remove();
    }, timeoutMs);
  }
}

function showResult(id, message, ok) {
  const el = $(id);
  if (!el) return;
  el.textContent = message;
  el.className = `result ${ok ? 'ok' : 'error'}`;
}

// ---------------------------------------------------------------- API

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch { /* 保留 text */ }

  if (!res.ok) {
    // 未登录 / 登录过期：标记出来，让上层弹出登录框，而不是报一个莫名错误
    if (res.status === 401) {
      const err = new Error(json?.error?.message ?? '请先登录控制台');
      err.unauthorized = true;
      throw err;
    }
    const message = json?.error?.message ?? `请求失败（HTTP ${res.status}）`;
    const detail = json?.error?.detail ? `\n${json.error.detail}` : '';
    throw new Error(message + detail);
  }
  return json;
}

// ---------------------------------------------------------------- 状态渲染

const STATE_LABEL = {
  unconfigured: '未配置',
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  reconnecting: '重连中',
  error: '错误',
};

const STATE_CLASS = {
  running: 'is-ok',
  starting: 'is-warn',
  reconnecting: 'is-warn',
  error: 'is-bad',
  unconfigured: 'is-warn',
};

function renderStatus(status) {
  state.status = status;
  if (!status) return;
  // 运行时长以「本次拿到 uptimeMs 的时刻」为基准，之后本地累加
  state.statusUptimeBase = Date.now();

  const pill = $('state-pill');
  if (pill) {
    pill.textContent = STATE_LABEL[status.state] ?? status.state;
    pill.className = `pill ${STATE_CLASS[status.state] ?? ''}`;
  }

  $('st-appid').textContent = status.appId || '未绑定';
  $('st-uptime').textContent = status.uptimeMs > 0 ? fmtDuration(status.uptimeMs) : '—';
  $('st-env').textContent = status.sandbox ? '沙箱' : '生产';
  $('st-md').textContent = status.markdownSupport ? '已开通' : '未开通';
  $('st-err').textContent = status.lastError ? `${status.lastError.message}` : '无';

  const dot = $('conn-dot');
  const text = $('conn-text');
  const detail = $('conn-detail');
  if (dot && text) {
    const running = status.state === 'running';
    dot.className = `dot ${running ? 'is-on' : status.state === 'reconnecting' || status.state === 'starting' ? 'is-warn' : 'is-off'}`;
    text.textContent = `机器人：${STATE_LABEL[status.state] ?? status.state}`;
  }
  if (detail) {
    detail.textContent = status.appId ? `AppID ${status.appId}` : '尚未绑定机器人';
  }

  $('btn-start').disabled = !status.configured || status.state === 'running' || status.state === 'starting';
  $('btn-stop').disabled = !status.configured || status.state === 'stopped' || status.state === 'unconfigured';
  $('btn-restart').disabled = !status.configured;

  renderBind(status.bind ?? state.bind);
}

function renderBind(bind) {
  if (!bind) return;
  state.bind = bind;

  const pill = $('bind-pill');
  const label = { idle: '未开始', waiting: '等待扫码', success: '绑定成功', failed: '绑定失败', cancelled: '已取消', expired: '已过期' };
  const cls = { success: 'is-ok', waiting: 'is-warn', failed: 'is-bad' };
  if (pill) {
    pill.textContent = label[bind.status] ?? bind.status;
    pill.className = `pill ${cls[bind.status] ?? ''}`;
  }

  const img = $('bind-qr');
  const placeholder = $('bind-placeholder');
  if (img && placeholder) {
    if (bind.qr) {
      img.src = bind.qr;
      img.hidden = false;
      placeholder.hidden = true;
    } else {
      img.hidden = true;
      placeholder.hidden = false;
      placeholder.textContent = bind.status === 'waiting' ? '正在生成二维码…' : '还没有二维码';
    }
  }
  const url = $('bind-url');
  if (url) {
    url.textContent = bind.error ? bind.error : bind.url ? `链接：${bind.url}` : '';
  }
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  const h = Math.floor(s / 3600);
  return `${h} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

// ---------------------------------------------------------------- 日志

function appendLog(entry) {
  state.logs.push(entry);
  if (state.logs.length > 300) state.logs = state.logs.slice(-300);
  renderLogs();
}

function renderLogs() {
  const list = $('log-list');
  if (!list) return;
  if (state.logs.length === 0) {
    list.innerHTML = '<div class="empty">暂无日志</div>';
    return;
  }
  list.innerHTML = state.logs
    .map((entry) => {
      const level = entry.level ?? 'info';
      return `<div class="log-line ${level}">
        <span class="t">${fmtTime(entry.at)}</span>
        <span class="m">${escapeHtml(entry.text ?? '')}</span>
      </div>`;
    })
    .join('');
  list.scrollTop = list.scrollHeight;
}

// ---------------------------------------------------------------- 消息流

function appendMessage(record) {
  state.messages.push(record);
  if (state.messages.length > 500) state.messages = state.messages.slice(-500);
  renderMessages();
  const view = $('view-messages');
  if (!view?.classList.contains('is-active')) {
    state.unread += 1;
    renderUnread();
  }
}

function renderMessages() {
  const stream = $('msg-stream');
  if (!stream) return;

  const showIn = $('filter-in')?.checked ?? true;
  const showOut = $('filter-out')?.checked ?? true;
  const list = state.messages.filter((m) => (m.direction === 'in' ? showIn : showOut));

  if (list.length === 0) {
    stream.innerHTML = '<div class="empty">还没有消息</div>';
    return;
  }

  stream.innerHTML = list
    .map((m) => {
      const out = m.direction === 'out';
      const scopeTag = m.scope === 'group' ? 'group' : 'c2c';
      const who = out ? '机器人' : m.senderName || '用户';
      const target = m.targetId ? m.targetId.slice(0, 12) : '';
      return `<div class="stream-line ${out ? 'out' : 'in'}">
        <div class="head">
          <span class="tag ${scopeTag}">${scopeTag === 'group' ? '群聊' : '私聊'}</span>
          <strong>${out ? '↑' : '↓'} ${escapeHtml(who)}</strong>
          <span>${escapeHtml(target)}</span>
          <span>${fmtTime(m.ts)}</span>
          ${m.mode ? `<span class="tag">${escapeHtml(m.mode)}</span>` : ''}
          ${m.latencyMs ? `<span>${m.latencyMs}ms</span>` : ''}
        </div>
        <div class="content">${escapeHtml(m.content || '（无文本）')}</div>
      </div>`;
    })
    .join('');

  if ($('autoscroll')?.checked) stream.scrollTop = stream.scrollHeight;
}

// ---------------------------------------------------------------- 会话

function renderConversations() {
  const list = $('conv-list');
  if (!list) return;
  if (state.conversations.length === 0) {
    list.innerHTML = '<div class="empty">还没有会话记录</div>';
    return;
  }
  list.innerHTML = state.conversations
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((c) => `<button class="conv-item ${c.id === state.activeConv ? 'is-active' : ''}" data-conv="${escapeHtml(c.id)}" type="button">
        <span class="label">${escapeHtml(c.label)}</span>
        <span class="meta">${c.scope === 'group' ? '群聊' : '私聊'} · ${c.turns} 轮 · ${fmtTime(c.updatedAt)}</span>
      </button>`)
    .join('');
}

function renderHistory() {
  const box = $('conv-history');
  const title = $('conv-title');
  const clearBtn = $('btn-conv-clear');
  if (!box) return;

  if (!state.activeConv) {
    box.innerHTML = '<div class="empty">从左侧选择一个会话</div>';
    if (title) title.textContent = '对话历史';
    if (clearBtn) clearBtn.hidden = true;
    return;
  }

  const conv = state.conversations.find((c) => c.id === state.activeConv);
  if (title) title.textContent = conv?.label ?? state.activeConv;
  if (clearBtn) clearBtn.hidden = false;

  if (state.history.length === 0) {
    box.innerHTML = '<div class="empty">该会话暂无历史</div>';
    return;
  }
  box.innerHTML = state.history
    .map((entry) => `<div class="chat-line ${entry.role === 'user' ? 'user' : 'assistant'}">
        <div class="bubble">${escapeHtml(entry.content)}</div>
      </div>`)
    .join('');
  box.scrollTop = box.scrollHeight;
}

async function selectConversation(id) {
  state.activeConv = id;
  renderConversations();
  try {
    const data = await api('GET', `/api/conversations/history?id=${encodeURIComponent(id)}`);
    state.history = data.history ?? [];
  } catch (err) {
    state.history = [];
    toast('conv-toast', err.message, 'error');
  }
  renderHistory();
}

$('conv-list')?.addEventListener('click', (event) => {
  const btn = event.target.closest('.conv-item');
  if (btn?.dataset.conv) selectConversation(btn.dataset.conv);
});

// ---------------------------------------------------------------- 设置

function fillConfigForm(config) {
  if (!config) return;
  const { bot, ai, behavior, images } = config;

  $('cfg-appid').value = bot.appId ?? '';
  $('cfg-secret').value = '';
  $('cfg-secret-hint').textContent = bot.hasAppSecret ? `已保存：${bot.appSecretMask}（留空则不修改）` : '尚未设置';

  $('cfg-source').value = config.source ?? '';
  $('cfg-sandbox').checked = Boolean(bot.sandbox);
  $('cfg-markdown').checked = Boolean(bot.markdownSupport);
  $('cfg-reconnect').value = String(bot.maxReconnectAttempts ?? -1);
  $('cfg-autostart').checked = Boolean(config.autoStart);

  $('cfg-ai-enabled').checked = Boolean(ai.enabled);
  renderAiProviderSelect(ai);
  $('cfg-ai-baseurl').value = ai.baseUrl ?? '';
  $('cfg-ai-key').value = '';
  $('cfg-ai-key-hint').textContent = ai.hasApiKey ? `已保存：${ai.apiKeyMask}（留空则不修改）` : '尚未设置';
  $('cfg-ai-model').value = ai.model ?? '';
  syncAiProviderUi();

  // 阿里云独立多模态密钥
  const aliyun = config.aliyun ?? {};
  if ($('cfg-aliyun-key')) $('cfg-aliyun-key').value = '';
  if ($('cfg-aliyun-key-hint')) {
    $('cfg-aliyun-key-hint').textContent = aliyun.hasApiKey
      ? `已设置独立密钥：${aliyun.apiKeyMask}（留空则不修改）`
      : '未设置独立密钥（当前自动回退使用默认 AI 密钥）';
  }
  $('cfg-ai-system').value = ai.systemPrompt ?? '';
  $('cfg-ai-temp').value = String(ai.temperature ?? 0.7);
  $('cfg-ai-maxtok').value = String(ai.maxTokens ?? 800);
  $('cfg-ai-turns').value = String(ai.historyTurns ?? 6);
  $('cfg-ai-timeout').value = String(ai.timeoutMs ?? 60000);
  // 价格：配置里存的是「元 / 千 tokens」
  $('cfg-ai-price-prompt').value = String(ai.pricePromptPerK ?? 0);
  $('cfg-ai-price-completion').value = String(ai.priceCompletionPerK ?? 0);
  renderPriceEquiv();

  $('cfg-reply-c2c').checked = Boolean(behavior.replyInC2C);
  $('cfg-reply-mention').checked = Boolean(behavior.replyInGroupOnMention);
  $('cfg-reply-always').checked = Boolean(behavior.replyInGroupAlways);
  $('cfg-ignore-self').checked = Boolean(behavior.ignoreSelfEcho);
  $('cfg-commands').checked = Boolean(behavior.commandsEnabled);
  $('cfg-dedup').value = String(behavior.dedupWindowMs ?? 5000);
  $('cfg-maxchars').value = String(behavior.maxReplyChars ?? 1500);

  $('cfg-port').value = String(config.port ?? 8787);
  $('cfg-host').value = config.host ?? '127.0.0.1';

  // 控制台安全（老配置可能没有 auth 段）
  state.auth = { ...(state.auth ?? {}), ...(config.auth ?? {}) };
  renderAuthState();

  // 图片（老配置可能没有该段，做兜底）
  const img = images ?? {};
  $('cfg-img-enabled').checked = img.enabled !== false;
  $('cfg-img-source').value = img.source ?? 'auto';
  $('cfg-img-maxmb').value = String(Math.round(((img.maxBytes ?? 8 * 1024 * 1024) / 1024 / 1024) * 10) / 10);
  $('cfg-img-protocol').checked = img.protocolFallback !== false;
  $('cfg-img-followup').checked = img.followUp !== false;

  // AI 画图（老配置可能没有该段）
  const gen = config.imageGen ?? {};
  $('cfg-img-engine').value = ['search', 'generate', 'auto'].includes(img.engine) ? img.engine : 'auto';
  $('cfg-img-fallback').checked = gen.fallbackToSearch !== false;
  $('cfg-img-notify').checked = gen.notifyWhileGenerating === true;
  state.images = img;
  state.imageGen = gen;
  renderImageGenOptions();

  // 看图与分条（老配置可能没有 vision 段）
  const vision = config.vision ?? {};
  $('cfg-vision-enabled').checked = vision.enabled !== false;
  $('cfg-vision-maxmb').value = String(Math.round(((vision.maxBytes ?? 4 * 1024 * 1024) / 1024 / 1024) * 10) / 10);
  $('cfg-vision-maximages').value = String(vision.maxImages ?? 3);
  $('cfg-multimessage').checked = behavior.multiMessage !== false;

  // 语音（老配置可能没有 tts 段）
  const tts = config.tts ?? {};
  $('cfg-tts-enabled').checked = tts.enabled !== false;
  $('cfg-tts-engine').value = tts.engine === 'aliyun' ? 'aliyun' : 'system';
  $('cfg-tts-rate').value = String(tts.rate ?? 0);
  $('cfg-tts-volume').value = String(tts.volume ?? 100);
  $('cfg-tts-maxchars').value = String(tts.maxChars ?? 200);
  $('cfg-tts-protocol').checked = tts.protocolFallback !== false;
  $('cfg-tts-withtext').checked = Boolean(tts.withText);
  state.tts = tts;
  // 模型是下拉（选项来自后端清单），先渲染并选中，再按模型渲染音色
  renderTtsModels();
  renderVoiceOptions();

  // 语音识别（老配置可能没有 asr 段）
  const asr = config.asr ?? {};
  $('cfg-asr-enabled').checked = asr.enabled !== false;
  $('cfg-asr-maxchars').value = String(asr.maxChars ?? 200);
  state.asr = asr;
  renderAsrModels();
}

function renderAiProviderSelect(ai = {}) {
  const sel = $('cfg-ai-provider');
  if (!sel) return;
  const providers = Array.isArray(ai.providers) ? ai.providers : [];
  const activeId = String(ai.providerId ?? '');
  sel.innerHTML = [
    '<option value="">（使用下方直连配置）</option>',
    ...providers.map((p) => {
      const text = `${p.label || p.id}${p.model ? ` · ${p.model}` : ''}`;
      return `<option value="${escapeHtml(p.id)}">${escapeHtml(text)}</option>`;
    }),
  ].join('');
  sel.value = providers.some((p) => p.id === activeId) ? activeId : '';
}

function getEffectiveAiPreview() {
  const ai = state.config?.ai ?? {};
  const providers = Array.isArray(ai.providers) ? ai.providers : [];
  const selectedId = $('cfg-ai-provider')?.value ?? ai.providerId ?? '';
  const provider = selectedId ? providers.find((p) => p.id === selectedId) : null;
  if (!provider) {
    return {
      isProvider: false,
      label: '直连配置',
      baseUrl: $('cfg-ai-baseurl')?.value.trim() || ai.baseUrl || '',
      model: $('cfg-ai-model')?.value.trim() || ai.model || '',
      hasApiKey: Boolean(ai.hasApiKey || $('cfg-ai-key')?.value.trim()),
    };
  }
  return {
    isProvider: true,
    id: provider.id,
    label: provider.label || provider.id,
    baseUrl: provider.baseUrl || ai.baseUrl || '',
    model: provider.model || ai.model || '',
    hasApiKey: Boolean(provider.hasApiKey || ai.hasApiKey),
    apiKeyMask: provider.hasApiKey ? provider.apiKeyMask : (ai.hasApiKey ? `继承直连 ${ai.apiKeyMask}` : ''),
  };
}

function syncAiProviderUi() {
  const sel = $('cfg-ai-provider');
  const wrap = $('cfg-ai-direct-fields');
  const hint = $('cfg-ai-provider-hint');
  if (!sel || !wrap || !hint) return;
  const eff = getEffectiveAiPreview();
  const inputs = wrap.querySelectorAll('input');
  for (const el of inputs) el.disabled = eff.isProvider;
  wrap.style.opacity = eff.isProvider ? '0.6' : '';
  if (eff.isProvider) {
    hint.textContent = `当前生效：提供商「${eff.label}」｜模型：${eff.model || '未填'}｜地址：${eff.baseUrl || '未填'}｜密钥：${eff.hasApiKey ? (eff.apiKeyMask || '已保存') : '未设置'}。下方直连配置已暂停生效，避免冲突。`;
  } else {
    hint.textContent = '当前生效：下方直连配置。如需在多个服务商之间一键切换，可点击右侧「管理提供商」。';
  }
}

function broadcastConfigUpdated(config) {
  if (!config) return;
  state.config = config;
  window.dispatchEvent(new CustomEvent('qqbot:config-updated', { detail: config }));
}

function collectConfigPatch() {
  const secret = $('cfg-secret').value.trim();
  const apiKey = $('cfg-ai-key').value.trim();
  const aliyunKey = $('cfg-aliyun-key') ? $('cfg-aliyun-key').value.trim() : '';
  const providerId = $('cfg-ai-provider') ? $('cfg-ai-provider').value : (state.config?.ai?.providerId ?? '');

  return {
    source: $('cfg-source').value,
    autoStart: $('cfg-autostart').checked,
    port: Number($('cfg-port').value) || 0,
    host: $('cfg-host').value.trim() || '127.0.0.1',
    // 只提交开关；密码走独立的 /api/auth/password 接口（这里带 passwordHash 会被后端忽略）
    auth: { enabled: $('cfg-auth-enabled').checked },
    bot: {
      appId: $('cfg-appid').value.trim(),
      // 留空表示不改动；要清空请用「恢复默认」
      ...(secret ? { appSecret: secret } : {}),
      sandbox: $('cfg-sandbox').checked,
      markdownSupport: $('cfg-markdown').checked,
      maxReconnectAttempts: Number($('cfg-reconnect').value),
    },
    ...(aliyunKey ? { aliyun: { apiKey: aliyunKey } } : {}),
    ai: {
      enabled: $('cfg-ai-enabled').checked,
      providerId,
      baseUrl: $('cfg-ai-baseurl').value.trim(),
      ...(apiKey ? { apiKey } : {}),
      model: $('cfg-ai-model').value.trim(),
      systemPrompt: $('cfg-ai-system').value,
      temperature: Number($('cfg-ai-temp').value),
      maxTokens: Number($('cfg-ai-maxtok').value),
      historyTurns: Number($('cfg-ai-turns').value),
      timeoutMs: Number($('cfg-ai-timeout').value),
      // 计价单位：元 / 千 tokens（与后端 pricePromptPerK 一致）
      pricePromptPerK: Number($('cfg-ai-price-prompt').value) || 0,
      priceCompletionPerK: Number($('cfg-ai-price-completion').value) || 0,
    },
    behavior: {
      replyInC2C: $('cfg-reply-c2c').checked,
      replyInGroupOnMention: $('cfg-reply-mention').checked,
      replyInGroupAlways: $('cfg-reply-always').checked,
      ignoreSelfEcho: $('cfg-ignore-self').checked,
      commandsEnabled: $('cfg-commands').checked,
      multiMessage: $('cfg-multimessage').checked,
      dedupWindowMs: Number($('cfg-dedup').value),
      maxReplyChars: Number($('cfg-maxchars').value),
    },
    images: {
      enabled: $('cfg-img-enabled').checked,
      engine: $('cfg-img-engine').value || 'auto',
      source: $('cfg-img-source').value,
      maxBytes: Math.round((Number($('cfg-img-maxmb').value) || 8) * 1024 * 1024),
      protocolFallback: $('cfg-img-protocol').checked,
      followUp: $('cfg-img-followup').checked,
    },
    imageGen: {
      model: $('cfg-img-model').value || state.imageGen?.model || 'qwen-image-3.0',
      size: $('cfg-img-size').value || state.imageGen?.size || '1024*1024',
      fallbackToSearch: $('cfg-img-fallback').checked,
      notifyWhileGenerating: $('cfg-img-notify').checked,
    },
    vision: {
      enabled: $('cfg-vision-enabled').checked,
      maxBytes: Math.round((Number($('cfg-vision-maxmb').value) || 4) * 1024 * 1024),
      maxImages: Number($('cfg-vision-maximages').value) || 0,
    },
    tts: {
      enabled: $('cfg-tts-enabled').checked,
      engine: $('cfg-tts-engine').value,
      // 音色按当前引擎写入对应字段，另一个保持原值。
      //
      // 关键：取不到值时**不提交该字段**（保持原值），而不是写死一个兜底值。
      // 之前兜底写成 'Cherry' / 'qwen3-tts-flash'，一旦用户在音色清单还没加载完时
      // 点了保存，就会把用户辛苦选的音色+模型覆盖成这两个旧默认值 ——
      // 表现为「设置里明明选了 A，机器人却用 B 说话」。
      //
      // 例外：系统音色的空串是有意义的（表示「系统默认音色」），
      // 只要下拉框有选中项就照实提交，不能用真值判断把它吞掉。
      ...(($('cfg-tts-engine').value === 'aliyun')
        ? ($('tts-voice').value ? { aliyunVoice: $('tts-voice').value } : {})
        : ($('tts-voice').selectedIndex >= 0 ? { systemVoice: $('tts-voice').value } : {})),
      ...($('cfg-tts-rate').value !== '' ? { rate: Number($('cfg-tts-rate').value) } : {}),
      ...($('cfg-tts-volume').value !== '' ? { volume: Number($('cfg-tts-volume').value) } : {}),
      ...($('cfg-tts-maxchars').value !== '' ? { maxChars: Number($('cfg-tts-maxchars').value) } : {}),
      ...($('cfg-tts-model').value ? { aliyunModel: $('cfg-tts-model').value } : {}),
      protocolFallback: $('cfg-tts-protocol').checked,
      withText: $('cfg-tts-withtext').checked,
    },
    asr: {
      enabled: $('cfg-asr-enabled').checked,
      model: $('cfg-asr-model').value || state.asr?.model || 'qwen-audio-3.0-asr-flash',
      maxChars: Number($('cfg-asr-maxchars').value) || 200,
    },
  };
}

async function loadConfig() {
  try {
    const data = await api('GET', '/api/config');
    broadcastConfigUpdated(data.config);
    fillConfigForm(data.config);
  } catch (err) {
    toast('settings-toast', `加载设置失败：${err.message}`, 'error');
  }
}

// ---------------------------------------------------------------- 语音

/** 拉取可用音色（系统 + 阿里云），只拉一次 */
async function loadVoices(force = false) {
  if (state.ttsVoices && !force) return state.ttsVoices;
  try {
    const data = await api('GET', '/api/tts/voices');
    state.ttsVoices = data;
    return data;
  } catch (err) {
    toast('settings-toast', `读取音色失败：${err.message}`, 'error');
    return null;
  }
}

/** 按当前引擎渲染音色下拉 */
function renderVoiceOptions() {
  const select = $('tts-voice');
  const hint = $('tts-voice-hint');
  if (!select) return;

  const engine = $('cfg-tts-engine')?.value ?? 'system';
  const data = state.ttsVoices;
  const model = $('cfg-tts-model')?.value || state.tts?.aliyunModel || '';
  const current = engine === 'aliyun'
    ? (state.tts?.aliyunVoice ?? '')
    : (state.tts?.systemVoice ?? '');

  let options = [];
  let note = '';

  if (!data) {
    note = '正在加载音色…';
  } else if (engine === 'aliyun') {
    // 音色按**所选模型**取：实测音色不能跨模型混用，用错会被服务端拒绝
    options = aliyunVoicesFor(model, data).map((v) => ({ value: v.id, label: v.label }));
    const info = (data.aliyunModels ?? []).find((m) => m.id === model);
    note = info
      ? `阿里云音色（${info.voices.length} 个），仅该模型可用；使用「AI 对话」里填的 API Key。`
      : '阿里云音色，合成更自然；使用「AI 对话」里填的 API Key。';
  } else {
    if (data.platform !== 'win32') {
      note = '系统语音目前仅支持 Windows，请改用阿里云音色。';
    } else if (data.systemError) {
      note = `读取系统音色失败：${data.systemError}`;
    } else {
      options = [{ value: '', label: '（系统默认音色）' }, ...(data.system ?? []).map((v) => ({ value: v.id, label: v.label }))];
      note = `本机已安装 ${(data.system ?? []).length} 个系统音色，离线和免费。`;
    }
  }

  // 当前音色若不在本模型的可选范围内（换了模型），选中第一个，避免提交无效值
  const selected = options.some((o) => o.value === current) ? current : (options[0]?.value ?? '');
  select.innerHTML = options
    .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === selected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
    .join('') || '<option value="">（无可选音色）</option>';

  if (hint) hint.textContent = note;

  // 系统引擎才显示语速/音量
  const sysParams = $('tts-system-params');
  if (sysParams) sysParams.hidden = engine !== 'system';
}

/** 取某模型可用的阿里云音色（兼容后端只给平铺清单的情况） */
function aliyunVoicesFor(model, data) {
  const models = data?.aliyunModels ?? [];
  const hit = models.find((m) => m.id === model);
  if (hit?.voices?.length) return hit.voices;
  return Array.isArray(data?.aliyun) ? data.aliyun : [];
}

/**
 * 渲染阿里云模型下拉（选项与音色表都由后端给出）。
 * @param {string} [desired] 期望选中的模型；不传时优先用当前下拉值（保住用户的选择），
 *   其次才回落到配置里的值。若只用配置值，用户在界面上换模型会被重置回去。
 */
function renderTtsModels(desired) {
  const select = $('cfg-tts-model');
  const hint = $('cfg-tts-model-hint');
  if (!select) return;

  const models = state.ttsVoices?.aliyunModels;
  if (!models) {
    select.innerHTML = '<option value="">正在加载…</option>';
    return;
  }

  // 优先级：显式传入 > 当前下拉已选项 > 配置里的值
  const domValue = select.value;
  const current = [desired, domValue, state.tts?.aliyunModel]
    .find((v) => v && models.some((m) => m.id === v)) ?? models[0]?.id ?? '';

  select.innerHTML = models
    .map((m) => `<option value="${escapeHtml(m.id)}"${m.id === current ? ' selected' : ''}>${escapeHtml(m.label ?? m.id)}</option>`)
    .join('') || '<option value="">（无可用模型）</option>';
  select.value = current;

  if (hint) {
    const hit = models.find((m) => m.id === current);
    hint.textContent = hit
      ? `该模型有 ${hit.voices?.length ?? 0} 个音色（音色与模型一一对应，不能混用）。`
      : '';
  }
}

/** 试听：拿后端合成的原始音频（WAV/MP3）播放 */
async function previewVoice(button) {
  const text = $('tts-preview-text').value.trim() || '你好，这是一段试听语音。';
  const engine = $('cfg-tts-engine').value;
  const body = {
    text,
    engine,
    voice: $('tts-voice').value || undefined,
    rate: Number($('cfg-tts-rate').value),
    volume: Number($('cfg-tts-volume').value),
    model: $('cfg-tts-model').value.trim() || undefined,
  };

  return withBusy(button, async () => {
    showResult('tts-preview-result', '正在合成…', true);
    const res = await fetch('/api/tts/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const raw = await res.text();
      let msg = `合成失败（HTTP ${res.status}）`;
      try {
        msg = JSON.parse(raw)?.error?.message ?? msg;
      } catch { /* 保留默认 */ }
      showResult('tts-preview-result', msg, false);
      return;
    }

    const blob = await res.blob();
    stopPreview();
    const audio = new Audio(URL.createObjectURL(blob));
    state.ttsAudio = audio;
    const stopBtn = $('btn-tts-stop');
    if (stopBtn) stopBtn.hidden = false;
    audio.addEventListener('ended', () => {
      const b = $('btn-tts-stop');
      if (b) b.hidden = true;
      state.ttsAudio = null;
      showResult('tts-preview-result', '试听完成', true);
    });
    await audio.play();
    showResult('tts-preview-result', '正在试听（点击「停止」可中断）', true);
  })();
}

function stopPreview() {
  if (state.ttsAudio) {
    try {
      state.ttsAudio.pause();
    } catch { /* 忽略 */ }
    state.ttsAudio = null;
  }
  const stopBtn = $('btn-tts-stop');
  if (stopBtn) stopBtn.hidden = true;
}

// ---------------------------------------------------------------- 操作绑定

function withBusy(button, fn) {
  return async (...args) => {
    const original = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = '处理中…';
    }
    try {
      await fn(...args);
    } catch (err) {
      toast('dash-toast', err.message, 'error', 8000);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = original;
      }
    }
  };
}

$('btn-start')?.addEventListener('click', withBusy($('btn-start'), async () => {
  const data = await api('POST', '/api/bot/start', {});
  toast('dash-toast', data.ready ? '机器人已连接' : '启动中，稍候仍未连接请查看日志', data.ready ? 'ok' : 'info');
  renderStatus(data.status);
}));

$('btn-stop')?.addEventListener('click', withBusy($('btn-stop'), async () => {
  const data = await api('POST', '/api/bot/stop', {});
  toast('dash-toast', '机器人已停止', 'ok');
  renderStatus(data.status);
}));

$('btn-restart')?.addEventListener('click', withBusy($('btn-restart'), async () => {
  const data = await api('POST', '/api/bot/restart', {});
  toast('dash-toast', data.ready ? '已重启并连接' : '已重启，正在连接', data.ready ? 'ok' : 'info');
  renderStatus(data.status);
}));

$('btn-bind')?.addEventListener('click', withBusy($('btn-bind'), async () => {
  const data = await api('POST', '/api/bind/start', {});
  renderBind(data.bind);
  toast('dash-toast', data.bind.qr ? '二维码已生成，请用手机 QQ 扫描' : '二维码生成中…', 'info');
}));

$('btn-bind-cancel')?.addEventListener('click', withBusy($('btn-bind-cancel'), async () => {
  const data = await api('POST', '/api/bind/cancel', {});
  renderBind(data.bind);
  toast('dash-toast', '已取消扫码绑定', 'info');
}));

$('btn-save-cred')?.addEventListener('click', withBusy($('btn-save-cred'), async () => {
  const appId = $('cred-appid').value.trim();
  const appSecret = $('cred-secret').value.trim();
  await api('POST', '/api/bot/credentials', { appId, appSecret });
  $('cred-secret').value = '';
  toast('dash-toast', '凭据已保存，可以启动机器人了', 'ok');
  const data = await api('GET', '/api/status');
  renderStatus(data.status);
}));

$('btn-refresh')?.addEventListener('click', () => refreshAll());

$('btn-clear-logs')?.addEventListener('click', () => {
  state.logs = [];
  renderLogs();
});

// ---------------------------------------------------------------- AI 用量

/** 数字加千分位 */
function fmtNum(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('zh-CN');
}

/** 费用显示：0 表示还没填单价 */
function fmtCost(n) {
  const v = Number(n) || 0;
  if (v === 0) return '—（未填单价）';
  return `¥${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`;
}

/** 渲染用量卡片 */
function renderUsage(usage) {
  const set = (id, text) => {
    const el = $(id);
    if (el) el.textContent = text;
  };
  const today = usage?.today ?? {};
  const recent = usage?.recent ?? {};
  const all = usage?.allTime ?? {};

  set('usage-today-calls', `${fmtNum(today.calls)} 次`);
  set('usage-today-tokens', `${fmtNum(today.totalTokens)} tokens`);
  set('usage-today-cost', fmtCost(today.cost));
  set('usage-recent', `${fmtNum(recent.calls)} 次 / ${fmtNum(recent.totalTokens)} tokens / ${fmtCost(recent.cost)}`);
  set('usage-all', `${fmtNum(all.calls)} 次 / ${fmtNum(all.totalTokens)} tokens / ${fmtCost(all.cost)}`);

  // 最近几天的小柱状图（纯 CSS 高度，不引图表库）
  const box = $('usage-daily');
  if (!box) return;
  const daily = Array.isArray(usage?.daily) ? usage.daily : [];
  if (daily.length === 0) {
    box.innerHTML = '<div class="empty">还没有调用记录</div>';
    return;
  }
  const max = Math.max(...daily.map((d) => Number(d.totalTokens) || 0), 1);
  box.innerHTML = daily
    .slice()
    .reverse()
    .map((d) => {
      const pct = Math.round(((Number(d.totalTokens) || 0) / max) * 100);
      return `<div class="usage-bar" title="${escapeHtml(d.date)}：${fmtNum(d.totalTokens)} tokens / ${fmtNum(d.calls)} 次">
        <span class="bar" style="height:${Math.max(4, pct)}%"></span>
        <span class="lbl">${escapeHtml(String(d.date).slice(5))}</span>
      </div>`;
    })
    .join('');
}

/** 拉取用量 */
async function loadUsage() {
  const data = await api('GET', '/api/usage?days=7');
  state.usage = data.usage;
  renderUsage(data.usage);
  return data.usage;
}

$('btn-usage-refresh')?.addEventListener('click', withBusy($('btn-usage-refresh'), async () => {
  await loadUsage();
  toast('dash-toast', '用量已刷新', 'ok', 2000);
}));

$('btn-usage-clear')?.addEventListener('click', withBusy($('btn-usage-clear'), async () => {
  if (!window.confirm('确认清零用量统计？此操作只删除统计记录，不影响消息与配置。')) return;
  await api('DELETE', '/api/usage');
  await loadUsage();
  toast('dash-toast', '用量统计已清零', 'ok');
}));

// ---------------------------------------------------------------- 发送

$('btn-quick-send')?.addEventListener('click', withBusy($('btn-quick-send'), async () => {
  const payload = {
    scope: $('quick-scope').value,
    targetId: $('quick-target').value.trim(),
    msgId: $('quick-msgid').value.trim(),
    content: $('quick-content').value,
    markdown: $('quick-markdown').checked,
  };
  const data = await api('POST', '/api/send', payload);
  showResult('quick-result', `已发送，消息 ID：${data.message.id || '（无）'}`, true);
}));

$('btn-send')?.addEventListener('click', withBusy($('btn-send'), async () => {
  const data = await api('POST', '/api/send', {
    scope: $('send-scope').value,
    targetId: $('send-target').value.trim(),
    content: $('send-content').value,
  });
  showResult('send-result', `已发送，消息 ID：${data.message.id || '（无）'}`, true);
}));

$('btn-send-media')?.addEventListener('click', withBusy($('btn-send-media'), async () => {
  const url = $('media-url').value.trim();
  const localPath = $('media-path').value.trim();
  const data = await api('POST', '/api/send-media', {
    scope: $('send-scope').value,
    targetId: $('send-target').value.trim(),
    kind: $('media-kind').value,
    ...(url ? { url } : {}),
    ...(localPath ? { localPath } : {}),
  });
  showResult('send-result', `媒体已发送，消息 ID：${data.message.id || '（无）'}`, true);
}));

// ---------------------------------------------------------------- 消息页操作

$('btn-msg-refresh')?.addEventListener('click', () => loadMessages());
$('btn-msg-clear')?.addEventListener('click', withBusy($('btn-msg-clear'), async () => {
  await api('DELETE', '/api/messages');
  state.messages = [];
  state.msgQuery = '';
  state.msgTotal = 0;
  state.msgHasMore = false;
  if ($('msg-search')) $('msg-search').value = '';
  renderMessages();
  renderMessageMore();
  renderMessageStat();
  toast('msg-toast', '已清空消息历史', 'ok');
}));

$('filter-in')?.addEventListener('change', renderMessages);
$('filter-out')?.addEventListener('change', renderMessages);

// 搜索：回车立即搜，输入时做防抖（避免每敲一个字都请求）
const runMsgSearch = debounce(async () => {
  state.msgQuery = ($('msg-search')?.value ?? '').trim();
  try {
    await loadMessages();
  } catch (err) {
    toast('msg-toast', `搜索失败：${err.message}`, 'error');
  }
}, 320);

$('msg-search')?.addEventListener('input', runMsgSearch);
$('msg-search')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    state.msgQuery = ($('msg-search')?.value ?? '').trim();
    loadMessages().catch((err) => toast('msg-toast', `搜索失败：${err.message}`, 'error'));
  }
});

$('btn-msg-search-clear')?.addEventListener('click', () => {
  if ($('msg-search')) $('msg-search').value = '';
  state.msgQuery = '';
  loadMessages().catch((err) => toast('msg-toast', err.message, 'error'));
});

// 加载更多（往更早翻）
$('btn-msg-more')?.addEventListener('click', withBusy($('btn-msg-more'), async () => {
  await fetchMessages({ append: true });
  // 追加更早的消息后，不应自动滚到底部
  const auto = $('autoscroll');
  const was = auto?.checked;
  if (auto) auto.checked = false;
  renderMessages();
  if (auto) auto.checked = was;
}));

// ---------------------------------------------------------------- 会话页操作

$('btn-conv-refresh')?.addEventListener('click', () => loadConversations());
$('btn-conv-clear-all')?.addEventListener('click', withBusy($('btn-conv-clear-all'), async () => {
  await api('DELETE', '/api/conversations');
  state.activeConv = null;
  state.history = [];
  await loadConversations();
  renderHistory();
  toast('conv-toast', '已清空全部会话记忆', 'ok');
}));
$('btn-conv-clear')?.addEventListener('click', withBusy($('btn-conv-clear'), async () => {
  if (!state.activeConv) return;
  await api('DELETE', `/api/conversations?id=${encodeURIComponent(state.activeConv)}`);
  state.activeConv = null;
  state.history = [];
  await loadConversations();
  renderHistory();
  toast('conv-toast', '已清空该会话记忆', 'ok');
}));

// ---------------------------------------------------------------- 设置页操作

$('btn-config-refresh')?.addEventListener('click', () => loadConfig());
$('btn-config-save')?.addEventListener('click', withBusy($('btn-config-save'), async () => {
  const data = await api('PUT', '/api/config', collectConfigPatch());
  state.config = data.config;
  fillConfigForm(data.config);
  toast('settings-toast', '设置已保存', 'ok');
}));
$('btn-config-reset')?.addEventListener('click', withBusy($('btn-config-reset'), async () => {
  const data = await api('POST', '/api/config/reset', {
    port: state.config?.port,
    host: state.config?.host,
    source: state.config?.source,
  });
  state.config = data.config;
  fillConfigForm(data.config);
  toast('settings-toast', '已恢复默认设置（端口 / 监听地址 / 平台标识保留）', 'ok');
  loadSnapshots().catch(() => {});
}));

// ── 配置版本快照

/** 时间戳 → 可读时间 */
function fmtSnapshotTime(ts) {
  if (!ts) return '未知时间';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 快照原因 → 中文 */
const SNAPSHOT_REASON_LABEL = {
  'before-update': '改动前',
  'before-reset': '重置前',
  'before-restore': '回滚前',
  manual: '手动存档',
};

/** 渲染快照列表 */
function renderSnapshots(list) {
  const box = $('snapshot-list');
  if (!box) return;

  if (!list || list.length === 0) {
    box.innerHTML = '<div class="empty">还没有快照。改动配置时会自动生成。</div>';
    return;
  }

  box.innerHTML = list.map((s) => {
    const reason = SNAPSHOT_REASON_LABEL[s.reason] ?? (s.reason || '存档');
    const sum = s.summary ?? {};
    const parts = [];
    if (sum.aiEnabled) parts.push(`AI:${sum.aiModel || '?'}`);
    if (sum.ttsEngine) parts.push(`TTS:${sum.ttsEngine}`);
    if (sum.asrModel) parts.push(`ASR:${sum.asrModel}`);
    if (sum.imageEngine) parts.push(`图片:${sum.imageEngine}`);
    if (sum.host) parts.push(sum.host === '127.0.0.1' ? '仅本机' : sum.host);
    return `<div class="snapshot-item">
      <span class="snap-time">${escapeHtml(fmtSnapshotTime(s.at))}</span>
      <span class="snap-reason">${escapeHtml(reason)}</span>
      <span class="snap-summary">${escapeHtml(parts.join(' · ') || '（无摘要）')}</span>
      <button class="btn btn-small" type="button" data-restore="${escapeHtml(s.file)}">退回此版本</button>
    </div>`;
  }).join('');

  // 回滚按钮（事件委托，避免逐个绑定）
  box.querySelectorAll('[data-restore]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const file = btn.getAttribute('data-restore');
      restoreSnapshot(file, btn).catch((err) => showResult('snapshot-result', err.message, false));
    });
  });
}

/** 拉取快照列表 */
async function loadSnapshots() {
  const data = await api('GET', '/api/config/history');
  state.snapshots = data.snapshots ?? [];
  renderSnapshots(state.snapshots);
  return state.snapshots;
}

/** 回滚到某个快照 */
async function restoreSnapshot(file, button) {
  if (!file) return;
  const ok = window.confirm('确认退回这个配置版本？\n当前配置会先自动存一份，之后还能退回来。');
  if (!ok) return;

  return withBusy(button, async () => {
    const data = await api('POST', '/api/config/restore', { file });
    state.config = data.config;
    fillConfigForm(data.config);
    showResult('snapshot-result', '已退回该版本（当前配置也已存档，可再退回）', true);
    toast('settings-toast', '配置已回滚', 'ok');
    await loadSnapshots();
  })();
}

$('btn-snapshot-create')?.addEventListener('click', withBusy($('btn-snapshot-create'), async () => {
  const data = await api('POST', '/api/config/history', { reason: 'manual' });
  showResult(
    'snapshot-result',
    data.skipped ? '配置与上一份快照相同，已跳过（无需重复存档）' : '已存一份当前配置',
    true,
  );
  await loadSnapshots();
}));

$('btn-snapshot-refresh')?.addEventListener('click', () => {
  loadSnapshots().catch((err) => showResult('snapshot-result', err.message, false));
});
$('btn-ai-test')?.addEventListener('click', withBusy($('btn-ai-test'), async () => {
  const data = await api('POST', '/api/ai/test', {});
  showResult('ai-test-result', `连通正常（${data.model}，${data.latencyMs}ms）\n回复：${data.reply}`, true);
}));

// ---------------------------------------------------------------- 模型计价

/** 把「元/千 tokens」换算成「元/百万 tokens」用于展示（差 1000 倍） */
function perKToPerM(perK) {
  const n = Number(perK);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1000 * 1e4) / 1e4;
}

/** 展示换算后的等价价格，帮用户核对有没有填错单位 */
function renderPriceEquiv() {
  const box = $('cfg-ai-price-equiv');
  if (!box) return;

  const p = Number($('cfg-ai-price-prompt').value) || 0;
  const c = Number($('cfg-ai-price-completion').value) || 0;

  if (p <= 0 && c <= 0) {
    box.textContent = '未填单价：用量页只统计 token，不估算费用。';
    box.className = 'field-hint';
    return;
  }

  const pM = perKToPerM(p);
  const cM = perKToPerM(c);
  // 举个直观的例子：一次 1000 输入 + 500 输出的调用花多少
  const sample = (1000 / 1000) * p + (500 / 1000) * c;
  box.textContent = `相当于 ¥${pM} / ¥${cM} 每百万 tokens；一次「1k 输入 + 500 输出」约 ¥${sample.toFixed(6)}`;
  box.className = 'field-hint';
}

/** 拉取参考价模板（只拉一次） */
async function loadPriceTemplates(force = false) {
  if (state.priceTemplates && !force) return state.priceTemplates;
  try {
    const data = await api('GET', '/api/pricing/templates');
    state.priceTemplates = data;
    return data;
  } catch {
    return null;
  }
}

/** 把模板填进下拉框 */
function renderPriceTemplateOptions(desired) {
  const sel = $('cfg-ai-price-template');
  if (!sel) return;

  const data = state.priceTemplates;
  const list = data?.templates ?? [];

  const keep = desired !== undefined ? desired : sel.value;
  const options = ['<option value="">（不套用，手动填写）</option>'];

  for (const t of list) {
    const label = `${t.model}　¥${t.input}/M 入 · ¥${t.output}/M 出`;
    options.push(`<option value="${escapeHtml(t.model)}">${escapeHtml(label)}</option>`);
  }
  sel.innerHTML = options.join('');
  if (keep) sel.value = keep;

  // 提示数据来源，避免用户以为是实时价
  const hint = $('cfg-ai-price-hint');
  if (hint && data?.source) {
    hint.textContent = `参考价取自千问 AI 平台（${data.source.fetchedAt} 抓取，单位元/百万 tokens），`
      + '只用于估算，实际以账单为准。选好后仍可手动修改。';
  }
}

/**
 * 按模型名匹配参考价并填入价格框。
 * @param {string} model
 * @param {boolean} [silent] 静默模式（自动触发时不弹提示）
 */
async function applyPriceForModel(model, silent = false) {
  const name = String(model ?? '').trim();
  if (!name) return false;

  try {
    const data = await api('POST', '/api/pricing/match', { model: name });
    if (!data.matched) {
      if (!silent) {
        showResult('ai-test-result', `没找到「${name}」的参考价，请手动填写。`, false);
      }
      return false;
    }

    // 后端已经换算成「元/千 tokens」，直接写入即可
    $('cfg-ai-price-prompt').value = String(data.perK.promptPerK);
    $('cfg-ai-price-completion').value = String(data.perK.completionPerK);
    $('cfg-ai-price-template').value = data.model;
    renderPriceEquiv();

    const hint = $('cfg-ai-price-hint');
    if (hint) {
      hint.textContent = `已套用「${data.model}」参考价：${data.description}`
        + (data.note ? `。${data.note}` : '')
        + '　仍可手动修改。';
    }
    return true;
  } catch (err) {
    if (!silent) showResult('ai-test-result', `查询参考价失败：${err.message}`, false);
    return false;
  }
}

// 输入价格时实时更新换算提示
$('cfg-ai-price-prompt')?.addEventListener('input', renderPriceEquiv);
$('cfg-ai-price-completion')?.addEventListener('input', renderPriceEquiv);

// 选模板 → 填入价格（用模板名去匹配，拿到换算后的值）
$('cfg-ai-price-template')?.addEventListener('change', async () => {
  const model = $('cfg-ai-price-template').value;
  if (!model) {
    renderPriceEquiv();
    return;
  }
  await applyPriceForModel(model);
});

// 改模型名时，如果价格还是空的，自动尝试填一次（不打扰用户）
$('cfg-ai-model')?.addEventListener('change', async () => {
  const p = Number($('cfg-ai-price-prompt').value) || 0;
  const c = Number($('cfg-ai-price-completion').value) || 0;
  if (p > 0 || c > 0) return; // 用户已经填过，不覆盖
  await applyPriceForModel($('cfg-ai-model').value, true);
});

// 提供商选择变更时立即切换直连字段禁用状态与生效提示
$('cfg-ai-provider')?.addEventListener('change', () => syncAiProviderUi());
$('btn-goto-providers')?.addEventListener('click', () => {
  document.querySelector('.nav-item[data-view="providers"]')?.click();
});

// 设置页水平子标签切换
$('settings-subtabs')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-settings-tab]');
  if (!btn) return;
  const tab = btn.dataset.settingsTab;
  document.querySelectorAll('#settings-subtabs .subtab').forEach((el) => {
    el.classList.toggle('is-active', el === btn);
  });
  document.querySelectorAll('#view-settings .settings-panel').forEach((panel) => {
    panel.classList.toggle('is-active', panel.dataset.settingsPanel === tab);
  });
});

// 清空阿里云独立密钥
$('btn-aliyun-key-clear')?.addEventListener('click', async () => {
  if (!window.confirm('确认清空阿里云独立密钥？清空后将回退使用默认 AI 密钥。')) return;
  try {
    const data = await api('PUT', '/api/config', { aliyun: { apiKey: null } });
    broadcastConfigUpdated(data.config);
    fillConfigForm(data.config);
    toast('settings-toast', '已清空阿里云独立密钥', 'ok');
  } catch (err) {
    toast('settings-toast', err.message, 'error');
  }
});
window.addEventListener('qqbot:config-updated', (ev) => {
  if (!ev?.detail) return;
  state.config = ev.detail;
  if ($('cfg-ai-provider')) {
    renderAiProviderSelect(ev.detail.ai ?? {});
    syncAiProviderUi();
  }
});

// 手动触发：按当前模型填价（优先取当前默认提供商的模型）
$('btn-ai-price-fill')?.addEventListener('click', withBusy($('btn-ai-price-fill'), async () => {
  const model = getEffectiveAiPreview().model.trim();
  if (!model) {
    showResult('ai-test-result', '请先填写模型名。', false);
    return;
  }
  const ok = await applyPriceForModel(model);
  if (ok) showResult('ai-test-result', '已按当前模型填入参考价。', true);
}));

// ---------------------------------------------------------------- 语音控件

$('cfg-tts-engine')?.addEventListener('change', () => renderVoiceOptions());

// 换阿里云模型时，音色清单要跟着换（音色不能跨模型混用）
$('cfg-tts-model')?.addEventListener('change', () => {
  renderTtsModels();
  renderVoiceOptions();
});

$('btn-tts-preview')?.addEventListener('click', () => {
  previewVoice($('btn-tts-preview')).catch((err) => {
    showResult('tts-preview-result', err.message, false);
  });
});

$('btn-tts-stop')?.addEventListener('click', () => {
  stopPreview();
  showResult('tts-preview-result', '已停止试听', true);
});

$('tts-voice')?.addEventListener('change', () => {
  // 记住选择，切回引擎时能恢复
  const engine = $('cfg-tts-engine').value;
  if (!state.tts) state.tts = {};
  if (engine === 'aliyun') state.tts.aliyunVoice = $('tts-voice').value;
  else state.tts.systemVoice = $('tts-voice').value;
});

// ---------------------------------------------------------------- 语音识别

/** 渲染识别模型下拉 */
function renderAsrModels() {
  const select = $('cfg-asr-model');
  const hint = $('asr-model-hint');
  if (!select) return;

  const models = state.asrModels?.models;
  if (!models) {
    select.innerHTML = '<option value="">正在加载…</option>';
    return;
  }
  const current = state.asr?.model ?? state.asrModels?.default ?? models[0]?.id ?? '';
  select.innerHTML = models
    .map((m) => `<option value="${escapeHtml(m.id)}"${m.id === current ? ' selected' : ''}>${escapeHtml(m.label)}</option>`)
    .join('') || '<option value="">（无可用模型）</option>';

  if (hint) {
    if (!state.asrModels.hasApiKey) {
      hint.textContent = '未检测到 API Key（识别需要「AI 对话」里的 Key）。';
    } else {
      hint.textContent = `共 ${models.length} 个可用模型。QQ 自带识别结果会自动优先使用，不额外计费。`;
    }
  }
}

/** 拉取识别模型清单 */
async function loadAsrModels(force = false) {
  if (state.asrModels && !force) return state.asrModels;
  try {
    const data = await api('GET', '/api/asr/models');
    state.asrModels = data;
    return data;
  } catch {
    return null;
  }
}

/** 测试识别：把给定地址的语音转成文字 */
async function testAsr(button) {
  const url = $('asr-test-url').value.trim();
  if (!url) {
    showResult('asr-test-result', '请先填入语音地址', false);
    return;
  }
  return withBusy(button, async () => {
    showResult('asr-test-result', '正在识别…', true);
    const data = await api('POST', '/api/asr/test', {
      url,
      model: $('cfg-asr-model').value || undefined,
    });
    const src = data.source === 'qq' ? 'QQ 自带识别' : '阿里云 ASR';
    showResult('asr-test-result', `识别成功（${src}，${data.latencyMs}ms）\n结果：${data.text}`, true);
  })();
}

/** 用最近一条收到的语音填入地址，省去手动复制 */
function fillLastVoiceUrl() {
  const voice = [...state.messages]
    .reverse()
    .find((m) => m.direction === 'in' && (m.attachments ?? []).some((a) => String(a.content_type ?? '').includes('voice') || /\.(amr|silk|mp3|wav)$/i.test(a.filename ?? '')));
  if (!voice) {
    showResult('asr-test-result', '最近没有收到语音消息（去 QQ 里给机器人发一条语音再试）', false);
    return;
  }
  const att = (voice.attachments ?? []).find((a) => a.url);
  if (!att?.url) {
    showResult('asr-test-result', '这条语音没有可用的下载地址', false);
    return;
  }
  $('asr-test-url').value = att.url;
  showResult('asr-test-result', '已填入最近一条语音的地址，点「测试识别」即可', true);
}

$('btn-asr-test')?.addEventListener('click', () => {
  testAsr($('btn-asr-test')).catch((err) => showResult('asr-test-result', err.message, false));
});

$('btn-asr-fill-last')?.addEventListener('click', () => {
  fillLastVoiceUrl();
});

// ---------------------------------------------------------------- AI 画图

/** 按当前图片来源，显隐「搜图」与「生图」两组配置，并渲染模型/尺寸下拉 */
function renderImageGenOptions() {
  const engine = $('cfg-img-engine')?.value ?? 'auto';
  const searchBox = $('img-search-options');
  const genBox = $('img-gen-options');
  const hint = $('img-engine-hint');

  // 搜图相关只在 search / auto 下有意义
  if (searchBox) searchBox.hidden = engine === 'generate';
  // 生图相关只在 generate / auto 下有意义
  if (genBox) genBox.hidden = engine === 'search';

  if (hint) {
    hint.textContent = {
      auto: '表情包类请求走搜图；用户说「画一个…」时走 AI 生图。',
      search: '只发网上搜到的现成图片，不消耗画图额度。',
      generate: '所有发图请求都现场画（每次约十几秒，消耗画图额度）。',
    }[engine] ?? '';
  }

  renderImageGenModels();
}

/** 渲染画图模型与尺寸下拉 */
function renderImageGenModels() {
  const modelSel = $('cfg-img-model');
  const sizeSel = $('cfg-img-size');
  const hint = $('img-model-hint');
  if (!modelSel) return;

  const models = state.imageGenModels?.models;
  if (!models) {
    modelSel.innerHTML = '<option value="">正在加载…</option>';
  } else {
    const current = state.imageGen?.model ?? state.imageGenModels?.default ?? models[0]?.id ?? '';
    modelSel.innerHTML = models
      .map((m) => `<option value="${escapeHtml(m.id)}"${m.id === current ? ' selected' : ''}>${escapeHtml(m.label)}</option>`)
      .join('') || '<option value="">（无可用模型）</option>';

    if (hint) {
      if (!state.imageGenModels.hasApiKey) {
        hint.textContent = '未检测到 API Key（画图需要「AI 对话」里的 Key）。';
      } else {
        const m = models.find((x) => x.id === current);
        hint.textContent = `共 ${models.length} 个可用模型${m ? `，当前走${m.endpoint === 'async' ? '异步' : '同步'}端点` : ''}。`;
      }
    }
  }

  if (sizeSel) {
    const sizes = state.imageGenModels?.sizes ?? ['1024*1024', '1280*720', '720*1280', '1024*768', '768*1024'];
    const current = state.imageGen?.size ?? '1024*1024';
    sizeSel.innerHTML = sizes
      .map((s) => `<option value="${escapeHtml(s)}"${s === current ? ' selected' : ''}>${escapeHtml(s.replace('*', ' × '))}</option>`)
      .join('');
  }
}

/** 拉取画图模型清单（只在进设置页时拉一次） */
async function loadImageGenModels(force = false) {
  if (state.imageGenModels && !force) return state.imageGenModels;
  try {
    const data = await api('GET', '/api/imagegen/models');
    state.imageGenModels = data;
    return data;
  } catch {
    return null;
  }
}

/** 试画一张，验证画图链路 */
async function testImageGen(button) {
  const prompt = $('imggen-test-prompt').value.trim();
  if (!prompt) {
    showResult('imagegen-test-result', '请先填入画面描述', false);
    return;
  }
  return withBusy(button, async () => {
    showResult('imagegen-test-result', '正在画，大约需要十几秒…', true);
    const preview = $('imagegen-preview');
    if (preview) preview.innerHTML = '';

    try {
      const data = await api('POST', '/api/imagegen/test', {
        prompt,
        model: $('cfg-img-model').value || undefined,
        size: $('cfg-img-size').value || undefined,
      });
      const kb = Math.round(data.bytes / 1024);
      showResult('imagegen-test-result', `画好了（${data.model}，${data.latencyMs}ms，${kb}KB）`, true);
      if (preview) {
        preview.innerHTML = `<img src="${data.dataUrl}" alt="试画结果" `
          + 'style="max-width:100%;border-radius:8px;margin-top:8px;border:1px solid var(--border)" />';
      }
    } catch (err) {
      showResult('imagegen-test-result', err.message, false);
    }
  })();
}

$('cfg-img-engine')?.addEventListener('change', () => renderImageGenOptions());

$('btn-imagegen-test')?.addEventListener('click', () => {
  testImageGen($('btn-imagegen-test')).catch((err) => showResult('imagegen-test-result', err.message, false));
});

// ---------------------------------------------------------------- 对话窗口

/** 拉取沙盒状态（统计、会话、已发送记录） */
async function loadPlaygroundState() {
  try {
    const data = await api('GET', '/api/playground/state');
    if (!data.available) {
      const pill = $('pg-mode-pill');
      if (pill) {
        pill.textContent = '沙盒未启用';
        pill.className = 'pill is-bad';
      }
      return;
    }
    renderPlaygroundStats(data.stats);
  } catch (err) {
    toast('pg-toast', `读取对话窗口状态失败：${err.message}`, 'error');
  }
}

function renderPlaygroundStats(stats) {
  if (!stats) return;
  $('pg-stat-msg').textContent = String(stats.messages ?? 0);
  $('pg-stat-conv').textContent = String(stats.conversations ?? 0);
  $('pg-stat-sent').textContent = String(stats.sent ?? 0);
}

/** 对话窗口里的音色下拉 */
function renderPlaygroundVoices() {
  const select = $('pg-tts-voice');
  const engineSel = $('pg-tts-engine');
  if (!select || !engineSel) return;

  const cfg = state.config?.tts ?? state.tts ?? {};
  if (!state.pg.voiceInit) {
    engineSel.value = cfg.engine === 'aliyun' ? 'aliyun' : 'system';
    state.pg.voiceInit = true;
  }

  const engine = engineSel.value;
  const data = state.ttsVoices;
  const current = engine === 'aliyun'
    ? (cfg.aliyunVoice ?? '')
    : (cfg.systemVoice ?? '');

  let options = [];
  if (!data) {
    options = [{ value: '', label: '正在加载…' }];
  } else if (engine === 'aliyun') {
    // 沙盒没有模型选择器，用全局配置里的模型来过滤音色
    options = aliyunVoicesFor(cfg.aliyunModel, data).map((v) => ({ value: v.id, label: v.label }));
  } else {
    options = [{ value: '', label: '（系统默认音色）' },
      ...(data.system ?? []).map((v) => ({ value: v.id, label: v.label }))];
  }

  const selected = options.some((o) => o.value === current) ? current : (options[0]?.value ?? '');
  select.innerHTML = options
    .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === selected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
    .join('');
}

/** 渲染整段调试对话 */
function renderPlaygroundChat() {
  const box = $('pg-chat');
  if (!box) return;

  if (state.pg.turns.length === 0) {
    box.innerHTML = '<div class="empty">还没有对话。在下面输入一句，看看机器人会怎么回。</div>';
    return;
  }

  box.innerHTML = state.pg.turns
    .map((turn) => {
      const userBubble = `<div class="chat-line user"><div class="bubble">${escapeHtml(turn.content || '（图片）')}</div></div>`;

      const replies = (turn.sent ?? []).map((s) => {
        if (s.kind === 'image') {
          return `<div class="chat-line assistant"><div class="bubble">
              <div class="bubble-head">🖼 会发一张图 <span class="tag">${(s.bytes / 1024).toFixed(0)}KB</span></div>
              <img class="pg-media" src="/api/playground/buffer?seq=${s.seq}" alt="图片预览" />
            </div></div>`;
        }
        if (s.kind === 'voice') {
          return `<div class="chat-line assistant"><div class="bubble">
              <div class="bubble-head">🔊 会发语音 <span class="tag">${(s.bytes / 1024).toFixed(0)}KB</span></div>
              <audio controls preload="none" src="/api/playground/buffer?seq=${s.seq}"></audio>
              <div class="muted">${escapeHtml((s.text || '').slice(0, 60))}</div>
            </div></div>`;
        }
        const streamTag = s.streamed ? '<span class="tag">流式</span>' : '';
        return `<div class="chat-line assistant"><div class="bubble">${streamTag}${escapeHtml(s.content || '')}</div></div>`;
      }).join('') || '<div class="chat-line assistant"><div class="bubble muted">（没有产生任何回复）</div></div>';

      return `${userBubble}${replies}`;
    })
    .join('');

  box.scrollTop = box.scrollHeight;
}

/** 发一条给沙盒机器人 */
async function sendPlayground(button) {
  const input = $('pg-input');
  const content = input.value.trim();
  const kind = $('pg-kind').value;
  if (!content) return;

  // 先把用户消息画上去，给即时反馈
  state.pg.turns.push({ content, sent: [], pending: true });
  renderPlaygroundChat();
  input.value = '';

  return withBusy(button, async () => {
    try {
      const data = await api('POST', '/api/playground/send', { kind, content });
      const last = state.pg.turns[state.pg.turns.length - 1];
      last.sent = data.sent ?? [];
      last.pending = false;
      renderPlaygroundChat();
      renderPlaygroundStats(data.stats);

      // 沙盒里的 warn/error 也提示出来，便于发现问题
      const problems = (data.logs ?? []).filter((l) => l.level && l.level !== 'info');
      for (const p of problems.slice(0, 2)) {
        toast('pg-toast', p.text, p.level === 'error' ? 'error' : 'info', 6000);
      }
    } catch (err) {
      const last = state.pg.turns[state.pg.turns.length - 1];
      last.sent = [{ kind: 'text', content: `（发送失败）${err.message}` }];
      last.pending = false;
      renderPlaygroundChat();
      toast('pg-toast', err.message, 'error');
    }
  })();
}

/** 把对话窗口里选的音色写入真实配置 */
async function savePlaygroundVoice(button) {
  const engine = $('pg-tts-engine').value;
  const voice = $('pg-tts-voice').value;

  return withBusy(button, async () => {
    const patch = { tts: { engine, ...(engine === 'aliyun' ? { aliyunVoice: voice } : { systemVoice: voice }) } };
    const data = await api('PUT', '/api/config', patch);
    state.config = data.config;
    state.tts = data.config.tts;
    showResult('pg-voice-result', `已保存：${engine === 'aliyun' ? '阿里云' : '系统'} · ${voice || '默认音色'}`, true);
    toast('pg-toast', '音色已保存，真实机器人下次发语音就用它', 'ok');
  })();
}

/** 在对话窗口里试听当前音色 */
async function testPlaygroundVoice(button) {
  const engine = $('pg-tts-engine').value;
  const voice = $('pg-tts-voice').value;

  return withBusy(button, async () => {
    const res = await fetch('/api/tts/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好，我是机器人，这是试听语音。', engine, voice: voice || undefined }),
    });
    if (!res.ok) {
      const raw = await res.text();
      let msg = `试听失败（HTTP ${res.status}）`;
      try {
        msg = JSON.parse(raw)?.error?.message ?? msg;
      } catch { /* 保留默认 */ }
      showResult('pg-voice-result', msg, false);
      return;
    }
    if (state.pg.audio) {
      try {
        state.pg.audio.pause();
      } catch { /* 忽略 */ }
    }
    const audio = new Audio(URL.createObjectURL(await res.blob()));
    state.pg.audio = audio;
    await audio.play();
    showResult('pg-voice-result', '正在试听…', true);
  })();
}

async function clearPlayground(button) {
  return withBusy(button, async () => {
    await api('POST', '/api/playground/clear');
    state.pg.turns = [];
    renderPlaygroundChat();
    renderPlaygroundStats({ messages: 0, conversations: 0, sent: 0 });
    toast('pg-toast', '已清空对话窗口', 'ok');
  })();
}

// ---------------------------------------------------------------- 对话窗口控件

$('btn-pg-send')?.addEventListener('click', () => {
  sendPlayground($('btn-pg-send')).catch((err) => toast('pg-toast', err.message, 'error'));
});

$('pg-input')?.addEventListener('keydown', (event) => {
  // 回车发送，Shift+回车换行
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendPlayground($('btn-pg-send')).catch((err) => toast('pg-toast', err.message, 'error'));
  }
});

$('pg-quick')?.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-cmd]');
  if (!btn) return;
  const input = $('pg-input');
  input.value = btn.dataset.cmd;
  sendPlayground($('btn-pg-send')).catch((err) => toast('pg-toast', err.message, 'error'));
});

$('btn-pg-clear')?.addEventListener('click', () => {
  clearPlayground($('btn-pg-clear')).catch((err) => toast('pg-toast', err.message, 'error'));
});

$('btn-pg-refresh')?.addEventListener('click', () => {
  loadPlaygroundState().catch(() => {});
});

$('pg-tts-engine')?.addEventListener('change', () => renderPlaygroundVoices());

$('btn-pg-save-voice')?.addEventListener('click', () => {
  savePlaygroundVoice($('btn-pg-save-voice')).catch((err) => showResult('pg-voice-result', err.message, false));
});

$('btn-pg-test-voice')?.addEventListener('click', () => {
  testPlaygroundVoice($('btn-pg-test-voice')).catch((err) => showResult('pg-voice-result', err.message, false));
});

// ---------------------------------------------------------------- 数据加载

async function loadStatus() {
  const data = await api('GET', '/api/status');
  renderStatus(data.status);
  renderBind(data.bind);
  // 版本号来自 package.json，服务端通过 /api/status 回传
  const ver = $('app-version');
  if (ver && data.version) {
    ver.textContent = `v${data.version}`;
    ver.title = data.versionFull ? `完整版本 ${data.versionFull}` : '';
  }
}

async function loadMessages() {
  // 每次加载都带上当前搜索词与收发筛选，保证刷新后条件不丢
  state.msgOffset = 0;
  await fetchMessages({ append: false });
  renderMessages();
}

/**
 * 拉取消息（支持搜索与分页）。
 * @param {{ append?: boolean }} opts append=true 表示「加载更多」（往下翻更早的）
 */
async function fetchMessages({ append = false } = {}) {
  const limit = 300;
  const offset = append ? (state.msgOffset ?? 0) + state.messages.length : 0;
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (state.msgQuery) params.set('q', state.msgQuery);

  const data = await api('GET', `/api/messages?${params.toString()}`);
  const list = data.messages ?? [];

  if (append) {
    // 「加载更多」拿的是更早的消息，拼到前面
    state.messages = [...list, ...state.messages];
    state.msgOffset = offset;
  } else {
    state.messages = list;
    state.msgOffset = 0;
  }
  state.msgTotal = Number(data.total) || state.messages.length;
  state.msgHasMore = Boolean(data.hasMore);
  renderMessageMore();
  renderMessageStat();
  return data;
}

/** 渲染「加载更多」按钮的显隐 */
function renderMessageMore() {
  const btn = $('btn-msg-more');
  if (!btn) return;
  btn.hidden = !state.msgHasMore;
}

/** 渲染搜索状态（共多少条 / 搜索结果数） */
function renderMessageStat() {
  const el = $('msg-search-stat');
  if (!el) return;
  if (state.msgQuery) {
    el.textContent = `搜索「${state.msgQuery}」：命中 ${state.msgTotal} 条，已显示 ${state.messages.length} 条`;
  } else {
    el.textContent = state.msgTotal > state.messages.length
      ? `共 ${state.msgTotal} 条，已显示最近 ${state.messages.length} 条`
      : '';
  }
}

async function loadConversations() {
  const data = await api('GET', '/api/conversations');
  state.conversations = data.conversations ?? [];
  renderConversations();
}

async function refreshAll() {
  try {
    await Promise.all([loadStatus(), loadConversations()]);
    // 用量是附属信息，失败不该影响主刷新
    await loadUsage().catch(() => {});
  } catch (err) {
    toast('dash-toast', `刷新失败：${err.message}`, 'error');
  }
}

// ---------------------------------------------------------------- SSE

function connectEvents() {
  const source = new EventSource('/api/events');

  source.addEventListener('status', (event) => renderStatus(JSON.parse(event.data)));
  source.addEventListener('bind', (event) => renderBind(JSON.parse(event.data)));
  source.addEventListener('log', (event) => {
    const entry = JSON.parse(event.data);
    appendLog(entry);
    if (entry.level === 'error') toast('dash-toast', entry.text, 'error', 7000);
  });
  source.addEventListener('message', (event) => appendMessage(JSON.parse(event.data)));
  source.addEventListener('messages-cleared', () => {
    state.messages = [];
    renderMessages();
  });
  source.addEventListener('conversation', () => loadConversations());
  source.addEventListener('interaction', (event) => {
    const data = JSON.parse(event.data);
    toast('dash-toast', `收到按钮点击：${data.buttonData || data.buttonId || '未知'}`, 'info');
  });

  source.addEventListener('error', () => {
    const dot = $('conn-dot');
    if (dot) dot.className = 'dot is-off';
  });
  source.addEventListener('open', () => {
    const dot = $('conn-dot');
    if (dot && state.status) {
      dot.className = `dot ${state.status.state === 'running' ? 'is-on' : 'is-off'}`;
    }
  });
  return source;
}

// ---------------------------------------------------------------- 登录鉴权

/** 登录态快照 */
state.auth = { enabled: false, hasPassword: false, required: false, loggedIn: true };

/** 显示/隐藏登录遮罩 */
function setLoginMask(visible, message) {
  const mask = $('login-mask');
  if (!mask) return;
  mask.hidden = !visible;
  const box = $('login-result');
  if (box) {
    if (message) {
      box.textContent = message;
      box.className = 'result error';
    } else {
      box.textContent = '';
      box.className = 'result';
    }
  }
  if (visible) {
    // 自动聚焦，省一次点击
    setTimeout(() => $('login-password')?.focus(), 30);
  }
}

/** 查询登录态（未启用鉴权时 loggedIn 恒为 true） */
async function checkAuth() {
  try {
    const data = await api('GET', '/api/auth/status');
    state.auth = data;
    return data;
  } catch {
    // 查询本身失败（如服务没起），按「已登录」处理，让主流程自己报错
    return state.auth;
  }
}

/** 提交登录 */
async function submitLogin(event) {
  event?.preventDefault?.();
  const pwd = $('login-password')?.value ?? '';
  const btn = $('btn-login');
  if (!pwd) {
    setLoginMask(true, '请输入密码');
    return false;
  }
  const original = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '登录中…'; }
  try {
    await api('POST', '/api/auth/login', { password: pwd });
    if ($('login-password')) $('login-password').value = '';
    state.auth.loggedIn = true;
    setLoginMask(false);
    toast('dash-toast', '登录成功', 'ok');
    // 登录后重新拉一遍数据
    await bootAfterLogin();
    return true;
  } catch (err) {
    setLoginMask(true, err.message);
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
}

/** 登录成功后恢复主界面数据 */
async function bootAfterLogin() {
  await refreshAll().catch(() => {});
  await loadMessages().catch(() => {});
  connectEvents();
}

$('login-form')?.addEventListener('submit', (e) => { submitLogin(e).catch(() => {}); });

/** 设置/修改控制台密码 */
async function savePassword(button) {
  const pwd = $('cfg-auth-password')?.value ?? '';
  const confirm = $('cfg-auth-password2')?.value ?? '';
  if (pwd.length < 6) {
    showResult('auth-result', '密码至少 6 位', false);
    return;
  }
  if (pwd !== confirm) {
    showResult('auth-result', '两次输入的密码不一致', false);
    return;
  }
  return withBusy(button, async () => {
    const data = await api('POST', '/api/auth/password', { password: pwd, confirm });
    state.auth = { ...state.auth, ...(data.auth ?? {}), hasPassword: true };
    if ($('cfg-auth-password')) $('cfg-auth-password').value = '';
    if ($('cfg-auth-password2')) $('cfg-auth-password2').value = '';
    showResult('auth-result', '密码已保存。启用登录后，下次打开控制台需要输入它。', true);
    renderAuthState();
  })();
}

/** 渲染「控制台安全」卡片的状态 */
function renderAuthState() {
  const enabled = $('cfg-auth-enabled');
  const status = $('auth-status');
  const hint = $('auth-hint');
  if (enabled) enabled.checked = state.auth.enabled === true;
  if (status) {
    status.textContent = state.auth.hasPassword
      ? `已设置密码${state.auth.required ? '（登录已启用）' : '（登录未启用）'}`
      : '尚未设置密码';
  }
  if (hint) {
    hint.textContent = state.auth.required
      ? `登录已启用，每次登录有效 ${state.auth.sessionHours ?? 24} 小时。`
      : '未启用登录时，本机访问控制台无需密码。若把监听地址改为 0.0.0.0，必须先启用登录，否则程序会拒绝启动。';
  }
}

$('btn-save-password')?.addEventListener('click', () => {
  savePassword($('btn-save-password')).catch((err) => showResult('auth-result', err.message, false));
});

$('btn-logout')?.addEventListener('click', () => {
  api('POST', '/api/auth/logout')
    .then(() => {
      state.auth.loggedIn = false;
      setLoginMask(true, '已退出登录');
    })
    .catch((err) => toast('settings-toast', err.message, 'error'));
});

// ---------------------------------------------------------------- 启动

async function boot() {
  // 先确认登录态：启用鉴权且未登录时，只显示登录框
  await checkAuth();
  if (state.auth.required && !state.auth.loggedIn) {
    setLoginMask(true);
    return;
  }

  await refreshAll().catch(() => {});
  await loadMessages().catch(() => {});
  connectEvents();

  const onResize = debounce(() => renderMessages(), 200);
  window.addEventListener('resize', onResize);

  // 每秒刷新运行时长
  setInterval(() => {
    if (state.status?.uptimeMs > 0) {
      $('st-uptime').textContent = fmtDuration(state.status.uptimeMs + (Date.now() - state.statusUptimeBase));
    }
  }, 1000);
}

// ---------------------------------------------------------------- 新增页面
// 插件 / 提供商 / 知识库 / 定时 / 人格 / 日志。实现在 pages.js，
// 这里只把依赖注入进去，填充文件顶部声明的 extraLoaders。
window.__qqbotState = state;
try {
  const pages = mountPages({ api, toast });
  Object.assign(extraLoaders, pages.loaders);
} catch (err) {
  console.error('[pages] 初始化失败：', err);
}

state.statusUptimeBase = Date.now();

// ---------------------------------------------------------------- 主题

/** 三种模式：system / light / dark */
const THEME_MODES = ['system', 'light', 'dark'];
const THEME_LABEL = { system: '跟随系统', light: '浅色', dark: '暗色' };
const THEME_ICON = {
  system: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor" stroke="none"/></svg>',
  light: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  dark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8z"/></svg>',
};

/** 当前模式（由 theme-init.js 提前写入，避免闪烁） */
function currentThemeMode() {
  const fromInit = window.__qqbotTheme?.mode;
  if (THEME_MODES.includes(fromInit)) return fromInit;
  try {
    const saved = localStorage.getItem('qqbot-theme');
    if (THEME_MODES.includes(saved)) return saved;
  } catch { /* 忽略 */ }
  return 'system';
}

/** 把某个模式应用到 document，并更新按钮文案 */
function applyTheme(mode) {
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  const prefersDark = media ? media.matches : false;
  const resolved = mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;

  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.setAttribute('data-theme-mode', mode);

  const icon = $('theme-icon');
  const label = $('theme-label');
  if (icon) icon.innerHTML = THEME_ICON[mode] ?? THEME_ICON.system;
  if (label) label.textContent = `主题：${THEME_LABEL[mode] ?? '跟随系统'}`;

  window.__qqbotTheme = { mode, resolved };
}

/** 切换：system → light → dark → system */
function cycleTheme() {
  const cur = currentThemeMode();
  const next = THEME_MODES[(THEME_MODES.indexOf(cur) + 1) % THEME_MODES.length];
  try {
    localStorage.setItem('qqbot-theme', next);
  } catch { /* 隐私模式下可能失败，仅当次生效 */ }
  applyTheme(next);
  return next;
}

$('btn-theme')?.addEventListener('click', () => {
  const next = cycleTheme();
  toast('dash-toast', `主题已切换为「${THEME_LABEL[next]}」`, 'info', 2000);
});

// 跟随系统模式时，系统主题变化要实时反映
try {
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => {
    if (currentThemeMode() === 'system') applyTheme('system');
  });
} catch { /* 旧浏览器忽略 */ }

// 初始化按钮文案（HTML 里是静态兜底文本）
applyTheme(currentThemeMode());

boot();