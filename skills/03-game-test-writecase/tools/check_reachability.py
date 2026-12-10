# -*- coding: utf-8 -*-
"""
可达性核查（闸5 / 闸6）：确认每个测试点都写了落点 / 起点，且可达结论有据可查。

与另两个工具的分工：
- rebuild_projections   管投影物（骨架 / 前6字段 / Excel）——能重算，所以强制覆盖
- check_crosslayer      管文档层引用（框架表 ↔ 知识库 ↔ 测试点分析）——语义相邻，只能发现
- check_reachability    管执行层可达（落点 / 起点 / 可达结论 / 证据）——本文件

四类检查：
  1 闸5 缺行    每个测试点必须有 `**落点**` / `**起点**`，且不得是含糊写法
  2 结论词表    `**可达**` 取封闭三值：可达 / 断链 / 待实机
  3 证据链      `可达` 必须有 `**证据**`（文件:行 或 表.列）；`待实机` 必须写缺口；
                `断链` 必须写缺哪一跳
  4 断链清行    `断链` 的测试点不得还留着维度行（应已从 md 删除并重算投影）

用法：
  python check_reachability.py --project .                     # 全量检查
  python check_reachability.py --project . --module 战斗系统
  python check_reachability.py --project . --report            # 另出可达性核查报告

退出码：0 全过 / 1 有 error / 2 环境问题
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, str(Path(__file__).resolve().parent))

import rebuild_projections as rp  # noqa: E402

REPORT_ROOT = "04-审查报告"
REACH_VALUES = ("可达", "断链", "待实机")
# 待实机占比超过这个值就告警（不阻断——无代码环境天然偏高，阻断会误杀）
PENDING_WARN_RATIO = 0.3

# 落点 / 起点写成这些等于没写。判据 = 剥掉通用后缀后，剩下的核心词是不是空/仍是泛词。
# 不按"包含"判：「商城界面」含「界面」但是具体名，按包含判会把真实界面全打死。
UI_SUFFIXES = (
    "界面", "面板", "页面", "窗口", "页签", "弹窗", "对话框", "子界面",
    "按钮", "图标", "列表", "文本", "区域", "格子", "入口", "条", "栏", "框", "键",
    "上一级", "顶部", "底部",
)
SUFFIX_TAIL_RE = re.compile(r"[上里中内外侧边]$")
# 剥完后缀还剩下这些 → 没有任何具体指认
GENERIC_BASES = (
    "", "某", "该", "这", "那", "此", "本", "其", "相关", "对应", "游戏", "屏幕",
    "画面", "各个", "所有", "上面", "下面", "左侧", "右侧", "控件", "界面上",
    "画面里", "玩家", "当前", "系统",
    # 光秃秃的通用词本身（剥完后缀前就是它，表示没有具体指认）
    "界面", "面板", "页面", "窗口", "按钮", "图标", "列表", "文本", "区域", "页签", "弹窗",
)

# 落点 / 起点必须能落到控件：要求出现「界面/控件」这一分隔形态（半角或全角斜杠）
LANDING_SPLIT_RE = re.compile(r"[/／]")

# 证据形态（严格）：
#   甲 文件:行——必须带行号（`ShopUI.cs` 没有行号不算证据）
#   乙 表.列——表侧须是 ASCII 标识符或以「表/配置」结尾的中文名，防「我查过了.确实有」
_FILE_EVIDENCE_RE = re.compile(
    r"[\w\-./\\]+\.(?:cs|lua|ts|js|py|cpp|h|json|asset|prefab|umap|uasset|gd|go|rs|java|kt)\s*[:：]\s*\d+"
)
_IDENT = r"[A-Za-z_][\w]*"
_CJK_TABLE = r"[\u4e00-\u9fff]{1,10}(?:表|配置)"
_TABLE_EVIDENCE_RE = re.compile(
    rf"(?:{_IDENT}|{_CJK_TABLE})\s*[.．]\s*(?:{_IDENT}|[\u4e00-\u9fff]{{1,10}})"
)

# 断链 / 待实机：证据必须同时说清「哪一跳」与「为什么拿不到证据」。
# 只查一个「缺」字两头都破：一句"缺"能盖章，写清缺哪一跳但不带"缺"字反被判错。
FACE_TERMS = ("入口", "展示", "判定", "投放", "表现", "数据", "构造", "观测", "渲染", "掉落", "产出")
NEGATIVE_TERMS = ("无", "没有", "不存在", "未接线", "未注册", "未实现", "未绘制", "全文件无", "检索无")
MISSING_TERMS = ("未找到", "没找到", "查不到", "已排除", "查过", "检索无果")

UNJUDGED = [
    "落点是否真的是玩家能到的那一处（机器只查写没写、像不像证据）",
    "证据是否指对了地方（文件在、行号对，但说的不是这件事）",
    "断链删行删得对不对（反面证据是否成立）",
    "待实机项背后的实机结论",
]


def _core_name(seg: str) -> str:
    """剥掉通用 UI 后缀与方位词，留下核心名：「商城界面」→「商城」，「按钮」→「」。"""
    core = seg.strip()
    changed = True
    while changed:
        changed = False
        for suf in UI_SUFFIXES:
            if core.endswith(suf) and len(core) > len(suf):
                core = core[: -len(suf)]
                changed = True
        stripped = SUFFIX_TAIL_RE.sub("", core)
        if stripped != core and stripped:
            core = stripped
            changed = True
    return core.strip()


def is_vague(text: str) -> str:
    """落点 / 起点是否含糊到不可执行。返回空串表示通过，否则返回原因。"""
    body = text.strip()
    if not body:
        return "为空"
    if re.fullmatch(r"[（(][^（）()]*[）)]", body):
        return "只有括号说明"
    core = re.sub(r"[（(][^（）()]*[）)]", "", body).strip()
    if not core:
        return "只有括号说明"
    if not LANDING_SPLIT_RE.search(core):
        return "未写成「界面/控件」"
    parts = [p.strip() for p in LANDING_SPLIT_RE.split(core) if p.strip()]
    if len(parts) < 2:
        return "未写成「界面/控件」"
    # 首段（界面）末段（控件）都必须是具体名；中间段是路径，不判
    for seg_name, seg in (("界面", parts[0]), ("控件", parts[-1])):
        if len(seg) < 2:
            return f"{seg_name}部分「{seg}」太短，无法定位"
        name = _core_name(seg)
        if name in GENERIC_BASES:
            return f"{seg_name}部分「{seg}」不具体（剥掉通用后缀后无具体指认）"
    return ""


_SOURCE_EXT_NO_LINE_RE = re.compile(
    r"\.(?:cs|lua|ts|js|py|cpp|h|json|asset|prefab|umap|uasset|gd|go|rs|java|kt)\b"
)
# 无代码环境的乙/丙档：策划案章节、界面清单条目（须带冒号 + 具体章节/条目）
_DOC_EVIDENCE_RE = re.compile(
    r"(?:策划案|设计文档|需求文档|界面清单)\s*[:：]\s*§?\s*[^\s，,；;]{1,20}"
)


def evidence_kind(text: str) -> str:
    """证据形态：'file'（代码/配置行）/ 'doc'（策划案·界面清单）/ 'table' / ''。"""
    if _FILE_EVIDENCE_RE.search(text):
        return "file"
    # 只写了文件名没带行号 → 不算证据（否则「ShopUI.cs」会被当成 表.列）
    if _SOURCE_EXT_NO_LINE_RE.search(text):
        return ""
    if _DOC_EVIDENCE_RE.search(text):
        return "doc"
    if _TABLE_EVIDENCE_RE.search(text):
        return "table"
    return ""


def has_evidence(text: str) -> bool:
    return bool(evidence_kind(text))


def _hit_any(text: str, terms: tuple[str, ...]) -> bool:
    return any(t in text for t in terms)


def gap_reason(reach: str, ev: str) -> str:
    """断链 / 待实机的证据是否讲清「哪一跳」+「凭什么」。返回空串表示通过。"""
    if not _hit_any(ev, FACE_TERMS):
        return "未写明缺哪一跳（须点名 入口/展示/判定/投放/表现/数据/构造 之一）"
    if reach == "断链":
        if not (_hit_any(ev, NEGATIVE_TERMS) or has_evidence(ev)):
            return "须给反面证据（无/不存在/未接线 等结论，或一条 文件:行）"
    else:
        if not (_hit_any(ev, MISSING_TERMS) or _hit_any(ev, NEGATIVE_TERMS)):
            return "须写已排除线索（未找到/已排除/检索无果 等）"
    return ""


def check_testpoints(doc, project: Path, errs: list[str], stats: Counter) -> list[dict]:
    """按测试点（前 3 段）校验，不是按每个标题节点。

    T 类模板允许在测试点下再写 `#### {缩写}-{模块}-T{序号}-001：{实例名}` 子块，
    那些 4/5 段标题是**同一个测试点**的实例子块——四行只写在 3 段父节点上（与
    rebuild_projections 的分组口径一致）。逐节点校验会让所有 T 类测试点误报。
    """
    # 第一遍：按测试点聚合（父 3 段优先，子块没写就沿用）
    meta: dict[str, dict] = {}
    order: list[str] = []
    for tp in doc.testpoints:
        key = rp.testpoint_key(tp.tp_id)
        if key not in meta:
            meta[key] = {
                "landing": "",
                "origin": "",
                "reach": "",
                "evidence": "",
                "bullets": 0,
                "dups": [],
                "remarks": [],
            }
            order.append(key)
        m = meta[key]
        is_parent = len(tp.tp_id.split("-")) <= 3
        # 同名行重复出现：后者会静默覆盖前者，必须报出来（否则可以藏一个假值）
        for note in tp.dup_lines:
            m.setdefault("dups", []).append(f"{tp.tp_id} {note}")
        if tp.remarks and not m["remarks"]:
            m["remarks"] = list(tp.remarks)
        # 子块自己标断链 → 只清它自己的维度行（T 类允许部分实例删除，不连坐整块）
        if tp.reach.strip() == "断链" and not is_parent and tp.bullets:
            errs.append(
                f"{doc.path.name} {tp.tp_id}：该子块结论为「断链」但仍有维度行 {len(tp.bullets)} 行"
                f"——应删该实例的行后重算投影"
            )
        if tp.landing and (is_parent or not m["landing"]):
            m["landing"] = tp.landing
        if tp.origin and (is_parent or not m["origin"]):
            m["origin"] = tp.origin
        if tp.reach and (is_parent or not m["reach"]):
            m["reach"] = tp.reach
        if tp.evidence and (is_parent or not m["evidence"]):
            m["evidence"] = tp.evidence
        m["bullets"] += len(tp.bullets)

    rows: list[dict] = []
    for key in order:
        m = meta[key]
        where = f"{doc.path.name} {key}"
        stats["测试点"] += 1
        stats[f"结论·{m['reach'] or '缺失'}"] += 1

        # 0 同名行冲突（落点/起点/可达/证据各只允许一行）
        for dup in m.get("dups", []):
            errs.append(f"{where}：{dup}——同名行重复出现，只允许一行（后写的会覆盖先写的）")

        # 0b 备注里手写投射项 → 会与 md 行冲突（脚本按 md 注入，手写值会被顶掉或顶掉 md）
        for item in m.get("remarks", []):
            head = item.replace(":", "：").strip()
            for pfx in ("落点", "起点", "可达待实机"):
                if head.startswith(f"{pfx}："):
                    errs.append(
                        f"{where}：`**备注**` 里手写了「{pfx}：…」——该行由脚本从 md 注入，"
                        f"手写会与 `**{pfx if pfx != '可达待实机' else '可达'}**` 行冲突"
                    )

        # 1 闸5：落点 / 起点
        for label, value in (("落点", m["landing"]), ("起点", m["origin"])):
            if not value:
                errs.append(f"{where}：缺 `**{label}**` 行（闸5 准入：写不出不产行）")
                continue
            reason = is_vague(value)
            if reason:
                errs.append(f"{where}：`**{label}**` {reason} —— 「{value}」")

        reach = m["reach"].strip()
        ev = m["evidence"].strip()

        # 1b 起点必须与落点不同（否则"入口 → 落点"这一跳根本没进用例）
        if m["landing"] and m["origin"] and m["landing"].strip() == m["origin"].strip():
            errs.append(
                f"{where}：`**起点**` 与 `**落点**` 相同（{m['origin']}）"
                f"——入口那一跳没进用例，须从落点上游的控件写起"
            )

        # 1c 落点/起点是「界面/控件」短标识（只进骨架、不进交付），超长说明写成了整段描述
        for label, value in (("落点", m["landing"]), ("起点", m["origin"])):
            if value and len(value) > 30:
                errs.append(f"{where}：`**{label}**` 长 {len(value)} 字，超 30 字上限 —— 「{value}」")

        # 2 结论词表
        if not reach:
            errs.append(f"{where}：缺 `**可达**` 行（闸6 准入：三值之一）")
        elif reach not in REACH_VALUES:
            errs.append(f"{where}：`**可达**` 取值「{reach}」不在词表 {'/'.join(REACH_VALUES)}")
        else:
            # 3 证据链
            if reach == "可达":
                if not ev:
                    errs.append(f"{where}：结论为「可达」但缺 `**证据**`（可达必须带 文件:行 或 表.列）")
                elif not has_evidence(ev):
                    errs.append(f"{where}：`**证据**` 无法解析成 文件:行（须带行号）或 表.列 —— 「{ev}」")
                else:
                    # 3b 方向：配置表里有这一行不构成可达依据——可达至少要有一条落地证据
                    if evidence_kind(ev) == "table":
                        errs.append(
                            f"{where}：`可达` 的证据只有 `表.列` —— 等于「配置表里有这一行」，"
                            f"不构成可达依据（须补 文件:行 或 策划案:§x）"
                        )
                    # 3c 投放面：T 类（枚举遍历）必须回答玩家怎么拿到它，否则正是「实例不产出」
                    if "-T" in key and not _hit_any(ev, ("投放", "产出", "掉落", "奖励", "商店", "初始")):
                        errs.append(
                            f"{where}：T 类测试点未回答「投放」面（玩家从哪拿到该实例）"
                            f"——枚举实例不产出时正是这条漏掉"
                        )
            elif reach in ("断链", "待实机"):
                if not ev:
                    errs.append(f"{where}：结论为「{reach}」但缺 `**证据**`（须写缺哪一跳 + 依据）")
                else:
                    why = gap_reason(reach, ev)
                    if why:
                        errs.append(f"{where}：`{reach}` 的证据{why} —— 「{ev}」")

            # 4 断链清行（子块的维度行也算——它们同属这个测试点）
            if reach == "断链" and m["bullets"]:
                errs.append(
                    f"{where}：结论为「断链」但仍有维度行 {m['bullets']} 行"
                    f"——应删行后重算投影"
                )

        rows.append(
            {
                "文件": str(doc.path.relative_to(project)),
                "测试点": key,
                "落点": m["landing"],
                "起点": m["origin"],
                "可达": reach,
                "证据": ev,
                "维度行数": m["bullets"],
            }
        )
    return rows


def collect(project: Path, module: str | None) -> tuple[list[str], Counter, list[dict]]:
    errs: list[str] = []
    stats: Counter = Counter()
    rows: list[dict] = []
    docs = rp.discover_analyses(project, module)
    if not docs:
        return errs, stats, rows
    for md in docs:
        doc = rp.parse_analysis_md(md)
        if doc.dup_testpoints:
            for tp_id in sorted(set(doc.dup_testpoints)):
                errs.append(
                    f"{md.name} {tp_id}：同一测试点 ID 在文档里重复定义"
                    f"——后者会静默覆盖前者，两组值互相矛盾时无从发现"
                )
        rows += check_testpoints(doc, project, errs, stats)
    return errs, stats, rows


def render_report(rows: list[dict], stats: Counter, module_label: str) -> str:
    by_reach: dict[str, list[dict]] = {v: [] for v in REACH_VALUES}
    for r in rows:
        if r["可达"] in by_reach:
            by_reach[r["可达"]].append(r)

    lines: list[str] = []
    lines.append(f"# {module_label} 可达性核查")
    lines.append("")
    lines.append("## 一、三值统计")
    lines.append("")
    lines.append("| 结论 | 测试点数 | 说明 |")
    lines.append("|---|---|---|")
    lines.append(f"| 可达 | {len(by_reach['可达'])} | 四项均有证据 |")
    broken = by_reach["断链"]
    lines.append(f"| 断链 | {len(broken)} | 已删行 {sum(r['维度行数'] == 0 for r in broken)} 条 |")
    lines.append(f"| 待实机 | {len(by_reach['待实机'])} | 进待实机清单 |")
    lines.append("")

    lines.append("## 二、断链明细（缺陷记录）")
    lines.append("")
    if broken:
        lines.append("| 测试点 | 落点 | 缺哪一跳 | 反面证据 |")
        lines.append("|---|---|---|---|")
        for r in broken:
            lines.append(f"| {r['测试点']} | {r['落点']} | {r['证据']} | {r['文件']} |")
    else:
        lines.append("无")
    lines.append("")

    lines.append("## 三、待实机核实清单")
    lines.append("")
    pending = by_reach["待实机"]
    if pending:
        lines.append("| 测试点 | 落点 | 起点 | 缺口 / 已排除线索 | 实机结论（人工填） |")
        lines.append("|---|---|---|---|---|")
        for r in pending:
            lines.append(f"| {r['测试点']} | {r['落点']} | {r['起点']} | {r['证据']} |  |")
    else:
        lines.append("无")
    lines.append("")
    lines.append("## 四、查证范围")
    lines.append("")
    lines.append(f"- 测试点数：{len(rows)}")
    lines.append(f"- 可达结论分布：{dict(stats)}")
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="可达性核查：落点 / 起点 / 可达结论 / 证据")
    ap.add_argument("--project", default=".", help="项目根目录")
    ap.add_argument("--module", help="只查某个系统模块")
    ap.add_argument("--report", nargs="?", const="", help="另出可达性核查报告（可指定输出路径）")
    ap.add_argument("--json", help="把结果写到指定 json 文件")
    args = ap.parse_args()

    project = Path(args.project).resolve()
    if not project.exists():
        print(f"[错误] 项目目录不存在：{project}")
        return 2

    docs = rp.discover_analyses(project, args.module)
    if not docs:
        print(f"[提示] 未找到 {rp.ANALYSIS_ROOT}/**/*-测试点分析.md（模块={args.module or '全部'}）")
        return 0

    errs, stats, rows = collect(project, args.module)

    print(f"[扫描] 测试点分析 {len(docs)} 份，测试点 {len(rows)} 个")
    print(f"[分布] {dict(stats)}")

    # 闸门空跑：md 在但一个测试点都没解析出来 → 不能打印「全部满足」
    if not rows:
        errs.append(
            "整份 md 解析出 0 个测试点——检查标题层级（测试点须为 `#### {缩写}-{模块}-F/T/L{{n}}：`）"
            "与 `## 三、功能测试点` 章节名；此前这里会静默打印「全部满足」"
        )

    if errs:
        print(f"\n[error] {len(errs)} 项：")
        for e in errs:
            print(f"  - {e}")
    else:
        print("\n[通过] 闸5 / 闸6 全部满足")

    # 待实机比例过高 → 告警（不阻断：无代码环境会天然偏高，阻断会误杀）
    total = len(rows)
    pending_n = sum(1 for r in rows if r["可达"] == "待实机")
    if total and pending_n / total > PENDING_WARN_RATIO:
        print(
            f"\n[告警] 待实机占 {pending_n}/{total}（{pending_n / total:.0%}）"
            f"——超过 {PENDING_WARN_RATIO:.0%} 说明查证没做实，别把「待实机」当免检通道"
        )

    print("\n[未判项] 以下归人工审核点，机器不判：")
    for item in UNJUDGED:
        print(f"  - {item}")

    if args.report is not None:
        label = args.module or project.name
        out = Path(args.report) if args.report else (project / REPORT_ROOT / f"{label}-可达性核查.md")
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(render_report(rows, stats, label), encoding="utf-8", newline="\n")
        print(f"\n[报告] {out}")

    if args.json:
        p = Path(args.json)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(
            json.dumps({"errors": errs, "stats": dict(stats), "rows": rows}, ensure_ascii=False, indent=2),
            encoding="utf-8",
            newline="\n",
        )
        print(f"[json] {p}")

    return 1 if errs else 0


if __name__ == "__main__":
    raise SystemExit(main())
