# -*- coding: utf-8 -*-
"""
DSH Agent 开放接口 v1.3 人日估时脚本
------------------------------------
解析五份设计文档中固定格式的估时行：
    | 编号 | 工作项 | 侧 | 下限 | 上限 | 依据 |
编号前缀：WD-nn（总体设计 v1.1，接入层增量）/ WA-nn（组织架构与角色权限）/ WB-nn（集成管理）/ WC-nn（工作台全链路，v1.2）/ WO-nn（管理平台对象关系与运营权，v1.3）
侧 ∈ {后端, 前端, 联调}

用法（在项目目录根执行）：
    python "开放接口v1.3-人日估时脚本.py"            # 打印汇总
    python "开放接口v1.3-人日估时脚本.py" --md       # 同时输出可直接粘贴的 Markdown 表

口径：人日＝单人全职工作日，含开发、自测、联调；最小粒度 1；区间不作为对外承诺。
"""
import re
import sys
import io
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DOCS = {
    "WD": ("总体设计 v1.1（接入层增量）", ROOT / "DSH Agent开放接口-总体设计-v1.1.md"),
    "WA": ("管理侧组织架构与角色权限", ROOT / "DSH Agent-管理侧组织架构与角色权限-设计-v1.md"),
    "WB": ("管理侧集成管理", ROOT / "DSH Agent-管理侧集成管理-设计-v1.md"),
    "WC": ("工作台全链路（v1.2 新增）", ROOT / "DSH Agent-工作台-产品设计-v1.md"),
    "WO": ("管理平台对象关系与运营权（v1.3 新增）", ROOT / "DSH Agent-管理平台-对象关系与运营权-设计-v1.md"),
}
# v1 已拍板的基线区间（来自总体设计 v1 §9.2，不在本脚本重算范围内，仅并列展示）
V1_BASELINE = {"一期 REST（v1 基线）": (18, 26), "二期 MCP（v1 基线）": (8, 12), "三期 A2A 版图（v1 基线）": (2, 4)}

ROW = re.compile(r"^\|\s*(W[A-Z]-\d+)\s*\|\s*([^|]+?)\s*\|\s*(后端|前端|联调)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*([^|]*?)\s*\|\s*$")


def load(prefix, path):
    rows = []
    if not path.exists():
        return rows, f"缺文件: {path.name}"
    with io.open(path, "r", encoding="utf-8-sig") as f:
        for ln, line in enumerate(f, 1):
            m = ROW.match(line.rstrip("\r\n"))
            if m and m.group(1).startswith(prefix + "-"):
                lo, hi = int(m.group(4)), int(m.group(5))
                rows.append((m.group(1), m.group(2), m.group(3), lo, hi, ln))
                if hi < lo:
                    print(f"  !! 警告 {m.group(1)} 上限小于下限（第 {ln} 行）", file=sys.stderr)
    return rows, None


# 前端二开任务清单 v2 同步表（改动建议清单 v1.3 内的 FE 行）：| FE-nn | 任务 | 模块x | 下限 | 上限 | 来源 |
FE_DOC = ROOT / "DSH Agent-说明书增量改动建议清单-v1.3.md"
FE_ROW = re.compile(r"^\|\s*(FE-\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?模块[^|]*?)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*([^|]*?)\s*\|\s*$")
# 前端二开任务清单 v2 既有主线口径（增量前）为 83–124 / 87–130 人日，差额来源在改动建议清单 v1.2/v1.3「前端二开任务清单 v2 同步」节文字说明；本脚本只重算 FE 行合计与模块小计


def load_fe():
    rows = []
    if not FE_DOC.exists():
        return rows, f"缺文件: {FE_DOC.name}"
    with io.open(FE_DOC, "r", encoding="utf-8-sig") as f:
        for line in f:
            m = FE_ROW.match(line.rstrip("\r\n"))
            if m:
                rows.append((m.group(1), m.group(2), m.group(3).strip(), int(m.group(4)), int(m.group(5)), m.group(6).strip()))
    return rows, None


def print_fe():
    print("\n== 前端二开任务清单 v2 同步表（FE 行，v1.3 改动建议清单（含 v1.2 的 FE-17～32））==")
    rows, err = load_fe()
    if err:
        print(f"   {err}"); return None
    if not rows:
        print("   未解析到 FE 行"); return None
    by = {}
    for r in rows:
        k = re.sub(r"\s+", "", r[2])
        b = by.setdefault(k, [0, 0, 0]); b[0] += r[3]; b[1] += r[4]; b[2] += 1
    for k in sorted(by):
        v = by[k]
        print(f"   {k}：{v[2]} 项，{v[0]}–{v[1]} 人日")
    lo = sum(r[3] for r in rows); hi = sum(r[4] for r in rows)
    print(f"   FE 行合计：{len(rows)} 项，{lo}–{hi} 人日")
    return lo, hi


def main():
    md = "--md" in sys.argv
    fe = "--fe" in sys.argv
    all_rows = {}
    print("== v1.3 人日估时重算（脚本生成）==")
    for prefix, (title, path) in DOCS.items():
        rows, err = load(prefix, path)
        if err:
            print(f"[{prefix}] {title}: {err}")
            continue
        lo = sum(r[3] for r in rows); hi = sum(r[4] for r in rows)
        all_rows[prefix] = rows
        print(f"\n[{prefix}] {title}: {len(rows)} 项，合计 {lo}–{hi} 人日")
        by = {}
        for r in rows:
            b = by.setdefault(r[2], [0, 0]); b[0] += r[3]; b[1] += r[4]
        print("   按侧：" + "；".join(f"{k} {v[0]}–{v[1]}" for k, v in by.items()))
        if md:
            print("\n   | 编号 | 工作项 | 侧 | 下限 | 上限 |")
            print("   |---|---|---|---|---|")
            for r in rows:
                print(f"   | {r[0]} | {r[1]} | {r[2]} | {r[3]} | {r[4]} |")

    if all_rows:
        tot_lo = sum(r[3] for rows in all_rows.values() for r in rows)
        tot_hi = sum(r[4] for rows in all_rows.values() for r in rows)
        n = sum(len(v) for v in all_rows.values())
        print(f"\n== v1.1+v1.2+v1.3 新增/增量合计：{n} 项，{tot_lo}–{tot_hi} 人日 ==")
        # 与 v1 基线并列（v1 基线不重算）
        v1_lo = sum(v[0] for v in V1_BASELINE.values()); v1_hi = sum(v[1] for v in V1_BASELINE.values())
        print(f"   v1 基线（三期合计，含 A2A 版图 2–4）：{v1_lo}–{v1_hi} 人日")
        wc = all_rows.get("WC", [])
        wc_lo = sum(r[3] for r in wc); wc_hi = sum(r[4] for r in wc)
        print(f"   v1 + v1.1 + v1.2 + v1.3 并列总计：{v1_lo + tot_lo}–{v1_hi + tot_hi} 人日（其中 A2A 版图 2–4 仅为设计工时）")
        wo = all_rows.get("WO", [])
        wo_lo = sum(r[3] for r in wo); wo_hi = sum(r[4] for r in wo)
        print(f"   v1.2 工作台全链路（WC）：{wc_lo}–{wc_hi} 人日；v1.1 增量（WD+WA+WB）：{tot_lo - wc_lo - wo_lo}–{tot_hi - wc_hi - wo_hi} 人日；v1.3 对象关系与运营权（WO）：{wo_lo}–{wo_hi} 人日")
        wd = all_rows.get("WD", [])
        if wd:
            wlo = sum(r[3] for r in wd); whi = sum(r[4] for r in wd)
            print(f"   其中接入层增量（WD）：{wlo}–{whi} 人日，叠加到 REST/MCP 两期；管理侧新增（WA+WB）："
                  f"{tot_lo - wlo - wc_lo - wo_lo}–{tot_hi - whi - wc_hi - wo_hi} 人日，独立于三期之外、随管理平台上线（WC 工作台、WO 对象关系另计）")
    if fe:
        print_fe()


if __name__ == "__main__":
    main()
