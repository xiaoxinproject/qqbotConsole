/**
 * 主题初始化（在 <head> 里同步加载，先于页面渲染执行，避免暗色主题闪白）。
 *
 * 为什么单独一个文件：CSP 是 `script-src 'self'`，不允许内联脚本；
 * 放到 app.js（type=module，异步执行）又太晚，会先闪一下浅色。
 *
 * 三种模式：
 *   'system' —— 跟随操作系统（默认）
 *   'light'  —— 强制浅色
 *   'dark'   —— 强制暗色
 */
(function initTheme() {
  var KEY = 'qqbot-theme';
  var mode = 'system';
  try {
    var saved = localStorage.getItem(KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') mode = saved;
  } catch (e) {
    /* localStorage 不可用时忽略，退回 system */
  }

  var prefersDark = false;
  try {
    prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch (e) {
    /* 忽略 */
  }

  var resolved = mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.setAttribute('data-theme-mode', mode);

  // 暴露给 app.js，避免重复读 localStorage
  window.__qqbotTheme = { mode: mode, resolved: resolved };
})();