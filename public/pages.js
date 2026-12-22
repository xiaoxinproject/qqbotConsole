/**
 * 新增页面的渲染与交互：插件 / 提供商 / 知识库 / 定时任务 / 人格 / 日志中心。
 *
 * 为什么单独一个模块
 * ─────────────────
 * app.js 已经 1900 行，再塞进 6 个页面会难以维护。这里通过 mountPages 接收
 * app.js 的依赖（api / toast），不反向 import app.js —— 避免 ESM 循环依赖。
 *
 * utils.js 只含纯函数（无副作用、不 import 其它模块），可以安全复用。
 */
import { fmtSize, esc } from './utils.js';

/** 时间戳 → 本地短格式 */
function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 数字加千分位 */
function fmtNum(n) {
  return (Number(n) || 0).toLocaleString('zh-CN');
}

/**
 * 挂载新页面。
 * @param {{
 *   api: (method: string, path: string, body?: any) => Promise<any>,
 *   toast: (slotId: string, message: string, kind?: string, timeoutMs?: number) => void,
 *   state: object,
 * }} deps
 * @returns {{ loaders: Record<string, () => void> }}
 */
export function mountPages({ api, toast }) {
  // ══════════════════════════════════════════════════════ 插件

  async function loadPlugins() {
    const box = $('plugin-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/plugins');
      const cfgHint = $('plugin-hint');
      const py = data.python ?? {};
      if (cfgHint) {
        const parts = [`扫描目录：${data.dir}`];
        if (data.enabled === false) parts.push('（插件系统已在配置中关闭）');
        if (py.available) {
          const lang = pythonParts(py);
          if (lang) parts.push(`· ${lang}`);
        }
        cfgHint.textContent = parts.join(' ');
      }

      // Python 宿主单独一块状态，出问题时能一眼看出是环境问题还是插件问题
      renderPythonStatus(py);

      const list = data.plugins ?? [];
      if (list.length === 0) {
        box.innerHTML = `<div class="empty">
          还没有插件。两种写法任选：<br />
          · JavaScript：建 <code>plugins/你的插件名/index.mjs</code>，默认导出一个对象（可用 <code>definePlugin</code>）<br />
          · Python：建 <code>plugins/你的插件名/plugin.py</code>，里面写 <code>PLUGIN = define_plugin(...)</code>
        </div>`;
        return;
      }

      box.innerHTML = list.map((p) => {
        const state = p.disabled
          ? '<span class="pill is-warn">已禁用</span>'
          : p.loaded
            ? '<span class="pill is-ok">已加载</span>'
            : '<span class="pill is-bad">加载失败</span>';

        // 语言标记：一眼分清是 JS 还是 Python 插件
        const langPill = p.language === 'python'
          ? '<span class="pill">Python</span>'
          : p.language === 'javascript'
            ? '<span class="pill">JS</span>'
            : '';

        // AstrBot 插件有专门提示：不是加载失败，而是根本跑不了
        const kindHint = p.kind === 'astrbot'
          ? '<div class="row-error">这是 AstrBot 插件，依赖 AstrBot 框架，本程序无法运行。改用 <code>plugin.py</code> + <code>define_plugin(...)</code> 即可。</div>'
          : '';

        const cmds = (p.commands ?? []).map((c) => `<code class="tag">${esc(c)}</code>`).join(' ');
        const tools = (p.tools ?? []).map((t) => `<code class="tag">${esc(t)}</code>`).join(' ');
        const depHint = p.deps && p.deps.ok === false
          ? `<div class="row-error">依赖安装失败：${esc(p.deps.error ?? '')}</div>`
          : '';

        return `<div class="row-card">
          <div class="row-main">
            <div class="row-title">
              <strong>${esc(p.name)}</strong>
              ${p.version ? `<span class="muted">v${esc(p.version)}</span>` : ''}
              ${langPill}
              ${state}
            </div>
            ${p.description ? `<div class="row-desc">${esc(p.description)}</div>` : ''}
            ${kindHint}
            ${p.error && p.kind !== 'astrbot' ? `<div class="row-error">${esc(p.error)}</div>` : ''}
            ${depHint}
            ${cmds ? `<div class="row-meta">指令：${cmds}</div>` : ''}
            ${tools ? `<div class="row-meta">工具：${tools}</div>` : ''}
            ${p.author ? `<div class="row-meta">作者：${esc(p.author)}</div>` : ''}
            ${p.dirName && p.dirName !== p.name ? `<div class="row-meta">目录：<code>${esc(p.dirName)}</code></div>` : ''}
          </div>
          <div class="row-actions">
            <button class="btn btn-small" data-plugin-reload="${esc(p.name)}" type="button">重载</button>
            <button class="btn btn-small" data-plugin-toggle="${esc(p.name)}" data-disabled="${p.disabled ? '1' : '0'}" type="button">
              ${p.disabled ? '启用' : '禁用'}
            </button>
          </div>
        </div>`;
      }).join('');
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  /** 拼出 Python 环境的一句话摘要 */
  function pythonParts(py) {
    if (!py || py.available === false) return '';
    const bits = [];
    bits.push(py.running ? '宿主运行中' : '宿主未启动');
    bits.push(py.venvReady ? 'venv 已就绪' : '未建 venv（用到依赖时自动创建）');
    const pyCount = (py.plugins ?? []).length;
    if (pyCount > 0) bits.push(`${pyCount} 个 Python 插件`);
    return bits.join('，');
  }

  /** 渲染 Python 环境状态卡片 */
  function renderPythonStatus(py) {
    const box = $('plugin-python-status');
    if (!box) return;

    if (!py || py.available === false) {
      box.innerHTML = '<div class="empty">Python 插件未启用（可在设置里打开 plugins.python.enabled）</div>';
      return;
    }

    const deps = py.deps ?? {};
    const depRows = Object.entries(deps).map(([name, r]) => {
      const cls = r.ok ? 'is-ok' : 'is-bad';
      const text = r.ok
        ? (r.skipped ? esc(r.skipped) : `已安装 ${(r.installed ?? []).length} 个包`)
        : esc(r.error ?? '失败');
      return `<div class="row-meta"><code>${esc(name)}</code> <span class="pill ${cls}">${r.ok ? '依赖就绪' : '依赖失败'}</span> ${text}</div>`;
    }).join('');

    const errRows = Object.entries(py.errors ?? {})
      .map(([name, reason]) => `<div class="row-error"><strong>${esc(name)}</strong>：${esc(reason)}</div>`)
      .join('');

    box.innerHTML = `
      <div class="row-meta">
        宿主：${py.running ? '<span class="pill is-ok">运行中</span>' : '<span class="pill is-warn">未启动</span>'}
        解释器：<code>${esc(py.python ?? '')}</code>
      </div>
      <div class="row-meta">
        venv：${py.venvReady ? '<span class="pill is-ok">已就绪</span>' : '<span class="pill is-warn">未创建</span>'}
        <code>${esc(py.venvPath ?? '')}</code>
      </div>
      ${depRows}
      ${errRows}`;
  }

  // ══════════════════════════════════════════════════════ 提供商

  /** 缓存当前配置，避免反复请求 */
  let cfgCache = null;

  async function loadProviders() {
    const box = $('provider-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/config');
      cfgCache = data.config ?? {};
      renderProviders();
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  function renderProviders() {
    const box = $('provider-list');
    if (!box) return;

    const providers = cfgCache?.ai?.providers ?? [];
    const activeId = cfgCache?.ai?.providerId ?? '';

    if (providers.length === 0) {
      box.innerHTML = `<div class="empty">
        还没有配置提供商。下拉「设置 → AI 对话」的直连配置可以继续用；
        在这里加多个提供商后，就能给不同群分配不同模型。
      </div>`;
      return;
    }

    box.innerHTML = providers.map((p) => {
      const isActive = p.id === activeId;
      return `<div class="row-card">
        <div class="row-main">
          <div class="row-title">
            <strong>${esc(p.label)}</strong>
            ${isActive ? '<span class="pill is-ok">当前使用</span>' : ''}
            ${p.hasApiKey ? '<span class="pill">密钥已设</span>' : '<span class="pill is-warn">未设密钥</span>'}
          </div>
          <div class="row-meta">ID：<code>${esc(p.id)}</code></div>
          <div class="row-meta">地址：<code>${esc(p.baseUrl || '（继承主配置）')}</code></div>
          <div class="row-meta">模型：<code>${esc(p.model || '（继承主配置）')}</code></div>
        </div>
        <div class="row-actions">
          ${isActive
            ? '<button class="btn btn-small" data-provider-unset="1" type="button">取消默认</button>'
            : `<button class="btn btn-small btn-primary" data-provider-set="${esc(p.id)}" type="button">设为默认</button>`}
          <button class="btn btn-small" data-provider-edit="${esc(p.id)}" type="button">编辑</button>
          <button class="btn btn-small btn-danger" data-provider-del="${esc(p.id)}" type="button">删除</button>
        </div>
      </div>`;
    }).join('');
    renderFallbacks();
  }

  let fallbackDraft = null;

  function getFallbacks() {
    if (Array.isArray(fallbackDraft)) return fallbackDraft;
    return (cfgCache?.ai?.fallbacks ?? []).map((f) => ({ ...f }));
  }

  function renderFallbacks() {
    const listBox = $('fallback-list');
    const pickSel = $('fallback-quick-pick');
    const countPill = $('fallback-count-pill');
    const providers = cfgCache?.ai?.providers ?? [];

    if (pickSel) {
      pickSel.innerHTML = [
        '<option value="">选择要加入容灾队列的提供商…</option>',
        ...providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}${p.model ? ` · ${esc(p.model)}` : ''}</option>`),
      ].join('');
    }

    const list = getFallbacks();
    if (countPill) countPill.textContent = `${list.length} 个备用`;

    if (listBox) {
      if (list.length === 0) {
        listBox.innerHTML = '<div class="empty">尚未配置备用通道。主通道异常时将直接报错。</div>';
      } else {
        listBox.innerHTML = list.map((f, i) => `
          <div class="row-card">
            <div class="row-main">
              <div class="row-title">
                <span class="pill">#${i + 1}</span>
                <strong>${esc(f.label || `备用通道 ${i + 1}`)}</strong>
                ${f.hasApiKey || f.apiKey ? '<span class="pill">密钥已设</span>' : '<span class="pill is-warn">继承主通道密钥</span>'}
              </div>
              <div class="row-meta">地址：<code>${esc(f.baseUrl || '（继承主通道）')}</code>｜模型：<code>${esc(f.model || '（继承主通道）')}</code></div>
            </div>
            <div class="row-actions">
              ${i > 0 ? `<button class="btn btn-small" data-fb-up="${i}" type="button">上移</button>` : ''}
              ${i < list.length - 1 ? `<button class="btn btn-small" data-fb-down="${i}" type="button">下移</button>` : ''}
              <button class="btn btn-small" data-fb-edit="${i}" type="button">编辑</button>
              <button class="btn btn-small btn-danger" data-fb-del="${i}" type="button">移除</button>
            </div>
          </div>
        `).join('');
      }
    }

    const triggers = new Set(cfgCache?.ai?.failoverOn ?? ['network', 'timeout', 'server', 'rate_limit', 'auth']);
    document.querySelectorAll('#failover-triggers input[type="checkbox"]').forEach((cb) => {
      cb.checked = triggers.has(cb.value);
    });
  }

  /** 把提供商列表整体提交（服务端严格按 id 回填留空的密钥） */
  async function saveProviders(providers, providerId) {
    const patch = { ai: { providers } };
    if (providerId !== undefined) patch.ai.providerId = providerId;
    const data = await api('PUT', '/api/config', patch);
    cfgCache = data.config ?? cfgCache;
    window.dispatchEvent(new CustomEvent('qqbot:config-updated', { detail: cfgCache }));
    renderProviders();
    return data.config;
  }

  // ══════════════════════════════════════════════════════ 知识库

  async function loadKnowledge() {
    const box = $('kb-doc-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/knowledge');
      const stat = $('kb-stats');
      const stats = data.stats ?? {};
      if (stat) {
        stat.textContent = data.available
          ? `共 ${fmtNum(stats.docs)} 篇文档 · ${fmtNum(stats.chunks)} 个片段 · ${fmtNum(stats.chars)} 字`
            + (data.enabled ? '' : '（知识库已在配置中关闭，不会注入）')
          : '知识库未启用';
      }

      const docs = data.docs ?? [];
      if (docs.length === 0) {
        box.innerHTML = '<div class="empty">还没有文档。贴一段内容到下面，或导入文本文件。</div>';
        return;
      }

      box.innerHTML = docs.map((d) => `<div class="row-card">
        <div class="row-main">
          <div class="row-title"><strong>${esc(d.title)}</strong></div>
          <div class="row-meta">${fmtNum(d.chars)} 字 · ${fmtNum(d.chunks)} 个片段 · 添加于 ${fmtTime(d.addedAt)}</div>
        </div>
        <div class="row-actions">
          <button class="btn btn-small" data-kb-view="${esc(d.id)}" type="button">查看</button>
          <button class="btn btn-small btn-danger" data-kb-del="${esc(d.id)}" type="button">删除</button>
        </div>
      </div>`).join('');
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  // ══════════════════════════════════════════════════════ 定时任务

  async function loadCron() {
    const box = $('cron-job-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/cron');
      const hint = $('cron-hint');
      if (hint) {
        hint.textContent = data.available
          ? (data.enabled
            ? `调度器${data.running ? '运行中' : '未启动'}，共 ${fmtNum((data.jobs ?? []).length)} 个任务`
            : '定时任务已在配置中关闭')
          : '定时任务未启用';
      }

      const jobs = data.jobs ?? [];
      if (jobs.length === 0) {
        box.innerHTML = '<div class="empty">还没有定时任务。点下面「新增任务」创建一个。</div>';
      } else {
        box.innerHTML = jobs.map((j) => `<div class="row-card">
          <div class="row-main">
            <div class="row-title">
              <strong>${esc(j.label)}</strong>
              ${j.enabled === false ? '<span class="pill">已停用</span>' : ''}
              ${j.valid === false ? '<span class="pill is-bad">表达式有误</span>' : ''}
              ${j.isRunning ? '<span class="pill is-warn">执行中</span>' : ''}
            </div>
            <div class="row-meta"><code>${esc(j.spec)}</code> — ${esc(j.description)}</div>
            <div class="row-meta">
              ${j.scope === 'group' ? '群聊' : '私聊'} <code>${esc(j.targetId)}</code>
              · ${j.text ? '发固定文案' : '由 AI 生成'}
              · 上次执行：${fmtTime(j.lastRun)}
            </div>
          </div>
          <div class="row-actions">
            <button class="btn btn-small btn-primary" data-cron-run="${esc(j.id)}" type="button">立即执行</button>
            <button class="btn btn-small" data-cron-edit="${esc(j.id)}" type="button">编辑</button>
            <button class="btn btn-small btn-danger" data-cron-del="${esc(j.id)}" type="button">删除</button>
          </div>
        </div>`).join('');
      }

      // 执行历史
      const hist = $('cron-history');
      if (hist) {
        const list = data.history ?? [];
        hist.innerHTML = list.length === 0
          ? '<div class="empty">还没有执行记录</div>'
          : list.map((h) => `<div class="log-line ${h.ok ? '' : 'error'}">
              <span class="t">${fmtTime(new Date(h.at).getTime())}</span>
              <span>${h.ok ? '✓' : '✗'} ${esc(h.label)}${h.error ? ` — ${esc(h.error)}` : ''}</span>
            </div>`).join('');
      }
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  // ══════════════════════════════════════════════════════ 人格

  async function loadPersonas() {
    const box = $('persona-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/config');
      cfgCache = data.config ?? {};
      renderPersonas();
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  function renderPersonas() {
    const box = $('persona-list');
    if (!box) return;

    const personas = cfgCache?.personas ?? [];
    const activeId = cfgCache?.activePersonaId ?? '';
    const providers = cfgCache?.ai?.providers ?? [];

    if (personas.length === 0) {
      box.innerHTML = `<div class="empty">
        还没有人格。默认使用「设置 → AI 对话」里的系统提示词；
        在这里可以保存多套人设，并按会话绑定。
      </div>`;
      return;
    }

    box.innerHTML = personas.map((p) => {
      const isActive = p.id === activeId;
      const provider = providers.find((x) => x.id === p.providerId);
      const preview = String(p.prompt ?? '').slice(0, 80).replace(/\n/g, ' ');

      return `<div class="row-card">
        <div class="row-main">
          <div class="row-title">
            <strong>${esc(p.name)}</strong>
            ${isActive ? '<span class="pill is-ok">默认人格</span>' : ''}
            ${provider ? `<span class="pill">模型：${esc(provider.label)}</span>` : ''}
            ${Number(p.temperature) >= 0 ? `<span class="pill">温度 ${esc(p.temperature)}</span>` : ''}
          </div>
          <div class="row-desc">${esc(preview)}${String(p.prompt ?? '').length > 80 ? '…' : ''}</div>
        </div>
        <div class="row-actions">
          ${isActive
            ? '<button class="btn btn-small" data-persona-unset="1" type="button">取消默认</button>'
            : `<button class="btn btn-small btn-primary" data-persona-set="${esc(p.id)}" type="button">设为默认</button>`}
          <button class="btn btn-small" data-persona-edit="${esc(p.id)}" type="button">编辑</button>
          <button class="btn btn-small btn-danger" data-persona-del="${esc(p.id)}" type="button">删除</button>
        </div>
      </div>`;
    }).join('');
  }

  async function savePersonas(personas, activePersonaId) {
    const patch = { personas };
    if (activePersonaId !== undefined) patch.activePersonaId = activePersonaId;
    const data = await api('PUT', '/api/config', patch);
    cfgCache = data.config ?? cfgCache;
    renderPersonas();
    return data.config;
  }

  // ══════════════════════════════════════════════════════ 日志中心

  function loadLogs(state) {
    const box = $('log-center');
    if (!box) return;
    renderLogCenter(state);
  }

  function renderLogCenter(state) {
    const box = $('log-center');
    if (!box) return;

    const level = $('log-filter-level')?.value ?? 'all';
    const kw = ($('log-filter-kw')?.value ?? '').trim().toLowerCase();

    let list = state.logs ?? [];
    if (level !== 'all') list = list.filter((l) => l.level === level);
    if (kw) {
      list = list.filter((l) => String(l.text ?? '').toLowerCase().includes(kw)
        || String(l.message ?? '').toLowerCase().includes(kw));
    }

    if (list.length === 0) {
      box.innerHTML = '<div class="empty">没有匹配的日志</div>';
      return;
    }

    box.innerHTML = list.slice(-500).map((l) => {
      const text = l.text ?? l.message ?? '';
      const at = l.at ? fmtTime(l.at) : '';
      return `<div class="log-line ${esc(l.level ?? '')}">
        <span class="t">${esc(at)}</span>
        <span class="m">${esc(text)}</span>
      </div>`;
    }).join('');
  }

  // ══════════════════════════════════════════════════════ 事件绑定

  function bind() {
    // ---- 插件
    $('btn-plugin-reload-all')?.addEventListener('click', async () => {
      try {
        const out = await api('POST', '/api/plugins/reload', {});
        toast('plugin-toast', `已重载：成功 ${out.loaded ?? 0}，失败 ${out.failed ?? 0}`, (out.failed ?? 0) > 0 ? 'warn' : 'ok');
        await loadPlugins();
      } catch (err) {
        toast('plugin-toast', err.message, 'error');
      }
    });

    // 只查仓库信息，不落盘
    $('btn-plugin-preview')?.addEventListener('click', async () => {
      const repo = $('plugin-install-repo').value.trim();
      const box = $('plugin-install-result');
      if (!repo) {
        toast('plugin-toast', '请先填写仓库地址', 'error');
        return;
      }
      box.className = 'result';
      box.textContent = '正在查询仓库…';
      try {
        const d = await api('POST', '/api/plugins/install/preview', { repo });
        const lines = [
          `仓库：${d.fullName}`,
          d.description ? `简介：${d.description}` : '',
          `语言：${d.language || '未知'}　默认分支：${d.defaultBranch}　★ ${fmtNum(d.stars)}`,
        ].filter(Boolean);

        if (d.likelyIncompatible) {
          lines.push('');
          lines.push('⚠ 这是一个 Python 仓库。本程序的插件只支持 JavaScript（ESM），大概率无法加载。');
        }
        box.className = d.likelyIncompatible ? 'result warn-text' : 'result ok';
        box.textContent = lines.join('\n');
      } catch (err) {
        box.className = 'result error';
        box.textContent = err.message;
      }
    });

    $('btn-plugin-install')?.addEventListener('click', async () => {
      const repo = $('plugin-install-repo').value.trim();
      const box = $('plugin-install-result');
      if (!repo) {
        toast('plugin-toast', '请先填写仓库地址', 'error');
        return;
      }

      box.className = 'result';
      box.textContent = '正在下载并安装…（仓库较大时需要几秒）';

      try {
        const out = await api('POST', '/api/plugins/install', {
          repo,
          name: $('plugin-install-name').value.trim(),
          ref: $('plugin-install-ref').value.trim(),
          subdir: $('plugin-install-subdir').value.trim(),
          token: $('plugin-install-token').value.trim(),
          overwrite: $('plugin-install-overwrite').checked,
        });

        const inst = out.installed ?? {};
        const lines = [
          `已安装到：plugins/${inst.name}`,
          `类型：${inst.kind === 'esm' ? 'JavaScript 插件' : inst.kind === 'astrbot' ? 'AstrBot（Python）插件' : '未知类型'}`,
          inst.entry ? `入口：${inst.entry}` : '',
          `文件：${fmtNum(inst.fileCount)} 个，${fmtSize(inst.bytes)}`,
          inst.ref ? `分支：${inst.ref}` : '',
          '',
          out.message || '',
        ].filter(Boolean);

        if (!out.compatible) {
          // 已下载但无法加载：不报错，但要说清楚为什么，并给出下一步
          box.className = 'result warn-text';
          const meta = inst.meta ?? {};
          const extra = [];
          if (meta.pluginName) extra.push(`原插件名：${meta.pluginName}`);
          if (meta.displayName) extra.push(`显示名：${meta.displayName}`);
          if (meta.requirements?.length) extra.push(`需要 Python 依赖：${meta.requirements.join('、')}`);
          if (extra.length) {
            lines.push('');
            lines.push(...extra);
          }
          lines.push('');
          lines.push('文件已保存，但不会被加载。你可以：');
          lines.push('· 删掉 plugins/ 下的这个目录，或');
          lines.push('· 改用本程序的插件格式（JavaScript）重新实现，或');
          lines.push('· 单独部署 AstrBot 来运行那个 Python 插件。');
          box.textContent = lines.join('\n');
        } else {
          box.className = 'result ok';
          box.textContent = lines.join('\n');
        }

        // 清空输入，避免重复提交
        $('plugin-install-repo').value = '';
        $('plugin-install-name').value = '';
        $('plugin-install-ref').value = '';
        $('plugin-install-subdir').value = '';
        $('plugin-install-token').value = '';
        $('plugin-install-overwrite').checked = false;

        await loadPlugins();
      } catch (err) {
        box.className = 'result error';
        box.textContent = err.message;
      }
    });

    document.addEventListener('click', async (event) => {
      const reloadBtn = event.target.closest('[data-plugin-reload]');
      if (reloadBtn) {
        const name = reloadBtn.dataset.pluginReload;
        try {
          await api('POST', '/api/plugins/reload', { name });
          toast('plugin-toast', `已重载 ${name}`, 'ok');
          await loadPlugins();
        } catch (err) {
          toast('plugin-toast', `重载失败：${err.message}`, 'error');
        }
        return;
      }

      const toggleBtn = event.target.closest('[data-plugin-toggle]');
      if (toggleBtn) {
        const name = toggleBtn.dataset.pluginToggle;
        const disabled = toggleBtn.dataset.disabled === '1';
        try {
          const data = await api('GET', '/api/plugins');
          const current = new Set((data.plugins ?? []).filter((p) => p.disabled).map((p) => p.name));
          if (disabled) current.delete(name);
          else current.add(name);
          await api('PUT', '/api/plugins/disabled', { disabled: [...current] });
          await api('POST', '/api/plugins/reload', {});
          toast('plugin-toast', disabled ? `已启用 ${name}` : `已禁用 ${name}`, 'ok');
          await loadPlugins();
        } catch (err) {
          toast('plugin-toast', err.message, 'error');
        }
        return;
      }

      // ---- 提供商
      const setProvider = event.target.closest('[data-provider-set]');
      if (setProvider) {
        try {
          await saveProviders(cfgCache?.ai?.providers ?? [], setProvider.dataset.providerSet);
          toast('provider-toast', '已切换默认提供商', 'ok');
        } catch (err) {
          toast('provider-toast', err.message, 'error');
        }
        return;
      }

      const unsetProvider = event.target.closest('[data-provider-unset]');
      if (unsetProvider) {
        try {
          await saveProviders(cfgCache?.ai?.providers ?? [], '');
          toast('provider-toast', '已取消默认提供商（回到直连配置）', 'ok');
        } catch (err) {
          toast('provider-toast', err.message, 'error');
        }
        return;
      }

      const editProvider = event.target.closest('[data-provider-edit]');
      if (editProvider) {
        const id = editProvider.dataset.providerEdit;
        const p = (cfgCache?.ai?.providers ?? []).find((x) => x.id === id);
        if (!p) return;
        $('provider-edit-id').value = p.id;
        $('provider-edit-label').value = p.label ?? '';
        $('provider-edit-url').value = p.baseUrl ?? '';
        $('provider-edit-model').value = p.model ?? '';
        $('provider-edit-key').value = '';
        $('provider-edit-key').placeholder = p.hasApiKey ? '留空表示不修改' : 'sk-...';
        const keyHint = $('provider-edit-key-hint');
        if (keyHint) {
          keyHint.textContent = p.hasApiKey ? `已保存：${p.apiKeyMask}（留空则不修改）` : '尚未设置（留空将尝试继承直连配置密钥）';
        }
        $('provider-form-title').textContent = `编辑：${p.label}`;
        $('provider-form').hidden = false;
        return;
      }

      const delProvider = event.target.closest('[data-provider-del]');
      if (delProvider) {
        const id = delProvider.dataset.providerDel;
        if (!window.confirm('确认删除这个提供商？')) return;
        try {
          const list = (cfgCache?.ai?.providers ?? []).filter((x) => x.id !== id);
          const nextActive = cfgCache?.ai?.providerId === id ? '' : undefined;
          await saveProviders(list, nextActive);
          toast('provider-toast', '已删除', 'ok');
        } catch (err) {
          toast('provider-toast', err.message, 'error');
        }
        return;
      }

      // ---- 备用通道（容灾）
      const fbUp = event.target.closest('[data-fb-up]');
      if (fbUp) {
        const i = Number(fbUp.dataset.fbUp);
        const list = getFallbacks();
        if (i > 0) {
          [list[i - 1], list[i]] = [list[i], list[i - 1]];
          fallbackDraft = list;
          renderFallbacks();
        }
        return;
      }

      const fbDown = event.target.closest('[data-fb-down]');
      if (fbDown) {
        const i = Number(fbDown.dataset.fbDown);
        const list = getFallbacks();
        if (i < list.length - 1) {
          [list[i], list[i + 1]] = [list[i + 1], list[i]];
          fallbackDraft = list;
          renderFallbacks();
        }
        return;
      }

      const fbEdit = event.target.closest('[data-fb-edit]');
      if (fbEdit) {
        const i = Number(fbEdit.dataset.fbEdit);
        const f = getFallbacks()[i];
        if (!f) return;
        $('fallback-edit-index').value = String(i);
        $('fallback-edit-label').value = f.label ?? '';
        $('fallback-edit-url').value = f.baseUrl ?? '';
        $('fallback-edit-model').value = f.model ?? '';
        $('fallback-edit-key').value = '';
        $('fallback-form-title').textContent = `编辑备用通道 #${i + 1}`;
        $('fallback-form').hidden = false;
        return;
      }

      const fbDel = event.target.closest('[data-fb-del]');
      if (fbDel) {
        const i = Number(fbDel.dataset.fbDel);
        const list = getFallbacks();
        list.splice(i, 1);
        fallbackDraft = list;
        renderFallbacks();
        return;
      }

      // ---- 知识库
      const kbView = event.target.closest('[data-kb-view]');
      if (kbView) {
        try {
          const data = await api('GET', `/api/knowledge/doc?id=${encodeURIComponent(kbView.dataset.kbView)}`);
          $('kb-view-title').textContent = data.doc.title;
          $('kb-view-content').textContent = data.doc.content;
          $('kb-view').hidden = false;
        } catch (err) {
          toast('kb-toast', err.message, 'error');
        }
        return;
      }

      const kbDel = event.target.closest('[data-kb-del]');
      if (kbDel) {
        if (!window.confirm('确认删除这篇文档？')) return;
        try {
          await api('DELETE', `/api/knowledge/doc?id=${encodeURIComponent(kbDel.dataset.kbDel)}`);
          toast('kb-toast', '已删除', 'ok');
          await loadKnowledge();
        } catch (err) {
          toast('kb-toast', err.message, 'error');
        }
        return;
      }

      // ---- 定时任务
      const cronRun = event.target.closest('[data-cron-run]');
      if (cronRun) {
        try {
          await api('POST', '/api/cron/run', { id: cronRun.dataset.cronRun });
          toast('cron-toast', '已执行', 'ok');
          await loadCron();
        } catch (err) {
          toast('cron-toast', `执行失败：${err.message}`, 'error');
        }
        return;
      }

      const cronEdit = event.target.closest('[data-cron-edit]');
      if (cronEdit) {
        const data = await api('GET', '/api/cron').catch(() => null);
        const job = (data?.jobs ?? []).find((j) => j.id === cronEdit.dataset.cronEdit);
        if (!job) return;
        fillCronForm(job);
        return;
      }

      const cronDel = event.target.closest('[data-cron-del]');
      if (cronDel) {
        if (!window.confirm('确认删除这个任务？')) return;
        try {
          const cfg = await api('GET', '/api/config');
          const jobs = (cfg.config?.cron?.jobs ?? []).filter((j) => j.id !== cronDel.dataset.cronDel);
          await api('PUT', '/api/config', { cron: { jobs } });
          toast('cron-toast', '已删除', 'ok');
          await loadCron();
        } catch (err) {
          toast('cron-toast', err.message, 'error');
        }
        return;
      }

      // ---- 人格
      const setPersona = event.target.closest('[data-persona-set]');
      if (setPersona) {
        try {
          await savePersonas(cfgCache?.personas ?? [], setPersona.dataset.personaSet);
          toast('persona-toast', '已设为默认人格', 'ok');
        } catch (err) {
          toast('persona-toast', err.message, 'error');
        }
        return;
      }

      const unsetPersona = event.target.closest('[data-persona-unset]');
      if (unsetPersona) {
        try {
          await savePersonas(cfgCache?.personas ?? [], '');
          toast('persona-toast', '已取消默认人格（回到系统提示词）', 'ok');
        } catch (err) {
          toast('persona-toast', err.message, 'error');
        }
        return;
      }

      const editPersona = event.target.closest('[data-persona-edit]');
      if (editPersona) {
        const id = editPersona.dataset.personaEdit;
        const p = (cfgCache?.personas ?? []).find((x) => x.id === id);
        if (!p) return;
        $('persona-edit-id').value = p.id;
        $('persona-edit-name').value = p.name ?? '';
        $('persona-edit-prompt').value = p.prompt ?? '';
        $('persona-edit-temp').value = Number(p.temperature) >= 0 ? p.temperature : '';
        renderPersonaProviderOptions(p.providerId);
        $('persona-form-title').textContent = `编辑：${p.name}`;
        $('persona-form').hidden = false;
        return;
      }

      const delPersona = event.target.closest('[data-persona-del]');
      if (delPersona) {
        const id = delPersona.dataset.personaDel;
        if (!window.confirm('确认删除这个人格？')) return;
        try {
          const list = (cfgCache?.personas ?? []).filter((x) => x.id !== id);
          const nextActive = cfgCache?.activePersonaId === id ? '' : undefined;
          await savePersonas(list, nextActive);
          toast('persona-toast', '已删除', 'ok');
        } catch (err) {
          toast('persona-toast', err.message, 'error');
        }
        return;
      }
    });

    // ---- 提供商表单
    window.addEventListener('qqbot:config-updated', (ev) => {
      if (!ev?.detail) return;
      cfgCache = ev.detail;
      renderProviders();
    });

    $('btn-provider-new')?.addEventListener('click', () => {
      const keyHint = $('provider-edit-key-hint');
      if (keyHint) keyHint.textContent = '留空将尝试继承直连配置中的密钥';
      $('provider-edit-id').value = '';
      $('provider-edit-label').value = '';
      $('provider-edit-url').value = '';
      $('provider-edit-model').value = '';
      $('provider-edit-key').value = '';
      $('provider-edit-key').placeholder = 'sk-...';
      $('provider-form-title').textContent = '新增提供商';
      $('provider-form').hidden = false;
    });

    $('btn-provider-cancel')?.addEventListener('click', () => {
      $('provider-form').hidden = true;
    });

    $('btn-provider-save')?.addEventListener('click', async () => {
      const id = $('provider-edit-id').value.trim();
      const label = $('provider-edit-label').value.trim();
      const baseUrl = $('provider-edit-url').value.trim();
      const model = $('provider-edit-model').value.trim();
      const apiKey = $('provider-edit-key').value.trim();

      if (!baseUrl && !model) {
        toast('provider-toast', '地址与模型至少填一个', 'error');
        return;
      }

      try {
        const list = [...(cfgCache?.ai?.providers ?? [])];
        const newId = id || `provider-${Date.now().toString(36)}`;
        const idx = list.findIndex((x) => x.id === newId);
        const entry = { id: newId, label: label || newId, baseUrl, model, apiKey };
        if (idx >= 0) list[idx] = { ...list[idx], ...entry };
        else list.push(entry);

        // 提交前把脱敏的空密钥换成已有的（服务端也会按 id 回填，这里只是更直观）
        const payload = list.map((p) => ({ ...p, apiKey: p.apiKey ?? '' }));
        await saveProviders(payload);
        $('provider-form').hidden = true;
        toast('provider-toast', '已保存', 'ok');
      } catch (err) {
        toast('provider-toast', err.message, 'error');
      }
    });

    // ---- 备用通道（容灾）操作
    $('btn-fallback-add-pick')?.addEventListener('click', () => {
      const pid = $('fallback-quick-pick')?.value;
      if (!pid) return;
      const p = (cfgCache?.ai?.providers ?? []).find((x) => x.id === pid);
      if (!p) return;
      const list = getFallbacks();
      if (list.length >= 5) {
        toast('provider-toast', '最多支持 5 个备用通道', 'warn');
        return;
      }
      list.push({
        label: p.label || p.id,
        baseUrl: p.baseUrl || '',
        model: p.model || '',
        apiKey: '',
      });
      fallbackDraft = list;
      renderFallbacks();
      toast('provider-toast', `已将「${p.label}」加入备用队列（别忘了点“保存容灾策略”）`, 'ok');
    });

    $('btn-fallback-new')?.addEventListener('click', () => {
      $('fallback-edit-index').value = '-1';
      $('fallback-edit-label').value = '';
      $('fallback-edit-url').value = '';
      $('fallback-edit-model').value = '';
      $('fallback-edit-key').value = '';
      $('fallback-form-title').textContent = '新增备用通道';
      $('fallback-form').hidden = false;
    });

    $('btn-fallback-cancel')?.addEventListener('click', () => {
      $('fallback-form').hidden = true;
    });

    $('btn-fallback-save-item')?.addEventListener('click', () => {
      const idx = Number($('fallback-edit-index').value);
      const label = $('fallback-edit-label').value.trim();
      const baseUrl = $('fallback-edit-url').value.trim();
      const model = $('fallback-edit-model').value.trim();
      const apiKey = $('fallback-edit-key').value.trim();
      if (!baseUrl && !model && !apiKey) {
        toast('provider-toast', '地址、模型、密钥至少填一项', 'error');
        return;
      }
      const list = getFallbacks();
      const entry = {
        label: label || `备用通道 ${idx >= 0 ? idx + 1 : list.length + 1}`,
        baseUrl,
        model,
        ...(apiKey ? { apiKey } : (idx >= 0 ? { apiKey: list[idx]?.apiKey ?? '' } : { apiKey: '' })),
      };
      if (idx >= 0 && idx < list.length) list[idx] = { ...list[idx], ...entry };
      else if (list.length < 5) list.push(entry);
      else {
        toast('provider-toast', '最多支持 5 个备用通道', 'warn');
        return;
      }
      fallbackDraft = list;
      $('fallback-form').hidden = true;
      renderFallbacks();
    });

    $('btn-failover-save')?.addEventListener('click', async () => {
      const failoverOn = [...document.querySelectorAll('#failover-triggers input[type="checkbox"]:checked')]
        .map((cb) => cb.value);
      const fallbacks = getFallbacks().map((f) => ({
        label: f.label ?? '',
        baseUrl: f.baseUrl ?? '',
        model: f.model ?? '',
        apiKey: f.apiKey ?? '',
      }));
      try {
        const data = await api('PUT', '/api/config', { ai: { fallbacks, failoverOn } });
        cfgCache = data.config ?? cfgCache;
        fallbackDraft = null;
        window.dispatchEvent(new CustomEvent('qqbot:config-updated', { detail: cfgCache }));
        renderFallbacks();
        toast('provider-toast', '容灾策略已保存', 'ok');
      } catch (err) {
        toast('provider-toast', err.message, 'error');
      }
    });

    // ---- 知识库
    $('btn-kb-add')?.addEventListener('click', async () => {
      const title = $('kb-new-title').value.trim();
      const content = $('kb-new-content').value;

      if (!content.trim()) {
        toast('kb-toast', '请先粘贴文档内容', 'error');
        return;
      }

      try {
        const out = await api('POST', '/api/knowledge/docs', { title, content });
        toast('kb-toast', `已添加（${out.chunks} 个片段）`, 'ok');
        $('kb-new-title').value = '';
        $('kb-new-content').value = '';
        await loadKnowledge();
      } catch (err) {
        toast('kb-toast', err.message, 'error');
      }
    });

    $('btn-kb-import')?.addEventListener('click', () => $('kb-file')?.click());

    $('kb-file')?.addEventListener('change', async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        $('kb-new-title').value = file.name.replace(/\.[^.]+$/, '');
        $('kb-new-content').value = text;
        toast('kb-toast', `已读取 ${file.name}，确认后点「添加文档」`, 'ok');
      } catch (err) {
        toast('kb-toast', `读取失败：${err.message}`, 'error');
      } finally {
        event.target.value = '';
      }
    });

    $('btn-kb-clear')?.addEventListener('click', async () => {
      if (!window.confirm('确认清空所有文档？此操作不可撤销。')) return;
      try {
        await api('DELETE', '/api/knowledge');
        toast('kb-toast', '已清空', 'ok');
        await loadKnowledge();
      } catch (err) {
        toast('kb-toast', err.message, 'error');
      }
    });

    $('btn-kb-search')?.addEventListener('click', async () => {
      const query = $('kb-search-input').value.trim();
      if (!query) {
        toast('kb-toast', '请输入检索词', 'error');
        return;
      }
      const box = $('kb-search-result');
      box.innerHTML = '<div class="empty">检索中…</div>';
      try {
        const out = await api('POST', '/api/knowledge/search', { query });
        const hits = out.hits ?? [];
        box.innerHTML = hits.length === 0
          ? '<div class="empty">没有命中（说明文档里没有相关内容，或关键词差异太大）</div>'
          : hits.map((h, i) => `<div class="hit-card">
              <div class="row-meta">[${i + 1}] 《${esc(h.title)}》 相关度 ${esc(h.score)}</div>
              <div class="hit-text">${esc(h.text)}</div>
            </div>`).join('');
      } catch (err) {
        box.innerHTML = `<div class="empty">检索失败：${esc(err.message)}</div>`;
      }
    });

    $('btn-kb-view-close')?.addEventListener('click', () => {
      $('kb-view').hidden = true;
    });

    // ---- 定时任务
    $('btn-cron-new')?.addEventListener('click', () => fillCronForm(null));

    $('btn-cron-cancel')?.addEventListener('click', () => {
      $('cron-form').hidden = true;
    });

    $('btn-cron-validate')?.addEventListener('click', async () => {
      const spec = $('cron-edit-spec').value.trim();
      const out = $('cron-spec-hint');
      if (!spec) {
        out.textContent = '请输入表达式';
        return;
      }
      try {
        const data = await api('POST', '/api/cron/validate', { spec });
        out.textContent = data.ok ? `✓ ${data.description}` : `✗ ${data.error}`;
        out.className = `field-hint ${data.ok ? 'ok' : 'error'}`;
      } catch (err) {
        out.textContent = err.message;
        out.className = 'field-hint error';
      }
    });

    $('btn-cron-save')?.addEventListener('click', async () => {
      const id = $('cron-edit-id').value.trim();
      const label = $('cron-edit-label').value.trim();
      const spec = $('cron-edit-spec').value.trim();
      const scope = $('cron-edit-scope').value;
      const targetId = $('cron-edit-target').value.trim();
      const prompt = $('cron-edit-prompt').value.trim();
      const text = $('cron-edit-text').value.trim();

      if (!spec || !targetId) {
        toast('cron-toast', '表达式与目标 ID 都必须填', 'error');
        return;
      }
      if (!prompt && !text) {
        toast('cron-toast', '「固定文案」与「AI 提示词」至少填一个', 'error');
        return;
      }

      try {
        const cfg = await api('GET', '/api/config');
        const jobs = [...(cfg.config?.cron?.jobs ?? [])];
        const newId = id || `job-${Date.now().toString(36)}`;
        const idx = jobs.findIndex((j) => j.id === newId);
        const entry = {
          id: newId,
          label: label || '未命名任务',
          spec,
          scope,
          targetId,
          prompt,
          text,
          enabled: true,
        };
        if (idx >= 0) jobs[idx] = { ...jobs[idx], ...entry };
        else jobs.push(entry);

        await api('PUT', '/api/config', { cron: { jobs } });
        $('cron-form').hidden = true;
        toast('cron-toast', '已保存', 'ok');
        await loadCron();
      } catch (err) {
        toast('cron-toast', err.message, 'error');
      }
    });

    // ---- 人格表单
    $('btn-persona-new')?.addEventListener('click', () => {
      $('persona-edit-id').value = '';
      $('persona-edit-name').value = '';
      $('persona-edit-prompt').value = '';
      $('persona-edit-temp').value = '';
      renderPersonaProviderOptions('');
      $('persona-form-title').textContent = '新增人格';
      $('persona-form').hidden = false;
    });

    $('btn-persona-cancel')?.addEventListener('click', () => {
      $('persona-form').hidden = true;
    });

    $('btn-persona-save')?.addEventListener('click', async () => {
      const id = $('persona-edit-id').value.trim();
      const name = $('persona-edit-name').value.trim();
      const prompt = $('persona-edit-prompt').value;
      const providerId = $('persona-edit-provider').value;
      const tempRaw = $('persona-edit-temp').value.trim();

      if (!name) {
        toast('persona-toast', '请填写人格名称', 'error');
        return;
      }
      if (!prompt.trim()) {
        toast('persona-toast', '请填写提示词', 'error');
        return;
      }

      try {
        const list = [...(cfgCache?.personas ?? [])];
        const newId = id || `persona-${Date.now().toString(36)}`;
        const idx = list.findIndex((p) => p.id === newId);
        const entry = {
          id: newId,
          name,
          prompt,
          providerId,
          temperature: tempRaw === '' ? -1 : Number(tempRaw),
        };
        if (idx >= 0) list[idx] = { ...list[idx], ...entry };
        else list.push(entry);

        await savePersonas(list);
        $('persona-form').hidden = true;
        toast('persona-toast', '已保存', 'ok');
      } catch (err) {
        toast('persona-toast', err.message, 'error');
      }
    });

    // ---- 日志中心
    $('log-filter-level')?.addEventListener('change', () => renderLogCenter(window.__qqbotState ?? {}));
    $('log-filter-kw')?.addEventListener('input', () => renderLogCenter(window.__qqbotState ?? {}));
    $('btn-log-clear')?.addEventListener('click', () => {
      if (window.__qqbotState) window.__qqbotState.logs = [];
      renderLogCenter(window.__qqbotState ?? {});
    });

    // ---- 主动消息
    $('btn-proactive-refresh')?.addEventListener('click', () => { void loadProactive(); });

    $('btn-proactive-save')?.addEventListener('click', async () => {
      try {
        await saveProactive();
        toast('proactive-toast', '已保存', 'ok');
      } catch (err) {
        toast('proactive-toast', err.message, 'error');
      }
    });

    // 会话列表用事件委托：条目是动态渲染的
    $('proactive-session-list')?.addEventListener('click', async (ev) => {
      const runBtn = ev.target.closest('[data-proactive-run]');
      const resetBtn = ev.target.closest('[data-proactive-reset]');

      if (runBtn) {
        const convId = runBtn.dataset.proactiveRun;
        runBtn.disabled = true;
        runBtn.textContent = '生成中…';
        try {
          const out = await api('POST', '/api/proactive/run', { convId });
          if (out.ok) {
            toast('proactive-toast', `已发出：${out.text ?? ''}`, 'ok', 6000);
          } else {
            // 失败原因翻译成人话，别只甩 reason 码
            const why = {
              busy: '该会话正在处理，稍后再试',
              disabled: '主动消息或该会话类型未启用',
              not_targeted: '该会话不在白名单里',
              ai_not_configured: 'AI 还没配置好',
              empty_response: '模型没有生成内容',
              send_failed: '发送失败（可能是被禁言或没有权限）',
              new_message_during_generation: '生成期间对方说话了，本次已丢弃',
              quiet_hours: '当前是免打扰时段',
              max_unanswered: '已达未回复上限',
            }[out.reason] ?? out.reason;
            toast('proactive-toast', `未发出：${why}`, 'warn', 6000);
          }
        } catch (err) {
          toast('proactive-toast', err.message, 'error');
        } finally {
          runBtn.disabled = false;
          runBtn.textContent = '立即触发';
          await loadProactive();
        }
      }

      if (resetBtn) {
        const convId = resetBtn.dataset.proactiveReset;
        try {
          await api('POST', '/api/proactive/reset', { convId });
          toast('proactive-toast', '计数已归零、时间已重排', 'ok');
          await loadProactive();
        } catch (err) {
          toast('proactive-toast', err.message, 'error');
        }
      }
    });

    // ---- 表情包
    $('btn-meme-refresh')?.addEventListener('click', () => { void loadMeme(); });

    $('btn-meme-save')?.addEventListener('click', async () => {
      try {
        await saveMeme();
        toast('meme-toast', '已保存', 'ok');
      } catch (err) {
        toast('meme-toast', err.message, 'error');
      }
    });

    $('btn-meme-install')?.addEventListener('click', async () => {
      const repo = $('meme-install-repo')?.value.trim() ?? '';
      const box = $('meme-install-result');
      if (!repo) {
        toast('meme-toast', '请先填写仓库地址', 'error');
        return;
      }
      if (!box) return;
      box.className = 'result';
      box.textContent = '正在下载并解包…（大包可能要几十秒）';

      const btn = $('btn-meme-install');
      if (btn) btn.disabled = true;
      try {
        const out = await api('POST', '/api/meme/install', {
          repo,
          subdir: $('meme-install-subdir')?.value.trim() ?? '',
          ref: $('meme-install-ref')?.value.trim() ?? '',
        });
        box.className = 'result ok';
        const skipped = (out.skipped ?? []).length;
        box.textContent = `已安装「${out.packId}」：${out.categories} 个分类，${out.images} 张图`
          + (skipped ? `；跳过 ${skipped} 个不合规文件` : '');
        $('meme-install-repo').value = '';
        await loadMeme();
      } catch (err) {
        box.className = 'result error';
        box.textContent = err.message;
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $('btn-meme-test')?.addEventListener('click', async () => {
      const box = $('meme-test-result');
      const category = $('meme-test-category')?.value ?? '';
      const targetId = $('meme-test-target')?.value.trim() ?? '';
      const scope = $('meme-test-scope')?.value ?? 'c2c';
      if (!box) return;
      if (!category) { toast('meme-toast', '还没有可选分类，先装个资源包', 'error'); return; }
      if (!targetId) { toast('meme-toast', '请填写 targetId', 'error'); return; }

      box.className = 'result';
      box.textContent = '正在发送…';
      try {
        const out = await api('POST', '/api/meme/test', { category, targetId, scope });
        box.className = 'result ok';
        box.textContent = `已发送：${out.packId} / ${category} / ${out.fileName}`;
      } catch (err) {
        box.className = 'result error';
        box.textContent = err.message;
      }
    });

    // 包列表用事件委托（条目动态渲染）
    $('meme-pack-list')?.addEventListener('click', async (ev) => {
      const delBtn = ev.target.closest('[data-meme-del]');
      const viewBtn = ev.target.closest('[data-meme-view]');

      if (viewBtn) {
        const packId = viewBtn.dataset.memeView;
        const target = $(`meme-cats-${packId}`);
        if (!target) return;
        if (target.dataset.loaded === '1') {
          target.hidden = !target.hidden;
          return;
        }
        target.hidden = false;
        target.innerHTML = '<div class="empty">加载中…</div>';
        try {
          const data = await api('GET', `/api/meme/pack?id=${encodeURIComponent(packId)}`);
          target.dataset.loaded = '1';
          target.innerHTML = (data.categories ?? []).map((c) => `
            <div class="row-meta" style="padding:4px 0">
              <strong>${esc(c.name)}</strong>
              <span class="muted">${c.count} 张${c.description ? ` · ${esc(c.description)}` : ''}</span>
            </div>`).join('') || '<div class="empty">这个包里没有图片</div>';
        } catch (err) {
          target.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
        }
      }

      if (delBtn) {
        const packId = delBtn.dataset.memeDel;
        if (!window.confirm(`确定删除资源包「${packId}」？里面的图片会一起删掉。`)) return;
        try {
          await api('POST', '/api/meme/delete-pack', { packId });
          toast('meme-toast', `已删除 ${packId}`, 'ok');
          await loadMeme();
        } catch (err) {
          toast('meme-toast', err.message, 'error');
        }
      }
    });
  }

  // ══════════════════════════════════════════════════════ 表情包

  async function loadMeme() {
    const box = $('meme-pack-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/meme');
      const cfg = data.config ?? {};

      const hint = $('meme-hint');
      if (hint) {
        const packCount = (data.packs ?? []).length;
        const catCount = (data.categories ?? []).length;
        hint.textContent = data.available
          ? (packCount === 0
            ? '还没有资源包。在上面填一个 GitHub 仓库地址安装，或用 /api/meme/upload 上传图片。'
            : `已安装 ${packCount} 个资源包，共 ${catCount} 个可用分类${data.enabled ? '' : '（功能当前已关闭）'}`)
          : '表情包库未装配';
      }

      // 回填开关
      const setCheck = (id, v) => { const el = $(id); if (el) el.checked = Boolean(v); };
      setCheck('cfg-meme-enabled', cfg.enabled);
      setCheck('cfg-meme-alternative', cfg.alternative);
      setCheck('cfg-meme-remove-invalid', cfg.removeInvalid !== false);
      setCheck('cfg-meme-inject', cfg.injectPrompt !== false);
      const maxEl = $('cfg-meme-max');
      if (maxEl) maxEl.value = cfg.maxPerReply ?? 1;

      // 试发分类下拉
      const sel = $('meme-test-category');
      if (sel) {
        const prev = sel.value;
        sel.innerHTML = (data.categories ?? [])
          .map((c) => `<option value="${esc(c.name)}">${esc(c.name)}（${c.count ?? 0} 张）</option>`)
          .join('') || '<option value="">（没有可用分类）</option>';
        if (prev) sel.value = prev;
      }

      // 包列表
      const packs = data.packs ?? [];
      if (packs.length === 0) {
        box.innerHTML = `<div class="empty">
          还没有资源包。在上面「从 GitHub 安装」里填 <code>owner/repo</code> 即可 ——
          仓库里按 <code>memes/&lt;分类&gt;/&lt;图片&gt;</code> 放图。
        </div>`;
        return;
      }

      box.innerHTML = packs.map((p) => `
        <div class="row-card">
          <div class="row-main">
            <div class="row-title">
              <strong>${esc(p.name || p.id)}</strong>
              ${p.version ? `<span class="muted">v${esc(p.version)}</span>` : ''}
              <span class="pill">${fmtNum(p.categories)} 类 / ${fmtNum(p.images)} 张</span>
            </div>
            ${p.description ? `<div class="row-desc">${esc(p.description)}</div>` : ''}
            <div class="row-meta"><code>${esc(p.id)}</code></div>
            <div id="meme-cats-${esc(p.id)}" hidden></div>
          </div>
          <div class="row-actions">
            <button class="btn btn-small" data-meme-view="${esc(p.id)}" type="button">查看分类</button>
            <button class="btn btn-small btn-danger" data-meme-del="${esc(p.id)}" type="button">删除</button>
          </div>
        </div>`).join('');
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  async function saveMeme() {
    const num = (id, fallback) => {
      const raw = $(id)?.value;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    const data = await api('PUT', '/api/config', {
      meme: {
        enabled: $('cfg-meme-enabled')?.checked === true,
        maxPerReply: num('cfg-meme-max', 1),
        alternative: $('cfg-meme-alternative')?.checked === true,
        removeInvalid: $('cfg-meme-remove-invalid')?.checked === true,
        injectPrompt: $('cfg-meme-inject')?.checked === true,
      },
    });
    cfgCache = data.config ?? cfgCache;
    await loadMeme();
  }

  // ══════════════════════════════════════════════════════ 主动消息

  /** 把数组按行拆成白名单条目 */
  function splitTargets(text) {
    return String(text ?? '')
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async function loadProactive() {
    const box = $('proactive-session-list');
    if (!box) return;
    box.innerHTML = '<div class="empty">加载中…</div>';

    try {
      const data = await api('GET', '/api/proactive');
      const cfg = data.config ?? {};
      const friend = cfg.friend ?? {};
      const group = cfg.group ?? {};

      const hint = $('proactive-hint');
      if (hint) {
        hint.textContent = data.available
          ? (data.enabled
            ? '已启用。下面白名单里的会话会在满足条件时收到主动消息。'
            : '当前已关闭。勾选「启用主动消息」并保存后才会生效。')
          : '主动消息未装配（该功能在当前运行状态下不可用）';
      }

      // ── 填表单
      const setCheck = (id, v) => { const el = $(id); if (el) el.checked = Boolean(v); };
      const setVal = (id, v) => { const el = $(id); if (el) el.value = v ?? ''; };

      setCheck('cfg-proactive-enabled', cfg.enabled);
      setCheck('cfg-proactive-friend-enabled', friend.enabled);
      setVal('cfg-proactive-friend-min', friend.minMinutes);
      setVal('cfg-proactive-friend-max', friend.maxMinutes);
      setVal('cfg-proactive-friend-maxunans', friend.maxUnanswered);
      setVal('cfg-proactive-friend-quiet', friend.quietHours);
      setVal('cfg-proactive-friend-targets', (friend.targets ?? []).join('\n'));
      setVal('cfg-proactive-friend-prompt', friend.prompt);

      setCheck('cfg-proactive-group-enabled', group.enabled);
      setVal('cfg-proactive-group-idle', group.idleMinutes);
      setVal('cfg-proactive-group-maxunans', group.maxUnanswered);
      setVal('cfg-proactive-group-quiet', group.quietHours);
      setVal('cfg-proactive-group-targets', (group.targets ?? []).join('\n'));
      setVal('cfg-proactive-group-prompt', group.prompt);

      setVal('cfg-proactive-maxchars', cfg.maxChars);
      setVal('cfg-proactive-tick', cfg.tickSeconds);
      setCheck('cfg-proactive-voice', cfg.withVoice);

      // ── 会话状态
      const sessions = data.sessions ?? [];
      if (sessions.length === 0) {
        box.innerHTML = `<div class="empty">
          还没有已知会话。先在私聊或群里跟机器人说句话，它就会出现在这里，
          然后你就能把它加进上面的白名单。
        </div>`;
        return;
      }

      box.innerHTML = sessions.map((s) => {
        const scopeLabel = s.scope === 'group' ? '群聊' : '私聊';
        const pills = [
          s.targeted ? '' : '<span class="pill">不在白名单</span>',
          s.enabled ? '' : '<span class="pill is-warn">未启用</span>',
          s.unanswered >= (s.maxUnanswered || Infinity) && s.maxUnanswered > 0
            ? '<span class="pill is-bad">已达未回复上限</span>'
            : '',
        ].join('');

        const nextText = s.scope === 'group'
          ? '按群内沉默时长触发'
          : `下次：${fmtTime(s.nextAt)}`;

        return `<div class="row-card">
          <div class="row-main">
            <div class="row-title">
              <strong>${esc(s.convId)}</strong>
              <span class="pill">${scopeLabel}</span>
              ${pills}
            </div>
            <div class="row-meta">
              未回复 ${fmtNum(s.unanswered)} 次
              ${s.maxUnanswered > 0 ? `（上限 ${fmtNum(s.maxUnanswered)}）` : '（不限）'}
              · 已主动发送 ${fmtNum(s.sentCount)} 条
            </div>
            <div class="row-meta">
              ${nextText} · 最后用户消息 ${fmtTime(s.lastUserAt)}
            </div>
          </div>
          <div class="row-actions">
            <button class="btn btn-small btn-primary" data-proactive-run="${esc(s.convId)}" type="button">立即触发</button>
            <button class="btn btn-small" data-proactive-reset="${esc(s.convId)}" type="button">重置</button>
          </div>
        </div>`;
      }).join('');
    } catch (err) {
      box.innerHTML = `<div class="empty">加载失败：${esc(err.message)}</div>`;
    }
  }

  /** 收集表单并保存 */
  async function saveProactive() {
    const num = (id, fallback) => {
      const raw = $(id)?.value;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };

    const patch = {
      proactive: {
        enabled: $('cfg-proactive-enabled')?.checked === true,
        tickSeconds: num('cfg-proactive-tick', 30),
        maxChars: num('cfg-proactive-maxchars', 120),
        withVoice: $('cfg-proactive-voice')?.checked === true,
        friend: {
          enabled: $('cfg-proactive-friend-enabled')?.checked === true,
          minMinutes: num('cfg-proactive-friend-min', 30),
          maxMinutes: num('cfg-proactive-friend-max', 900),
          maxUnanswered: num('cfg-proactive-friend-maxunans', 3),
          quietHours: $('cfg-proactive-friend-quiet')?.value ?? '',
          targets: splitTargets($('cfg-proactive-friend-targets')?.value),
          prompt: $('cfg-proactive-friend-prompt')?.value ?? '',
        },
        group: {
          enabled: $('cfg-proactive-group-enabled')?.checked === true,
          idleMinutes: num('cfg-proactive-group-idle', 60),
          maxUnanswered: num('cfg-proactive-group-maxunans', 2),
          quietHours: $('cfg-proactive-group-quiet')?.value ?? '',
          targets: splitTargets($('cfg-proactive-group-targets')?.value),
          prompt: $('cfg-proactive-group-prompt')?.value ?? '',
        },
      },
    };

    const data = await api('PUT', '/api/config', patch);
    cfgCache = data.config ?? cfgCache;
    await loadProactive();
  }

  /** 填充定时任务表单 */
  function fillCronForm(job) {
    $('cron-edit-id').value = job?.id ?? '';
    $('cron-edit-label').value = job?.label ?? '';
    $('cron-edit-spec').value = job?.spec ?? '0 9 * * *';
    $('cron-edit-scope').value = job?.scope ?? 'c2c';
    $('cron-edit-target').value = job?.targetId ?? '';
    $('cron-edit-prompt').value = job?.prompt ?? '';
    $('cron-edit-text').value = job?.text ?? '';
    $('cron-spec-hint').textContent = '';
    $('cron-form-title').textContent = job ? `编辑：${job.label}` : '新增任务';
    $('cron-form').hidden = false;
  }

  /** 人格表单里的提供商下拉 */
  function renderPersonaProviderOptions(selected) {
    const sel = $('persona-edit-provider');
    if (!sel) return;
    const providers = cfgCache?.ai?.providers ?? [];
    sel.innerHTML = '<option value="">（跟随全局）</option>'
      + providers.map((p) => `<option value="${esc(p.id)}"${p.id === selected ? ' selected' : ''}>${esc(p.label)}</option>`).join('');
  }

  bind();

  return {
    loaders: {
      plugins: loadPlugins,
      providers: loadProviders,
      knowledge: loadKnowledge,
      cron: loadCron,
      proactive: loadProactive,
      meme: loadMeme,
      personas: loadPersonas,
      logs: loadLogs,
    },
  };
}

/** 局部 $（与本模块同生命周期） */
function $(id) {
  return document.getElementById(id);
}