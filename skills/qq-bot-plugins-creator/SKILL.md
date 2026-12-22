---
name: qq-bot-plugins-creator
description: 把 GitHub 上的第三方机器人插件（AstrBot / NoneBot / 各种 Python 或 JS 插件）改造成本项目「QQ Bot 控制台」可直接从控制台安装使用的插件。当用户给出一个插件仓库地址并希望"装到控制台里能用"、"把这个插件移植过来"、"做成可安装插件"时使用。产出物是一个符合本程序插件契约的目录，含 index.mjs 或 plugin.py、通过校验脚本自测，并说明如何从控制台安装。
---

# QQ Bot 插件移植

把别人的机器人插件改造成**本项目能从控制台一键安装**的插件。

核心认知：**这不是「装个插件」，而是「按本项目的契约重写一份」**。源插件的框架（AstrBot / NoneBot / Koishi …）不会出现在目标环境里，所以凡是 `import astrbot.api.*` 这类依赖框架的代码都必须替换。硬搬过来的结果一定是加载失败。

## 什么时候用

- 用户发来一个 GitHub 插件仓库，说「这个能不能用在控制台里」「移植过来」「做成可安装插件」
- 用户想给机器人加功能，而现有实现是别的框架的插件
- 需要判断某个插件「能不能移植」「移植要多少工作量」

## 先明确一件事：两种插件，能力不同

本项目支持两种插件。**选错类型会导致功能做不出来**，先判断：

| | JavaScript 插件 | Python 插件 |
|---|---|---|
| 入口 | `index.mjs` / `index.js` / `plugin.mjs` | `plugin.py` / `index.py` / `main.py` |
| 写法 | `export default definePlugin({...})` | `PLUGIN = define_plugin(...)` |
| 发送方式 | `await ctx.reply()` **立即发送** | `ctx.reply()` **先缓冲**，handler 返回后统一发 |
| 能等用户回应？ | ✅ 可以（发一句 → 等下一轮消息） | ❌ 不行（一次调用只能产生一批动作） |
| 依赖 | `npm install`（本项目不自动装） | 自动 `pip install`（共享 venv） |
| 启动开销 | 进程内，零开销 | 子进程，约 1~2 秒 |

**选择规则**：
- 源插件有「多轮交互」「等待用户输入」「定时器/常驻任务」「需要持久化状态」→ **必须用 JS**
- 源插件是「收一条命令 → 回几条消息」的简单形态 → Python 也可以，但**推荐 JS**（无子进程开销、调试直观）
- 默认倾向 JS；只有用户明确希望用 Python 写，才选 Python

## 五步流程

### 第一步：侦察源插件

不要读整个仓库——大插件有上百个文件。按这个顺序快速定位：

```bash
# ① 看仓库元信息与文件树（判断规模与语言）
# ② 只读入口文件与核心逻辑
```

要看的关键点：

| 看什么 | 为什么 |
|---|---|
| `metadata.yaml` / `package.json` / `pyproject.toml` | 插件名、版本、依赖 |
| 入口文件（`main.py` / `index.js` …） | 它注册了哪些命令与事件 |
| `requirements.txt` | 依赖能不能在目标环境装上 |
| 有多大、有几个文件 | 决定「移植核心」还是「全量移植」 |

**强烈建议的取舍**：只移植**核心机制**，不要全量搬。判断标准是「这个功能的价值 90% 集中在哪几段代码」。例如一个表情包插件的核心是「标记解析 + 分类取图」，那 240KB 的前端管理页、4 种图床云同步、faiss 语义检索都不必搬。

### 第二步：判定可移植性

拿到入口文件后，逐项确认：

**必须替换的（框架依赖）**

识别特征：

```python
import astrbot.api.star as star
from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent, filter
from nonebot import on_command
```

```javascript
import { Context } from 'koishi'
const { segment } = require('oicq')
```

这些是**别的框架提供的**，目标环境没有。映射关系见 `references/porting-guide.md`。

**容易漏掉的隐性依赖**（重点检查，这些是最常见的翻车点）：

| 隐性依赖 | 症状 | 处理 |
|---|---|---|
| 框架的会话/上下文管理 | `event.get_session_id()`、`ctx.session` | 用本项目的 `ctx.convId` 自己维护状态 |
| 框架的持久化 | `star.StarTools.get_data_dir()` | 改用 `data/` 下自己的文件 |
| 框架的 LLM 调用 | `context.get_using_provider()` | 本项目的插件 ctx **不提供 LLM 调用**，要么去掉，要么让主程序做 |
| 框架的定时任务 | `apscheduler` / `filter.on_cron` | 用控制台的「定时任务」功能，插件里不做常驻任务 |
| 平台适配层 | `event.message_obj.raw_message`、`event.platform` | 用 `ctx.scope` / `ctx.target` 判断私聊群聊 |
| 自带 Web 面板 | `pages/` 目录 + 注册路由 | **无法移植**。要界面就改做控制台页面（属于主程序改动，不是插件） |

**结论要明确到三档**：

- **可直接移植** —— 只有命令与消息发送，依赖是标准库或常见第三方库
- **移植核心** —— 大插件，但有明确的可切分核心（推荐这种）
- **无法移植** —— 重度依赖框架特性（Web 面板、多平台适配、provider 体系、需要常驻事件循环的主动触发）

对第三档要**如实告诉用户为什么不行**，并给出替代方案（比如「这个功能应该做成主程序功能，不是插件」）。不要硬做出一个只能加载但功能残缺的东西。

### 第三步：实现

从模板开始，不要从零写：

- JS：`templates/index.mjs`
- Python：`templates/plugin.py`

完整 API 见 `references/plugin-api.md`，几个必须记住的约束：

**JS 插件**

```javascript
import { definePlugin } from '../../src/plugins.mjs';  // 注意相对路径

export default definePlugin({
  name: 'my-plugin',            // 建议与目录名一致
  version: '1.0.0',
  commands: [{
    name: '/hello',             // 必须以 / 开头
    aliases: ['/hi'],           // 别名也必须以 /
    description: '打个招呼',     // 会出现在 /help
    handler: async (ctx) => { await ctx.reply('你好'); },
  }],
  tools: [{
    definition: { type: 'function', function: { name: 'my_tool', parameters: {...} } },
    handler: async (args, ctx) => '返回给模型的字符串',
  }],
  hooks: { onMessage: async (msg, ctx) => false },  // 返回 true = 已处理，不再走 AI
});
```

- `handler` 必须是**函数**，否则校验失败
- 工具名不要与已有工具冲突（冲突时先加载的生效）
- 拿不到当轮 `cfg` 时用 `ctx.getConfig()` 读会话级生效配置

**Python 插件**

```python
from qqbot import define_plugin

async def hello(ctx, arg):
    ctx.reply(f"你好，{arg or '世界'}")   # 注意：只是缓冲

PLUGIN = define_plugin(
    name='my-plugin',
    version='1.0.0',
    commands=[{'name': '/hello', 'handler': hello}],
)
```

- **`ctx.reply()` 不立即发送**，只入缓冲区。这是设计取舍，不是 bug
- 不能「发一句 → 等用户回 → 再发一句」，需要这种交互就用 JS
- `handler` 可以 `async def` 也可以普通 `def`
- 依赖写进同目录 `requirements.txt`，程序会自动装
- **不要 `print()` 调试**——虽然宿主做了 stdout 保护，但输出会混进日志且不易看；用 `ctx.reply()` 或写到 `data/` 下自己的日志文件

**通用实现要求**

1. **只做一件事就做好**。宁可少做几个命令，也不要留一堆半残功能。
2. **每个对外调用都要 try/catch**。网络请求失败时回一句人话，不要让异常冒到用户面前变成「指令执行出错」。
3. **不要硬编码路径**。用相对位置或环境变量。
4. **超时**。插件内所有网络请求都要设超时，否则会触发主程序的调用超时（默认 15 秒）导致整个 Python 宿主被重启。

### 第四步：本地验证（必做，不要跳过）

```bash
# ① 语法检查
node --check plugins/<插件名>/index.mjs
python -m py_compile plugins/<插件名>/plugin.py   # Python 插件

# ② 结构校验（本 skill 提供）
node <skill目录>/scripts/validate-plugin.mjs plugins/<插件名>

# ③ 真实加载测试：在隔离实例里跑，不要碰用户正在运行的实例
```

**关于隔离测试**（重要，避免污染用户环境）：

```bash
# 用临时数据目录 + 自定义端口，不碰真实的 data/ 和 8796 端口
QQBOT_DATA_DIR=<临时目录> QQBOT_PLUGINS_DIR=<临时插件目录> node src/index.mjs --port 8797 --no-auto-start
```

`QQBOT_PLUGINS_DIR` 就是为这个场景加的——不加它，程序会扫描用户真实的 `plugins/` 目录。

验证清单：

- [ ] 加载日志里出现「插件已加载」而不是「加载失败」
- [ ] `/help`（或 `listCommands`）能看到新命令
- [ ] 直接调用每个命令，确认回复内容正确
- [ ] 制造一次失败（断网 / 错误参数），确认给出可读提示而不是崩溃
- [ ] 如果是 Python 插件，确认 `ctx.reply()` 的内容确实发出去了

### 第五步：告诉用户怎么装

移植完成的插件要被**控制台装得上**。有两种交付方式：

**方式 A：本地目录（开发时用）**

直接把插件目录放进 `plugins/`，控制台「插件」页点「全部重载」即可。

**方式 B：从 GitHub 安装（分发给别人用）**

`installFromGitHub` 的判定规则（决定你的仓库结构）：

| 判定 | 条件 |
|---|---|
| JS 插件 | 仓库根目录（或指定 subdir）有 `index.mjs` / `index.js` / `plugin.mjs` |
| Python 插件 | 有 `plugin.py` / `index.py`；或 `main.py` 但**没有** `metadata.yaml` / `_conf_schema.json` |
| AstrBot 插件（拒载） | 有 `main.py` **且**有 `metadata.yaml` 或 `_conf_schema.json` |
| 无法识别 | 以上都不满足 |

所以仓库结构要注意：

```
你的仓库/
  index.mjs          ← JS 插件：必须在根目录（或用户安装时填 subdir）
  plugin.py          ← 或 Python 插件
  requirements.txt   ← Python 依赖（可选）
  README.md
```

**陷阱**：如果你的 Python 插件同时放了 `main.py` 和 `metadata.yaml`（有些模板会这样），安装器会**误判为 AstrBot 插件并拒载**。删掉 `metadata.yaml`，或把入口改成 `plugin.py`。

## 常见翻车点

| 现象 | 原因 | 解决 |
|---|---|---|
| 「加载失败：插件必须默认导出一个对象」 | 用了 `module.exports` 或忘了 `export default` | 用 ESM 语法 |
| 「commands[0].name 必须以 / 开头」 | 命令名没加斜杠 | 加上 `/` |
| 「插件必须默认导出一个对象」但代码看着对 | 入口文件名不是三个候选之一 | 改名为 `index.mjs` |
| 装完显示「AstrBot 插件，无法运行」 | 有 `main.py` + `metadata.yaml` | 改入口名或删 metadata |
| Python 插件 `ImportError: astrbot` | 直接搬了框架代码没替换 | 按 `references/porting-guide.md` 改写 |
| Python 插件发的消息没反应 | 以为 `ctx.reply()` 立即发送 | 它在缓冲区，handler 正常返回就会发 |
| 调用后整个机器人卡 15 秒 | 插件里有死循环或没设超时 | 所有 IO 都要超时 |
| 命令能执行但用户收不到 | 动作类型不在白名单 | 只能用 reply / image / voice / audio |

## 参考文档

- `references/plugin-api.md` —— 完整 API 参考（ctx 全部字段与方法、返回值契约、错误处理）
- `references/porting-guide.md` —— 各类源框架到本项目的映射表与改写示例
- `templates/index.mjs` —— JS 插件骨架（含命令、工具、钩子三个扩展点）
- `templates/plugin.py` —— Python 插件骨架
- `scripts/validate-plugin.mjs` —— 结构校验脚本，在安装前跑一遍

## 最后：不要过度承诺

移植完成后如实说明：

- 哪些功能**完整可用**
- 哪些功能**被砍掉了**、为什么
- 哪些功能是**降级实现**（比如原文依赖 AI 生图，这里改成搜图）

用户需要知道差距，而不是验收时才发现「和原插件不一样」。