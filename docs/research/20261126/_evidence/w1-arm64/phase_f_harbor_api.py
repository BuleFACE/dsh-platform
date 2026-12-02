# -*- coding: utf-8 -*-
"""Phase F — 直接走 registry v2 HTTP API 取本地 Harbor 中已推清单，核实 mediaType 与 config 架构。"""
import json, os
import paramiko

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw.json")
HOST, PORT, USER, PWD = "192.168.66.10", 22, "raticat", "pp521"

COMMANDS = [
    ("F01_get_manifest", "curl -s -u dev:Zsypp521! -H 'Accept: application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.list.v2+json' -D /tmp/gitea_mf.hdr http://192.168.66.10:30002/v2/myapps/gitea/manifests/28.4.0-arm64 -o /tmp/gitea_mf.json; echo rc=$?; echo '== headers =='; cat /tmp/gitea_mf.hdr; echo '== body =='; head -c 1500 /tmp/gitea_mf.json; echo"),
    ("F02_config_arch", "CFG=$(python3 -c 'import json;m=json.load(open(\"/tmp/gitea_mf.json\"));print(m.get(\"config\",{}).get(\"digest\",\"\"))'); echo config=$CFG; curl -s -u dev:Zsypp521! http://192.168.66.10:30002/v2/myapps/gitea/blobs/$CFG -o /tmp/gitea_cfg.json; echo blob_rc=$?; python3 -c 'import json;c=json.load(open(\"/tmp/gitea_cfg.json\"));print(\"architecture=\",c[\"architecture\"],\"os=\",c[\"os\"],\"User=\",repr(c[\"config\"].get(\"User\")),\"Entrypoint=\",c[\"config\"].get(\"Entrypoint\"),\"Env=\",c[\"config\"].get(\"Env\"))'"),
    ("F03_accept_list_check", "curl -s -o /dev/null -w 'list_accept_http=%{http_code}\\n' -u dev:Zsypp521! -H 'Accept: application/vnd.docker.distribution.manifest.list.v2+json' http://192.168.66.10:30002/v2/myapps/gitea/manifests/28.4.0-arm64"),
]


def load_raw():
    if os.path.exists(RAW):
        with open(RAW, "r", encoding="utf-8") as f:
            return json.load(f)
    return []


def main():
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(HOST, port=PORT, username=USER, password=PWD, timeout=15,
                   allow_agent=False, look_for_keys=False)
    records = load_raw()
    for label, cmd in COMMANDS:
        stdin, stdout, stderr = client.exec_command(cmd, timeout=60)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        rc = stdout.channel.recv_exit_status()
        records.append({"phase": "F", "label": label, "command": cmd,
                        "exit_code": rc, "stdout": out, "stderr": err})
        print(f"===== {label} (rc={rc}) =====")
        print(f"$ {cmd}")
        if out:
            print(out, end="")
        if err:
            print("[stderr]", err, end="")
        print()
    client.close()
    with open(RAW, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)
    print("DONE, records:", len(records))


if __name__ == "__main__":
    main()
