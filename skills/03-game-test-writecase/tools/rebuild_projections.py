# -*- coding: utf-8 -*-
"""
投影物重算：把「能被上游机械推出」的产物一律当成只读投影重建。

三层投影链（方向唯一，禁止反向）：
  测试点分析 md  --1--> 骨架 JSON --2--> 完整 JSON 前 6 字段 --3--> Excel 10 列

语义相邻层（框架表 → 知识库 → 测试点分析）不在本脚本职责内——那三层要重读
策划案/配置表做语义分析，没有机械推导关系，靠 check_crosslayer.py 发现。

用法：
  python rebuild_projections.py --project .                      # 全量重算
  python rebuild_projections.py --project . --check-only          # 只比不写（漂移检测）
  python rebuild_projections.py --project . --module 战斗系统 --only skeleton
  python rebuild_projections.py --project . --migrate-md          # 一次性迁移 F 类 md 格式

退出码：0 一致/已重建；1 有差异或错误；2 环境问题（文件占用等）
"""

from __future__ import annotations

import argparse
import re
import shutil
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, str(Path(__file__).resolve().parent))

import projection_io as pio  # noqa: E402

# ---------------- 路径约定 ----------------

ANALYSIS_ROOT = "02-测试分析"
CASE_ROOT = "03-测试用例"
JSON_ROOT = "json合集"
SKELETON_SUFFIX = "-骨架.json"

# ---------------- 测试点分析 md 解析 ----------------

SUB_RE = re.compile(r"^###\s*子系统\s*[：:]\s*(.+?)\s*$")
MOD_RE = re.compile(r"^###\s*功能模块\s*[：:]\s*(.+?)\s*$")
TP_RE = re.compile(r"^####\s+([A-Za-z]{2,4}-\d{2,3}-[FTL]\d{2,3}(?:-\d{2,3})*)\s*[：:]\s*(.*)$")
PRIORITY_LINE_RE = re.compile(r"^\s*\*\*优先级\*\*\s*[：:]\s*(P[0-3])")
REMARK_LINE_RE = re.compile(r"^\s*\*\*备注\*\*\s*[：:]\s*(.*)$")
SOURCE_LINE_RE = re.compile(r"^\s*\*\*来源\*\*\s*[：:]\s*(.*)$")
# 落点 / 起点 / 可达 / 证据（闸5、闸6；落点与起点只注入骨架备注，可达与证据只留 md）
LANDING_LINE_RE = re.compile(r"^\s*\*\*落点\*\*\s*[：:]\s*(.*)$")
ORIGIN_LINE_RE = re.compile(r"^\s*\*\*起点\*\*\s*[：:]\s*(.*)$")
REACH_LINE_RE = re.compile(r"^\s*\*\*可达\*\*\s*[：:]\s*(.*)$")
EVIDENCE_LINE_RE = re.compile(r"^\s*\*\*证据\*\*\s*[：:]\s*(.*)$")
REACH_VALUES = ("可达", "断链", "待实机")
# 维度行：- `GM-01-F01-01`："正向-..." / - `GM-01-F01-02`（P1）："边界-..." / - `ZX-01-L01-01-00`：正向-...
BULLET_ID_RE = re.compile(
    r"^\s*[-*]\s*`([A-Za-z]{2,4}-\d{2,3}-[FTL]\d{2,3}(?:-\d{2,3})+)`\s*"
    r"(?:[（(]\s*(P[0-3])\s*[）)])?\s*[：:]?\s*(.*)$"
)
# 无 ID 的裸维度行（迁移前 F 类形态）：- 正向（基准：金币=N）
BULLET_BARE_RE = re.compile(r"^\s*[-*]\s+(?!`)(\S.*)$")
# 标题里的优先级注记：#### GM-01-F01：购买消耗品（P0）
HEAD_PRIORITY_RE = re.compile(r"[（(]\s*(P[0-3])\s*[）)]\s*$")
# 子系统标题里的缩写：### 子系统：购买系统（GM）
ABBR_TAIL_RE = re.compile(r"[（(]\s*([A-Za-z]{2,4})\s*[）)]\s*$")


def testpoint_key(case_id: str) -> str:
    """用例 ID → 所属测试点 ID（前 3 段）。F/T/L 三类通用。"""
    return "-".join(case_id.split("-")[:3])


def strip_quotes(text: str) -> str:
    text = text.strip()
    for left, right in (("“", "”"), ('"', '"'), ("「", "」"), ("‘", "’"), ("'", "'")):
        if len(text) >= 2 and text.startswith(left) and text.endswith(right):
            return text[1:-1].strip()
    return text


@dataclass
class TestPoint:
    tp_id: str
    name: str
    module: str = ""
    # 子系统必须挂在测试点上：一个 md 可以跨多个 ### 子系统 块（排序规则允许），
    # 用文档级单值会让所有测试点都落到最后一个子系统目录里
    subsystem: str = ""
    subsystem_abbr: str = ""
    priority: str = ""
    remarks: list[str] = field(default_factory=list)
    source: str = ""
    # 闸5 / 闸6：落点与起点只注入骨架备注（阶段3 的输入）；可达与证据只留 md，不投影
    landing: str = ""
    origin: str = ""
    reach: str = ""
    evidence: str = ""
    # 同名行重复出现（落点/起点/可达/证据各只允许一行）：记下来供机检报错
    dup_lines: list[str] = field(default_factory=list)
    line_no: int = 0
    bullets: list[tuple[str, str, str]] = field(default_factory=list)  # (case_id, 验证目标, 行优先级)
    bare_bullets: list[tuple[int, str]] = field(default_factory=list)  # (行号, 原文) — 迁移用


@dataclass
class AnalysisDoc:
    path: Path
    system_module: str
    subsystem: str = ""
    subsystem_abbr: str = ""
    testpoints: list[TestPoint] = field(default_factory=list)
    # 同一个测试点 ID 在文档里出现多次（跨块重复定义 → 后者静默覆盖前者）
    dup_testpoints: list[str] = field(default_factory=list)

    @property
    def module_dir_name(self) -> str:
        """03-测试用例/json合集/{系统模块}/{子系统名称-子系统缩写}/（文档最后一个子系统的，仅作兜底）"""
        if self.subsystem and self.subsystem_abbr:
            return f"{self.subsystem}-{self.subsystem_abbr}"
        return self.subsystem or self.path.stem


def subsystem_dir_name(subsystem: str, abbr: str, fallback: str = "") -> str:
    """{子系统名称}-{子系统缩写}；缺缩写时退回子系统名，再退回兜底。"""
    if subsystem and abbr:
        return f"{subsystem}-{abbr}"
    return subsystem or fallback


def _split_module_title(raw: str) -> str:
    """功能模块标题去掉尾部的（KS-01，P0）注记，保留耦合箭头【→X】。"""
    title = HEAD_PRIORITY_RE.sub("", raw).strip()
    title = re.sub(r"[（(]\s*[A-Za-z]{2,4}-\d{2,3}[^）)]*[）)]\s*$", "", title).strip()
    return title or raw.strip()


def read_text_smart(path: Path) -> str:
    """读 md：utf-8-sig 优先，失败回退 gbk/gb18030；都不行抛带文件名的可读错误。"""
    if path.is_dir():
        raise IsADirectoryError(f"{path} 是目录，不是测试点分析文件")
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise UnicodeDecodeError("utf-8/gb18030", raw, 0, min(len(raw), 1), f"{path.name} 既不是 UTF-8 也不是 GB 编码")


def parse_analysis_md(path: Path) -> AnalysisDoc:
    lines = read_text_smart(path).splitlines()
    doc = AnalysisDoc(path=path, system_module=path.parent.name)
    cur_tp: TestPoint | None = None
    cur_module = ""
    cur_subsystem = ""
    cur_abbr = ""
    in_function_section = False

    for idx, line in enumerate(lines, start=1):
        level2 = re.match(r"^##\s+(.+)$", line)
        if level2:
            title = level2.group(1)
            in_function_section = ("测试点" in title) or ("功能测试点" in title)
            cur_tp = None
            continue

        sub = SUB_RE.match(line)
        if sub:
            raw = sub.group(1).strip()
            abbr = ABBR_TAIL_RE.search(raw)
            cur_abbr = abbr.group(1).upper() if abbr else ""
            cur_subsystem = ABBR_TAIL_RE.sub("", raw).strip() or raw
            doc.subsystem_abbr = cur_abbr or doc.subsystem_abbr
            doc.subsystem = cur_subsystem
            cur_tp = None
            continue

        mod = MOD_RE.match(line)
        if mod:
            cur_module = _split_module_title(mod.group(1))
            cur_tp = None
            continue

        tp = TP_RE.match(line)
        if tp and in_function_section:
            tp_id, rest = tp.group(1), tp.group(2).strip()
            prio = HEAD_PRIORITY_RE.search(rest)
            priority = prio.group(1) if prio else ""
            name = HEAD_PRIORITY_RE.sub("", rest).strip() or rest
            _seen = {t.tp_id for t in doc.testpoints}
            if tp_id in _seen:
                doc.dup_testpoints.append(tp_id)
            cur_tp = TestPoint(
                tp_id=tp_id,
                name=name,
                module=cur_module,
                subsystem=cur_subsystem,
                subsystem_abbr=cur_abbr,
                priority=priority,
                line_no=idx,
            )
            doc.testpoints.append(cur_tp)
            continue

        if cur_tp is None:
            continue

        src = SOURCE_LINE_RE.match(line)
        if src:
            cur_tp.source = src.group(1).strip()
            continue
        landing = LANDING_LINE_RE.match(line)
        if landing:
            value = landing.group(1).strip()
            if cur_tp.landing:
                cur_tp.dup_lines.append(f"落点「{cur_tp.landing}」→「{value}」")
            cur_tp.landing = value
            continue
        origin = ORIGIN_LINE_RE.match(line)
        if origin:
            value = origin.group(1).strip()
            if cur_tp.origin:
                cur_tp.dup_lines.append(f"起点「{cur_tp.origin}」→「{value}」")
            cur_tp.origin = value
            continue
        reach = REACH_LINE_RE.match(line)
        if reach:
            value = reach.group(1).strip()
            if cur_tp.reach:
                cur_tp.dup_lines.append(f"可达「{cur_tp.reach}」→「{value}」")
            cur_tp.reach = value
            continue
        evidence = EVIDENCE_LINE_RE.match(line)
        if evidence:
            value = evidence.group(1).strip()
            if cur_tp.evidence:
                cur_tp.dup_lines.append(f"证据「{cur_tp.evidence}」→「{value}」")
            cur_tp.evidence = value
            continue
        rm = REMARK_LINE_RE.match(line)
        if rm:
            body = rm.group(1).strip()
            if body:
                cur_tp.remarks.extend(x.strip() for x in re.split(r"[；;]|\n", body) if x.strip())
            continue
        prio_line = PRIORITY_LINE_RE.match(line)
        if prio_line:
            cur_tp.priority = cur_tp.priority or prio_line.group(1)
            continue

        identified = BULLET_ID_RE.match(line)
        if identified:
            cur_tp.bullets.append(
                (identified.group(1).strip(), strip_quotes(identified.group(3)), identified.group(2) or "")
            )
            continue

        bare = BULLET_BARE_RE.match(line)
        if bare and not line.strip().startswith("**"):
            text = bare.group(1).strip()
            if text.startswith(("维度", "说明")):
                continue
            cur_tp.bare_bullets.append((idx, text))
            continue

    return doc


# ---------------- 骨架构建 ----------------

@dataclass
class SkeletonGroup:
    """一个 3 段测试点对应的骨架文件内容 + 它自己的子系统归属。"""
    tp_key: str
    subsystem: str
    subsystem_abbr: str
    module: str
    name: str
    rows: list[dict] = field(default_factory=list)

    @property
    def dir_name(self) -> str:
        return subsystem_dir_name(self.subsystem, self.subsystem_abbr)


def _has_prefix(item: str, label: str) -> bool:
    """备注项是否已带某个投射前缀——半角冒号也算，否则会注入出两条落点。"""
    head = item.replace(":", "：").replace("∶", "：").strip()
    return head.startswith(f"{label}：")


def inject_reach_remarks(remarks: list[str], landing: str, origin: str, reach: str = "", evidence: str = "") -> list[str]:
    """把落点 / 起点 / 待实机缺口注入**骨架**备注：`落点：` / `起点：` / `可达待实机：`。

    落点与起点是 md ↔ 骨架 的接口数据（阶段3 据此写测试步骤），由
    `merge_phase2_remarks()` 在成品备注里剥掉，不进完整 JSON 与 Excel。
    已存在同名项则不覆盖——md 的显式声明优先。
    不用 `观测面：` 承载落点：两者共存时会互相顶掉（一个测试点既有观测面又有落点是常态）。
    `待实机` 必须把缺口带进交付物（闸6），否则执行者拿不到"去实机核什么"。
    """
    out = list(remarks)
    if landing and not any(_has_prefix(x, "落点") for x in out):
        out.append(f"落点：{landing}")
    if origin and not any(_has_prefix(x, "起点") for x in out):
        out.append(f"起点：{origin}")
    if reach.strip() == "待实机" and not any(_has_prefix(x, "可达待实机") for x in out):
        gap = _gap_summary(evidence)
        out.append(f"可达待实机：{gap}" if gap else "可达待实机：查证未取到证据")
    return out


REACH_REMARK_PREFIXES = ("落点", "起点", "可达待实机")
# 上者中要进交付物的：只有闸6 的缺口（执行者要知道"去实机核什么"）。落点/起点 只留在骨架。
DELIVERY_REMARK_PREFIXES = ("可达待实机",)


def _gap_summary(evidence: str, limit: int = 20) -> str:
    """把「缺X跳，已排除…」压成 ≤limit 字的缺口摘要（备注单条 ≤30 字）。

    只在「缺」字之后取，避免把"已排除线索"当成缺口（证据写在前面时按第一句切会取反）。
    """
    text = evidence.strip()
    if not text:
        return ""
    idx = text.find("缺")
    seg = text[idx:] if idx >= 0 else text
    seg = re.split(r"[，,；;。]", seg, maxsplit=1)[0].strip()
    seg = re.sub(r"^缺", "", seg).strip()
    seg = re.sub(r"[「」『』\"“”]", "", seg).strip()
    if not seg or seg.startswith("跳"):
        return ""
    return seg[:limit]


def build_skeleton_cases(doc: AnalysisDoc) -> dict[str, SkeletonGroup]:
    """
    md → {3段测试点ID: SkeletonGroup}。

    分组键固定取前 3 段（`testpoint_key`）：模板允许 T 类在测试点下再写
    `#### {缩写}-{模块}-T{序号}-001：{实例名}` 子块，那些 4 段标题是**同一个测试点**的
    实例子块，不是一个新测试点。按 4 段建文件会违反「一个测试点一个骨架文件」。

    优先级与备注按**测试点**继承：子块自己没写就沿用父测试点（3 段那条）的——
    父通常写在子块之前，但不能假设顺序，所以先扫一遍。
    """
    # 第一遍：收集每个测试点的优先级 / 备注 / 名称（3 段那条优先）
    tp_meta: dict[str, dict] = {}
    for tp in doc.testpoints:
        key = testpoint_key(tp.tp_id)
        meta = tp_meta.setdefault(
            key,
            {
                "priority": "",
                "remarks": [],
                "name": "",
                "module": "",
                "landing": "",
                "origin": "",
                "reach": "",
                "evidence": "",
            },
        )
        is_parent = len(tp.tp_id.split("-")) <= 3
        if tp.priority and (is_parent or not meta["priority"]):
            meta["priority"] = tp.priority
        if tp.remarks and not meta["remarks"]:
            meta["remarks"] = list(tp.remarks)
        if tp.name and (is_parent or not meta["name"]):
            if is_parent or not meta["name"]:
                meta["name"] = tp.name
        if tp.module and not meta["module"]:
            meta["module"] = tp.module
        # 落点 / 起点 / 可达 / 证据：父（3 段）优先，子块没写就沿用
        if tp.landing and (is_parent or not meta["landing"]):
            meta["landing"] = tp.landing
        if tp.origin and (is_parent or not meta["origin"]):
            meta["origin"] = tp.origin
        if tp.reach and (is_parent or not meta["reach"]):
            meta["reach"] = tp.reach
        if tp.evidence and (is_parent or not meta["evidence"]):
            meta["evidence"] = tp.evidence

    grouped: dict[str, SkeletonGroup] = {}
    for tp in doc.testpoints:
        key = testpoint_key(tp.tp_id)
        meta = tp_meta[key]
        group = grouped.get(key)
        if group is None:
            group = SkeletonGroup(
                tp_key=key,
                subsystem=tp.subsystem,
                subsystem_abbr=tp.subsystem_abbr,
                module=meta["module"] or tp.module,
                name=meta["name"] or tp.name,
            )
            grouped[key] = group
        else:
            if len(tp.tp_id.split("-")) <= 3 and tp.name:
                group.name = tp.name
            if not group.module:
                group.module = tp.module
        for case_id, target, row_priority in tp.bullets:
            group.rows.append(
                {
                    "测试用例ID": case_id,
                    "优先级": row_priority or tp.priority or meta["priority"] or "",
                    "子系统": tp.subsystem or doc.subsystem,
                    "功能模块": tp.module or group.module,
                    "测试点": group.name or tp.name,
                    "用例维度-验证目标": target,
                    "前置条件": [],
                    "测试步骤": [],
                    "预期结果": [],
                    "备注": inject_reach_remarks(
                        list(tp.remarks) or list(meta["remarks"]),
                        tp.landing or meta["landing"],
                        tp.origin or meta["origin"],
                        tp.reach or meta["reach"],
                        tp.evidence or meta["evidence"],
                    ),
                }
            )

    for key, group in list(grouped.items()):
        if not group.rows:
            grouped.pop(key)
            continue
        group.rows.sort(key=lambda r: _case_sort_key(r["测试用例ID"]))
        # 同一测试点下的行若跨了子系统（异常写法），以第一行为准，保持文件单一归属
        first_sub = group.rows[0]["子系统"]
        first_mod = group.rows[0]["功能模块"]
        for row in group.rows:
            row["子系统"] = first_sub
            row["功能模块"] = first_mod
        if first_sub:
            group.subsystem = first_sub
    return grouped


def _case_sort_key(case_id: str):
    """按 ID 数字段排序（F 4 段 / T 5 段 / L 5 段）。"""
    parts = case_id.split("-")
    key = []
    for part in parts:
        m = re.match(r"^([FTL]?)(\d+)$", part)
        if m:
            key.append(m.group(1))
            key.append(int(m.group(2)))
        else:
            key.append(part)
    return key


def skeleton_dir(project: Path, doc: AnalysisDoc, group: SkeletonGroup | None = None) -> Path:
    """骨架目录：按**测试点自己的**子系统算，缺省退回文档最后出现的子系统。"""
    if group is not None:
        dir_name = group.dir_name
    else:
        dir_name = doc.module_dir_name
    return project / CASE_ROOT / JSON_ROOT / doc.system_module / dir_name


def skeleton_path(
    project: Path, doc: AnalysisDoc, tp_id: str, group: SkeletonGroup | None = None
) -> Path:
    return skeleton_dir(project, doc, group) / f"{tp_id}{SKELETON_SUFFIX}"


def find_skeleton_file(project: Path, doc: AnalysisDoc, tp_id: str) -> Path | None:
    """在 `json合集/{系统模块}/` 下按文件名找骨架（不猜子系统目录）。

    迁移时要靠它：裸维度行的测试点算不出子系统，只能按文件名定位既有骨架。
    """
    base = project / CASE_ROOT / JSON_ROOT / doc.system_module
    if base.exists():
        for hit in sorted(base.rglob(f"{tp_id}{SKELETON_SUFFIX}")):
            return hit
    other = project / CASE_ROOT / JSON_ROOT
    if other.exists():
        for hit in sorted(other.rglob(f"{tp_id}{SKELETON_SUFFIX}")):
            return hit
    return None


# ---------------- 分析文档发现 ----------------

def discover_analyses(project: Path, module: str | None = None) -> list[Path]:
    root = project / ANALYSIS_ROOT
    if not root.exists():
        return []
    pattern = "*-测试点分析.md"
    # rglob 会匹配到同名目录；只留文件，否则后续 read_text 抛 IsADirectoryError
    paths = sorted(p for p in root.rglob(pattern) if p.is_file())
    if module:
        paths = [p for p in paths if module in p.parts]
    return paths


def discover_full_jsons(project: Path, module: str | None = None) -> list[Path]:
    root = project / CASE_ROOT / JSON_ROOT
    if not root.exists():
        return []
    paths = []
    for p in sorted(root.rglob("*.json")):
        if p.name.endswith(SKELETON_SUFFIX):
            continue
        if module and module not in p.parts:
            continue
        paths.append(p)
    return paths


# ---------------- 三个投影步骤 ----------------

def _duplicate_ids(rows: list[dict]) -> list[str]:
    """同一份产物内重复出现的测试用例ID（重复定义会产出重复用例）。"""
    seen: dict[str, int] = {}
    for row in rows:
        cid = str(row.get("测试用例ID", "")).strip()
        if not cid:
            continue
        seen[cid] = seen.get(cid, 0) + 1
    return sorted({cid for cid, n in seen.items() if n > 1})


def rebuild_skeletons(project: Path, docs: list[Path], check_only: bool) -> tuple[int, list[str]]:
    problems: list[str] = []
    changed = 0
    for md in docs:
        doc = parse_analysis_md(md)
        rel = md.relative_to(project)

        # 旧格式拦截：裸维度行（- 正向（基准：金币=N））没有用例ID与原句，投影不出骨架。
        # 静默跳过会让用户以为一致，实际 F 类整类没被同步——直接报错指向迁移。
        legacy = [tp for tp in doc.testpoints if tp.bare_bullets]
        if legacy:
            total = sum(len(tp.bare_bullets) for tp in legacy)
            names = "、".join(tp.tp_id for tp in legacy[:5])
            problems.append(
                f"[旧格式] {rel}：{len(legacy)} 个测试点共 {total} 行维度没有用例ID与原文"
                f"（{names}{'…' if len(legacy) > 5 else ''}）——骨架无法从这些行投影。"
                f"先跑 rebuild_projections.py --migrate-md 迁移格式，再重试"
            )
            continue

        grouped = build_skeleton_cases(doc)
        if not grouped:
            continue

        # 重复用例ID：同一测试点在 md 里被定义两次（或同一 ID 写了两次）→ 会产重复用例
        for tp_id, group in grouped.items():
            dups = _duplicate_ids(group.rows)
            if dups:
                problems.append(
                    f"[重复用例ID] {rel} 测试点 {tp_id}：{len(dups)} 个 ID 重复出现"
                    f"（{'、'.join(dups[:5])}{'…' if len(dups) > 5 else ''}）"
                    f"——通常是 md 里把同一测试点或同一维度行写了两遍"
                )

        # 按目录收集已知文件名，逐目录做孤儿检查（一个 md 可跨多个子系统目录）
        known_by_dir: dict[Path, set[str]] = {}
        md_tp_ids = set(grouped)

        for tp_id, group in grouped.items():
            expected = group.rows
            target = skeleton_path(project, doc, tp_id, group)
            known_by_dir.setdefault(target.parent, set()).add(target.name)
            if not target.exists():
                if check_only:
                    problems.append(f"[骨架缺失] {target.relative_to(project)}（测试点 {tp_id} 在 md 中有行，骨架不存在）")
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    pio.dump_cases(target, expected)
                    print(f"  + 新建骨架 {target.relative_to(project)}（{len(expected)} 行）")
                    changed += 1
                continue
            actual = pio.read_cases(target)
            if pio.cases_equal(actual, expected):
                continue
            if check_only:
                problems.append(_describe_skeleton_drift(target, actual, expected, project))
            else:
                pio.dump_cases(target, expected)
                print(f"  ~ 重算骨架 {target.relative_to(project)}（{len(expected)} 行）")
                changed += 1

        # md 有测试点但骨架目录里多出的文件 → 孤儿。
        # 两种成因文案不同：md 里已无该测试点 vs 该测试点存在但被放到了别的子系统目录。
        for out_dir, known in known_by_dir.items():
            if not out_dir.exists():
                continue
            for stray in sorted(out_dir.glob(f"*{SKELETON_SUFFIX}")):
                if stray.name in known:
                    continue
                tp_id = stray.name[: -len(SKELETON_SUFFIX)]
                if tp_id in md_tp_ids:
                    want = skeleton_path(project, doc, tp_id, grouped[tp_id])
                    problems.append(
                        f"[骨架位置错] {stray.relative_to(project)}：测试点 {tp_id} 仍在 md 中，"
                        f"但骨架放错了子系统目录，应在 {want.relative_to(project)}"
                    )
                else:
                    problems.append(
                        f"[孤儿骨架] {stray.relative_to(project)}：该测试点在本模块 md 中已不存在"
                    )
    return changed, problems


def _describe_skeleton_drift(target: Path, actual: list[dict], expected: list[dict], project: Path) -> str:
    rel = target.relative_to(project)
    if len(actual) != len(expected):
        return f"[骨架漂移] {rel}：现有 {len(actual)} 行，应为 {len(expected)} 行"
    diffs = []
    for a, e in zip(actual, expected):
        for key in pio.SKELETON_KEYS:
            if a.get(key) != e.get(key):
                diffs.append(f"{e.get('测试用例ID')}「{key}」现有={a.get(key)!r} 应为={e.get(key)!r}")
    head = f"[骨架漂移] {rel}：{len(diffs)} 处字段不同"
    return head + ("：" + "；".join(diffs[:5]) + ("…" if len(diffs) > 5 else "") if diffs else "")


def merge_phase2_remarks(full_remarks: list[str], skel_remarks: list[str]) -> list[str]:
    """备注半可写：`可达待实机` 从骨架回填，其余（阶段3 展开的）保留。

    落点 / 起点 只活在 md 与骨架——它们是阶段3 的输入，不是交付内容：成品里一律剥掉，
    存量里已写进去的也由这一步洗掉。
    与 change-routing.md「备注：阶段2 的标记来自 md（会被覆盖）；阶段3 展开的部分保留」一致。
    """
    kept = [x for x in (full_remarks or []) if not any(_has_prefix(x, p) for p in REACH_REMARK_PREFIXES)]
    injected = [x for x in (skel_remarks or []) if any(_has_prefix(x, p) for p in DELIVERY_REMARK_PREFIXES)]
    return kept + injected


def rebuild_phase2_fields(project: Path, module: str | None, check_only: bool) -> tuple[int, list[str]]:
    """完整 JSON 前 6 字段从骨架覆盖；备注里的阶段2 投射项也覆盖，后 3 字段与其余备注不动。"""
    problems: list[str] = []
    changed = 0
    for full in discover_full_jsons(project, module):
        skel = full.with_name(full.stem + SKELETON_SUFFIX)
        if not skel.exists():
            continue  # 无骨架对应（历史遗留/非标准文件）——check_crosslayer 报孤儿
        skel_cases = pio.index_by_id(pio.read_cases(skel))
        full_cases = pio.read_cases(full)
        dups = _duplicate_ids(full_cases)
        if dups:
            problems.append(
                f"[重复用例ID] {full.relative_to(project)}：{len(dups)} 个 ID 重复"
                f"（{'、'.join(dups[:5])}{'…' if len(dups) > 5 else ''}）——一个 ID 只能有一行"
            )
        # 骨架有行、完整用例没有 → 阶段3 没把该行展开（骨架行数 = 用例行数是硬约定）
        full_ids = {str(c.get("测试用例ID", "")).strip() for c in full_cases}
        not_expanded = [cid for cid in skel_cases if cid and cid not in full_ids]
        if not_expanded:
            problems.append(
                f"[用例未展开] {full.relative_to(project)}：{len(not_expanded)} 个骨架行在完整用例里没有对应行"
                f"（{'、'.join(not_expanded[:5])}{'…' if len(not_expanded) > 5 else ''}）"
                f"——阶段3 未跑完或该行被误删，骨架行数 = 用例行数"
            )
        touched = []
        for case in full_cases:
            cid = str(case.get("测试用例ID", "")).strip()
            ref = skel_cases.get(cid)
            if ref is None:
                continue
            for key in pio.SKELETON_KEYS:
                if case.get(key) != ref.get(key):
                    touched.append(f"{cid}「{key}」")
                    case[key] = ref.get(key)
            merged = merge_phase2_remarks(case.get("备注") or [], ref.get("备注") or [])
            if merged != (case.get("备注") or []):
                touched.append(f"{cid}「备注」")
                case["备注"] = merged
        if not touched:
            continue
        if check_only:
            problems.append(
                f"[前6字段漂移] {full.relative_to(project)}：{len(touched)} 处与骨架不一致"
                f"（{'；'.join(touched[:5])}{'…' if len(touched) > 5 else ''}）"
            )
        else:
            pio.dump_cases(full, full_cases)
            print(f"  ~ 覆盖前6字段 {full.relative_to(project)}（{len(touched)} 处）")
            changed += 1
    return changed, problems


def rebuild_excel(project: Path, module: str | None, check_only: bool) -> tuple[int, list[str]]:
    """Excel 10 列从 JSON 重算；12 个执行列从旧文件回填。

    粒度是**系统模块**（`json合集/{系统模块}/` 整目录聚合 → `03-测试用例/{系统模块}.xlsx`），
    不是一个子系统一个文件——与阶段3 步骤9.5 的导出命令同一口径。
    """
    problems: list[str] = []
    changed = 0
    json_root = project / CASE_ROOT / JSON_ROOT
    if not json_root.exists():
        return 0, problems

    from export_testcases_xlsx import JsonToFormattedXlsx  # 延迟导入：避免无依赖时本模块不可用

    modules = [module] if module else sorted(p.name for p in json_root.iterdir() if p.is_dir())
    out_root = project / CASE_ROOT
    for mod in modules:
        mod_dir = json_root / mod
        if not mod_dir.exists() or not any(mod_dir.rglob("*.json")):
            continue
        tmp_dir = Path(tempfile.mkdtemp(prefix="rebuild-xlsx-"))
        try:
            conv = JsonToFormattedXlsx(
                str(mod_dir),
                output_dir=tmp_dir,
                project_root=project,
                enable_exec_backfill=not check_only,
                exec_source_dir=out_root,
            )
            conv.aggregate_all(mode="both")
        except Exception as exc:  # noqa: BLE001
            problems.append(f"[Excel 重算失败] {mod_dir.relative_to(project)}: {exc}")
            shutil.rmtree(tmp_dir, ignore_errors=True)
            continue

        for produced, existing in (
            (tmp_dir / f"{mod}.xlsx", out_root / f"{mod}.xlsx"),
            (tmp_dir / f"{mod}-平铺.xlsx", out_root / f"{mod}-平铺.xlsx"),
        ):
            if not produced.exists():
                continue
            if check_only:
                if not existing.exists():
                    problems.append(f"[Excel 缺失] {existing.relative_to(project)}（JSON 已有用例但未导出）")
                    continue
                diffs = pio.diff_sheets(existing, produced, pio.EXCEL_CASE_COLS)
                if diffs:
                    problems.append(
                        f"[Excel 漂移] {existing.relative_to(project)}：{len(diffs)} 处差异\n      "
                        + "\n      ".join(diffs[:10])
                    )
            else:
                shutil.copyfile(produced, existing)
                print(f"  ~ 重算 Excel {existing.relative_to(project)}")
                changed += 1
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return changed, problems


# ---------------- 迁移：把 F 类 md 维度行升级为带 ID 的严格形态 ----------------

def migrate_md(project: Path, docs: list[Path], write: bool) -> list[str]:
    problems: list[str] = []
    for md in docs:
        doc = parse_analysis_md(md)
        lines = md.read_text(encoding="utf-8-sig").splitlines()
        replacements: dict[int, str] = {}
        grouped = build_skeleton_cases(doc)

        for tp in doc.testpoints:
            if not tp.bare_bullets:
                continue
            # 只用 F 类动手：T/L 旧格式本来就带 ID；T 类测试点下常有一句说明性裸行
            # （"- 遍历所有实例…"），按行数对不齐会误报冲突
            if not re.match(r"^[A-Za-z]{2,4}-\d{2,3}-F\d{2,3}$", tp.tp_id):
                continue
            group = grouped.get(testpoint_key(tp.tp_id))
            skel_file = find_skeleton_file(project, doc, tp.tp_id)
            if skel_file is None:
                problems.append(
                    f"[迁移跳过] {md.relative_to(project)} 测试点 {tp.tp_id}：无骨架文件，"
                    f"{len(tp.bare_bullets)} 行裸维度无法回填 ID 与原句"
                )
                continue
            skel = pio.read_cases(skel_file)
            skel.sort(key=lambda c: _case_sort_key(str(c.get("测试用例ID", ""))))
            if len(skel) != len(tp.bare_bullets):
                problems.append(
                    f"[迁移冲突] {md.relative_to(project)} 测试点 {tp.tp_id}："
                    f"md 裸维度 {len(tp.bare_bullets)} 行 ≠ 骨架 {len(skel)} 行（不猜、不截断，需人工介入）"
                )
                continue
            for (lineno, _old), case in zip(tp.bare_bullets, skel):
                cid = str(case.get("测试用例ID", "")).strip()
                target = str(case.get("用例维度-验证目标", "")).strip()
                prio = str(case.get("优先级", "")).strip()
                # 行优先级与测试点级不同（维度降档）时写进行，否则沿测试点级
                tag = f"（{prio}）" if prio and prio != tp.priority else ""
                # 不加外层引号：qa-reader 的维度正则会把它当正文原样显示
                replacements[lineno] = f"- `{cid}`{tag}：{target}"

        if not replacements:
            continue
        for lineno, new_line in replacements.items():
            lines[lineno - 1] = new_line
        print(f"  ~ 迁移 {md.relative_to(project)}（{len(replacements)} 行）")
        if write:
            md.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return problems


# ---------------- CLI ----------------

def main() -> int:
    ap = argparse.ArgumentParser(
        description="重算投影物（骨架 JSON ← 测试点分析 md；完整 JSON 前6字段 ← 骨架；Excel 10列 ← JSON）"
    )
    ap.add_argument("--project", default=".", help="项目根目录（默认当前目录）")
    ap.add_argument("--module", help="只处理某个系统模块（目录名）")
    ap.add_argument(
        "--only",
        choices=["skeleton", "fields", "excel", "all"],
        default="all",
        help="只跑某一层（默认 all）",
    )
    ap.add_argument("--check-only", action="store_true", help="只比对不写盘；有差异 exit 1")
    ap.add_argument("--migrate-md", action="store_true", help="把裸维度行迁移成带用例ID与原句的形态")
    ap.add_argument("--dry-run", action="store_true", help="配合 --migrate-md：只打印不写盘")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    project = Path(args.project).resolve()
    if not project.exists():
        print(f"[错误] 项目目录不存在：{project}")
        return 2

    docs = discover_analyses(project, args.module)
    if not docs:
        print(f"[提示] 未找到 {ANALYSIS_ROOT}/**/*-测试点分析.md（模块={args.module or '全部'}）")
        if not args.migrate_md:
            return 0

    mode = "检查" if args.check_only else "重算"
    print(f"[{mode}] 项目={project} 模块={args.module or '全部'} 分析文档={len(docs)} 个")

    all_problems: list[str] = []

    if args.migrate_md:
        problems = migrate_md(project, docs, write=not args.dry_run)
        all_problems.extend(problems)
        for p in problems:
            print("  " + p)
        if args.dry_run:
            print("[dry-run] 未写盘")
        return 1 if problems else 0

    if args.only in ("skeleton", "all"):
        changed, problems = rebuild_skeletons(project, docs, args.check_only)
        all_problems.extend(problems)
        if not args.check_only:
            print(f"  骨架：重写 {changed} 个文件")

    if args.only in ("fields", "all"):
        changed, problems = rebuild_phase2_fields(project, args.module, args.check_only)
        all_problems.extend(problems)
        if not args.check_only:
            print(f"  前6字段：覆盖 {changed} 个文件")

    if args.only in ("excel", "all"):
        try:
            changed, problems = rebuild_excel(project, args.module, args.check_only)
            all_problems.extend(problems)
            if not args.check_only:
                print(f"  Excel：重写 {changed} 个文件")
        except ImportError as exc:
            print(f"[提示] 跳过 Excel 层（缺依赖）：{exc}")

    if all_problems:
        print(f"\n[不一致] {len(all_problems)} 项：")
        for p in all_problems:
            print("  " + p)
        if any("[旧格式]" in p for p in all_problems):
            print(
                "\n修复：先迁移 md 格式再重算——\n"
                '  python rebuild_projections.py --project "<项目根>" --migrate-md --dry-run   # 先看改动\n'
                '  python rebuild_projections.py --project "<项目根>" --migrate-md            # 确认后写盘'
            )
        elif args.check_only:
            print("\n修复：去掉 --check-only 重跑，投影物会被源覆盖（手改投影物视为无效）。")
        return 1

    print("\n[一致] 投影物与源一致。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
