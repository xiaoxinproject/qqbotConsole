# 插件 API 完整参考

本文件是 `src/plugins.mjs`、`src/reply-engine.mjs`（JS 侧）与 `python/qqbot/__init__.py`（Python 侧）的准确契约。写作时以源码为准；本文件与源码冲突时，**以源码为准**。

---

## 一、JS 插件

### 1.1 入口与导出

入口文件名必须是以下之一（按顺序尝试）：

```
index.mjs  /  index.js  /  plugin.mjs
```

默认导出一个对象。推荐用 `definePlugin` 包装（它只补默认值，不改变行为）：

```javascript
import { definePlugin } from '../../src/plugins.mjs';

export default definePlugin({
  name: 'my-plugin',
  version: '1.0.0',
  description: '一句话说明',
  author: '你的名字',
  commands: [],
  tools: [],
  hooks: {},
});
```

**注意相对路径**：插件在 `plugins/<名字>/` 下，所以到 `src/` 是 `../../src/`。

`definePlugin` 的默认值：`version: '1.0.0'`、`description: ''`、`author: ''`、`commands: []`、`tools: []`、`hooks: {}`。

### 1.2 结构校验（不满足会加载失败）

加载时会校验，任何一条不满足都**不会**加载该插件：

- `commands` 必须是**数组**
- `tools` 必须是**数组**
- 每个 `commands[i]` 必须是对象
- `commands[i].name` 必须以 `/` 开头
- `commands[i].handler` 必须是**函数**
- `commands[i].aliases` 里每个别名必须以 `/` 开头
- 每个 `tools[i]` 必须是对象
- `tools[i].definition.function.name` 必填
- `tools[i].handler` 必须是函数

失败信息会显示在控制台插件页，例如：

```
commands[0].name 必须以 / 开头（收到「hello」）
```

### 1.3 命令扩展点

```javascript
commands: [
  {
    name: '/hello',
    aliases: ['/hi', '/你好'],
    description: '打个招呼',        // 会出现在 /help
    handler: async (ctx) => { ... },
  },
]
```

**冲突规则**：指令名（含别名）与已加载插件冲突时，**先加载的生效**，后者不生效并留一条警告日志。所以别用 `/help`、`/echo` 这类已被内置占用的名字。

**调用时机**：在「未知指令」之前查，所以插件能扩展任意 `/xxx`。但内置指令（`/help` `/echo` `/image` `/voice` `/clear` `/save` `/load` 等）优先级更高，插件抢不到。

### 1.4 工具扩展点（给 AI 调用）

```javascript
tools: [
  {
    definition: {
      type: 'function',
      function: {
        name: 'my_search',                    // 必填
        description: '搜索某物',               // 模型靠它决定何时调用
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '搜索词' },
          },
          required: ['keyword'],
        },
      },
    },
    handler: async (args, ctx) => {
      // args 是模型给的参数对象（已 JSON.parse）
      return '给模型看的字符串结果';
    },
  },
]
```

**返回值契约**：

- 返回字符串 → 原样作为 tool 消息回填给模型
- 返回其它值 → `JSON.stringify` 后回填
- 抛异常 → 返回 `工具执行失败：<错误信息>`，**不会**导致整轮回复失败（已被捕获）

**参数解析**：模型给的 `rawArgs` 会被 `JSON.parse`；解析失败时退化为空对象 `{}`，不会抛错。所以 handler 里要自己判断参数缺失。

### 1.5 消息钩子扩展点

```javascript
hooks: {
  onMessage: async (msg, ctx) => {
    // 返回 true  = 已处理，后续插件与 AI 都不再执行
    // 返回其它 = 未处理，继续往下走
    return false;
  },
}
```

**`msg` 的字段**（来自 QQ 平台的原始消息）：

| 字段 | 说明 |
|---|---|
| `msg.content` | 原始文本（群里含 `<@!xxx>` @ 标记） |
| `msg.senderId` | 发送者 openid |
| `msg.senderName` | 发送者昵称（可能为空） |
| `msg.messageId` | 消息 ID |
| `msg.kind` | `'c2c'` 或 `'group'` |
| `msg.replyTarget` | `{ scope, targetId, msgId }`，回复时必须用它 |
| `msg.attachments` | 附件数组（顶层）；群聊真附件常在 `msg.msg_elements` 里 |
| `msg.rawEventType` | 平台事件类型，如 `GROUP_AT_MESSAGE_CREATE` |

### 1.6 生命周期钩子

```javascript
hooks: {
  onLoad: async (api) => { /* 插件加载后 */ },
  onUnload: async () => { /* 卸载/热重载前 */ },
}
```

- `onLoad` 有 **5 秒超时**，超时视为加载失败（防止插件卡死启动流程）
- `onLoad` 的入参 `api` 提供：`api.name`、`api.log(level, text)`、`api.getConfig()`（配置**副本**，改不动全局）
- `onUnload` 抛错只记警告，不影响卸载

### 1.7 ctx 能力（命令与工具共有）

```javascript
handler: async (ctx) => { ... }        // 命令：只收一个参数
handler: async (args, ctx) => { ... }  // 工具：先参数后 ctx
```

| 字段/方法 | 类型 | 说明 |
|---|---|---|
| `ctx.arg` | string | 命令后的参数。`/点歌 晴天` → `'晴天'`。**仅命令有** |
| `ctx.text` | string | 完整原始文本（含命令本身）。**仅命令有** |
| `ctx.plugin` | string | 当前插件名（由框架填入） |
| `ctx.convId` | string | 会话 ID，形如 `c2c:<openid>` 或 `group:<groupOpenid>` |
| `ctx.label` | string | 会话展示名（如「群 12345」） |
| `ctx.target` | object | `{ scope: 'c2c'\|'group', targetId }`，发消息的目标 |
| `ctx.msg` | object | 原始消息（字段见 1.5） |
| `ctx.record` | object | 入站消息记录（仅命令有；含 `messageId` 等） |
| `ctx.reply(text)` | `(string) => Promise` | 发一条文字，**自动分段**（按 `behavior.maxReplyChars`） |
| `ctx.sendImage(keyword)` | `(string) => Promise` | 搜一张图发出（走主程序已配置的搜图/画图） |
| `ctx.sendVoice(text)` | `(string) => Promise` | 用**当前会话生效音色**把文本念出来（TTS 合成） |
| `ctx.sendAudio(buffer, opts)` | `(Buffer, {text?, name?}) => Promise` | 发一段**现成音频**（mp3/wav），自动转 SILK |
| `ctx.getConfig()` | `() => object` | 读**当前会话生效**配置的深拷贝（含会话级覆盖） |

**`sendVoice` 与 `sendAudio` 的区别**（关键）：

- `sendVoice(text)` —— 给**文本**，由程序调 TTS 合成语音
- `sendAudio(buffer)` —— 给**音频字节**，直接发出（不合成）

要做「点歌」「播客」这类拿外部音频的功能，用 `sendAudio`。

**`ctx.getConfig()` 的语义**：返回的是**会话级生效配置**（全局 + 会话覆盖 + 人格），不是全局配置。这是刻意设计——插件里读音色、模型等设置时，应该看到用户在当前会话里实际生效的值。

**注意**：插件的 ctx **不提供** LLM 调用能力（没有 `ctx.chat()`）。需要模型参与的功能，要么让模型通过「工具」调用你的插件（推荐），要么把逻辑做成主程序功能。

### 1.8 错误处理

框架对插件异常的兜底：

- **命令 handler 抛异常** → 记 error 日志，并向用户回一条「指令执行出错：<错误信息>」
- **工具 handler 抛异常** → 返回字符串给模型，不影响整轮回复
- **onMessage 抛异常** → 记警告，继续下一个插件

即便如此，插件内部仍应自行捕获**可预期**的失败（网络超时、接口变更），给出更友好的提示。

### 1.9 禁用与热重载

- 控制台可禁用某个插件（写入 `config.plugins.disabled`，按**目录名**匹配）
- 「重载」会：调旧插件的 `onUnload` → 清索引 → 重新 import（带 `?g=<generation>` 破 ESM 缓存）
- 热重载**不重启进程**，所以模块级的全局状态会保留 —— 需要重置的状态请放在 `onLoad` 里初始化

---

## 二、Python 插件

### 2.1 入口与导出

入口文件名（按顺序尝试）：

```
plugin.py  /  index.py  /  main.py
```

**`main.py` 有歧义**：如果同时存在 `metadata.yaml` 或 `_conf_schema.json`，会被判定为 **AstrBot 插件并拒载**。所以除非有特殊理由，统一用 `plugin.py`。

必须在模块级定义 `PLUGIN` 变量：

```python
from qqbot import define_plugin

PLUGIN = define_plugin(name='my-plugin', ...)
```

没有 `PLUGIN` 会加载失败，报错信息：`plugin.py 里没有 PLUGIN 变量（应当写 PLUGIN = define_plugin(...)）`。

### 2.2 define_plugin 签名

```python
define_plugin(
    name: str,                      # 必填，不能为空
    *,
    version: str = '1.0.0',
    description: str = '',
    author: str = '',
    commands: Iterable[dict] = (),
    tools: Iterable[dict] = (),
    on_load: Callable | None = None,
    on_unload: Callable | None = None,
    on_message: Callable | None = None,
)
```

**结构校验**（加载时执行，不满足直接加载失败）：

- `commands[i]['name']` 必须以 `/` 开头
- `commands[i]['handler']` 必须可调用
- `commands[i]['aliases']` 每项必须以 `/` 开头
- `tools[i]['definition']['function']['name']` 必填
- `tools[i]['handler']` 必须可调用
- `on_load` / `on_unload` / `on_message` 若提供必须可调用

### 2.3 commands / tools 写法

```python
async def hello(ctx, arg):
    ctx.reply(f"你好，{arg or '世界'}")

async def search(args, ctx):
    return f"搜到了 {args.get('q')}"

PLUGIN = define_plugin(
    name='demo',
    commands=[
        {'name': '/hello', 'aliases': ['/hi'], 'description': '打招呼', 'handler': hello},
    ],
    tools=[{
        'definition': {'type': 'function', 'function': {
            'name': 'demo_search',
            'description': '搜索',
            'parameters': {'type': 'object', 'properties': {'q': {'type': 'string'}}},
        }},
        'handler': search,
    }],
)
```

**`handler` 可以是 `async def` 也可以是普通 `def`**，两种都支持（内部用 `inspect.isawaitable` 判断）。

**工具返回值**：返回 `None` 视为空字符串；其余值转 `str()`。

### 2.4 ctx 字段与方法

| 字段 | 类型 | 说明 |
|---|---|---|
| `ctx.conv_id` | str | 会话 ID，`c2c:<openid>` 或 `group:<groupOpenid>` |
| `ctx.scope` | str | `'c2c'` 或 `'group'` |
| `ctx.target_id` | str | 目标 openid |
| `ctx.label` | str | 会话展示名 |
| `ctx.user_id` | str | 发送者 openid |
| `ctx.user_name` | str | 发送者昵称 |
| `ctx.text` | str | 完整原始文本（含命令本身） |
| `ctx.arg` | str | 命令后的参数 |
| `ctx.config` | dict | **当前会话生效**配置的普通 dict（JSON 反序列化后的） |

| 方法 | 说明 |
|---|---|
| `ctx.reply(text)` | 缓冲一条文字（空内容会被忽略） |
| `ctx.send_image(keyword)` | 缓冲「按关键词发图」 |
| `ctx.send_voice(text)` | 缓冲「用当前音色念出这段文字」 |
| `ctx.send_audio(data, name='', text='')` | 缓冲「发这段音频」；`data` 必须是 `bytes`，空则抛 `PluginError` |

### 2.5 **动作缓冲机制（最重要的设计差异）**

```python
async def hello(ctx, arg):
    ctx.reply("第一句")     # ← 此刻用户什么都没收到
    ctx.reply("第二句")     # ← 也没有
    # handler 返回后，宿主把这两条一起交回主程序，主程序按顺序发出
```

**含义**：

- `ctx.reply()` 是**同步的、只入缓冲区**，不产生网络请求
- handler 抛异常时，**已缓冲的动作仍会发出**（用户至少看到前半部分），然后主程序补一条错误提示
- 一次调用产生**一批**动作，不能「发一句 → 等用户回 → 再发一句」

**如果功能需要多轮交互**（比如「选择第几个搜索结果」），**必须改用 JS 插件**。

### 2.6 钩子

```python
async def on_load():          # 加载后
    pass

async def on_unload():        # 卸载前
    pass

async def on_message(ctx, message):   # 每条消息，返回 True 表示已处理
    return False
```

`on_message` 的 `message` 是 dict：

```python
{'content': str, 'senderId': str, 'senderName': str, 'messageId': str, 'kind': str}
```

**任一插件返回 `True`，后续插件与 AI 都不再处理**（与 JS 侧语义一致）。钩子出错只记日志，不影响其它插件。

### 2.7 依赖

同目录放 `requirements.txt`，主程序会自动 `pip install` 到**共享 venv**（`data/pyenv/`）：

```
requests>=2.31
beautifulsoup4
```

- 用「文件内容哈希」做幂等，内容没变就不重装
- 装失败 → 该插件被跳过，控制台显示**哪个包、什么错误**
- **不要**在插件里 `pip install`（会绕过记录且可能装错环境）

### 2.8 调试注意

**不要用 `print()` 调试**。宿主虽然做了 stdout 保护（把 `sys.stdout` 指向 stderr，不会污染 JSON-RPC 协议流），但输出会混进主程序日志且格式难看清。

更好的做法：

- 短期调试：把信息放进 `ctx.reply()` 返回给用户看
- 长期日志：写到 `data/` 下自己的文件
- 抛异常：`traceback` 会完整回传到控制台日志

### 2.9 超时与重启

- 单次调用默认 **15 秒**超时（`plugins.python.invokeTimeoutMs` 可调）
- 超时会**杀掉整个 Python 宿主并重启**，所有 Python 插件重新加载
- 所以：**插件内所有网络请求都必须设超时**，且明显小于 15 秒

### 2.10 进程模型

所有 Python 插件跑在**同一个子进程**（`python/host.py`）里：

- 优点：启动只付一次 Python 解释器开销（约 1~2 秒），之后每个插件几乎零成本
- 缺点：一个插件把进程搞崩会连累其它 Python 插件（主程序会重启并重新加载，日志里指明是哪个插件）
- 单个插件**加载失败**只影响它自己，不影响其它插件

---

## 三、两种插件的选择

| 需求 | 选 |
|---|---|
| 收命令回消息 | 都行，**优先 JS**（零开销、调试直观） |
| 多轮交互 / 等用户回应 | **必须 JS** |
| 常驻定时任务 | **必须 JS**（或用控制台的定时任务功能） |
| 需要持久化状态 | 都行（JS 写文件 / Python 写文件） |
| 依赖需要自动安装 | Python（JS 不会自动 `npm install`） |
| 用户明确要用 Python 写 | Python |

---

## 四、不在插件能力范围内的东西

以下都是**主程序功能**，插件做不到，不要承诺：

| 能力 | 说明 |
|---|---|
| 调用 LLM | 插件 ctx 没有 `ctx.chat()`。需要模型参与就让模型通过「工具」调你的插件 |
| 自带 Web 管理面板 | 插件不能注册 HTTP 路由。要界面就做控制台页面（改主程序） |
| 常驻背景任务 | Python 宿主是请求-响应模型；JS 插件虽能 `setInterval`，但进程退出即消失，且不利于排查 |
| 多平台适配 | 本程序只对接 QQ 官方 Bot |
| 拦截并修改 AI 的回复 | `onMessage` 只能决定「是否处理这条入站消息」，改不了出站回复 |