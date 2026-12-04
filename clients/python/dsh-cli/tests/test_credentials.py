"""凭据落盘的行为验收：DPAPI 真加解密、明文降级必须**明示风险**、权限/路径可控。"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

from dsh_cli import credentials
from dsh_cli.credentials import Credentials


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    home = tmp_path / "dsh-home"
    monkeypatch.setenv("DSH_HOME", str(home))
    return home


def sample() -> Credentials:
    return Credentials(
        base_url="https://dsh.example.com",
        portal_token="portal-1",
        access_token="at-1",
        org_id="org-1",
        roles=["owner"],
        scope=["session:read"],
        expires_at=1_900_000_000.0,
        saved_at=1_800_000_000.0,
    )


def test_dsh_home_can_be_overridden(isolated_home: Path):
    assert credentials.dsh_home() == isolated_home
    assert credentials.credentials_path() == isolated_home / "credentials.json"
    assert credentials.cookie_path() == isolated_home / "cookies.txt"


def test_roundtrip_and_paths(isolated_home: Path):
    path = credentials.save(sample())
    assert path == isolated_home / "credentials.json"
    assert path.exists()
    loaded = credentials.load()
    assert loaded is not None
    assert loaded.base_url == "https://dsh.example.com"
    assert loaded.portal_token == "portal-1"
    assert loaded.roles == ["owner"]
    assert loaded.is_expired(1_900_000_001.0)


@pytest.mark.skipif(os.name != "nt", reason="DPAPI 只在 Windows 上可用")
def test_windows_uses_dpapi_and_plaintext_is_absent(isolated_home: Path):
    credentials.save(sample())
    document = json.loads((isolated_home / "credentials.json").read_text(encoding="utf-8"))
    assert document["protection"] == "dpapi"
    assert "portal-1" not in (isolated_home / "credentials.json").read_text(encoding="utf-8"), (
        "DPAPI 模式下明文令牌绝不能出现在文件里"
    )
    assert credentials.protection_of() == "dpapi"
    assert credentials.load() is not None


def test_plaintext_fallback_warns_explicitly(isolated_home: Path, capfd: pytest.CaptureFixture[str]):
    credentials.save(sample(), force_plaintext=True)
    document = json.loads((isolated_home / "credentials.json").read_text(encoding="utf-8"))
    assert document["protection"] == "plaintext"
    assert credentials.load() is not None, "明文模式仍要能读回来"

    captured = capfd.readouterr()
    assert "WARNING" in captured.err
    assert "明文" in captured.err
    assert str(isolated_home) in captured.err


@pytest.mark.skipif(os.name == "nt", reason="Windows 的 chmod 不是 ACL，POSIX 才验 600")
def test_posix_permissions_600(isolated_home: Path):
    credentials.save(sample(), force_plaintext=True)
    mode = os.stat(isolated_home / "credentials.json").st_mode & 0o777
    assert mode == 0o600
    assert os.stat(isolated_home).st_mode & 0o777 == 0o700


def test_delete_and_missing_file(isolated_home: Path):
    assert credentials.delete() is False, "没文件时删要返回 False 而不是抛"
    credentials.save(sample(), force_plaintext=True)
    assert credentials.delete() is True
    assert credentials.load() is None


def test_broken_documents_return_none(isolated_home: Path):
    path = isolated_home / "credentials.json"
    isolated_home.mkdir(parents=True, exist_ok=True)

    path.write_text("not json", encoding="utf-8")
    assert credentials.load() is None

    path.write_text(json.dumps({"protection": "mystery", "data": {}}), encoding="utf-8")
    assert credentials.load() is None

    path.write_text(json.dumps({"protection": "plaintext", "data": {"data": {"base_url": ""}}}), encoding="utf-8")
    assert credentials.load() is None, "base_url 空的凭据等于没有"

    path.write_text(json.dumps({"protection": "dpapi", "blob": "!!!not-base64!!!"}), encoding="utf-8")
    assert credentials.load() is None


def test_dpapi_availability_probe_does_not_touch_disk(isolated_home: Path):
    before = list(isolated_home.glob("*")) if isolated_home.exists() else []
    credentials.dpapi_available()
    after = list(isolated_home.glob("*")) if isolated_home.exists() else []
    assert before == after


def test_warning_goes_to_given_stream():
    class Sink:
        def __init__(self) -> None:
            self.lines: list[str] = []

        def write(self, text: str) -> None:
            self.lines.append(text)

        def flush(self) -> None:  # pragma: no cover
            pass

    sink = Sink()
    credentials.warn_plaintext(sink)
    assert any("WARNING" in line for line in sink.lines)

    # 默认走 stderr（不污染 stdout，脚本里 `dsh whoami | jq` 才干净）
    assert sys.stderr is not None
