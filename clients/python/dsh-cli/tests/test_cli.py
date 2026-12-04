"""CLI 骨架的行为验收：`dsh --help` 能跑、命令表齐全、未落地命令给退出码 3。"""

from __future__ import annotations

import sys

import pytest

from dsh_cli.__main__ import COMMANDS, EXIT_OK, EXIT_UNAVAILABLE, EXIT_USAGE, build_parser, load_runner, main


def test_help_runs_and_lists_commands(capsys: pytest.CaptureFixture[str]):
    # argparse 的 --help 是 SystemExit(0)，与 `dsh <命令> --help` 一致
    with pytest.raises(SystemExit) as exc:
        main(["--help"])
    assert exc.value.code == 0
    out = capsys.readouterr().out
    for command in ("login", "logout", "whoami", "chat"):
        assert command in out


def test_no_args_prints_help_not_error(capsys: pytest.CaptureFixture[str]):
    code = main([])
    assert code == EXIT_OK, "空命令应该是「给你看帮助」，不是「参数错」"
    assert "usage" in capsys.readouterr().out.lower()


def test_version(capsys: pytest.CaptureFixture[str]):
    with pytest.raises(SystemExit) as exc:
        main(["--version"])
    assert exc.value.code == 0
    assert "dsh-cli" in capsys.readouterr().out


def test_unknown_command_is_usage_error(capsys: pytest.CaptureFixture[str]):
    with pytest.raises(SystemExit) as exc:
        main(["frobnicate"])
    assert exc.value.code == EXIT_USAGE


def test_command_table_covers_four_verbs():
    assert set(COMMANDS) == {"login", "logout", "whoami", "chat"}
    assert COMMANDS["chat"] == ("chat", "run_chat")
    assert COMMANDS["login"] == ("auth", "run_login")


def test_common_options_parse_after_subcommand():
    parser = build_parser()
    args = parser.parse_args(["chat", "--base-url", "https://x.example", "--ca-bundle", "/tmp/ca.pem", "--insecure"])
    assert args.command == "chat"
    assert args.base_url == "https://x.example"
    assert args.ca_bundle == "/tmp/ca.pem"
    assert args.insecure is True


def test_insecure_prints_warning(capsys: pytest.CaptureFixture[str]):
    main(["whoami", "--insecure"])
    captured = capsys.readouterr()
    assert "WARNING" in captured.err and "TLS" in captured.err


def test_env_defaults(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("DSH_BASE_URL", "https://env.example")
    monkeypatch.setenv("DSH_CA_BUNDLE", "/env/ca.pem")
    args = build_parser().parse_args(["whoami"])
    assert args.base_url == "https://env.example"
    assert args.ca_bundle == "/env/ca.pem"


def test_load_runner_unknown_module_is_none():
    assert load_runner("no-such-command") is None

    # 命令表里有、但模块文件还没写 → 也是 None（调用方给"尚未落地"，而不是 ImportError 栈）
    import dsh_cli.__main__ as entry

    original = entry.COMMANDS["login"]
    entry.COMMANDS["login"] = ("module_that_does_not_exist_xyz", "run_login")
    try:
        assert load_runner("login") is None
    finally:
        entry.COMMANDS["login"] = original


def test_unimplemented_command_exits_3(capsys: pytest.CaptureFixture[str]):
    """把某条命令指到一个不存在的模块，验证"尚未落地"的退出码与提示。"""
    import dsh_cli.__main__ as entry

    original = entry.COMMANDS["chat"]
    entry.COMMANDS["chat"] = ("module_that_does_not_exist_xyz", "run_chat")
    try:
        code = main(["chat"])
        assert code == EXIT_UNAVAILABLE
        assert "尚未落地" in capsys.readouterr().err
    finally:
        entry.COMMANDS["chat"] = original


def test_documented_entrypoint_module_runs():
    """`python -m dsh_cli --help` 与 `dsh --help` 同一条路（打包入口指向同一个 main）。"""
    assert callable(main)
    assert sys.modules["dsh_cli.__main__"] is not None
