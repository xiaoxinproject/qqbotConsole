"""qqbot Python 插件 SDK。

插件作者只需要：

    from qqbot import define_plugin

    async def hello(ctx, arg):
        ctx.reply(f"你好，{arg or '陌生人'}")

    PLUGIN = define_plugin(
        name="hello",
        commands=[{"name": "/hello", "aliases": ["/你好"], "handler": hello}],
    )

设计要点
────────
1. **动作缓冲**：ctx.reply() 不立刻发送，只把动作记进缓冲区。handler 返回后
   由宿主一次性交回 Node，按顺序真正发出。这样 handler 完全不用处理网络异常，
   协议也简单（一次请求 → 一组动作）。
2. **失败要能定位**：handler 抛异常时，宿主捕获并带上 traceback 返回，
   而不是让整个插件宿主崩掉。
3. **不依赖任何第三方库**：SDK 只用标准库，避免「装 SDK 就装崩了」。

不支持的能力（有意为之）
──────────────────────
不能「发一句 → 等用户回复 → 再发一句」。那种交互需要双向 RPC 或用会话状态，
会把协议复杂一倍，而绝大多数命令插件用不到。
"""

from __future__ import annotations

import base64
import inspect
import traceback
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable

__all__ = [
    "define_plugin",
    "Context",
    "PluginError",
    "PLUGIN",
]

# 动作类型白名单：Node 侧只认这几种，避免插件塞进无法执行的动作
ACTION_TYPES = frozenset({"reply", "image", "voice", "audio"})


class PluginError(Exception):
    """插件主动抛出的、消息会直接展示给用户的错误。"""


@dataclass
class Context:
    """一次调用（命令或工具）的上下文。

    只读字段描述「谁在什么场景下发起」，动作方法把要发的内容记进缓冲区。
    """

    # ---- 只读信息 ----
    conv_id: str = ""
    scope: str = ""          # 'c2c' 或 'group'
    target_id: str = ""
    label: str = ""
    user_id: str = ""
    user_name: str = ""
    #: 命令模式下是完整文本（含命令本身）；工具模式下为空
    text: str = ""
    #: 命令参数（命令之后的剩余文本）
    arg: str = ""
    #: 当前会话生效的配置（只读字典）
    config: dict = field(default_factory=dict)

    # ---- 内部 ----
    _actions: list[dict] = field(default_factory=list, repr=False)

    # ------------------------------------------------------------------ 动作

    def reply(self, text: Any) -> None:
        """发一条文字消息。空内容会被忽略（避免发空消息被平台拒）。"""
        content = str(text or "").strip()
        if content:
            self._actions.append({"type": "reply", "text": content})

    def send_image(self, keyword: Any) -> None:
        """按关键词发一张图（走机器人已配置的搜图/画图能力）。"""
        key = str(keyword or "").strip()
        if key:
            self._actions.append({"type": "image", "keyword": key})

    def send_voice(self, text: Any) -> None:
        """把这段文字用机器人当前音色合成语音发出。"""
        content = str(text or "").strip()
        if content:
            self._actions.append({"type": "voice", "text": content})

    def send_audio(self, data: bytes, name: str = "", text: str = "") -> None:
        """直接发送一段现成音频（mp3 / wav 等），不走 TTS。

        Args:
            data: 音频字节。
            name: 展示用的文件名，便于在消息记录里辨认。
            text: 随音频附带的说明文字（可选）。
        """
        if not isinstance(data, (bytes, bytearray)) or len(data) == 0:
            raise PluginError("send_audio 需要非空的 bytes")
        self._actions.append({
            "type": "audio",
            "data": base64.b64encode(bytes(data)).decode("ascii"),
            "name": str(name or ""),
            "text": str(text or ""),
        })

    # ------------------------------------------------------------------ 内部

    def _take_actions(self) -> list[dict]:
        """取出并清空缓冲区（宿主在 handler 返回后调用）。"""
        actions = [a for a in self._actions if a.get("type") in ACTION_TYPES]
        self._actions = []
        return actions


@dataclass
class Plugin:
    """插件定义。由 define_plugin() 构造，无特殊需求不用直接实例化。"""

    name: str
    version: str = "1.0.0"
    description: str = ""
    author: str = ""
    commands: list[dict] = field(default_factory=list)
    tools: list[dict] = field(default_factory=list)
    on_load: Callable | None = None
    on_unload: Callable | None = None
    on_message: Callable | None = None
    #: 插件所在目录，由宿主在加载时回填
    dir: str = ""

    # ------------------------------------------------------------------ 描述

    def describe(self) -> dict:
        """给 Node 侧看的元信息（不含可执行对象，才能 JSON 序列化）。"""
        return {
            "name": self.name,
            "version": self.version,
            "description": self.description,
            "author": self.author,
            "dir": self.dir,
            "commands": [
                {
                    "name": c["name"],
                    "aliases": list(c.get("aliases", [])),
                    "description": str(c.get("description", "")),
                }
                for c in self.commands
            ],
            "tools": [
                {
                    "name": t["definition"]["function"]["name"],
                    "description": str(t["definition"]["function"].get("description", "")),
                    #: 完整的 parameters schema：Node 侧要拿它拼成喂给模型的 definition，
                    #: 只传名字的话模型不知道该怎么填参数。
                    "parameters": t["definition"]["function"].get("parameters")
                    or {"type": "object", "properties": {}},
                }
                for t in self.tools
            ],
            "hasOnMessage": self.on_message is not None,
        }

    # ------------------------------------------------------------------ 查找

    def find_command(self, cmd: str) -> dict | None:
        """按命令名或别名查找（大小写不敏感，与 JS 侧一致）。"""
        target = str(cmd or "").lower()
        for entry in self.commands:
            names = [entry["name"], *entry.get("aliases", [])]
            if any(str(n).lower() == target for n in names):
                return entry
        return None

    def find_tool(self, name: str) -> dict | None:
        target = str(name or "")
        for entry in self.tools:
            if entry["definition"]["function"]["name"] == target:
                return entry
        return None


def _check_command(entry: Any, index: int) -> None:
    if not isinstance(entry, dict):
        raise PluginError(f"commands[{index}] 必须是 dict")
    name = str(entry.get("name", ""))
    if not name.startswith("/"):
        raise PluginError(f"commands[{index}] 的 name 必须以 / 开头（收到「{name}」）")
    handler = entry.get("handler")
    if not callable(handler):
        raise PluginError(f"commands[{index}] 缺少可调用的 handler")
    for alias in entry.get("aliases", []) or []:
        if not str(alias).startswith("/"):
            raise PluginError(f"commands[{index}] 的别名必须以 / 开头（收到「{alias}」）")


def _check_tool(entry: Any, index: int) -> None:
    if not isinstance(entry, dict):
        raise PluginError(f"tools[{index}] 必须是 dict")
    definition = entry.get("definition")
    if not isinstance(definition, dict):
        raise PluginError(f"tools[{index}] 缺少 definition")
    fn = definition.get("function")
    if not isinstance(fn, dict) or not fn.get("name"):
        raise PluginError(f"tools[{index}].definition.function.name 必填")
    if not callable(entry.get("handler")):
        raise PluginError(f"tools[{index}] 缺少可调用的 handler")


def define_plugin(
    name: str,
    *,
    version: str = "1.0.0",
    description: str = "",
    author: str = "",
    commands: Iterable[dict] = (),
    tools: Iterable[dict] = (),
    on_load: Callable | None = None,
    on_unload: Callable | None = None,
    on_message: Callable | None = None,
) -> Plugin:
    """定义插件。返回的 Plugin 对象需赋给模块级变量 PLUGIN。

    在加载阶段就把结构错误暴露出来（而不是等用户发命令才崩），
    错误信息会原样显示在控制台的插件页。
    """
    plugin_name = str(name or "").strip()
    if not plugin_name:
        raise PluginError("define_plugin 需要 name")

    command_list = list(commands or ())
    tool_list = list(tools or ())
    for i, entry in enumerate(command_list):
        _check_command(entry, i)
    for i, entry in enumerate(tool_list):
        _check_tool(entry, i)

    for label, fn in (("on_load", on_load), ("on_unload", on_unload), ("on_message", on_message)):
        if fn is not None and not callable(fn):
            raise PluginError(f"{label} 必须是可调用对象")

    return Plugin(
        name=plugin_name,
        version=str(version or "1.0.0"),
        description=str(description or ""),
        author=str(author or ""),
        commands=command_list,
        tools=tool_list,
        on_load=on_load,
        on_unload=on_unload,
        on_message=on_message,
    )


async def call_maybe_async(fn: Callable, *args: Any) -> Any:
    """调用可能是同步也可能是异步的函数。

    插件作者写 async 或普通 def 都能用 —— 强制要求 async 只会让人踩坑，
    而这里兼容的成本极低。
    """
    result = fn(*args)
    if inspect.isawaitable(result):
        return await result
    return result


def format_exception(err: BaseException) -> str:
    """把异常整理成「一行结论 + traceback」，便于在控制台看。"""
    headline = f"{type(err).__name__}: {err}"
    detail = "".join(traceback.format_exception(type(err), err, err.__traceback__))
    # traceback 的第一行就是 headline，避免重复
    lines = detail.splitlines()
    if lines and headline in lines[-1]:
        return detail
    return f"{headline}\n{detail}"