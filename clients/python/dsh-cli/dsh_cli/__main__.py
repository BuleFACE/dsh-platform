"""`dsh` 命令行入口骨架（B29-I52）。

命令表在这里一次注册齐（`login`/`logout`/`whoami`/`chat`），实现按 issue 逐步填进
`auth.py` / `chat.py`——**`__main__.py` 不再随每条改**（避免"每条各建一套入口"）。

未落地的命令不是静默失败，而是明确告诉你"这条还没好"并给退出码 3（区别于参数错的 2）。
"""

from __future__ import annotations

import argparse
import importlib
import os
import sys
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


def _extend_subparser(subparser: argparse.ArgumentParser, command: str) -> None:
    """让实现模块自己注册命令专属参数（`add_arguments(parser, command)` 钩子）。

    这样 I53/I54 只写 `auth.py`/`chat.py`，参数面跟着实现走，入口不必回头改。
    模块还没写时静默跳过——由 `load_runner` 统一报"尚未落地"。
    """
    entry = COMMANDS.get(command)
    if entry is None:
        return
    try:
        module = importlib.import_module(f"dsh_cli.{entry[0]}")
    except ImportError:
        return
    hook = getattr(module, "add_arguments", None)
    if callable(hook):
        hook(subparser, command)


def build_parser() -> argparse.ArgumentParser:
    common = _common_options()
    parser = argparse.ArgumentParser(
        prog="dsh",
        description="DSH 平台命令行（内网演示期）：登录、看身份、和管家对话。",
        epilog=f"凭据目录：{dsh_home()}（可用 $DSH_HOME 覆盖）",
    )
    parser.add_argument("--version", action="version", version=f"dsh-cli {__version__}")
    subparsers = parser.add_subparsers(dest="command", metavar="<命令>")

    help_text = {
        "login": "用门户令牌换平台令牌并保存",
        "logout": "清除本地凭据",
        "whoami": "打印当前组织 / 角色 / 令牌过期时间",
        "chat": "和一个 agent 对话（SSE 流式）",
    }
    for command in COMMANDS:
        subparser = subparsers.add_parser(command, parents=[common], help=help_text[command])
        _extend_subparser(subparser, command)

    return parser


def load_runner(command: str) -> Callable[[argparse.Namespace], int] | None:
    """惰性加载命令实现；模块/函数不存在返回 `None`（不 import 一堆还没写的东西）。"""
    entry = COMMANDS.get(command)
    if entry is None:
        return None
    module_name, func_name = entry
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
        print(
            f"命令 `{args.command}` 尚未落地（模块 dsh_cli.{COMMANDS[args.command][0]} 还没有实现）。",
            file=sys.stderr,
        )
        return EXIT_UNAVAILABLE
    return int(runner(args))


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
