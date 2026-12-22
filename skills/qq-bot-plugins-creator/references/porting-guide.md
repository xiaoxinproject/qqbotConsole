# 源框架 → 本项目 迁移对照

把别的框架的插件改写成本项目插件时的映射表。**先读 SKILL.md 的五步流程**，本文件是第三步的实现参考。

---

## 一、AstrBot 插件

最常见的来源。典型结构：

```
插件名/
  main.py             ← 入口，class XxxPlugin(star.Star)
  metadata.yaml       ← 名字、版本、astrbot_version
  _conf_schema.json   ← 配置项声明（WebUI 用）
  requirements.txt
  core/               ← 业务逻辑
  pages/              ← 自带 Web 面板（无法移植）
```

### 1.1 识别框架耦合度

打开 `main.py`，看这几处：

```python
import astrbot.api.star as star
from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.core.config.astrbot_config import AstrBotConfig

class MyPlugin(star.Star):
    def __init__(self, context: star.Context, config: AstrBotConfig):
        super().__init__(context)
        self.data_dir = star.StarTools.get_data_dir("my_plugin")

    @filter.command("点歌")
    async def cmd_song(self, event: AstrMessageEvent):
        await event.send(event.plain_result("正在搜索…"))
```

**判定**：只要没有 `pages/` 目录、不调 LLM provider、不用 apscheduler，就属于「可直接移植」或「移植核心」。

### 1.2 映射表

| AstrBot | 本项目（JS） | 本项目（Python） | 说明 |
|---|---|---|---|
| `@filter.command("点歌")` | `commands: [{ name: '/点歌' }]` | 同左 | 注意加 `/` 前缀 |
| `@filter.command("点歌", alias={"点播"})` | `aliases: ['/点播']` | 同左 | 别名也要 `/` |
| `event.message_str` | `ctx.text` | `ctx.text` | 完整原始文本 |
| `event.message_str`（去掉命令后的部分） | `ctx.arg` | `ctx.arg` | 直接可用，不用自己切 |
| `await event.send(event.plain_result(t))` | `await ctx.reply(t)` | `ctx.reply(t)` | Python 侧是缓冲 |
| `event.send(event.image_result(url))` | 无直接对应 | 无直接对应 | 见下方「发图」 |
| `await event.send(...)` 发本地音频 | `ctx.sendAudio(buffer)` | `ctx.send_audio(bytes)` | 会自动转 SILK |
| `event.get_sender_id()` | `ctx.msg.senderId` | `ctx.user_id` | |
| `event.get_sender_name()` | `ctx.msg.senderName` | `ctx.user_name` | |
| `event.get_group_id()` | `ctx.target.targetId`（当 `scope === 'group'`） | `ctx.target_id` | 用 `scope` 判断群聊私聊 |
| `event.is_private_chat()` | `ctx.target.scope === 'c2c'` | `ctx.scope == 'c2c'` | |
| `event.get_session_id()` | `ctx.convId` | `ctx.conv_id` | 形如 `group:<openid>` |
| `self.config.get("xxx")` | `ctx.getConfig().myPlugin?.xxx` | `ctx.config.get('myPlugin', {}).get('xxx')` | 配置位置不同，见 1.4 |
| `star.StarTools.get_data_dir()` | `path.join(DATA_DIR, ...)` 或相对自身目录 | 同左 | 见 1.5 |
| `logger.info(...)` | `console.log(...)` 或 `api.log('info', ...)` | 写文件或用 stderr | 见 1.6 |
| `@filter.on_llm_request()` | 不支持 | 不支持 | 属于框架事件钩子，本项目无对应 |
| `context.get_using_provider()` | **不支持** | **不支持** | 插件的 ctx 没有 LLM 能力 |
| `apscheduler` 定时任务 | 用控制台「定时任务」 | 同左 | 插件里不做常驻任务 |
| `pages/` + 注册路由 | **无法移植** | **无法移植** | 要界面就得改主程序做控制台页面 |

### 1.3 发图片的处理（重点）

AstrBot 插件常用 `event.image_result(url)` 或 `event.image_result(path)` 发**指定**图片。本项目插件的 ctx **没有「发任意 URL 图片」的能力**：

- `ctx.sendImage(keyword)` —— 按**关键词**触发主程序的搜图/画图，不是发指定 URL
- `ctx.sendAudio(buffer)` —— 只支持音频

若源插件要发指定图片，有三种做法，按推荐顺序：

**做法 1：改成发音频之外的东西**（如果语义允许）—— 最简单。

**做法 2：把图片转成音频以外的形式** —— 通常不适用。

**做法 3：让主程序支持「发 Buffer 图片」** —— 需要改主程序（在 `reply-engine.mjs` 的插件 ctx 里加 `sendImageBuffer`，并传入 `botManager.sendImageBuffer`）。这是**主程序改动**，不是插件能做出来的。如果用户确实需要，明确告知需要先扩展主程序。

**结论**：涉及「发指定图片」的 AstrBot 插件，移植前就要和用户确认这个能力缺口。

### 1.4 配置项

AstrBot 的 `_conf_schema.json` 声明配置项，运行时通过 `self.config` 读取，用户在 WebUI 里填。

本项目插件拿到的配置是**主程序配置的副本**（`ctx.getConfig()` / `ctx.config`）。插件自己的配置项**没有专属存储**。

三条出路：

| 做法 | 适用 |
|---|---|
| 放到主程序 `config.json` 的自定义段（需改 `src/config.mjs` 加默认值与归一化） | 配置项少、需要控制台可视化 |
| 插件自己读写 `plugins/<名字>/config.json` | 配置项多、只需手改（**推荐**，不改主程序） |
| 写成代码里的常量 | 基本不需要用户调 |

**推荐做法 2**：在插件里读同目录 `config.json`，文件不存在就用内置默认值。示例：

```javascript
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(HERE, 'config.json');
const DEFAULTS = { searchLimit: 5, timeoutMs: 25000 };

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULTS };
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULTS };   // 配置写坏了也要能用
  }
}
```

**注意**：`config.json` 会被打进 GitHub 安装包。如果里面有密钥，用户的密钥会在重新安装时被你的默认文件覆盖（或你的密钥泄露）。**密钥不要放插件 config.json**。

### 1.5 数据持久化

```python
# AstrBot
self.data_dir = star.StarTools.get_data_dir("my_plugin")
```

```javascript
// 本项目：用相对插件自身的位置，或主程序数据目录
import { DATA_DIR } from '../../src/config.mjs';
const myDataDir = path.join(DATA_DIR, 'my-plugin');
```

Python 插件同理，但**注意共享 venv 与子进程模型**：多个插件在同一进程里，别用模块级全局变量存状态（会串）。

### 1.6 日志

| 场景 | JS | Python |
|---|---|---|
| 加载期 | `api.log('info', 'xxx')`（onLoad 的入参） | `print(..., file=sys.stderr)` |
| 运行期 | `console.log` / `console.warn` / `console.error` | 同上，或写 `data/` 下的文件 |
| 需要用户在控制台看到 | 主程序会把插件日志带 `[plugin]` 前缀输出，但不进 SSE | Python 的 stderr 会进主程序日志（`[debug]` 级） |

**不要**在 Python 插件里依赖 `print()` 到 stdout —— 宿主已做保护（改道 stderr），但输出混在主日志里不好查。

### 1.7 移植实例：一个「点歌」插件

源（AstrBot）：

```python
class MusicPlugin(star.Star):
    @filter.command("点歌")
    async def cmd(self, event: AstrMessageEvent):
        kw = event.message_str.replace("点歌", "").strip()
        if not kw:
            yield event.plain_result("用法：/点歌 歌名")
            return
        songs = await search(kw)
        if not songs:
            yield event.plain_result(f"没找到 {kw}")
            return
        audio = await download(songs[0])
        yield event.plain_result(f"找到《{songs[0]['name']}》")
        yield event.record(audio)        # 发音频
```

目标（本项目 JS）：

```javascript
import { definePlugin } from '../../src/plugins.mjs';

async function search(kw) { /* 换成可用的搜索实现 */ }
async function download(song) { /* 返回 Buffer */ }

export default definePlugin({
  name: 'music',
  version: '1.0.0',
  description: '点歌',
  commands: [{
    name: '/点歌',
    aliases: ['/点播'],
    description: '搜歌并发送音频',
    handler: async (ctx) => {
      const kw = ctx.arg.trim();            // ← 不用自己切了
      if (!kw) return ctx.reply('用法：/点歌 歌名');

      let songs;
      try {
        songs = await search(kw);
      } catch (err) {
        return ctx.reply(`搜索失败：${err.message}`);   // ← 必须兜住
      }
      if (songs.length === 0) return ctx.reply(`没找到 ${kw}`);

      const song = songs[0];
      let audio;
      try {
        audio = await download(song);
      } catch (err) {
        return ctx.reply(`《${song.name}》拿不到音频：${err.message}`);
      }

      await ctx.reply(`找到《${song.name}》`);
      await ctx.sendAudio(audio, { name: song.name });
    },
  }],
});
```

**改了什么**：`event.message_str` → `ctx.arg`（省掉自己切命令）；`plain_result` → `ctx.reply`；`event.record` → `ctx.sendAudio`；**每个 IO 都加了 try/catch**（这是移植时最常漏的）。

---

## 二、NoneBot2 插件

典型结构（`__init__.py` 或 `plugins/xxx.py`）：

```python
from nonebot import on_command
from nonebot.adapters.onebot.v11 import MessageEvent, MessageSegment

song = on_command("点歌", aliases={"点播"})

@song.handle()
async def _(event: MessageEvent):
    kw = event.get_plaintext().replace("点歌", "").strip()
    await song.send("正在搜索…")
    await song.finish(MessageSegment.record(audio_bytes))
```

### 映射表

| NoneBot | 本项目 |
|---|---|
| `on_command("点歌", aliases={...})` | `commands: [{ name: '/点歌', aliases: ['/点播'] }]` |
| `event.get_plaintext()` | `ctx.text` |
| `event.get_user_id()` | `ctx.msg.senderId` / `ctx.user_id` |
| `event.get_session_id()` | `ctx.convId` |
| `await xxx.send(...)` | `await ctx.reply(...)` |
| `MessageSegment.record(bytes)` | `ctx.sendAudio(buffer)` / `ctx.send_audio(bytes)` |
| `MessageSegment.image(...)` | **同上，无直接对应**（见 1.3） |
| `MessageSegment.at(uid)` | 不支持（本程序不主动 @ 人） |
| `await xxx.finish()` | 就是 `return` |
| `nonebot.require("xxx")` | 无对应；依赖写 `requirements.txt` |
| `Matcher` 的多轮会话 | **必须用 JS 插件**自己维护状态 |
| `scheduler` / `nonebot_plugin_apscheduler` | 用控制台定时任务 |

**注意**：NoneBot 生态重度使用「matcher + got」做多轮对话。这类插件**不能**移植成 Python 插件（缓冲模型不支持），要么改 JS，要么改成「一条命令一次完成」。

---

## 三、Koishi 插件

典型结构（`index.js` 或 `src/index.ts`）：

```javascript
export const name = 'my-plugin'
export const inject = ['http']

export function apply(ctx) {
  ctx.command('点歌 <keyword>', '点歌')
    .action(async ({ session }, keyword) => {
      if (!keyword) return '用法：/点歌 歌名'
      return await doSearch(keyword)
    })
}
```

### 映射表

| Koishi | 本项目 |
|---|---|
| `export function apply(ctx)` | `export default definePlugin({ ... })` |
| `ctx.command('点歌 <kw>')` | `commands: [{ name: '/点歌' }]`，参数用 `ctx.arg` |
| `.action(({ session }, kw) => ...)` | `handler: async (ctx) => ...` |
| `session.send()` | `ctx.reply()` |
| `session.content` | `ctx.text` |
| `session.userId` / `session.channelId` | `ctx.msg.senderId` / `ctx.convId` |
| `ctx.on('message', ...)` | `hooks.onMessage` |
| `ctx.setInterval(...)` | 不支持（用控制台定时任务） |
| `ctx.plugin(another)` | 不支持插件间组合 |
| Koishi 的 `Segment` | 音频用 `ctx.sendAudio`；图片无直接对应 |
| `inject: ['http']` 等 | 无对应，直接用 `fetch` |

**注意**：Koishi 插件常用 TypeScript + 装饰器 + 依赖注入。移植时**只用它的业务逻辑**，不要试图保留 DI 结构。

---

## 四、其他 Python 插件（无框架）

纯 Python 脚本类插件（比如「定时抓 RSS 发到某个群」）：

1. **有常驻循环 → 不能做插件**，改做成主程序功能或控制台定时任务
2. **有 Web 服务 → 不能做插件**
3. **只是「处理一段文本/拿一份数据」→ 可以做成插件**，把入口包成 command 或 tool

---

## 五、判断「能否移植」的决策树

```
源插件
  │
  ├─ 有自带 Web 面板 / 注册 HTTP 路由？
  │    └─ 是 → 面板部分不可移植；能拆出纯命令逻辑就移植核心，否则放弃
  │
  ├─ 依赖框架的 LLM provider（context.get_using_provider 等）？
  │    └─ 是 → 不可移植成「完整功能」。
  │           要么改成「让模型调你的工具」的重构，要么放弃
  │
  ├─ 需要多轮对话（等用户回答）？
  │    └─ 是 → 必须用 JS 插件
  │
  ├─ 需要常驻定时/监听？
  │    └─ 是 → 不能做插件（用控制台定时任务）
  │
  ├─ 要发「指定的」图片（不是按关键词搜图）？
  │    └─ 是 → 当前插件 API 做不到，需先扩展主程序
  │
  └─ 以上都不是 → 可移植。
       体积大就「只移植核心」（推荐），机制简单就全量搬
```

对「不可移植」的情况，**如实说**并给替代路径。硬做一个加载成功但功能残缺的插件，比明确说「这个做不了」更糟。

---

## 六、移植后必须做的事

1. **语法检查**：`node --check` / `python -m py_compile`
2. **结构校验**：`node scripts/validate-plugin.mjs <插件目录>`
3. **隔离实例真跑**：
   ```bash
   QQBOT_DATA_DIR=<临时目录> QQBOT_PLUGINS_DIR=<临时插件目录> \
     node src/index.mjs --port 8797 --no-auto-start
   ```
   然后逐个调用命令，确认回复正确。
4. **制造失败**：断网 / 传错参数 / 让接口返回错误，确认给出可读提示而不是崩溃。
5. **如实告知用户**：哪些功能完整、哪些砍掉了、哪些是降级实现。