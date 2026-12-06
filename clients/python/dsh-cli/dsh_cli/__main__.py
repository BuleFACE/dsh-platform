"""`dsh` 命令行入口（B29-I52 起，I55 扩成自注册）。

两条注册通道，入口从此不用按命令逐个改：
- **内置表** `COMMANDS`：`login`/`logout`/`whoami`/`chat`（I52–I54）；
- **模块自注册**：同包下任一模块若有 `COMMANDS = {命令: (入口函数名, 帮助)}`，`build_parser()`
  自动并入（I55 的 `session`、I56 的 `agent`、I57 的 `event`/`ticker`/`task`、I58 的 `preset`/`org` 都走这条）。
  命令专属参数仍由模块的 `add_arguments(parser, command)` 钩子注册。

未落地的命令不是静默失败，而是明确告诉你"这条还没好"并给退出码 3（区别于参数错的 2）。
"""

from __future__ import annotations

import argparse
import importlib
import os
import sys
from pathlib import Path
from typing import Callable, Sequence

from . import __version__
from .credentials import credentials_path, dsh_home

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_UNAVAILABLE = 3

# 命令 → (模块名, 入口函数名)。模块还不存在时给"尚未落地"的提示。
COMMANDS: dict[str, tuple[str, str]] = {
    "login": ("auth", "run_login"),
    "logout": ("auth", "run_logout"),
    "whoami": ("auth", "run_whoami"),
    "chat": ("chat", "run_chat"),
}

# 内置命令的帮助行（自注册的命令自己带 help）。
HELP: dict[str, str] = {
    "login": "用门户令牌换平台令牌并保存",
    "logout": "清除本地凭据",
    "whoami": "打印当前组织 / 角色 / 令牌过期时间",
    "chat": "和一个 agent 对话（SSE 流式）",
}

# 不是命令模块，扫描时跳过（少 import 几个没用的）。
_NON_COMMAND_MODULES = {"__init__", "__main__", "credentials"}


def _discover_commands() -> dict[str, tuple[str, str, str]]:
    """扫同包模块的 `COMMANDS` 自注册声明 → `{命令: (模块名, 入口函数名, 帮助)}`。

    模块没写完（ImportError）或没声明就跳过——命令仍由内置表兜底，不会因为一个模块坏掉
    让整张命令表消失。
    """
    found: dict[str, tuple[str, str, str]] = {}
    for path in sorted(Path(__file__).resolve().parent.glob("*.py")):
        stem = path.stem
        if stem in _NON_COMMAND_MODULES or stem.startswith("_"):
            continue
        try:
            module = importlib.import_module(f"dsh_cli.{stem}")
        except ImportError:
            continue
        declared = getattr(module, "COMMANDS", None)
        if not isinstance(declared, dict):
            continue
        for command, entry in declared.items():
            if not isinstance(command, str) or not isinstance(entry, tuple) or len(entry) != 2:
                continue
            runner_name, help_text = entry
            if not isinstance(runner_name, str) or not isinstance(help_text, str):
                continue
            found.setdefault(command, (stem, runner_name, help_text))
    return found


def all_commands() -> dict[str, tuple[str, str, str]]:
    """内置表 + 模块自注册 = 最终命令表（内置优先，避免被同名模块顶掉）。"""
    merged: dict[str, tuple[str, str, str]] = {
        command: (module_name, runner_name, HELP.get(command, command))
        for command, (module_name, runner_name) in COMMANDS.items()
    }
    for command, entry in _discover_commands().items():
        merged.setdefault(command, entry)
    return merged


def _common_options() -> argparse.ArgumentParser:
    """父解析器：全局选项放在子命令前或后都能用（人写命令行时两种都常见）。"""
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--base-url",
        default=os.environ.get("DSH_BASE_URL"),
        help="平台地址，如 https://dsh.example.com（默认取 $DSH_BASE_URL 或登录时记住的值）",
    )
    common.add_argument(
        "--ca-bundle",
        default=os.environ.get("DSH_CA_BUNDLE"),
        help="自签/内网 CA 的 PEM 路径（默认用系统信任链）",
    )
    common.add_argument(
        "--insecure",
        action="store_true",
        help="关闭 TLS 校验（仅排障；每次使用都会打印告警）",
    )
    common.add_argument(
        "--timeout",
        type=float,
        default=30.0,
        help="单请求超时秒数（默认 30）",
    )
    return common


def _extend_subparser(subparser: argparse.ArgumentParser, module_name: str, command: str) -> None:
    """让实现模块自己注册命令专属参数（`add_arguments(parser, command)` 钩子）。

    这样 I53 起只写实现模块，参数面跟着实现走，入口不必回头改。
    模块还没写时静默跳过——由 `load_runner` 统一报"尚未落地"。
    """
    try:
        module = importlib.import_module(f"dsh_cli.{module_name}")
    except ImportError:
        return
    hook = getattr(module, "add_arguments", None)
    if callable(hook):
        hook(subparser, command)


def build_parser() -> argparse.ArgumentParser:
    common = _common_options()
    parser = argparse.ArgumentParser(
        prog="dsh",
        description="DSH 平台命令行（内网演示期）：登录、看身份、对话、会话/agent/事件/预设/插件。",
        epilog=f"凭据目录：{dsh_home()}（可用 $DSH_HOME 覆盖）",
    )
    parser.add_argument("--version", action="version", version=f"dsh-cli {__version__}")
    subparsers = parser.add_subparsers(dest="command", metavar="<命令>")

    for command, (module_name, _runner, help_text) in all_commands().items():
        subparser = subparsers.add_parser(command, parents=[common], help=help_text)
        _extend_subparser(subparser, module_name, command)

    return parser


def load_runner(command: str) -> Callable[[argparse.Namespace], int] | None:
    """惰性加载命令实现；模块/函数不存在返回 `None`（不 import 一堆还没写的东西）。"""
    entry = all_commands().get(command)
    if entry is None:
        return None
    module_name, func_name, _help = entry
    try:
        module = importlib.import_module(f"dsh_cli.{module_name}")
    except ImportError:
        return None
    runner = getattr(module, func_name, None)
    return runner if callable(runner) else None


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command is None:
        parser.print_help()
        return EXIT_OK

    if getattr(args, "insecure", False):
        print("WARNING: TLS 校验已关闭（--insecure），仅限排障使用。", file=sys.stderr)

    runner = load_runner(args.command)
    if runner is None:
        module_name = all_commands().get(args.command, ("?", "?", "?"))[0]
        print(
            f"命令 `{args.command}` 尚未落地（模块 dsh_cli.{module_name} 还没有实现）。",
            file=sys.stderr,
        )
        return EXIT_UNAVAILABLE
    return int(runner(args))


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
