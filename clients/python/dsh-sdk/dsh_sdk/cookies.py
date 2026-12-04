"""cookie jar 的落盘与权限。

为什么不用浏览器那套：CLI/SDK 的门户会话是「cookie + short-lived accessToken」，
进程退一次就丢光会让每次 `dsh chat` 都重新登录。所以把 jar 存成 LWPCookieJar
（标准库，文本可读、跨平台），文件权限压到 600。

Windows 上 `chmod` 只影响只读位，**不等于 ACL**——这是已知缺口，写进 README，
不在 SDK 里假装做到了（要真 ACL 得上 `icacls`，那是安装器的事）。
"""

from __future__ import annotations

import os
from http.cookiejar import LWPCookieJar
from pathlib import Path

from .errors import DshConfigError

DEFAULT_COOKIE_DIR = Path.home() / ".dsh"


def default_cookie_path() -> Path:
    """`~/.dsh/cookies.txt`（与 CLI 的 `credentials.json` 同目录）。"""
    return DEFAULT_COOKIE_DIR / "cookies.txt"


def ensure_private_dir(path: Path) -> Path:
    """建目录并尽量压到 700；已存在则不动它的权限（不夺用户既有设置）。"""
    created = not path.exists()
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:  # pragma: no cover - 磁盘只读等极端情况
        raise DshConfigError(f"无法创建目录 {path}: {exc}") from exc
    if created and os.name != "nt":
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass
    return path


def load_jar(path: Path | None) -> LWPCookieJar:
    """加载 jar；文件不存在/损坏都给一个空 jar（不因为历史文件坏掉就起不来）。"""
    jar = LWPCookieJar(str(path)) if path is not None else LWPCookieJar()
    if path is None or not path.exists():
        return jar
    try:
        jar.load(ignore_discard=True, ignore_expires=True)
    except (OSError, ValueError):
        return LWPCookieJar(str(path)) if path is not None else LWPCookieJar()
    return jar


def save_jar(jar: LWPCookieJar, path: Path | None) -> None:
    """落盘并压权限。没有路径就只留在内存（测试/一次性场景）。"""
    if path is None:
        return
    ensure_private_dir(path.parent)
    try:
        jar.save(str(path), ignore_discard=True, ignore_expires=True)
    except OSError as exc:
        raise DshConfigError(f"无法写入 cookie 文件 {path}: {exc}") from exc
    if os.name != "nt":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
