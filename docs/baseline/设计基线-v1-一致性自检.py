# -*- coding: utf-8 -*-
"""
《设计基线 v1》分册一致性自检脚本（无第三方依赖，可复跑）。

用法：
    python baseline_check.py
产物：同目录 baseline_check_report.txt（UTF-8 无 BOM）。

检查项：
    C1 交叉引用有效性（§x / §x.y / §x.y.z；跨章引用不算失败）
    C2 编号重复 / 撞号（EC/ED/FE/FE-M/P1/P1-M/BL/ME/MM/R/X/T/C-0x/V）
    C3 禁用词（管理页 / 云主机 / 预设 / 三种模式 / 五类对象 / 离线可用 / 离线模式 / 已验证 / 已实测）
    C4 来源标注（每个 ### x.y 节末尾 5 行内有 （来源： 或 本节来源）
    C5 格式（表格竖线转义、HTML 实标签、UTF-8 无 BOM）
    C6 行数预算（对照《基线合并写作规范》§四，只报不判失败）
    C7 术语表外旧称（管理面 / 管理员 / 普通用户权限 / 部门）

纪律：只读分册，不改任何文件。白名单集中在 WHITELISTS 段，逐条注释理由。
"""

import io
import os
import re
import sys

# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
WORKSPACE = os.path.dirname(SCRIPT_DIR)
PARTS_DIR = os.path.join(WORKSPACE, "基线分册")
SPEC_PATH = os.path.join(WORKSPACE, "基线合并写作规范.md")
REPORT_PATH = os.path.join(SCRIPT_DIR, "baseline_check_report.txt")

# 预期分册清单（part-12 可能稍后落盘；缺文件只提示，不报错）
EXPECTED_PARTS = [
    "part-00-01.md",
    "part-02-03-05.md",
    "part-04-08.md",
    "part-06-10.md",
    "part-07.md",
    "part-09-11.md",
    "part-12.md",
]

# 规范 §四 行数预算（章 -> 预算行数）
BUDGET = {
    "0": 60, "1": 180, "2": 350, "3": 220, "4": 180, "5": 200,
    "6": 300, "7": 450, "8": 250, "9": 250, "10": 250, "11": 220,
    "12": 250, "13": 120,
}
# 分册 -> 所含章（与规范 §四 输出文件表一致）
PART_CHAPTERS = {
    "part-00-01.md": ["0", "1"],
    "part-02-03-05.md": ["2", "3", "5"],
    "part-04-08.md": ["4", "8"],
    "part-06-10.md": ["6", "10"],
    "part-07.md": ["7"],
    "part-09-11.md": ["9", "11"],
    "part-12.md": ["12"],
}

# ---------------------------------------------------------------------------
# 白名单（逐条注释理由，避免把合格表述误判为失败）
# ---------------------------------------------------------------------------

# 源文档简称：出现在 § 引用之前时，该 § 指向外部源文档，不参与本分册标题命中校验
# （理由：基线是合并产物，正文大量回引 SPEC19 / ORG / MEM 等源文档章节，属正常引用）
SOURCE_ABBR = [
    "SPEC19", "ORG", "INT", "MPLAT", "WDOC", "FEPM", "MEM", "AGUI",
    "OAPI", "AGPROJ", "EC13", "SELF", "LED160", "C19", "AGPROJ",
]

# 登记 / 引用块标题：块内为冲突两方原话、未验证登记或自检记录，按规范允许保留源文档旧称与拍板原文
# （理由：规范 §一「基线正文两方原话并列表述，不选边」；§五 登记格式原样保留甲方 / 乙方引文）
REGISTRY_HEADINGS = ("【冲突登记】", "【未验证登记】", "【自检记录】")

# 禁用词豁免：标题命中这些关键词的小节，本身就是「禁用旧叫法替换表 / 拍板原文」段落
# （理由：part-00-01 §1.1.6 替换表必须列出旧称原文；§0.7 拍板 8 条规范要求原样落文、不得改写）
WHITELIST_HEADING_KEYWORDS = ("禁用", "替换表", "不得写成", "拍板 8", "拍板八", "本文拍板")

# 「预设」豁免语境：这些是 preset 原生概念 / 开放接口术语，不是 UI 名「工作台」的旧称
# （理由：规范 §2.3 只禁「预设」作 UI 名；原生 id、preset 注册表、预设解析链、预设清单等保留）
PRESET_ALLOW_SUBSTR = [
    "预设解析", "preset", "agentPreset", "preset_registry", "integration_preset",
    "预设清单", "预设注册表", "默认预设", "平台级预设", "自定义预设", "预设标识",
    "预设分组", "预设列表", "预设代理", "预设回填", "Agent 预设", "预设 / skill",
    "预设/skill", "开放预设", "原生 preset", "预设插件", "不预设", "预设已",
    "assistant", "原生 id",
]
# 「预设」在顿号 / 斜杠枚举中作配置分类名词（如 认证／配置／预设／会话索引）时豁免
PRESET_ENUM_RE = re.compile(r"[／、/]预设[／、/]")

# 「管理员」豁免语境：Windows 系统管理员（UAC / 服务安装语境）与平台角色无关
ADMIN_ALLOW_SUBSTR = ["管理员要求", "管理员权限", "Windows 管理员", "提 UAC", "UAC"]

# 「已验证 / 已实测」豁免：同句含否定 / 禁止词时，属纪律声明而非升格结论
# （理由：规范 §六.7 要求「不写已验证 / 已实测」；句中「不得 / 不写 / 未」修饰该词时是反向声明）
NEGATION_WORDS = ["不写", "不得", "不把", "不当作", "不能", "不可", "未", "禁", "别"]

# HTML 实标签黑名单标签名（`<div>` `<span>` 等；md 不写 HTML）
HTML_TAG_RE = re.compile(
    r"<(div|span|table|tr|td|th|thead|tbody|p|br|ul|ol|li|img|a|button|"
    r"section|article|header|footer|h[1-6]|code|pre|blockquote)\b",
    re.I,
)
# 占位 / 块名白名单：`<experience_context>` 注入块、`<uid>` 占位符等不是 HTML 标签
HTML_WHITELIST_NAMES = {"experience_context", "/experience_context", "uid", "/uid"}

# 编号正则（C2）；T-xx / V-xx 为本分册登记号，其余为既有台账 / 清单引用号
ID_PATTERNS = {
    "EC": r"EC-\d+", "ED": r"ED-\d+", "FE-M": r"FE-M\d+", "FE": r"FE-\d+",
    "P1-M": r"P1-M\d+", "P1": r"P1-\d+", "BL": r"BL-[A-Z]+\d+",
    "ME": r"ME-\d+", "MM": r"MM-\d+", "R": r"R-\d+", "X": r"X-\d+",
    "T": r"T-\d+", "C-0x": r"C-0\d", "V": r"V-\d+",
}

# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------

class Finding:
    def __init__(self, check, severity, file, line, code, detail):
        self.check = check
        self.severity = severity  # FAIL / WARN / NOTICE / INFO
        self.file = file
        self.line = line
        self.code = code
        self.detail = detail

    def row(self):
        return f"[{self.severity}] {self.file}:{self.line} {self.code} — {self.detail}"


def load_part(path):
    """返回 (bytes, lines, text)；BOM 单独判定。"""
    raw = open(path, "rb").read()
    has_bom = raw[:3] == b"\xef\xbb\xbf"
    text = raw.decode("utf-8")
    return raw, text.splitlines(), text, has_bom


def headings(lines):
    """收集本分册标题编号 -> 行号。返回 {编号: 行号}，编号形如 2 / 2.1 / 2.1.1。"""
    hs = {}
    for i, l in enumerate(lines, 1):
        m = re.match(r"^#{1,4}\s+(?:§)?(\d+(?:\.\d+){0,2})\b", l)
        if m:
            hs.setdefault(m.group(1), i)
    return hs


def chapters_present(headings_map):
    """本分册出现过的顶层章号集合。"""
    return {k.split(".")[0] for k in headings_map}


def in_registry_block(lines, line_idx):
    """向上回溯是否处于【冲突登记】/【未验证登记】/【自检记录】块内。"""
    for j in range(line_idx, -1, -1):
        l = lines[j]
        if re.match(r"^#{1,4}\s+", l):
            return any(h in l for h in REGISTRY_HEADINGS)
    return False


def section_whitelisted(lines, line_idx):
    """向上回溯标题是否命中豁免关键词（替换表 / 拍板原文段）。"""
    for j in range(line_idx, -1, -1):
        l = lines[j]
        if re.match(r"^#{1,4}\s+", l):
            return any(k in l for k in WHITELIST_HEADING_KEYWORDS)
    return False


def table_whitelisted(lines, line_idx):
    """回溯当前表格块的表头行；表头含「禁用 / 不得写成 / 替换」时，
    表内旧称列属合法列示，豁免 C3 / C7。
    （理由：§1.1.6 替换表与术语表「禁用写法」列必须写出旧称原文供对照。）"""
    j = line_idx
    while j >= 0 and lines[j].strip().startswith("|"):
        j -= 1
    header = lines[j + 1] if j + 1 < len(lines) else ""
    return any(k in header for k in ("禁用", "不得写成", "替换", "旧称"))


def external_source_prefix(line, match_start):
    """§ 引用前 24 字符或同行更早位置是否有源文档简称；是则属外部引用。"""
    window = line[max(0, match_start - 24):match_start]
    if any(a in window for a in SOURCE_ABBR):
        return True
    # 同行内简称出现在该 § 之前（并列多源共用同一简称，如 SPEC19 §4.1、§4.2）
    first_abbr = min(
        (line.find(a) for a in SOURCE_ABBR if line.find(a) >= 0),
        default=-1,
    )
    return 0 <= first_abbr < match_start


# ---------------------------------------------------------------------------
# 各检查项
# ---------------------------------------------------------------------------

def check_c1_refs(findings, fname, lines, hs):
    """C1 交叉引用有效性。"""
    present = chapters_present(hs)
    ref_re = re.compile(r"§(\d+(?:\.\d+){0,2})")
    for i, l in enumerate(lines, 1):
        for m in ref_re.finditer(l):
            if external_source_prefix(l, m.start()):
                continue  # 外部源文档引用，不校验本地标题
            ref = m.group(1)
            top = ref.split(".")[0]
            if ref in hs:
                continue  # 本分册命中
            if int(top) > 13:
                # 基线章号仅 §0–§13；§14+ 为说明书 v1.9 章节号，属外部源文档引用
                findings.append(Finding("C1", "INFO", fname, i, "源文档章节引用",
                                        f"§{ref} 属说明书 v1.9 章节（基线章号 0–13 之外），不参与本地标题校验"))
            elif top not in present:
                findings.append(Finding("C1", "INFO", fname, i, "跨章引用",
                                        f"§{ref} 本分册未含第 {top} 章，待合并后校验"))
            else:
                findings.append(Finding("C1", "WARN", fname, i, "章内引用未命中",
                                        f"§{ref} 第 {top} 章在本分册，但标题表内无此小节"))


def check_c2_numbering(findings, fname, lines):
    """C2 编号重复 / 撞号。T/V 为本分册登记号：文件内重复定义判 FAIL；跨册同号记 NOTICE。

    口径：
    - 定义＝登记块内 bullet 行首的 T-/V- 号（`- T-01 …` / `- **V-01** …`）；行内后续同号为互相引用。
    - 正则加字母 / 数字前视否定，避免把 `UV-7.4-2` 里的 `V-7` 误抓为登记号。
    - 其余前缀（EC/ED/FE/P1/BL/ME/MM/R/X/C-0x）在基线中均为既有台账引用，跨册重复不判撞号。
    """
    defined = {"T": {}, "V": {}}   # 规范化号 -> [(行号, 原写法)]
    refs = {}                       # 编号 -> [行号]
    lead_re = re.compile(r"^\s*[-*]\s*(?:\*\*)?([TV]-\d+)")
    in_reg = False
    for i, l in enumerate(lines, 1):
        if re.match(r"^#{1,4}\s+", l):
            in_reg = any(h in l for h in REGISTRY_HEADINGS)
        lead = lead_re.match(l)
        lead_token = lead.group(1) if (in_reg and lead) else None
        for prefix, pat in ID_PATTERNS.items():
            for m in re.finditer(r"(?<![A-Za-z0-9])" + pat, l):
                token = m.group(0)
                num = re.search(r"(\d+)$", token).group(1)
                key = f"{prefix}-{int(num)}"
                if prefix in ("T", "V"):
                    if in_reg and token == lead_token:
                        defined[prefix].setdefault(key, []).append((i, token))
                    else:
                        refs.setdefault(token, []).append(i)
                else:
                    refs.setdefault(token, []).append(i)

    # 文件内 T/V 重复定义 -> FAIL
    for prefix, mp in defined.items():
        for key, occ in mp.items():
            if len(occ) > 1:
                lines_str = ", ".join(f"{ln}({tok})" for ln, tok in occ)
                findings.append(Finding("C2", "FAIL", fname, occ[0][0], "登记号文件内重复",
                                        f"{key} 在本分册出现 {len(occ)} 次定义：{lines_str}"))
            # 零填充不一致（T-1 与 T-01 同号）-> NOTICE
            toks = {tok for _, tok in occ}
            if len(toks) > 1:
                findings.append(Finding("C2", "NOTICE", fname, occ[0][0], "编号填充不一致",
                                        f"{key} 写法并存：{sorted(toks)}"))
    return defined, refs


def cited_verbatim(l):
    """行内为「引述原文」的判定：显式标注原文措辞，或 §12 台账行（引述已定案原文）。

    这两类行按规范不得改写：改了就与源文档 / 拍板原文对不上，评审无法核据。
    故 C3 / C7 命中降级为 INFO（保留可见），不记 WARN。
    """
    if "原文措辞" in l:
        return True
    if re.match(r"^\|\s*(BL-[A-Z-]*\d|D-\d+[a-z]?|（待分配）)", l):
        return True
    return False


def check_c3_forbidden(findings, fname, lines):
    """C3 禁用词。"""
    rules = [
        ("管理页", "管理页"),
        ("云主机", "云主机"),
        ("预设", "预设"),
        ("三种模式", "三种模式"),
        ("五类对象", "五类对象"),
        ("离线可用", "离线可用"),
        ("离线模式", "离线模式"),
        ("已验证", "已验证"),
        ("已实测", "已实测"),
    ]
    for i, l in enumerate(lines, 1):
        reg = in_registry_block(lines, i - 1)
        wl_head = section_whitelisted(lines, i - 1)
        wl_tbl = table_whitelisted(lines, i - 1)
        for word, code in rules:
            if word not in l:
                continue
            # 豁免 1：登记块两方原话 / 拍板引文
            if reg:
                continue
            # 豁免 2：替换表 / 拍板原文小节、术语表「禁用写法」列
            if wl_head or wl_tbl:
                continue
            # 豁免 3：已验证 / 已实测 同句否定
            if word in ("已验证", "已实测") and any(n in l for n in NEGATION_WORDS):
                continue
            # 豁免 4：预设 原生概念语境 / 枚举中的配置分类名词
            if word == "预设" and (any(s in l for s in PRESET_ALLOW_SUBSTR)
                                   or PRESET_ENUM_RE.search(l)):
                continue
            if cited_verbatim(l):
                findings.append(Finding("C3", "INFO", fname, i, f"引述原文「{word}」",
                                        "原文引述 / 台账定案原文，按规范不改写；评审核据用"))
                continue
            findings.append(Finding("C3", "WARN", fname, i, f"禁用词「{word}」", l.strip()[:100]))


# C4 豁免小节：章首导语、术语 / 对象 / 状态词 / 简称等定义节，以及登记 / 依据类节
# （理由：规范 §五 来源标注针对「每条口径句」；定义节无外部口径句，登记块自带 来源 字段）
C4_EXEMPT_TITLE = ("依据", "登记", "自检", "冲突", "未验证", "术语", "对象表", "状态词",
                   "简称", "替换表", "读法", "用途", "拍板", "总表", "说明",
                   "统计", "口径", "动作", "脚本")


def check_c4_sources(findings, fname, lines):
    """C4 每个二级节末尾 5 行内有来源标注；条目级 / 子节 / 表内来源降级 INFO，全子树无来源才 WARN。

    范围口径：父节的子树＝到下一个同级或更高级标题为止；节末合并标注只看父节直属正文，
    子节 / 表格 / 条目内的来源按降级 INFO 计。
    """
    sec_re = re.compile(r"^(#{2,4})\s+(\d+(?:\.\d+){0,2})\s*(.*)$")
    sections = []
    for i, l in enumerate(lines):
        m = sec_re.match(l)
        if m:
            sections.append((i, len(m.group(1)), m.group(2), m.group(3).strip()))

    def has_source(rows):
        return any(("（来源：" in x) or ("本节来源" in x) for x in rows)

    for idx, (start, level, num, title) in enumerate(sections):
        # 章首标题（x，无小节号）不做节级来源校验；§0 为组织代理冻结的读法 / 口径节，无外部源
        if "." not in num or num.startswith("0."):
            continue
        if any(k in title for k in C4_EXEMPT_TITLE):
            continue
        # 子树边界：下一个 level <= 当前级 的标题
        end = len(lines)
        direct_end = len(lines)
        for nxt in sections[idx + 1:]:
            if nxt[1] <= level:
                end = nxt[0]
                break
            if direct_end == len(lines):
                direct_end = nxt[0]
        subtree = lines[start + 1:end]
        direct = lines[start + 1:direct_end]
        nonempty = [x for x in direct if x.strip()]
        if has_source(nonempty[-5:]):
            continue
        if has_source(subtree):
            findings.append(Finding("C4", "INFO", fname, start + 1, "子节/条目级来源",
                                    f"### {num} {title}：来源标注在子节或条目内，父节无节末合并标注"))
            continue
        if any(re.match(r"^\|.*(来源|依据)", x) for x in subtree):
            findings.append(Finding("C4", "INFO", fname, start + 1, "节内来源列",
                                    f"### {num} {title}：来源以表格「来源／依据」列承载，无段末（来源：）标注"))
            continue
        if any(a in "".join(subtree) for a in SOURCE_ABBR) or "依据" in "".join(subtree):
            findings.append(Finding("C4", "INFO", fname, start + 1, "行内简称引用",
                                    f"### {num} {title}：正文行内引用源文档简称 / 依据，未用（来源：）格式"))
            continue
        findings.append(Finding("C4", "WARN", fname, start + 1, "缺来源标注",
                                f"### {num} {title}：全子树无 （来源： / 本节来源 / 源文档简称"))


def check_c5_format(findings, fname, lines, has_bom):
    """C5 格式：BOM、HTML 标签、表格竖线。"""
    if has_bom:
        findings.append(Finding("C5", "FAIL", fname, 1, "UTF-8 BOM", "文件带 UTF-8 BOM，规范要求纯文本无 BOM"))
    for i, l in enumerate(lines, 1):
        m = HTML_TAG_RE.search(l)
        if m and m.group(1).lower() not in HTML_WHITELIST_NAMES:
            findings.append(Finding("C5", "FAIL", fname, i, "HTML 实标签",
                                    f"命中 <{m.group(1)}>：{l.strip()[:80]}"))
    # 表格竖线：按连续表格行分组，表头列数为准；同一张表多行列数不符合并为一条 WARN，
    # 列出首条问题行号与行列数，避免一张宽表刷几十条同构告警。
    def cols(r):
        return len(r.replace("\\|", "").strip().strip("|").split("|"))

    def flush_table(rows, ridx):
        if len(rows) < 2:
            return
        hdr = cols(rows[0])
        bad = []
        for off, r in enumerate(rows[1:], 1):
            if re.match(r"^\|[\s\-:|]+\|$", r.strip()):
                continue  # 分隔行
            if cols(r) != hdr:
                bad.append((ridx[off], cols(r), r.strip()[:60]))
        if bad:
            first = bad[0]
            detail = (f"表头 {hdr} 列，{len(bad)} 行体列数不符（首行 {first[0]}，{first[1]} 列）；"
                      f"疑单元格内未转义 | 或表头 / 体列数不一致：{first[2]}")
            findings.append(Finding("C5", "WARN", fname, first[0], "表格竖线", detail))

    table, rows_idx = [], []
    for i, l in enumerate(lines, 1):
        if l.strip().startswith("|"):
            table.append(l)
            rows_idx.append(i)
        else:
            flush_table(table, rows_idx)
            table, rows_idx = [], []
    flush_table(table, rows_idx)


def check_c6_budget(findings, fname, lines):
    """C6 行数预算：只报偏差，不判失败。"""
    ch_re = re.compile(r"^#{1,2}\s+(?:§)?(\d+)\s")
    bounds = []
    for i, l in enumerate(lines):
        m = ch_re.match(l)
        if m:
            bounds.append((m.group(1), i))
    chapters = PART_CHAPTERS.get(fname, [])
    for ci, ch in enumerate(chapters):
        start = next((i for c, i in bounds if c == ch), None)
        if start is None:
            findings.append(Finding("C6", "WARN", fname, 1, "章标题未定位",
                                    f"第 {ch} 章标题未在本分册定位，行数无法统计"))
            continue
        end = bounds[ci + 1][1] if ci + 1 < len(bounds) else len(lines)
        actual = end - start
        budget = BUDGET.get(ch)
        if budget is None:
            continue
        lo, hi = round(budget * 0.8), round(budget * 1.2)
        dev = actual - budget
        band = "内" if lo <= actual <= hi else ("超预算" if actual > hi else "低于预算")
        findings.append(Finding("C6", "INFO", fname, start + 1, "行数预算",
                                f"§{ch} 实际 {actual} 行 / 预算 {budget}（±20%：{lo}～{hi}），偏差 {dev:+d}，{band}"))


def check_c7_oldterms(findings, fname, lines):
    """C7 术语表外旧称。"""
    rules = [
        ("管理面", "管理面（作为 UI 名）"),
        ("管理员", "管理员（指角色；应为 超管 / 组织运营员）"),
        ("普通用户权限", "普通用户权限"),
        ("部门", "部门（应为 组织节点 / 子树）"),
    ]
    for i, l in enumerate(lines, 1):
        reg = in_registry_block(lines, i - 1)
        wl_head = section_whitelisted(lines, i - 1)
        wl_tbl = table_whitelisted(lines, i - 1)
        for word, code in rules:
            if word not in l:
                continue
            if reg or wl_head or wl_tbl:
                continue
            if word == "管理员" and any(s in l for s in ADMIN_ALLOW_SUBSTR):
                continue
            if cited_verbatim(l):
                findings.append(Finding("C7", "INFO", fname, i, f"引述原文：{code}",
                                        "原文引述 / 台账定案原文，按规范不改写；评审核据用"))
                continue
            findings.append(Finding("C7", "WARN", fname, i, code, l.strip()[:100]))


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def main():
    findings = []
    on_disk = sorted(f for f in os.listdir(PARTS_DIR)
                     if f.startswith("part-") and f.endswith(".md")) \
        if os.path.isdir(PARTS_DIR) else []
    missing = [f for f in EXPECTED_PARTS if f not in on_disk]
    extra = [f for f in on_disk if f not in EXPECTED_PARTS]
    # 自动扫描目录：预期分册 + 目录内额外 part 文件一并纳入；缺册只提示不报错
    scan_list = sorted(set(EXPECTED_PARTS) | set(on_disk))

    global_refs = {}  # 非 T/V 编号跨册出现情况（INFO 级，供撞号人工核对）
    for fname in scan_list:
        path = os.path.join(PARTS_DIR, fname)
        if not os.path.exists(path):
            findings.append(Finding("C2", "NOTICE", fname, 0, "分册缺失",
                                    "文件未落盘；相关检查项跳过，待落盘后复跑"))
            continue
        if fname in extra:
            findings.append(Finding("C2", "INFO", fname, 0, "额外分册",
                                    "目录内非预期 part 文件，已纳入扫描"))
        _, lines, _, has_bom = load_part(path)
        hs = headings(lines)
        check_c1_refs(findings, fname, lines, hs)
        _, refs = check_c2_numbering(findings, fname, lines)
        for key, occ in refs.items():
            global_refs.setdefault(key, {})[fname] = occ
        check_c3_forbidden(findings, fname, lines)
        check_c4_sources(findings, fname, lines)
        check_c5_format(findings, fname, lines, has_bom)
        check_c6_budget(findings, fname, lines)
        check_c7_oldterms(findings, fname, lines)

    # 跨册同号：T/V 局部重号 NOTICE；其余前缀跨册重复记 INFO（引用重复，非定义撞号）
    # 只统计预期分册；目录下的 _登记汇总.md 等中间件不纳入撞号判定
    tv_cross = {}
    for f in scan_list:
        path = os.path.join(PARTS_DIR, f)
        if not os.path.exists(path):
            continue
        _, lines, _, _ = load_part(path)
        in_reg = False
        lead_re = re.compile(r"^\s*[-*]\s*(?:\*\*)?([TV]-\d+)")
        for i, l in enumerate(lines, 1):
            if re.match(r"^#{1,4}\s+", l):
                in_reg = any(h in l for h in REGISTRY_HEADINGS)
            if not in_reg:
                continue
            lead = lead_re.match(l)
            if not lead:
                continue
            token = lead.group(1)
            key = f"{token[0]}-{int(token[2:])}"
            tv_cross.setdefault(key, {}).setdefault(f, []).append(i)
    for key, mp in sorted(tv_cross.items()):
        if len(mp) > 1:
            loc = "; ".join(f"{f}:{','.join(map(str, v))}" for f, v in sorted(mp.items()))
            findings.append(Finding("C2", "NOTICE", "多册", 0, "登记号跨册局部重号",
                                    f"{key} 在 {len(mp)} 个分册局部定义（本分册序列，合并轮须全局重排）：{loc}"))
    for key, mp in sorted(global_refs.items()):
        if len(mp) > 1:
            findings.append(Finding("C2", "INFO", "多册", 0, "引用号跨册重复",
                                    f"{key} 在 {len(mp)} 个分册被引用（既有台账 / 清单引用，非本分册定义，不判撞号）"))

    # ---- 写报告 ----
    order = ["C1", "C2", "C3", "C4", "C5", "C6", "C7"]
    sev_order = {"FAIL": 0, "WARN": 1, "NOTICE": 2, "INFO": 3}
    lines_out = []
    lines_out.append("《设计基线 v1》分册一致性自检报告")
    lines_out.append(f"生成脚本：scripts/baseline_check.py；分册目录：基线分册/")
    lines_out.append(f"分册缺失：{', '.join(missing) if missing else '无'}")
    lines_out.append(f"额外分册：{', '.join(extra) if extra else '无'}")
    lines_out.append("=" * 78)

    summary = {}
    for c in order:
        fs = [f for f in findings if f.check == c]
        counts = {s: sum(1 for f in fs if f.severity == s) for s in ("FAIL", "WARN", "NOTICE", "INFO")}
        summary[c] = (len(fs), counts)
        lines_out.append(f"\n## {c}  命中 {len(fs)} 条（FAIL {counts['FAIL']} / WARN {counts['WARN']} / "
                         f"NOTICE {counts['NOTICE']} / INFO {counts['INFO']}）")
        for f in sorted(fs, key=lambda x: (sev_order[x.severity], x.file, x.line)):
            lines_out.append("  " + f.row())

    lines_out.append("\n" + "=" * 78)
    lines_out.append("## 汇总")
    for c in order:
        n, counts = summary[c]
        lines_out.append(f"{c}: 合计 {n} 条（FAIL {counts['FAIL']} / WARN {counts['WARN']} / "
                         f"NOTICE {counts['NOTICE']} / INFO {counts['INFO']}）")

    text = "\n".join(lines_out) + "\n"
    with io.open(REPORT_PATH, "w", encoding="utf-8", newline="\n") as fp:
        fp.write(text)

    # 控制台摘要
    print("报告已写：", REPORT_PATH)
    print("分册缺失：", ", ".join(missing) if missing else "无")
    for c in order:
        n, counts = summary[c]
        print(f"{c}: {n} 条（FAIL {counts['FAIL']} / WARN {counts['WARN']} / "
              f"NOTICE {counts['NOTICE']} / INFO {counts['INFO']}）")
    print("\nFAIL / WARN 明细前 20 条：")
    hard = [f for f in findings if f.severity in ("FAIL", "WARN")]
    for f in sorted(hard, key=lambda x: (sev_order[x.severity], x.file, x.line))[:20]:
        print("  " + f.row())


if __name__ == "__main__":
    main()

