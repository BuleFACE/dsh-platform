"""`dsh plugin ls / get / set`（B30-I11）。

三命令都走**平台 API**，不直接改引擎本地文件（`cordis.patch.yml` 的落盘归 I10）：

- `ls <预设>`  → `GET /v1/presets/:presetId`，回显 `manifest.plugins[]`；
- `get <预设> <插件>` → 同上，按 `name` 取单个插件条目；
- `set <预设> <插件> <json 或 key=value…>` → 先 GET 读回 manifest，本地 upsert 该插件
  条目（config 浅合并，未给的键保留），再 `PUT /v1/presets/:presetId` 全量回写 manifest。

密钥口径（契约 §3.2，与 platform-core `preset-composer` 同一套正则）：敏感键的值只允许
`${VAR}` / `${credential:REF}` 变量引用；明文密钥在**本地直接拒**，不发任何请求。

> 注：platform-core 控制器目前只暴露 GET / POST / publish；manifest 回写路由（仓储已有
  `updateManifest`）是后续平台侧 issue 的落点。本模块按 `PUT /v1/presets/:id {manifest}`
  约定调用，fake 平台测试覆盖 CLI 自身契约。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Any, Mapping

from dsh_sdk import DshClient, DshConfigError, DshHttpError, DshNetworkError

from . import credentials

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_AUTH = 4
EXIT_REMOTE_MISSING = 6
EXIT_CONFLICT = 7

COMMANDS = {"plugin": ("run_plugin", "plugin：ls / get / set 预设插件")}

PRESETS_PATH = "/v1/presets"

# 与 platform-core `preset-composer.ts` 逐字对齐的校验正则（契约 §2.1 / §3.2）。
PLUGIN_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
SECRET_CONFIG_KEY_RE = re.compile(r"api[-_]?key|secret|token|password|passwd|credential", re.IGNORECASE)
SECRET_PLACEHOLDER_RE = re.compile(r"^\$\{[^{}]+\}$")


# ───────────────────────── 小件 ─────────────────────────


def _fail(message: str, code: int) -> int:
    print(message, file=sys.stderr)
    return code


def _base_url(args: argparse.Namespace) -> str:
    saved = credentials.load()
    return (args.base_url or (saved.base_url if saved else "") or "").strip()


def _client(args: argparse.Namespace, base_url: str) -> DshClient:
    saved = credentials.load()
    return DshClient(
        base_url,
        portal_token=saved.portal_token if saved else None,
        access_token=saved.access_token if saved else None,
        access_token_expires_at=saved.expires_at if saved else None,
        access_token_org_id=saved.org_id if saved else None,
        cookie_jar_path=credentials.cookie_path(),
        ca_bundle=args.ca_bundle,
        verify_tls=not getattr(args, "insecure", False),
        timeout=float(getattr(args, "timeout", 30.0)),
    )


def _session(args: argparse.Namespace) -> tuple[str, credentials.Credentials] | int:
    """返回 (base_url, 凭据) 或退出码——本模块所有命令都要平台令牌。"""
    base_url = _base_url(args)
    if base_url == "":
        return _fail("缺少平台地址：先 `dsh login`，或给 --base-url / $DSH_BASE_URL。", EXIT_USAGE)
    saved = credentials.load()
    if saved is None:
        return _fail(f"未登录（{credentials.credentials_path()}）：这些命令要平台令牌。", EXIT_AUTH)
    return base_url, saved


def _explain(exc: DshHttpError) -> str:
    if exc.status == 404:
        return f"远端没有这个对象（{exc.code}）：检查预设 ID，或插件名是否存在。"
    if exc.status in (401, 403):
        return f"鉴权没通过（{exc.code}）：{exc.message}"
    if exc.status in (409, 428):
        return f"状态冲突（{exc.code}）：{exc.message}——先重读预设再回写。"
    return f"远端拒绝（{exc.status} {exc.code}）：{exc.message}"


def _code_for(exc: DshHttpError) -> int:
    if exc.status in (409, 428):
        return EXIT_CONFLICT
    if exc.status == 404:
        return EXIT_REMOTE_MISSING
    if exc.status in (401, 403):
        return EXIT_AUTH
    return EXIT_USAGE


def _call(
    args: argparse.Namespace,
    method: str,
    path: str,
    *,
    json_body: Any = None,
) -> tuple[Any, int]:
    """一次平台令牌请求。返回 (payload, exit_code)，exit_code=0 表示成功。"""
    resolved = _session(args)
    if isinstance(resolved, int):
        return None, resolved
    base_url, _saved = resolved
    client = _client(args, base_url)
    try:
        response = client.request(method, path, json_body=json_body)
        return response.json(), EXIT_OK
    except DshHttpError as exc:
        print(_explain(exc), file=sys.stderr)
        return None, _code_for(exc)
    except (DshNetworkError, DshConfigError) as exc:
        print(f"连不上平台（{base_url}）：{exc}", file=sys.stderr)
        return None, EXIT_AUTH
    finally:
        client.close()


def _plugins_of(manifest: Mapping[str, Any]) -> list[dict[str, Any]]:
    """取 manifest.plugins[]；缺省为 []。非对象条目跳过（服务端已做形状校验）。"""
    raw = manifest.get("plugins")
    if raw is None:
        return []
    if not isinstance(raw, list):
        return []
    return [item for item in raw if isinstance(item, dict)]


def _fmt_value(value: Any) -> str:
    """标量原样打印（与 `agent show` 的配置口径一致）；对象/数组走 JSON。"""
    if isinstance(value, (str, int, float, bool)) or value is None:
        return str(value)
    return json.dumps(value, ensure_ascii=False)


def _find_plugin(plugins: list[dict[str, Any]], name: str) -> dict[str, Any] | None:
    for entry in plugins:
        if str(entry.get("name") or "") == name:
            return entry
    return None


def _load_preset(args: argparse.Namespace) -> tuple[dict[str, Any], dict[str, Any]] | int:
    """GET 预设并取出 manifest 对象。返回 (manifest, 原始响应) 或退出码。"""
    preset_id = (getattr(args, "preset", None) or "").strip()
    if preset_id == "":
        return _fail("缺少预设 ID：`dsh plugin ls <预设>`。", EXIT_USAGE)
    payload, code = _call(args, "GET", f"{PRESETS_PATH}/{preset_id}")
    if code != EXIT_OK:
        return code
    if not isinstance(payload, Mapping):
        return _fail("预设响应不是对象（契约 §3.2-B2）。", EXIT_USAGE)
    manifest = payload.get("manifest")
    if not isinstance(manifest, Mapping):
        return _fail("预设响应里没有 manifest 对象。", EXIT_USAGE)
    return dict(manifest), dict(payload)


# ───────────────────────── 密钥校验（本地，先于任何写请求） ─────────────────────────


def _find_plaintext_secrets(config: Mapping[str, Any], location: str = "config") -> list[str]:
    """递归扫描：敏感键的值必须是占位符；返回命中明文密钥的位置清单（空=通过）。"""
    problems: list[str] = []
    for key, value in config.items():
        child = f"{location}.{key}"
        if SECRET_CONFIG_KEY_RE.search(str(key)):
            if not (isinstance(value, str) and SECRET_PLACEHOLDER_RE.match(value)):
                problems.append(child)
        if isinstance(value, dict):
            problems.extend(_find_plaintext_secrets(value, child))
        elif isinstance(value, list):
            for index, item in enumerate(value):
                if isinstance(item, dict):
                    problems.extend(_find_plaintext_secrets(item, f"{child}[{index}]"))
    return problems


# ───────────────────────── set 参数解析 ─────────────────────────


def _coerce_value(text: str) -> Any:
    """key=value 的值：能解成 JSON 字面量（数字/布尔/null/数组/对象）就解，否则按字符串。"""
    try:
        return json.loads(text)
    except ValueError:
        return text


def _parse_set_config(tokens: list[str]) -> tuple[dict[str, Any], int]:
    """解析 set 的配置入参：一段 JSON 对象，或多个 `key=value`；无参为空配置。"""
    if not tokens:
        return {}, EXIT_OK
    joined = " ".join(tokens).strip()
    if joined.startswith("{"):
        try:
            parsed = json.loads(joined)
        except ValueError as exc:
            return {}, _fail(f"配置不是合法 JSON 对象（{exc}）。", EXIT_USAGE)
        if not isinstance(parsed, dict):
            return {}, _fail("JSON 配置必须是对象（如 {\"window\": 20}）。", EXIT_USAGE)
        return parsed, EXIT_OK

    config: dict[str, Any] = {}
    for token in tokens:
        key, sep, raw_value = token.partition("=")
        if sep == "" or key.strip() == "":
            return {}, _fail(
                f"配置项要写成 key=value，或给一段 JSON 对象；收到 `{token}`。", EXIT_USAGE
            )
        config[key.strip()] = _coerce_value(raw_value)
    return config, EXIT_OK


# ───────────────────────── ls ─────────────────────────


def _ls(args: argparse.Namespace) -> int:
    resolved = _load_preset(args)
    if isinstance(resolved, int):
        return resolved
    manifest, payload = resolved
    plugins = _plugins_of(manifest)

    if getattr(args, "json", False):
        print(json.dumps({"presetId": payload.get("presetId"), "plugins": plugins}, ensure_ascii=False, indent=2))
        return EXIT_OK

    if not plugins:
        print("预设还没有插件。")
        return EXIT_OK

    print(f"{'插件名':20}{'包名':34}{'配置项'}")
    for entry in plugins:
        name = str(entry.get("name") or "?")
        package = str(entry.get("package") or "-")
        config = entry.get("config")
        keys = ", ".join(str(k) for k in config) if isinstance(config, Mapping) and config else "-"
        if len(package) > 32:
            package = package[:31] + "…"
        print(f"{name:20}{package:34}{keys}")
    print(f"\n共 {len(plugins)} 个插件。")
    return EXIT_OK


# ───────────────────────── get ─────────────────────────


def _get(args: argparse.Namespace) -> int:
    name = (getattr(args, "name", None) or "").strip()
    if name == "":
        return _fail("缺少插件名：`dsh plugin get <预设> <插件>`。", EXIT_USAGE)
    resolved = _load_preset(args)
    if isinstance(resolved, int):
        return resolved
    manifest, _payload = resolved
    entry = _find_plugin(_plugins_of(manifest), name)
    if entry is None:
        return _fail(f"预设里没有插件 `{name}`（先 `dsh plugin ls <预设>` 看清单）。", EXIT_REMOTE_MISSING)

    if getattr(args, "json", False):
        print(json.dumps(entry, ensure_ascii=False, indent=2))
        return EXIT_OK

    print(f"插件：{entry.get('name')}")
    print(f"包名：{entry.get('package') or '-'}")
    config = entry.get("config")
    if isinstance(config, Mapping) and config:
        print("配置：")
        for key, value in config.items():
            print(f"  {key}={_fmt_value(value)}")
    else:
        print("配置：-")
    return EXIT_OK


# ───────────────────────── set ─────────────────────────


def _set(args: argparse.Namespace) -> int:
    name = (getattr(args, "name", None) or "").strip()
    if name == "":
        return _fail("缺少插件名：`dsh plugin set <预设> <插件> …`。", EXIT_USAGE)
    if not PLUGIN_NAME_RE.match(name):
        return _fail(
            f"插件名 `{name}` 非法：字母/数字开头，可含 `-` `_`（契约 §2.1）。", EXIT_USAGE
        )

    config, code = _parse_set_config(list(getattr(args, "config", None) or []))
    if code != EXIT_OK:
        return code

    problems = _find_plaintext_secrets(config)
    if problems:
        return _fail(
            "敏感字段只允许 ${VAR} 变量引用，明文密钥拒绝回写：" + "、".join(problems),
            EXIT_USAGE,
        )

    resolved = _load_preset(args)
    if isinstance(resolved, int):
        return resolved
    manifest, payload = resolved
    plugins = _plugins_of(manifest)
    existing = _find_plugin(plugins, name)

    package = (getattr(args, "package", None) or "").strip()
    if existing is None:
        if package == "":
            return _fail(f"新增插件 `{name}` 必须给 --package <包名>。", EXIT_USAGE)
        entry: dict[str, Any] = {"name": name, "package": package, "config": dict(config)}
        plugins.append(entry)
    else:
        merged_config = dict(existing.get("config") or {})
        merged_config.update(config)
        merged_package = package or str(existing.get("package") or "")
        if merged_package == "":
            return _fail("原条目缺少 package，必须用 --package 补上。", EXIT_USAGE)
        entry = {"name": name, "package": merged_package, "config": merged_config}
        plugins[plugins.index(existing)] = entry

    manifest["plugins"] = plugins

    if getattr(args, "dry_run", False):
        print(json.dumps({"manifest": manifest}, ensure_ascii=False, indent=2))
        print("\n（--dry-run：未发 PUT）", file=sys.stderr)
        return EXIT_OK

    body = {"manifest": manifest}
    preset_id = str(payload.get("presetId") or getattr(args, "preset", "")).strip()
    response, code = _call(args, "PUT", f"{PRESETS_PATH}/{preset_id}", json_body=body)
    if code != EXIT_OK:
        return code

    if getattr(args, "json", False):
        print(json.dumps(response if isinstance(response, Mapping) else body, ensure_ascii=False, indent=2))
        return EXIT_OK

    print(f"已回写插件：{entry['name']}（{entry['package']}）")
    for key, value in entry["config"].items():
        print(f"  {key}={_fmt_value(value)}")
    return EXIT_OK


# ───────────────────────── 入口 ─────────────────────────


def add_arguments(parser: argparse.ArgumentParser, command: str) -> None:
    if command != "plugin":
        return
    parser.add_argument(
        "action",
        choices=("ls", "get", "set"),
        help="ls=列插件；get=看单个插件；set=回写插件配置（走平台 API）",
    )
    parser.add_argument("preset", nargs="?", help="预设 ID")
    parser.add_argument("name", nargs="?", help="get / set：插件名")
    parser.add_argument(
        "config",
        nargs="*",
        help="set：一段 JSON 对象，或多个 key=value（敏感值只接受 ${VAR} 引用）",
    )
    parser.add_argument("--package", help="set：插件包名（新增插件时必填；改既有条目可省略）")
    parser.add_argument("--dry-run", action="store_true", help="set：只打印将要回写的 manifest，不发 PUT")
    parser.add_argument("--json", action="store_true", help="打印原始响应 / 条目")


def run_plugin(args: argparse.Namespace) -> int:
    action = getattr(args, "action", None)
    if action == "ls":
        return _ls(args)
    if action == "get":
        return _get(args)
    if action == "set":
        return _set(args)
    print(
        "用法：dsh plugin ls <预设>\n"
        "      dsh plugin get <预设> <插件>\n"
        "      dsh plugin set <预设> <插件> <json 或 key=value…> [--package <包名>]",
        file=sys.stderr,
    )
    return EXIT_USAGE
