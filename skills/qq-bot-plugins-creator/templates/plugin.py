"""QQ Bot 控制台插件模板（Python）。

用法
────
1. 把本文件复制到 plugins/<你的插件名>/plugin.py
2. 改 name / version / description
3. 删掉用不到的扩展点（commands / tools 保留空列表即可）
4. 依赖写进同目录 requirements.txt（可选），程序会自动 pip install
5. 校验：node <skill目录>/scripts/validate-plugin.mjs plugins/<你的插件名>
6. 在控制台「插件」页点「全部重载」

三条硬规则
─────────
- 必须有模块级的 `PLUGIN = define_plugin(...)`
- 命令名与别名都必须以 `/` 开头
- 入口文件名用 plugin.py（不要用 main.py + metadata.yaml，那会被当成 AstrBot 插件拒载）

最重要的限制：ctx.reply() 只是缓冲
──────────────────────────────────
  async def hello(ctx, arg):
      ctx.reply("第一句")   # ← 此刻用户什么都没收到
      ctx.reply("第二句")   # ← 也没有
      # handler 返回后，宿主把这两条一起交回主程序，按顺序发出

所以：
- 不要指望「发一句 → 等用户回答 → 再发一句」—— 那种交互必须用 JS 插件
- 一次调用只能产生一批动作就结束
- handler 正常返回（或抛异常）时，已缓冲的动作都会发出
"""

from __future__ import annotations

import asyncio
import json
import urllib.error
import urllib.parse
import urllib.request

from qqbot import PluginError, define_plugin

# ---------------------------------------------------------------- 配置
#
# 插件的私有配置放同目录 config.json（不存在就用默认值）。
# 不用主程序 config.json：那样每加一个插件都要改主程序源码。
#
# 注意：config.json 会被打进安装包。密钥不要放这里。

import pathlib

HERE = pathlib.Path(__file__).resolve().parent
CONFIG_FILE = HERE / "config.json"

DEFAULTS = {
    # 请求超时（秒）。必须设 —— 主程序默认 15 秒会杀掉整个宿主
    "timeout_sec": 8,
    # 单次返回的最大条数
    "limit": 5,
}


def load_config() -> dict:
    """读插件配置；文件不存在或写坏了都用默认值。"""
    try:
        if not CONFIG_FILE.is_file():
            return dict(DEFAULTS)
        raw = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
        return {**DEFAULTS, **raw}
    except Exception:
        # 插件不该因为一个坏 JSON 就彻底不可用
        return dict(DEFAULTS)


# ---------------------------------------------------------------- 工具函数


def http_get_json(url: str, timeout: float) -> dict:
    """同步 HTTP GET 并解析 JSON。

    这里用标准库 urllib 而不是 requests：少一个依赖，装起来更快更稳。
    如果你需要更复杂的能力（重试、连接池），把 requests 写进
    requirements.txt，程序会自动装。

    注意 timeout 必须传，且明显小于主程序的 15 秒 —— 否则插件卡住时
    整个 Python 宿主会被重启，连累其它插件。
    """
    req = urllib.request.Request(url, headers={"User-Agent": "qqbot-plugin/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise PluginError(f"接口返回 HTTP {resp.status}")
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def friendly_error(err: BaseException) -> str:
    """把技术错误翻译成用户能看懂的一句话。

    超时要单独识别：它对用户来说意味着「稍后重试」，而不是「坏了」。
    """
    if isinstance(err, (TimeoutError, asyncio.TimeoutError)):
        return "请求超时了，稍后再试"
    if isinstance(err, urllib.error.URLError):
        reason = getattr(err, "reason", None)
        if isinstance(reason, TimeoutError):
            return "请求超时了，稍后再试"
        return f"连不上接口：{reason or err}"
    if isinstance(err, PluginError):
        return str(err)
    return str(err) or type(err).__name__


# ---------------------------------------------------------------- 命令实现
#
# 写法要点：
# - 每个对外调用都要 try/except，把技术错误翻译成人话
# - 参数直接用 ctx.arg，不用自己从 ctx.text 里切命令
# - 记住 ctx.reply() 只是缓冲，不要以为发出去就能等用户回应


async def handle_echo(ctx, arg: str):
    """示例：把参数原样回显。"""
    text = str(arg or "").strip()
    if not text:
        # 用 return 而不是裸 return —— 保持习惯一致，也便于以后改成有返回值的写法
        ctx.reply("用法：/echo <文本>")
        return
    ctx.reply(text)


async def handle_demo(ctx, arg: str):
    """示例：调用外部接口 + 错误处理 + 超时。

    这里用 httpbin 做占位，你可以换成自己的接口。
    """
    keyword = str(arg or "").strip()
    if not keyword:
        ctx.reply("用法：/demo <关键词>")
        return

    cfg = load_config()
    ctx.reply(f"正在查询「{keyword}」…")

    # 网络请求放在线程池里跑：同步阻塞会卡住整个宿主（所有 Python 插件共用一个进程）
    try:
        data = await asyncio.to_thread(
            http_get_json,
            f"https://httpbin.org/get?q={urllib.parse.quote(keyword)}",
            cfg["timeout_sec"],
        )
    except Exception as err:
        ctx.reply(f"查询失败：{friendly_error(err)}")
        return

    ctx.reply(f"查到 {len(data)} 个字段")


# ---------------------------------------------------------------- 工具实现
#
# 什么时候该做成工具而不是命令？
#   命令：用户明确知道要发 /xxx
#   工具：用户说「帮我查一下 xxx」，模型自己决定调用
#
# 工具名要加前缀避免与其它插件冲突（比如都叫 search 就会打架）。


async def tool_lookup(args: dict, ctx) -> str:
    """给模型调用的工具。返回值会作为 tool 消息回填。"""
    keyword = str((args or {}).get("keyword", "")).strip()
    if not keyword:
        return "没有给出关键词。"

    cfg = load_config()
    try:
        data = await asyncio.to_thread(
            http_get_json,
            f"https://httpbin.org/get?q={urllib.parse.quote(keyword)}",
            cfg["timeout_sec"],
        )
        # 工具里也可以顺便给用户发东西（同样走缓冲）
        ctx.reply(f"（帮你查了「{keyword}」）")
        return f"关键词「{keyword}」查询完成，得到 {len(data)} 个字段。"
    except Exception as err:
        # 工具出错要返回可读字符串，不要抛出去 —— 模型看不懂 traceback
        return f"查询失败：{friendly_error(err)}"


# ---------------------------------------------------------------- 钩子


async def on_load():
    """插件加载后调用（在宿主进程里执行）。

    适合：建目录、加载缓存、自检依赖。
    注意：此时还没有任何会话上下文，不能发消息。
    """
    pass


async def on_unload():
    """插件卸载 / 重载前调用。适合落盘状态、关连接。"""
    pass


async def on_message(ctx, message: dict) -> bool:
    """每条入站消息都会走这里。

    返回 True  = 我处理了，后续插件与 AI 都不再执行
    返回 False = 不处理，继续往下走

    默认 False。只有明确要「拦截」时才返回 True。
    """
    return False


# ---------------------------------------------------------------- 插件定义

PLUGIN = define_plugin(
    # 名字建议与目录名一致，便于在控制台辨认与禁用
    name="my-plugin",
    version="1.0.0",
    description="一句话说明这个插件做什么",
    author="你的名字",

    # ── 命令扩展点
    commands=[
        {
            "name": "/echo",
            "aliases": ["/重复"],
            "description": "原样返回参数",     # 会出现在 /help 里
            "handler": handle_echo,
        },
        {
            "name": "/demo",
            "description": "演示调用外部接口",
            "handler": handle_demo,
        },
    ],

    # ── AI 工具扩展点
    tools=[
        {
            "definition": {
                "type": "function",
                "function": {
                    "name": "myplugin_lookup",
                    "description": "查某个关键词的信息。用户想了解某样东西时可以调用。",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "keyword": {"type": "string", "description": "要查的关键词"},
                        },
                        "required": ["keyword"],
                    },
                },
            },
            "handler": tool_lookup,
        },
    ],

    # ── 钩子
    on_load=on_load,
    on_unload=on_unload,
    on_message=on_message,
)