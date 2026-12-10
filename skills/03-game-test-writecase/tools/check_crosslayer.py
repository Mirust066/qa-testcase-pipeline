# -*- coding: utf-8 -*-
"""
跨层反查：确认「下游产物引用的上游行，在现行上游里确实存在且没变」。

与 rebuild_projections 的分工：
- rebuild 管**同一事实的副本**（骨架/前6字段/Excel）——能重算，所以能强制覆盖
- check 管**语义相邻层**（框架表 → 知识库 → 测试点分析）——不可重算，只能发现

五类检查：
  1 引用完整性   分析 md 的 (系统模块, 子系统, 功能模块) / 缩写是否还在框架表里
  2 测试单位     框架「测试单位」基名 ↔ 测试点类型（实例→T / 流程→L / 规则·空间→F）
  3 优先级锚点   子系统 P0 条数（提示，不阻断）
  4 投影漂移     委托 rebuild_projections 的值级比对
  5 框架行指纹   框架行变了但下游没跟 → 输出「受影响 + 待裁定」清单

用法：
  python check_crosslayer.py --project .                 # 全量检查
  python check_crosslayer.py --project . --module 战斗系统
  python check_crosslayer.py --project . --accept        # 人确认已同步后，刷新指纹快照

退出码：0 全过 / 1 有 error / 2 环境问题
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

sys.path.insert(0, str(Path(__file__).resolve().parent))

import rebuild_projections as rp  # noqa: E402

ANALYSIS_ROOT = "02-测试分析"
CASE_ROOT = "03-测试用例"
REPORT_ROOT = "04-审查报告"
FINGERPRINT_FILE = "框架行指纹.json"
FRAMEWORK_GLOB = "*_测试模块框架.md"

FRAMEWORK_COLS = ["系统模块", "子系统", "子系统缩写", "功能模块", "测试单位", "测试范围", "优先级", "状态"]
UNIT_BASE_RE = re.compile(r"^(实例|流程|规则|空间)")
# 测试单位基名 → 该模块「必须存在」的主测试点类型
UNIT_TO_TYPE = {"实例": "T", "流程": "L", "规则": "F", "空间": "F"}
ID_TYPE_RE = re.compile(r"^[A-Za-z]{2,4}-\d{2,3}-([FTL])\d{2,3}")
# 优先级锚点（principles 原则11：子系统约 5-15 条 P0）
P0_RANGE = (1, 15)


# ---------------- 框架表解析 ----------------

@dataclass
class FrameworkRow:
    system: str
    subsystem: str
    abbr: str
    module: str
    unit: str
    scope: str
    priority: str
    status: str

    @property
    def key(self) -> str:
        return f"{self.system}/{self.subsystem}/{self.module}"

    def fingerprint(self) -> str:
        # 只取「改了就会让下游过期」的列：缩写影响 ID 前缀，单位影响测试点形态，
        # 范围/优先级/状态影响用例取舍。系统/子系统/功能模块本身是键，不参与。
        payload = "|".join([self.abbr, self.unit, self.scope, self.priority, self.status])
        return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:16]


def find_framework(project: Path) -> Path | None:
    hits = sorted(project.glob(FRAMEWORK_GLOB))
    return hits[0] if hits else None


def parse_framework(path: Path) -> list[FrameworkRow]:
    """解析总览表（8 列）。表头行决定列序；遇到非表格行结束。"""
    rows: list[FrameworkRow] = []
    header: list[str] | None = None
    index: dict[str, int] = {}
    for raw in path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        line = raw.strip()
        if not line.startswith("|"):
            if header is not None and rows:
                break
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if set("".join(cells)) <= set("-: "):
            continue
        if header is None:
            if "系统模块" in cells and "功能模块" in cells:
                header = cells
                index = {name: i for i, name in enumerate(cells)}
            continue
        def get(name: str) -> str:
            i = index.get(name)
            return cells[i].strip() if i is not None and i < len(cells) else ""
        abbr = get("子系统缩写").upper()
        module = get("功能模块")
        if not module:
            continue
        rows.append(
            FrameworkRow(
                system=get("系统模块"),
                subsystem=get("子系统"),
                abbr=abbr,
                module=module,
                unit=get("测试单位"),
                scope=get("测试范围"),
                priority=get("优先级"),
                status=get("状态"),
            )
        )
    return rows


# ---------------- 指纹快照 ----------------

def fingerprint_path(project: Path) -> Path:
    return project / REPORT_ROOT / FINGERPRINT_FILE


def load_snapshot(project: Path) -> dict | None:
    path = fingerprint_path(project)
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception:  # noqa: BLE001
        return None


def save_snapshot(project: Path, rows: list[FrameworkRow]) -> Path:
    path = fingerprint_path(project)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "_说明": "框架行指纹快照：框架行内容变了而下游产物没跟，check_crosslayer 据此列受影响清单。"
                 "确认下游已同步后跑 --accept 刷新。",
        "_指纹口径": "sha1(子系统缩写|测试单位|测试范围|优先级|状态)，键 = 系统模块/子系统/功能模块",
        "rows": {r.key: r.fingerprint() for r in rows},
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    return path


# ---------------- 下游引用反查 ----------------

def downstream_refs(project: Path, row: FrameworkRow) -> list[str]:
    """列出引用了该框架行的下游产物（分析 md / 知识库 / 用例目录）。"""
    refs: list[str] = []
    an_root = project / ANALYSIS_ROOT
    if an_root.exists():
        for md in an_root.rglob("*-测试点分析.md"):
            try:
                text = md.read_text(encoding="utf-8-sig", errors="replace")
            except Exception:  # noqa: BLE001
                continue
            if row.module and row.module in text and (not row.subsystem or row.subsystem in text):
                refs.append(str(md.relative_to(project)))
    json_root = project / CASE_ROOT / "json合集"
    if json_root.exists():
        for d in json_root.rglob("*"):
            if d.is_dir() and row.subsystem and d.name.startswith(f"{row.subsystem}-"):
                refs.append(str(d.relative_to(project)))
    kb_root = project / "01-知识库"
    if kb_root.exists():
        for kb in kb_root.rglob("*-知识库.md"):
            try:
                text = kb.read_text(encoding="utf-8-sig", errors="replace")
            except Exception:  # noqa: BLE001
                continue
            if row.module and row.module in text:
                refs.append(str(kb.relative_to(project)))
    # 去重保序
    seen: set[str] = set()
    out: list[str] = []
    for r in refs:
        if r not in seen:
            seen.add(r)
            out.append(r)
    return out


# ---------------- 五类检查 ----------------

def check_references(project: Path, rows: list[FrameworkRow], module: str | None) -> list[str]:
    problems: list[str] = []
    by_triple = {(r.system, r.subsystem, r.module) for r in rows}
    by_subsystem = {r.subsystem: r for r in rows}
    abbrs = {r.abbr for r in rows if r.abbr}

    docs = rp.discover_analyses(project, module)
    if not docs:
        return problems

    for md in docs:
        doc = rp.parse_analysis_md(md)
        rel = md.relative_to(project)
        # 一个 md 可跨多个 ### 子系统 块，逐测试点用自己的子系统校验，不用文档级单值
        seen_subsystems: dict[str, str] = {}
        for tp in doc.testpoints:
            sub_name = tp.subsystem or doc.subsystem
            sub_abbr = tp.subsystem_abbr or doc.subsystem_abbr
            if sub_name:
                seen_subsystems.setdefault(sub_name, sub_abbr)

            if rows and sub_name and tp.module:
                triple = (doc.system_module, sub_name, tp.module)
                if triple not in by_triple:
                    same_sub = [r for r in rows if r.system == doc.system_module and r.subsystem == sub_name]
                    hint = ""
                    if same_sub:
                        hint = "（该子系统在框架表中的功能模块：" + "、".join(sorted({r.module for r in same_sub})) + "）"
                    problems.append(
                        f"[引用失效] {rel} 测试点 {tp.tp_id}：功能模块「{tp.module}」不在框架表 "
                        f"{doc.system_module}/{sub_name}/ 下{hint}"
                    )
            # ID 前缀 = 该测试点所属子系统的框架缩写
            for case_id, _target, _prio in tp.bullets:
                m = re.match(r"^([A-Za-z]{2,4})-", case_id)
                if m and abbrs and sub_name in by_subsystem:
                    expect = by_subsystem[sub_name].abbr
                    if expect and m.group(1).upper() != expect:
                        problems.append(
                            f"[缩写不一致] {rel} {case_id}：ID 前缀「{m.group(1)}」≠ 框架缩写「{expect}」"
                        )
                break  # 每个测试点查一行足够

        for sub_name, sub_abbr in seen_subsystems.items():
            if rows and sub_name not in by_subsystem:
                problems.append(
                    f"[引用失效] {rel}：子系统「{sub_name}」不在框架表中（框架改名/删除后下游未跟）"
                )
                continue
            fw_abbr = by_subsystem[sub_name].abbr if sub_name in by_subsystem else ""
            if sub_abbr and fw_abbr and sub_abbr.upper() != fw_abbr.upper():
                problems.append(
                    f"[缩写不一致] {rel}：子系统「{sub_name}」md 写「{sub_abbr}」，框架表为「{fw_abbr}」"
                )

        # 该子系统在 md 里确有用例行（应该有骨架）却没落盘目录 → 说明产物写错了地方
        # （典型症状：跨子系统 md 里所有骨架都堆进最后一个子系统目录）
        due_dirs: dict[Path, str] = {}
        for key, group in rp.build_skeleton_cases(doc).items():
            due_dirs.setdefault(
                project / rp.CASE_ROOT / rp.JSON_ROOT / doc.system_module / group.dir_name, key
            )
        for want_dir, key in due_dirs.items():
            if not want_dir.exists():
                actual = (
                    [d.name for d in want_dir.parent.iterdir() if d.is_dir()]
                    if want_dir.parent.exists()
                    else []
                )
                problems.append(
                    f"[目录缺失] {want_dir.relative_to(project)} 不存在（测试点 {key} 有行，"
                    f"骨架应落在这里；现有子系统目录：{'、'.join(actual) or '无'}）"
                )
    return problems


def check_unit_types(project: Path, rows: list[FrameworkRow], module: str | None) -> list[str]:
    problems: list[str] = []
    unit_by_module: dict[tuple[str, str], str] = {}
    for r in rows:
        m = UNIT_BASE_RE.match(r.unit or "")
        if m:
            unit_by_module[(r.subsystem, r.module)] = m.group(1)

    for md in rp.discover_analyses(project, module):
        doc = rp.parse_analysis_md(md)
        rel = md.relative_to(project)
        types_by_subsystem_module: dict[tuple[str, str], set[str]] = {}
        for tp in doc.testpoints:
            m = ID_TYPE_RE.match(tp.tp_id)
            kind = m.group(1) if m else ""
            sub_name = tp.subsystem or doc.subsystem
            types_by_subsystem_module.setdefault((sub_name, tp.module), set()).add(kind)
        for (sub_name, mod_name), kinds in types_by_subsystem_module.items():
            base = unit_by_module.get((sub_name, mod_name))
            if not base:
                continue
            expect = UNIT_TO_TYPE.get(base)
            if not expect:
                continue
            if kinds and expect not in kinds:
                problems.append(
                    f"[类型不符] {rel} 功能模块「{mod_name}」：框架测试单位为「{base}」，"
                    f"应有 {expect} 类测试点，实际为 {'/'.join(sorted(kinds))}"
                )
    return problems


def collect_priority_hints(project: Path, module: str | None) -> list[str]:
    hints: list[str] = []
    per_subsystem: dict[str, int] = {}
    for full in rp.discover_full_jsons(project, module):
        for case in rp.pio.read_cases(full):
            if str(case.get("优先级", "")).strip() == "P0":
                sub = str(case.get("子系统", "")).strip() or "（未标注子系统）"
                per_subsystem[sub] = per_subsystem.get(sub, 0) + 1
    low, high = P0_RANGE
    for sub, n in sorted(per_subsystem.items()):
        if n < low or n > high:
            hints.append(f"[优先级锚点] 子系统「{sub}」P0 共 {n} 条（参考区间 {low}–{high}）")
    return hints


def check_fingerprint(
    project: Path, rows: list[FrameworkRow], accept: bool
) -> tuple[list[str], list[str]]:
    """返回 (errors, infos)。errors = 框架行变了但下游可能没跟。"""
    errors: list[str] = []
    infos: list[str] = []
    if not rows:
        return errors, infos

    snapshot = load_snapshot(project)
    if snapshot is None:
        # 检查动作不建仓：首次快照要显式 --accept（由人确认「当前下游是对的」）
        if accept:
            path = save_snapshot(project, rows)
            infos.append(
                f"[首次建立] 已写入框架行指纹快照 {path.relative_to(project)}（{len(rows)} 行）"
            )
        else:
            infos.append(
                f"[首次建立待确认] 尚无 {REPORT_ROOT}/{FINGERPRINT_FILE}——"
                f"确认当前下游产物与框架一致后跑 --accept 建立基线，此后框架行变更才能列出受影响产物"
            )
        return errors, infos

    old: dict[str, str] = snapshot.get("rows", {}) or {}
    current = {r.key: r.fingerprint() for r in rows}
    row_by_key = {r.key: r for r in rows}

    changed = [k for k in current if k in old and old[k] != current[k]]
    added = [k for k in current if k not in old]
    removed = [k for k in old if k not in current]

    if not (changed or added or removed):
        infos.append("[框架行指纹] 与上次快照一致，下游无过期")
        return errors, infos

    errors.append(
        f"[框架行过期] {len(changed)} 改 / {len(added)} 增 / {len(removed)} 删 ——"
        f"确认下游已同步后跑 --accept 刷新快照"
    )
    for key in changed:
        row = row_by_key[key]
        refs = downstream_refs(project, row)
        errors.append(f"  · 改：{key}" + (f"（下游：{'；'.join(refs[:3])}）" if refs else "（未发现引用了它的下游产物）"))
    for key in added:
        errors.append(f"  · 增：{key}（新行：确认是否需要产知识库/测试点/用例）")
    for key in removed:
        parts = key.split("/")
        old_row = (
            FrameworkRow(system=parts[0], subsystem=parts[1], module=parts[2],
                         abbr="", unit="", scope="", priority="", status="")
            if len(parts) == 3
            else None
        )
        refs = downstream_refs(project, old_row) if old_row else []
        errors.append(f"  · 删：{key}" + (f"（下游仍在引用：{'；'.join(refs[:3])}）" if refs else ""))

    if accept:
        path = save_snapshot(project, rows)
        infos.append(f"[已刷新] 框架行指纹快照 → {path.relative_to(project)}")
        errors = []
    return errors, infos


# ---------------- 未判项（明确告知机器没兜住什么） ----------------

UNJUDGED = [
    "命名质量（子系统/功能模块/测试点起得好不好）",
    "拆并合理性（该不该拆成两个节点、该不该合并）",
    "语义归属（这条规则归这个子系统对不对）",
    "测试点取舍（该测的漏没漏、不该测的多没多）",
    "测试范围关键词是否覆盖了该模块的全部规则",
]


def main() -> int:
    ap = argparse.ArgumentParser(description="跨层反查：下游引用与框架行是否还对得上")
    ap.add_argument("--project", default=".", help="项目根目录")
    ap.add_argument("--module", help="只查某个系统模块")
    ap.add_argument("--accept", action="store_true", help="人确认已同步后刷新框架行指纹快照")
    ap.add_argument("--json", help="把结果写到指定 json 文件")
    ap.add_argument("--skip-projection", action="store_true", help="跳过投影漂移检查（只查语义层）")
    args = ap.parse_args()

    project = Path(args.project).resolve()
    if not project.exists():
        print(f"[错误] 项目目录不存在：{project}")
        return 2

    fw_path = find_framework(project)
    rows: list[FrameworkRow] = []
    if fw_path is None:
        print("[提示] 未找到 *_测试模块框架.md：跳过框架相关检查（只做投影漂移检查）")
    else:
        rows = parse_framework(fw_path)
        print(f"[框架] {fw_path.name}：{len(rows)} 行")

    errors: list[str] = []
    infos: list[str] = []

    if rows:
        errors += check_references(project, rows, args.module)
        errors += check_unit_types(project, rows, args.module)
        fp_errors, fp_infos = check_fingerprint(project, rows, args.accept)
        errors += fp_errors
        infos += fp_infos

    hints = collect_priority_hints(project, args.module)

    if not args.skip_projection:
        # 投影漂移复用 rebuild 的比对：--check-only 不写盘。
        # rebuild 的比对会走一遍导出（导出过程中会打日志），这里把它的 stdout 收进缓冲，
        # 只留最终结论——反查输出要保持可读。
        import contextlib
        import io

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            for only in ("skeleton", "fields"):
                _code, problems = (
                    rp.rebuild_skeletons(project, rp.discover_analyses(project, args.module), True)
                    if only == "skeleton"
                    else rp.rebuild_phase2_fields(project, args.module, True)
                )
                errors += problems
            try:
                _changed, problems = rp.rebuild_excel(project, args.module, True)
                errors += problems
            except ImportError as exc:
                infos.append(f"[跳过] Excel 层比对（缺依赖）：{exc}")

    for line in infos:
        print(f"  {line}")
    for line in hints:
        print(f"  {line}")

    print("\n[未判项] 以下归人工审核点，机器不判：")
    for item in UNJUDGED:
        print(f"  - {item}")

    if args.json:
        Path(args.json).write_text(
            json.dumps({"errors": errors, "infos": infos, "hints": hints, "unjuged": UNJUDGED},
                       ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    if errors:
        print(f"\n[不一致] {len(errors)} 项：")
        for line in errors:
            print(f"  {line}")
        return 1
    print("\n[一致] 上下游引用与框架行一致。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
