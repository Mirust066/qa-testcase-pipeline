#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
知识库格式 lint：两侧同标准（dev 交付物 = 策划设计规则文档；qa = 发行侧 QA 原料）。
挂接：code-to-design SKILL §4.6（dev 门禁）+ writecase phase1 审核C（qa lint）。
用法：
    python validate_kb.py --kb <文件.md|目录> [--side dev|qa] [--terms <词表文件>]
退出码：0 = 无 error；1 = 有 error（warning 不失败）。

契约依据（code-to-design references/知识库标准模板.md）：
    交付物只含"策划设计得出、读者可感知"的规则——读者能力边界 = 能构造 / 能观测 / 能判定。
    实现细节（含内部通道内容、实现术语、自测项）**不进交付物**，故下列检查对两侧同标准。

模块内组织（本脚本按 heading 定位规则区）：
    ### {功能模块名}（{优先级}）
        #### {测试范围关键词}      ← 规则组，标题 = 框架测试范围原文（逐字）
            ##### {规则名}         ← 规则条（6+1 字段）
        #### 本模块枚举 / 本模块数据流 / 本模块状态流转   ← 保留段名，不是规则组
    枚举型模块例外：只有 `#### 本模块枚举` → `##### 实例名` → `###### 独有机制`（按规则条解析）。

⚠️ 本文件有**两份同源副本**（设计上各 skill 独立可用，互不引用）：
    - code-to-design-knowledgebase/tools/validate_kb.py      ← dev 门禁（SKILL §4.6）
    - game-test-writecase/tools/validate_kb.py                ← 发行侧 QA lint（phase1 审核C）
    **改动必须同步两份**，否则契约分叉（一侧拦住、另一侧放行）。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

# 输出编码：Windows 控制台默认 GBK，会导致 (a) 中文路径/术语在 UTF-8 管道中乱码
# (b) 遇 ⚠️/🛠 等字符抛 UnicodeEncodeError、直接中断门禁（发现违规反而报不出）
# —— 门禁脚本绝不能因为"打印违规"而崩，故统一切 UTF-8 + 容错替换。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

# 两侧共享的字段骨架（语法层）
FIELDS = ["行为规则", "数值与边界", "计算规则", "冲突与优先级", "耦合指向", "来源"]

# 模块内的保留段名（`####` 级）：除它们之外的 `####` 一律是**规则组**（标题 = 框架测试范围关键词）
# 旧形态段名保留在保留段清单里：已存量的知识库仍按这些名字组织，不清算旧产物
RESERVED_SECTIONS = ("本模块枚举", "本模块数据流", "本模块状态流转", "本模块流程")

# 通道标注：只允许这两个取值（"仅代码内部"已废止——那类内容按判据不留）
CHANNELS = ("界面可见", "GM 可见")
FORBIDDEN_CHANNEL = "仅代码内部"

# 实现术语词表（内置默认；可配置——不同引擎/项目术语不同）
# 命中即 error，两侧同标准；见「词表可配置」说明
DEV_TERMS_DEFAULT = [
    "状态机", "放行", "引导步", "主相机", "场景对象", "静默失败", "静默缺省",
    "抽帧", "渲染通道", "叠加加载", "相机停用", "判定分支", "判空", "消息触发",
    "消息总线", "回调", "监听", "事件订阅", "资源加载", "序列化", "浮点",
    "隐藏权重", "概率判定", "判定公式", "内部状态", "调试消息", "调试面板",
    "状态切换消息", "取用主相机", "设为活动场景", "碰撞体", "预制体", "日志级别",
    "异步", "逐帧", "裁决",
]
# 注：本表是**子串匹配**的黑名单，只收"玩家语言里几乎不会出现"的词。
# 「广播 / 注册」一类词在玩家语言里可能是正当表述（全服广播、账号注册），故不入表——
# 它们作为"实现术语"的判定靠判据（标准模板 §〇.1）与人工复核，或由项目按引擎扩词表。

# 词表可配置：优先 --terms 指定文件 → 同目录 dev_terms.txt → 内置默认
TERMS_FILE = Path(__file__).with_name("dev_terms.txt")


def load_terms(cli_path: str | None) -> list[str]:
    """加载实现术语词表。文件格式：每行一个词，# 开头为注释，空行忽略。"""
    candidates = [Path(cli_path)] if cli_path else []
    candidates.append(TERMS_FILE)
    for p in candidates:
        if p.is_file():
            terms = [
                ln.strip()
                for ln in p.read_text(encoding="utf-8").splitlines()
                if ln.strip() and not ln.strip().startswith("#")
            ]
            if terms:
                return terms
    return DEV_TERMS_DEFAULT

HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
FIELD_LINE = re.compile(r"^-\s+\*\*(.+?)\*\*[：:]")
MARKER_LINE = re.compile(r"^-\s+(⚠️|🛠|💡)")
# 裸 file:line：文件名.扩展名:行号 或 文件名.扩展名:行号-行号
FILE_LINE = re.compile(r"\b[A-Za-z][A-Za-z0-9_\-]*\.\w{1,4}:\d+(?:-\d+)?\b")
# 证据编号：两种写法都认——E-01（不带缩写）与 E-{缩写}-01（如 E-SR-02，与产物实际写法一致）
E_REF = re.compile(r"\bE(?:-[A-Z]{2,4})?-\d+\b")


class Report:
    def __init__(self, path: str):
        self.path = path
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def error(self, loc: str, msg: str):
        self.errors.append(f"{self.path}:{loc}: error: {msg}")

    def warn(self, loc: str, msg: str):
        self.warnings.append(f"{self.path}:{loc}: warning: {msg}")

    def empty(self) -> bool:
        return not (self.errors or self.warnings)


def _close_field(report: Report, state: dict, side: str, terms: list[str]):
    """收尾一个字段：做内容校验。

    契约（知识库标准模板 §〇）对两侧同标准——交付物只含读者可感知的设计规则，
    实现细节不进交付物。故下列检查不再区分 dev/qa（除来源溯源为发行侧专属）。
    """
    fname = state["field_name"]
    fln = state["field_line"]
    text = " ".join(state["field_text"]).strip()

    # 数值与边界：三态 + 通道标注（两侧）
    if fname == "数值与边界":
        if not any(k in text for k in ("已定义", "未定义", "判定可疑")):
            report.warn(f"L{fln}", "数值与边界未含三态关键词（已定义/未定义/判定可疑）")
        # ① 「仅代码内部」= error——那类内容按判据不留，不是"标注后保留"
        if FORBIDDEN_CHANNEL in text:
            report.error(
                f"L{fln}",
                f"数值与边界出现「{FORBIDDEN_CHANNEL}」——交付物不得含实现内容（按判据应不留，见标准模板 §〇.1）",
            )
        # ② 有数字但无通道标注 = warn（取值只有 界面可见 / GM 可见）
        elif re.search(r"\d", text) and not any(k in text for k in CHANNELS):
            report.warn(
                f"L{fln}", f"数值与边界含数字但无通道标注（{' / '.join(CHANNELS)}）"
            )

    # 来源字段：内容为空（两侧）
    if fname == "来源":
        if not text:
            report.error(f"L{fln}", "「来源」字段内容为空")
        # 发行侧溯源：经上游翻译的规则须带 E-XX（增量校检按条目 diff 靠它）
        if side == "qa" and "代码核查" in text and not E_REF.search(text):
            report.warn(
                f"L{fln}", "来源写「代码核查」但未带 E-XX 溯源编号（QA lint 检查项）"
            )

    # 实现术语残留（两侧同标准；玩家化归 dev，不存在"下游再翻译"）
    if fname in ("行为规则", "数值与边界", "计算规则"):
        for term in terms:
            if term in text:
                side_name = "开发侧交付物" if side == "dev" else "发行侧"
                report.error(
                    f"L{fln}",
                    f"{side_name}出现实现术语：「{term}」——读者无代码访问权，看不到此概念",
                )

    # C 类泄漏（判空防御/兜底/调试通道不进交付物，两侧同标准）
    if fname in ("数值与边界", "计算规则"):
        for leak in ("对象缺失", "静默失败", "静默缺省", "调试消息", "调试面板"):
            if leak in text:
                report.error(
                    f"L{fln}",
                    f"C 类内容泄漏：「{leak}」——读者无法构造触发，不进交付物",
                )



# ---------- 章节头（测试对象）与模板一致性 ----------
FLOW_SEC_TITLE = "本模块流程"                     # 旧形态（模块级），保留兼容
CHAP_HEAD = re.compile(r"[（(]\s*(实例|流程|规则|空间)\s*[·・]\s*([^）)]+?)\s*[）)]")
TPL_LINE = re.compile(r"^\s*-\s*模板\s*[：:]\s*(实例|流程|判定|点位)")
FLOW_HEAD = re.compile(r"^#{3,6}\s*流程\s*(L\d{2})")
NODE_DETAIL = re.compile(r"^#{4,6}\s*(\d{2})\s+L\d{2}\b")
TABLE_ROW = re.compile(r"^\|\s*(\d{2})\s*\|")
RULE_OWN_RE = re.compile(r"^\s*-\s*规则归属\s*[：:]\s*(.+?)\s*$")
OWN_VALUES = ("全量", "验收", "引用")
NODE_TYPES = ("主干", "分叉", "分支", "汇聚", "终点", "自循环")
THREE_TABLES = ("中断与恢复", "错序", "回退")
UNIT_BASES = ("实例", "流程", "规则", "空间")
BASE_TO_TPL = {"实例": "实例", "流程": "流程", "规则": "判定", "空间": "点位"}
# 模板 → 该节内必须出现的块标记。只查「声明了就要有」，不查「必须有哪些」
TPL_MARK = {"实例": ("枚举名",), "流程": ("流程 L",), "判定": ("判定表",), "点位": ("点位表",)}


def _chapter_head(title: str):
    """标题是测试对象章节头时返回 (基名, 对象名)，否则 None。"""
    m = CHAP_HEAD.search(title)
    return (m.group(1), m.group(2)) if m else None


def _is_flow_part(title: str) -> bool:
    """该 heading 是否开启一段流程内容（新形态的流程章节 / 旧形态的本模块流程）。"""
    if FLOW_SEC_TITLE in title:
        return True
    h = _chapter_head(title)
    return bool(h and h[0] == "流程")


def _cells(line):
    return [c.strip() for c in line.strip().strip("|").split("|")]


def _lint_chapters(content: str, report: "Report") -> None:
    """章节头闸（仅 qa 侧）：模板与单位一致、声明与实际一致。不查必开 / 禁开。"""
    lines = content.split("\n")
    heads = []
    for idx, ln in enumerate(lines):
        m = re.match(r"^(#{2,6})\s+(.*)$", ln)
        if m:
            heads.append((idx, len(m.group(1)), m.group(2).strip()))

    for i, (idx, level, title) in enumerate(heads):
        hit = _chapter_head(title)
        if not hit:
            continue
        base, obj = hit
        if base not in UNIT_BASES:
            report.error("L1", f"章节头「{title}」的单位基名「{base}」不在四值词表内"
                               "（实例 / 流程 / 规则 / 空间）")
            continue
        # 章节范围 = 直到下一个同级或更高级 heading
        end = len(lines)
        for idx2, level2, _ in heads[i + 1:]:
            if level2 <= level:
                end = idx2
                break
        body = lines[idx + 1:end]
        tpl = None
        for b in body:
            mt = TPL_LINE.match(b)
            if mt:
                tpl = mt.group(1)
                break
        if tpl is None:
            report.error("L1", f"章节「{obj}（{base}·{obj}）」缺「- 模板：」行——"
                               "章节头要声明本节用哪套模板")
            continue
        want = BASE_TO_TPL[base]
        if tpl != want:
            report.error("L1", f"章节「{obj}」的单位是 {base}，模板应写「{want}」，实际写「{tpl}」")
        text = "\n".join(body)
        # 流程模板形态未定稿（占位期）：流程章节的块只提醒，不拦
        emit = report.warn if base == "流程" else report.error
        for mk in TPL_MARK[tpl]:
            if mk not in text:
                emit("L1", f"章节「{obj}」声明了模板「{tpl}」，但节内找不到「{mk}」——"
                           "章节头声明与实际必须一致")
        for other, marks in TPL_MARK.items():
            if other == tpl:
                continue
            for mk in marks:
                if mk in text:
                    emit("L1", f"章节「{obj}」声明模板「{tpl}」，节内却出现「{mk}」"
                               f"（{other}模板的块）——改模板声明，或把这段内容挪到对应章节")


def _lint_flow_section(content: str, report: "Report") -> None:
    """流程块结构检查（仅 qa 侧）：节点图、归属三值、三张表。

    流程模板形态未定稿（见 knowledge-base-template.md §三·六 占位）：本函数**只提醒不拦**，
    全部走 warn。定稿后把这里的 warn 升回 error。
    """
    lines = content.split("\n")

    # ---- 解析流程块 ----
    in_sec = False; sec_level = 99
    cur_L = None
    flows = {}          # L -> {"line": int, "nodes": {no: {...}}, "tables": set()}
    in_flow = False; flow_level = 99
    in_detail = set()

    for idx, ln in enumerate(lines):
        no = idx + 1
        mh = re.match(r"^(#{2,6})\s+(.*)$", ln)
        if mh:
            level = len(mh.group(1)); title = mh.group(2).strip()
            if _is_flow_part(title) and not in_sec:
                in_sec = True; sec_level = level
                continue
            if in_sec and level <= sec_level:
                in_sec = False; in_flow = False
                continue
            if not in_sec:
                continue
            mf = FLOW_HEAD.match(ln)
            if mf:
                cur_L = mf.group(1)
                flows.setdefault(cur_L, {"line": no, "nodes": {}, "tables": set()})
                in_flow = True; flow_level = level; in_detail = set()
                continue
            # 三张表与流程 L 同级（章节 h4 → 块 h5 → 明细 h6），故先于层级判断取值
            if cur_L in flows:
                for tb in THREE_TABLES:
                    if tb in title:
                        flows[cur_L]["tables"].add(tb)
            if cur_L and in_flow and level > flow_level:
                md = NODE_DETAIL.match(ln)
                if md:
                    in_detail.add(md.group(1))
                    continue
                continue
            continue

        if not in_sec or not cur_L or cur_L not in flows:
            continue
        # 节点表行
        if TABLE_ROW.match(ln):
            c = _cells(ln)
            if len(c) >= 6:
                num = c[0]
                flows[cur_L]["nodes"][num] = {
                    "no": num, "parent": c[1], "next": c[2], "type": c[3],
                    "action": c[4], "test_own": c[5], "line": no,
                }
            continue
        # 明细块里的规则归属
        if cur_L in flows:
            mr = RULE_OWN_RE.match(ln)
            if mr:
                flows[cur_L].setdefault("rule_own", []).append((no, mr.group(1)))

    if not flows:
        return

    # 规则归属：按出现顺序对应节点明细块
    for L, f in flows.items():
        nodes = f["nodes"]
        if not nodes:
            report.warn(f"L{f['line']}", f"流程 {L} 没有节点表行——节点表按 DFS 序写，至少要有一行")
            continue

        # 3) 节点号连续
        nums = sorted(nodes)
        expect = [f"{i:02d}" for i in range(1, len(nodes) + 1)]
        if nums != expect:
            report.warn(f"L{f['line']}",
                         f"流程 {L} 节点号必须是连续的 DFS 序 01..{len(nodes):02d}，实际：{'/'.join(nums)}")

        # 4) 图结构可解析
        all_no = set(nums)
        for n in nodes.values():
            par = n["parent"].strip("`")
            if par not in ("—", "-", "", "无"):
                for p in re.split(r"\s*/\s*|、", par):
                    p = p.strip("` ")
                    if p and p not in all_no:
                        report.warn(f"L{n['line']}",
                                     f"节点 {n['no']} 的父步「{p}」不是本流程的节点号——回溯目标必须可解析")
            nx = n["next"].replace("`", "")
            if not (nx.startswith("结束") or nx.startswith("→")):
                for q in re.split(r"\s*/\s*|、", nx):
                    q = q.strip()
                    if q and q not in all_no:
                        report.warn(f"L{n['line']}",
                                     f"节点 {n['no']} 的后继「{q}」不可解析——写下一节点号 / 结束 / →汇聚点号")

        # 5) 归属三值与引用目标
        for n in nodes.values():
            tv = n["test_own"]
            base = next((v for v in OWN_VALUES if tv.startswith(v)), None)
            if base is None:
                report.warn(f"L{n['line']}",
                             f"节点 {n['no']} 的测试归属「{tv}」不合法——只允许 全量 / 验收 / 引用")
            elif base == "引用" and "→" not in tv and "->" not in tv:
                report.warn(f"L{n['line']}",
                             f"节点 {n['no']} 标了「引用」但没写引用目标——必须写 →{{对端模块}}")
            ty = n["type"]
            if ty and not any(k in ty for k in NODE_TYPES):
                report.warn(f"L{n['line']}",
                             f"节点 {n['no']} 的类型「{ty}」不合法——用 主干/分叉/分支/汇聚/终点/自循环")

        # 6) 每个节点有明细块（承载规则归属）
        for no_, n in nodes.items():
            if no_ not in in_detail:
                report.warn(f"L{n['line']}",
                            f"节点 {no_} 没有明细块（`##### {no_} {L} {{名称}}`）——"
                            "进入条件 / 可观测面 / 规则归属 写在明细块里")

        # 7) 三张表
        for tb in THREE_TABLES:
            if tb not in f["tables"]:
                report.warn(f"L{f['line']}",
                             f"流程 {L} 缺「{tb}」表——三张表允许写“无”，但不许缺表"
                             "（缺表等于默认这条链没有该风险）")


def lint(content: str, side: str, path: str, terms: list[str]) -> Report:
    report = Report(path)
    lines = content.split("\n")

    in_evidence_index = False
    # 是否处在**规则组**（`#### {测试范围关键词}`）内——只有规则组里的 `#####` 规则条、
    # 与枚举段 `######` 独有机制条，才解析 6+1 字段。
    # 不设此闸时，"汇总索引 / 本模块枚举 / 版本信息"等处的加粗项会被误判为未知字段名，
    # 在合规文件上刷一片 warning，把门禁的可信度磨掉。
    in_rule_group = False
    rule_group_level = 99        # 规则组 heading 的层级，用于判断何时离开
    rule_group_title = ""
    rule_group_line = 0
    rule_group_has_rule = False  # 本组下是否见过 `#####` 规则条
    rule_fields_order: list[str] = []  # 当前规则条的字段顺序
    field_state = {"field_name": "", "field_line": 0, "field_text": []}
    rule_block_started_at = 0
    # 枚举段：`#### 本模块枚举` 子树内的 `######` = 独有机制条（6 字段同规则条），按规则条解析；
    # `#####` 实例条目下的加粗项（配表行 / 实例字段组）字段名动态，不解析——只有 `######` 之下开解析。
    in_enum_section = False
    enum_section_level = 99
    in_enum_mechanism = False
    # 流程块（B-FLOW）：块内的 `####` 是节点表 / 三张表，不是规则组
    in_flow_sec = False
    flow_sec_level = 99

    i = 0
    while i < len(lines):
        line = lines[i]
        ln = i + 1
        m = HEADING.match(line)

        # 1. heading：关闭字段、切换 section、判断规则条
        if m:
            if field_state["field_name"]:
                _close_field(report, field_state, side, terms)
                field_state = {"field_name": "", "field_line": 0, "field_text": []}

            level = len(m.group(1))
            title = m.group(2).strip()

            if "证据索引" in title:
                in_evidence_index = True
            elif level <= 2 and "证据索引" not in title:
                in_evidence_index = False

            # 流程块进出（流程章节 / 旧形态的本模块流程）
            if _is_flow_part(title):
                in_flow_sec = True
                flow_sec_level = level
            elif in_flow_sec and level <= flow_sec_level:
                in_flow_sec = False

            is_reserved = any(r in title for r in RESERVED_SECTIONS) or in_flow_sec

            # 规则组收尾：遇到同级或更高级 heading（下一个关键词组 / 保留段 / 上级模块或章）
            if in_rule_group and level <= rule_group_level:
                if rule_fields_order:
                    _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)
                    rule_fields_order = []
                if not rule_group_has_rule:
                    report.warn(
                        f"L{rule_group_line}",
                        f"规则组「{rule_group_title}」下没有规则条——每个测试范围关键词都应反查到 ≥1 条规则",
                    )
                in_rule_group = False

            # 规则组起点：`####` 且不是保留段名 —— 标题即框架测试范围关键词（逐字）
            if level == 4 and not is_reserved:
                in_rule_group = True
                rule_group_level = level
                rule_group_title = title
                rule_group_line = ln
                rule_group_has_rule = False
                if "功能规则" in title:
                    report.warn(
                        f"L{ln}",
                        "段名「功能规则」是旧写法——现行契约是每个测试范围关键词一个规则组"
                        "（`#### {关键词}` 下挂 `#####` 规则条）",
                    )
            elif level == 5 and in_rule_group:
                # 规则条起点（规则组内的 `#####`）
                if rule_fields_order:
                    _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)
                    rule_fields_order = []
                rule_block_started_at = ln
                rule_group_has_rule = True

            # 枚举段追踪：`######` 独有机制条按规则条解析（`#####` 实例条目及其加粗项不解析）
            if "本模块枚举" in title or (_chapter_head(title) or ("",))[0] == "实例":
                in_enum_section = True
                enum_section_level = level
                in_enum_mechanism = False
            elif in_enum_section:
                if level <= enum_section_level:
                    # 离开枚举段：收尾当前机制条
                    if in_enum_mechanism and rule_fields_order:
                        _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)
                        rule_fields_order = []
                    in_enum_section = False
                    in_enum_mechanism = False
                elif level >= 6:
                    # 新的独有机制条起点
                    if rule_fields_order:
                        _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)
                        rule_fields_order = []
                    in_enum_mechanism = True
                    rule_block_started_at = ln
                elif in_enum_mechanism:
                    # 回到 `#####` 实例名 → 关闭机制块
                    if rule_fields_order:
                        _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)
                        rule_fields_order = []
                    in_enum_mechanism = False

            i += 1
            continue

        # 2. 证据索引区 → 不做 file:line / 术语检查（位置是证据索引的正当内容）
        if in_evidence_index:
            i += 1
            continue

        # 3. 裸 file:line（dev 侧）
        if side == "dev":
            fm = FILE_LINE.search(line)
            if fm:
                report.error(f"L{ln}", f"裸 file:line 出现在非证据索引区：{fm.group(0)}")

        # 4. 字段行 / 标记行 / 续行（在规则组或枚举独有机制条内解析字段）
        fm = FIELD_LINE.match(line) if (in_rule_group or in_enum_mechanism) else None
        if fm:
            # 关闭前一个字段
            if field_state["field_name"]:
                _close_field(report, field_state, side, terms)
                field_state = {"field_name": "", "field_line": 0, "field_text": []}

            field_name = fm.group(1)
            # 规则边界：见到 行为规则 且前一规则已有 来源 → 收尾前一规则
            if (
                field_name == "行为规则"
                and rule_fields_order
                and "来源" in rule_fields_order
            ):
                _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)
                rule_fields_order = []
                rule_block_started_at = ln

            if field_name not in FIELDS:
                report.warn(f"L{ln}", f"未知字段名：{field_name}")
            else:
                # 顺序校验（仅在同规则内检查）
                idx = FIELDS.index(field_name)
                if (
                    rule_fields_order
                    and rule_fields_order[-1] in FIELDS
                    and idx <= FIELDS.index(rule_fields_order[-1])
                ):
                    report.error(
                        f"L{ln}",
                        f"字段顺序违反：{field_name} 应位于前一字段之后",
                    )
                rule_fields_order.append(field_name)
                rule_block_started_at = rule_block_started_at or ln

                # 从本行 `：**` 之后抓初始内容（避免"来源字段内容为空"的漏判）
                start_pos = line.find("：")
                if start_pos == -1:
                    start_pos = line.find(":")
                initial = line[start_pos + 1 :].strip() if start_pos >= 0 else ""
                field_state = {
                    "field_name": field_name,
                    "field_line": ln,
                    "field_text": [initial] if initial else [],
                }
            i += 1
            continue

        mm = MARKER_LINE.match(line)
        if mm:
            kind = mm.group(1)
            # 三要素校验：⚠️ 须含"现状+推测预期/风险+待确认"；🛠 须含"现状+仅可达通道"
            if kind == "⚠️":
                has_status = any(k in line for k in ("现状", "当前", "代码现状"))
                has_risk = any(k in line for k in ("风险", "待确认", "待实测"))
                if not (has_status and has_risk):
                    report.warn(f"L{ln}", "⚠️ 标记建议含 现状 + 风险/待确认 要素")
            elif kind == "🛠":
                # 两侧同标准：自测项整类不进交付物（dev 侧亦不允许写）
                report.error(
                    f"L{ln}",
                    "规则条不应出现 🛠 自测标记——开发侧自测项不进交付物（两侧同标准）",
                )
            elif kind == "💡":
                # B 类（内部机制注记）已随定位修订废止——上游不再产，发行侧也不再转
                report.error(
                    f"L{ln}",
                    "规则条不应出现 💡 机制注记——B 类内部机制不进交付物（读者无法据此构造用例）",
                )
            i += 1
            continue

        # 5. 续行：累加到当前字段正文
        if field_state["field_name"]:
            field_state["field_text"].append(line.strip())

        i += 1

    # 收尾
    if field_state["field_name"]:
        _close_field(report, field_state, side, terms)
    if rule_fields_order:
        _check_rule_completeness(report, rule_fields_order, rule_block_started_at, side)

    if side == "qa":
        _lint_chapters(content, report)
        _lint_flow_section(content, report)

    return report


def _check_rule_completeness(report: Report, order: list[str], start: int, side: str):
    """规则条级校验：字段集完整性。"""
    if not order:
        return
    # 必须有来源
    if "来源" not in order:
        report.error(f"L{start}", "规则条缺「来源」字段")
    # dev 侧：行为规则 + 数值与边界 应为前两个字段
    if side == "dev":
        if "行为规则" not in order:
            report.warn(f"L{start}", "dev 规则条缺「行为规则」字段")
        if "数值与边界" not in order:
            report.warn(f"L{start}", "dev 规则条缺「数值与边界」字段")
    # qa 侧：行为规则必带
    if side == "qa" and "行为规则" not in order:
        report.error(f"L{start}", "发行规则条缺「行为规则」字段")


def lint_file(path: Path, side: str, terms: list[str]) -> Report:
    try:
        content = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        # 尝试 gbk
        content = path.read_text(encoding="gbk")
    return lint(content, side, str(path), terms)


def main() -> int:
    parser = argparse.ArgumentParser(description="知识库格式 lint")
    parser.add_argument("--kb", required=True, help="文件或目录路径")
    parser.add_argument(
        "--side", choices=["dev", "qa"], default="dev", help="校验模式：dev 或 qa"
    )
    parser.add_argument(
        "--terms",
        default=None,
        help="实现术语词表文件（每行一个词，# 注释）。缺省读同目录 dev_terms.txt，"
        "该文件不存在时用内置默认词表",
    )
    args = parser.parse_args()

    terms = load_terms(args.terms)

    kb_path = Path(args.kb)
    if not kb_path.exists():
        print(f"路径不存在：{kb_path}", file=sys.stderr)
        return 1

    files = (
        [kb_path] if kb_path.is_file() else list(kb_path.rglob("*.md"))
    )
    files = [f for f in files if f.is_file()]

    total_errors = 0
    total_warnings = 0

    print(
        f"validate_kb.py: side={args.side}, path={kb_path}, "
        f"files={len(files)}, terms={len(terms)}"
    )
    for f in sorted(files):
        # 跳过 README 与本文件自身
        if f.name in ("README.md", "MEMORY.md", "validate_kb.py"):
            continue
        if f.name.startswith("validate_kb"):
            continue
        report = lint_file(f, args.side, terms)
        total_errors += len(report.errors)
        total_warnings += len(report.warnings)
        if not report.empty():
            print(f"\n=== {f} ===")
            for line in report.errors + report.warnings:
                print(line)

    print(f"\nsummary: files={len(files)} errors={total_errors} warnings={total_warnings}")
    return 1 if total_errors else 0


if __name__ == "__main__":
    sys.exit(main())
