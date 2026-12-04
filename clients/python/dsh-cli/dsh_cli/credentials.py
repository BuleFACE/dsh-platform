"""CLI 的凭据文件（`~/.dsh/credentials.json`）。

为什么不是"直接把 token 写 json"：`~/.dsh` 是**用户目录**，同机其他用户不该读得到。
两条路，按平台自动选：

1. **Windows：DPAPI**（`CryptProtectData`，按当前用户加密）。`ctypes` 直调，不引依赖；
   加密后的 blob 只能被同一个 Windows 账户解开，拷到别的机器就是废数据。
2. **其它平台 / DPAPI 不可用：明文 + 明示风险**。文件权限压 600，并在 `save()` 时
   打印一行告警；**不假装做了保护**。

文件形状（两种模式同构，方便人工排查）：

```json
{"version": 1, "protection": "dpapi",     "blob": "<base64>"}
{"version": 1, "protection": "plaintext", "data": { ... }}
```
"""

from __future__ import annotations

import base64
import json
import os
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

CREDENTIALS_VERSION = 1


def dsh_home() -> Path:
    """`DSH_HOME` 可覆盖（测试与多环境切换用），默认 `~/.dsh`。"""
    override = os.environ.get("DSH_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".dsh"


def credentials_path() -> Path:
    return dsh_home() / "credentials.json"


def cookie_path() -> Path:
    return dsh_home() / "cookies.txt"


@dataclass
class Credentials:
    """登录态：谁、在哪个组织、什么时候过期。令牌本身也存（CLI 每次起进程要用）。"""

    base_url: str
    portal_token: str | None = None
    access_token: str | None = None
    org_id: str | None = None
    roles: list[str] = field(default_factory=list)
    scope: list[str] = field(default_factory=list)
    expires_at: float | None = None
    saved_at: float | None = None

    def is_expired(self, now: float) -> bool:
        return self.expires_at is not None and now >= self.expires_at


# ───────────────────────── DPAPI（Windows） ─────────────────────────

_DESCRIPTION = "dsh-cli credentials"


class _DataBlob:
    """`DATA_BLOB` 的 ctypes 镜像（放函数里构造，非 Windows 上不会碰 ctypes.wintypes）。"""


def _dpapi_crypt(data: bytes, *, protect: bool) -> bytes | None:
    """调 DPAPI；任何不可用（非 Windows、API 失败）都返回 `None`，由调用方降级。"""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes
    except ImportError:  # pragma: no cover - Windows 一定有
        return None

    class DataBlob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    def to_blob(payload: bytes) -> tuple[DataBlob, Any]:
        buffer = ctypes.create_string_buffer(payload, len(payload))
        blob = DataBlob(len(payload), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))
        return blob, buffer

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p

    source, source_buffer = to_blob(data)
    entropy, entropy_buffer = to_blob(_DESCRIPTION.encode("utf-8"))
    out = DataBlob()
    flags = 0x1  # CRYPTPROTECT_UI_FORBIDDEN：不弹窗（CLI 场景必须）
    if protect:
        ok = crypt32.CryptProtectData(
            ctypes.byref(source), _DESCRIPTION, ctypes.byref(entropy), None, None, flags, ctypes.byref(out)
        )
    else:
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(source), None, ctypes.byref(entropy), None, None, flags, ctypes.byref(out)
        )
    del source_buffer, entropy_buffer
    if not ok:
        return None
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(out.pbData, ctypes.c_void_p))


def dpapi_available() -> bool:
    """不落盘地探一次：能把 1 字节加密回来就算可用。"""
    encrypted = _dpapi_crypt(b"probe", protect=True)
    return encrypted is not None and _dpapi_crypt(encrypted, protect=False) == b"probe"


# ───────────────────────── 读写 ─────────────────────────


def _ensure_home() -> Path:
    home = dsh_home()
    created = not home.exists()
    home.mkdir(parents=True, exist_ok=True)
    if created and os.name != "nt":
        try:
            os.chmod(home, 0o700)
        except OSError:
            pass
    return home


def _write_private(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")
    if os.name != "nt":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def warn_plaintext(stream: Any = None) -> None:
    """明文落盘时的**明示风险**（一次一行，不刷屏、不弹窗）。"""
    out = stream if stream is not None else sys.stderr
    print(
        "WARNING: 凭据以明文保存在 "
        f"{credentials_path()}（本平台无可用 DPAPI）。任何能读该文件的进程/用户都能拿到令牌；"
        "请确认该目录只属于你，或改用环境变量注入门户令牌。",
        file=out,
    )


def save(credentials: Credentials, *, force_plaintext: bool = False) -> Path:
    """写凭据；能 DPAPI 就 DPAPI，否则明文 + 告警。返回文件路径。"""
    _ensure_home()
    payload: dict[str, Any] = {
        "version": CREDENTIALS_VERSION,
        "savedAt": credentials.saved_at,
        "data": asdict(credentials),
    }
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    path = credentials_path()

    if not force_plaintext:
        encrypted = _dpapi_crypt(raw, protect=True)
        if encrypted is not None:
            document = {
                "version": CREDENTIALS_VERSION,
                "protection": "dpapi",
                "blob": base64.b64encode(encrypted).decode("ascii"),
            }
            _write_private(path, json.dumps(document, ensure_ascii=False, indent=2) + "\n")
            return path

    warn_plaintext()
    document = {"version": CREDENTIALS_VERSION, "protection": "plaintext", "data": payload}
    _write_private(path, json.dumps(document, ensure_ascii=False, indent=2) + "\n")
    return path


def load() -> Credentials | None:
    """读凭据；文件不存在/形状不认识/解不开都返回 `None`（CLI 提示重新 login，不炸栈）。"""
    path = credentials_path()
    if not path.exists():
        return None
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(document, dict):
        return None

    if document.get("protection") == "dpapi":
        blob = document.get("blob")
        if not isinstance(blob, str):
            return None
        try:
            raw = base64.b64decode(blob)
        except (ValueError, base64.binascii.Error):  # 文件被手改坏：按"没有凭据"处理
            return None
        decrypted = _dpapi_crypt(raw, protect=False)
        if decrypted is None:
            return None
        try:
            payload = json.loads(decrypted.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
    elif document.get("protection") == "plaintext":
        payload = document.get("data")
    else:
        return None

    if not isinstance(payload, dict) or not isinstance(payload.get("data"), dict):
        return None
    data = payload["data"]
    if not isinstance(data.get("base_url"), str) or data["base_url"] == "":
        return None
    return Credentials(
        base_url=data["base_url"],
        portal_token=data.get("portal_token"),
        access_token=data.get("access_token"),
        org_id=data.get("org_id"),
        roles=[str(r) for r in (data.get("roles") or [])],
        scope=[str(s) for s in (data.get("scope") or [])],
        expires_at=data.get("expires_at"),
        saved_at=payload.get("savedAt"),
    )


def delete() -> bool:
    """删凭据文件（logout）。返回是否真的删了东西。"""
    path = credentials_path()
    try:
        path.unlink()
        return True
    except FileNotFoundError:
        return False


def protection_of(path: Path | None = None) -> str | None:
    """看文件里记的是哪种保护（`dpapi` / `plaintext`）；读不到返回 `None`。"""
    target = path or credentials_path()
    try:
        document = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(document, dict):
        return None
    mode = document.get("protection")
    return mode if isinstance(mode, str) else None
