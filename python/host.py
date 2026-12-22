"""qqbot Python 插件宿主。

由 Node 主进程以子进程方式启动，用 JSON-RPC 2.0（按行分隔）通信：

    Node ──{"jsonrpc":"2.0","id":1,"method":"invoke_command",...}──▶ 本进程
    Node ◀──{"jsonrpc":"2.0","id":1,"result":{...}}─────────────── 本进程

协议方法
────────
    initialize     加载全部插件，返回清单
    invoke_command 执行命令，返回要发送的动作列表
    invoke_tool    执行工具，返回给模型的字符串
    message_hook   广播消息钩子，返回是否已处理
    reload         重新加载指定插件
    shutdown       卸载并退出

三个必须处理的坑
────────────────
1. **插件的 print 会污染协议流**。作者随手一句 print("debug") 写进 stdout，
   Node 侧按行解析 JSON 立刻就乱。做法：启动时把真正的 stdout 抢过来只给
   协议用，然后把 sys.stdout 指向 stderr —— 插件所有输出都进日志，不碰协议。
2. **stdin 编码**。Windows 默认不是 UTF-8，中文插件的输出会乱码或抛异常。
   所以直接操作 stdin/stdout 的 buffer，强制 UTF-8。
3. **单个插件出错不能整体崩**。加载失败只标记该插件；执行时的异常捕获后
   连 traceback 一起返回，让用户能在控制台看到真正原因。
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import sys
import traceback
from pathlib import Path

# ============================================================ stdout 保护
#
# 这一段必须在任何插件 import 之前执行，否则插件的 print 已经写进协议流了。

_protocol_out = sys.stdout.buffer
_protocol_in = sys.stdin.buffer

#: 插件的 stdout 全部改道到 stderr（stderr 由 Node 收集进日志）
sys.stdout = sys.stderr


def _send(payload: dict) -> None:
    """向 Node 发一条 JSON-RPC 消息（一行一个，UTF-8）。"""
    try:
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        _protocol_out.write(line.encode("utf-8") + b"\n")
        _protocol_out.flush()
    except Exception as exc:  # 协议通道自己坏了，只能写日志
        print(f"[host] 发送协议消息失败: {exc}", file=sys.stderr, flush=True)


def log(level: str, text: str) -> None:
    """诊断信息走 stderr，不污染协议流。"""
    print(f"[host:{level}] {text}", file=sys.stderr, flush=True)


# ============================================================ 插件加载

def _load_plugin_from_file(plugin_dir: Path) -> object:
    """把一个插件目录里的入口文件加载成模块，返回其中的 PLUGIN 对象。

    入口文件优先顺序与 JS 插件对齐：plugin.py / index.py / main.py。
    加载期间临时把插件目录加入 sys.path，让它能 import 同目录的模块。
    """
    entry = None
    for candidate in ("plugin.py", "index.py", "main.py"):
        path = plugin_dir / candidate
        if path.is_file():
            entry = path
            break
    if entry is None:
        raise FileNotFoundError(
            f"找不到入口文件（需要 plugin.py / index.py / main.py 之一）"
        )

    # 模块名用目录名，便于在 traceback 里一眼看出是哪个插件
    module_name = f"qqbot_plugin_{plugin_dir.name}"
    spec = importlib.util.spec_from_file_location(module_name, entry)
    if spec is None or spec.loader is None:
        raise ImportError(f"无法为 {entry} 创建模块 spec")

    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module

    inserted = str(plugin_dir)
    sys.path.insert(0, inserted)
    try:
        spec.loader.exec_module(module)
    finally:
        try:
            sys.path.remove(inserted)
        except ValueError:
            pass

    plugin = getattr(module, "PLUGIN", None)
    if plugin is None:
        raise AttributeError(
            f"{entry.name} 里没有 PLUGIN 变量（应当写 PLUGIN = define_plugin(...)）"
        )
    return plugin


def _validate_plugin(plugin: object, dir_name: str) -> str:
    """校验插件对象形状，返回插件名。形状不对就抛错，别等运行到一半才炸。"""
    # 用鸭子类型而不是 isinstance：插件可能 reload 过，类对象会不同
    required = ("name", "commands", "tools", "describe", "find_command", "find_tool")
    missing = [a for a in required if not hasattr(plugin, a)]
    if missing:
        raise TypeError(
            f"PLUGIN 不是 define_plugin() 的返回值（缺少 {', '.join(missing)}）"
        )
    if not isinstance(plugin.name, str) or not plugin.name.strip():
        raise ValueError("插件 name 不能为空")
    return plugin.name


class Host:
    """插件宿主：持有已加载插件，处理协议请求。"""

    def __init__(self) -> None:
        #: 插件名 → 插件对象
        self.plugins: dict[str, object] = {}
        #: 插件目录名 → 错误信息（加载失败的）
        self.errors: dict[str, str] = {}

    # ------------------------------------------------------------ 加载

    def load_all(self, dirs: list[str]) -> dict:
        """加载给定目录下的所有插件。

        返回 {plugins: [...], errors: {dir: reason}}。
        单个插件失败只记录，不影响其它插件。
        """
        self.plugins.clear()
        self.errors.clear()

        loaded = []
        for raw in dirs:
            plugin_dir = Path(raw)
            label = plugin_dir.name

            if not plugin_dir.is_dir():
                self.errors[label] = f"目录不存在：{raw}"
                continue

            try:
                plugin = _load_plugin_from_file(plugin_dir)
                name = _validate_plugin(plugin, label)
                plugin.dir = str(plugin_dir)

                if name in self.plugins:
                    raise ValueError(f"插件名冲突：已有同名插件「{name}」")

                # 名字写回，保证「插件名 = define_plugin 里的 name」
                self.plugins[name] = plugin
                loaded.append(plugin.describe())

                # on_load 钩子：失败视为加载失败（半死的插件更麻烦）
                if plugin.on_load is not None:
                    try:
                        asyncio.get_event_loop().run_until_complete(
                            _maybe_await(plugin.on_load())
                        )
                    except RuntimeError:
                        # 没有事件循环时（同步主循环）用 asyncio.run
                        asyncio.run(_maybe_await(plugin.on_load()))

                log("info", f"插件已加载：{name}（{label}）")
            except Exception as exc:
                detail = f"{type(exc).__name__}: {exc}"
                self.errors[label] = detail
                log("error", f"插件加载失败（{label}）：{detail}")
                log("error", traceback.format_exc())

        # on_load 里可能顺手抛错，上面已捕获
        log("info", f"加载完成：成功 {len(self.plugins)} 个，失败 {len(self.errors)} 个")
        return {"plugins": loaded, "errors": dict(self.errors)}

    def reload(self, name: str) -> dict:
        """重新加载指定插件（按目录重扫）。"""
        plugin = self.plugins.get(name)
        if plugin is None:
            return {"ok": False, "error": f"没有名为「{name}」的插件"}

        plugin_dir = Path(plugin.dir)
        label = plugin_dir.name
        try:
            fresh = _load_plugin_from_file(plugin_dir)
            new_name = _validate_plugin(fresh, label)
            fresh.dir = str(plugin_dir)
            if new_name != name:
                # 名字变了，旧的先摘掉
                self.plugins.pop(name, None)
            self.plugins[new_name] = fresh
            self.errors.pop(label, None)
            return {"ok": True, "plugin": fresh.describe()}
        except Exception as exc:
            detail = f"{type(exc).__name__}: {exc}"
            self.errors[label] = detail
            return {"ok": False, "error": detail}

    # ------------------------------------------------------------ 调用

    async def invoke_command(self, params: dict) -> dict:
        """执行命令，返回动作列表。"""
        plugin_name = str(params.get("plugin", ""))
        cmd = str(params.get("command", ""))
        plugin = self.plugins.get(plugin_name)
        if plugin is None:
            return {"ok": False, "error": f"插件「{plugin_name}」未加载"}

        entry = plugin.find_command(cmd)
        if entry is None:
            return {"ok": False, "error": f"插件「{plugin_name}」没有命令 {cmd}"}

        ctx = _build_context(params)
        try:
            await _maybe_await(entry["handler"](ctx, params.get("arg", "")))
            return {"ok": True, "actions": ctx._take_actions()}
        except Exception as exc:
            log("error", f"命令 {cmd} 执行失败：{exc}")
            log("error", traceback.format_exc())
            # 已经缓冲的动作仍然发出去（比如先回了「正在查」再出错）
            return {
                "ok": False,
                "error": _format_exc(exc),
                "actions": ctx._take_actions(),
            }

    async def invoke_tool(self, params: dict) -> dict:
        """执行工具，返回给模型的字符串。"""
        plugin_name = str(params.get("plugin", ""))
        tool_name = str(params.get("tool", ""))
        plugin = self.plugins.get(plugin_name)
        if plugin is None:
            return {"ok": False, "error": f"插件「{plugin_name}」未加载"}

        entry = plugin.find_tool(tool_name)
        if entry is None:
            return {"ok": False, "error": f"插件「{plugin_name}」没有工具 {tool_name}"}

        ctx = _build_context(params)
        try:
            result = await _maybe_await(entry["handler"](params.get("arguments") or {}, ctx))
            return {
                "ok": True,
                "content": "" if result is None else str(result),
                "actions": ctx._take_actions(),
            }
        except Exception as exc:
            log("error", f"工具 {tool_name} 执行失败：{exc}")
            log("error", traceback.format_exc())
            return {
                "ok": False,
                "error": _format_exc(exc),
                "actions": ctx._take_actions(),
            }

    async def message_hook(self, params: dict) -> dict:
        """广播消息钩子；任一插件返回 True 表示已处理。"""
        ctx = _build_context(params)
        handled_by = ""
        for name, plugin in self.plugins.items():
            if plugin.on_message is None:
                continue
            try:
                result = await _maybe_await(plugin.on_message(ctx, params.get("message") or {}))
                if result is True:
                    handled_by = name
                    break
            except Exception as exc:
                # 钩子出错只记录，不影响后续插件
                log("error", f"插件 {name} 的 on_message 出错：{exc}")
                log("error", traceback.format_exc())
        return {
            "ok": True,
            "handled": bool(handled_by),
            "by": handled_by,
            "actions": ctx._take_actions(),
        }

    def shutdown(self) -> None:
        """卸载插件并调用 on_unload。"""
        for name, plugin in list(self.plugins.items()):
            if plugin.on_unload is None:
                continue
            try:
                result = plugin.on_unload()
                if asyncio.iscoroutine(result):
                    asyncio.run(result)
            except Exception as exc:
                log("warn", f"插件 {name} 的 on_unload 出错：{exc}")
        self.plugins.clear()


# ============================================================ 工具函数

def _build_context(params: dict):
    """从协议参数构造 Context，缺少的字段用空值兜底。"""
    from qqbot import Context  # 延迟导入：保证 qqbot 包路径已就绪

    return Context(
        conv_id=str(params.get("convId", "")),
        scope=str(params.get("scope", "")),
        target_id=str(params.get("targetId", "")),
        label=str(params.get("label", "")),
        user_id=str(params.get("userId", "")),
        user_name=str(params.get("userName", "")),
        text=str(params.get("text", "")),
        arg=str(params.get("arg", "")),
        config=params.get("config") or {},
    )


async def _maybe_await(value):
    """on_load 之类可能返回协程也可能返回值。"""
    if asyncio.iscoroutine(value):
        return await value
    return value


def _format_exc(err: BaseException) -> str:
    """异常 → 「类型: 消息」+ traceback，便于在控制台定位。"""
    return "".join(traceback.format_exception(type(err), err, err.__traceback__)).strip()


# ============================================================ 主循环

async def _dispatch(host: Host, method: str, params: dict) -> object:
    """按方法名分派；未知方法返回错误而不是崩掉。"""
    if method == "initialize":
        return host.load_all(params.get("dirs") or [])

    if method == "invoke_command":
        return await host.invoke_command(params)

    if method == "invoke_tool":
        return await host.invoke_tool(params)

    if method == "message_hook":
        return await host.message_hook(params)

    if method == "reload":
        return host.reload(str(params.get("plugin", "")))

    if method == "shutdown":
        host.shutdown()
        return {"ok": True}

    raise ValueError(f"未知方法：{method}")


async def _handle_line(host: Host, line: str) -> dict | None:
    """处理一条请求，返回响应对象（通知类请求返回 None）。"""
    try:
        message = json.loads(line)
    except json.JSONDecodeError as exc:
        return {
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": -32700, "message": f"JSON 解析失败：{exc}"},
        }

    request_id = message.get("id")
    method = str(message.get("method", ""))
    params = message.get("params") or {}

    try:
        result = await _dispatch(host, method, params)
        return {"jsonrpc": "2.0", "id": request_id, "result": result}
    except Exception as exc:
        log("error", f"处理 {method} 失败：{exc}")
        log("error", traceback.format_exc())
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32603, "message": _format_exc(exc)},
        }


def main() -> None:
    """主循环：阻塞读 stdin，一行一条请求。

    用同步读 + asyncio.run 而不是全程 async：插件 handler 大多是短任务，
    每个请求新建事件循环的开销可以忽略，换来的是「不需要小心维护一个
    长驻事件循环」的简单性。
    """
    host = Host()
    log("info", f"宿主已启动，Python {sys.version.split()[0]}，PID {os.getpid()}")

    while True:
        try:
            raw = _protocol_in.readline()
        except KeyboardInterrupt:
            break
        if not raw:
            log("info", "stdin 已关闭，宿主退出")
            break

        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            continue

        # 每条请求单独跑一个事件循环；shutdown 单独处理以便干净退出
        try:
            if '"method":"shutdown"' in line.replace(" ", ""):
                response = asyncio.run(_handle_line(host, line))
                if response is not None:
                    _send(response)
                break
            response = asyncio.run(_handle_line(host, line))
        except Exception as exc:
            log("error", f"请求处理异常：{exc}")
            log("error", traceback.format_exc())
            response = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32603, "message": _format_exc(exc)},
            }

        if response is not None:
            _send(response)

    log("info", "宿主已退出")


if __name__ == "__main__":
    main()