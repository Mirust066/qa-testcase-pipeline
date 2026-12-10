r"""
validate_table_md.py — 审核A 标准核对工具

用法：
    python validate_table_md.py <MD目录> [--source <源工作簿xlsx>] [--graph <dependency-graph.json>]

检查项（退出码 0=全部通过，1=存在硬性问题）：
1. 管道/行宽全量扫描（每张 MD 表所有行管道数一致，含 \| 转义语义）
2. 范围截断扫描（number 列字段说明范围 == 源数据实际 min/max，按 :g 口径）
3. 三源核对（源工作簿 Sheet ↔ MD frontmatter 溯源 ↔ 数据行数/列数）
4. 图谱一致性（files[] 覆盖、rows/columns/sourceHash 与 MD 实际一致）

由 05-临时脚本/audit_a_pipes.py、audit_a_range.py、audit_a2_lang_check.py 逻辑迁移合并而来。
审核A 流程约定：先跑本工具再下结论，工具通过是本机核对部分的前置条件。
"""

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

import pandas as pd
from openpyxl import load_workbook

from _shared import grid_to_header_data, read_sheet_grid, split_md_row
from convert_table_to_md import _escape_cell, _fmt_range


def _reconfigure_stdout() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


# ---------------------------------------------------------------------------
# MD 解析
# ---------------------------------------------------------------------------

def parse_frontmatter(text: str) -> dict[str, str]:
    """解析 frontmatter（来源/Sheet/转换时间/原始文件哈希）。"""
    fm: dict[str, str] = {}
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        return fm
    for l in lines[1:15]:
        l = l.rstrip()
        if l.strip() == "---":
            break
        if "：" in l:
            k, v = l.split("：", 1)
            fm[k.strip()] = v.strip()
    return fm


def _tables_in(text: str) -> list[list[list[str]]]:
    """按 MD 表格语义拆出所有表格（每个表格 = 行列表，每行 = 单元格列表）。"""
    tables: list[list[list[str]]] = []
    cur: list[list[str]] | None = None
    for l in text.split("\n"):
        if l.startswith("|"):
            if cur is None:
                cur = []
                tables.append(cur)
            cur.append(split_md_row(l))
        else:
            cur = None
    return tables


def parse_md(path: Path) -> dict[str, Any]:
    """解析单个 MD：frontmatter、字段说明行、数据表行数/列数、全部表格。"""
    text = path.read_text(encoding="utf-8")
    fm = parse_frontmatter(text)
    tables = _tables_in(text)
    # 字段说明表 = 第一个表格；跳过表头行与分隔行
    field_rows: list[list[str]] = []
    if tables and len(tables[0]) > 2:
        field_rows = [r for r in tables[0][2:] if len(r) >= 4]
    # 数据表 = "## 表格数据" 之后第一个表格
    data_rows = 0
    data_cols = 0
    m = re.search(r"## 表格数据\s*\n", text)
    if m:
        after = _tables_in(text[m.end():])
        if after:
            data_cols = len(after[0][0])
            data_rows = max(len(after[0]) - 2, 0)  # 减去表头行+分隔行
    return {
        "path": path,
        "fm": fm,
        "field_rows": field_rows,
        "data_rows": data_rows,
        "data_cols": data_cols,
        "tables": tables,
    }


# ---------------------------------------------------------------------------
# 检查项
# ---------------------------------------------------------------------------

def check_widths(md: dict[str, Any]) -> list[str]:
    """1. 管道/行宽全量扫描。"""
    issues = []
    for ti, table in enumerate(md["tables"]):
        width = len(table[0])
        for ri, row in enumerate(table[1:], start=1):
            if len(row) != width:
                issues.append(f"表格#{ti + 1} 第 {ri + 1} 行行宽 {len(row)} ≠ 表宽 {width}："
                              f"{'|'.join(row)[:80]}")
    return issues


def load_source_sheet(fm: dict[str, str], source_fallback: str | None) -> tuple[str, str] | None:
    """从 frontmatter 定位源（工作簿, Sheet）；返回 (工作簿路径, Sheet名) 或 None。"""
    wb = fm.get("来源", "")
    sheet = fm.get("Sheet", "")
    if not wb:
        wb = source_fallback or ""
    if not wb:
        return None
    return wb, sheet


def load_source_columns(wb_path: str, sheet: str | None) -> tuple[list[str] | None, list[list[str]]]:
    """读源表 → (header | None, data_rows)。文件不存在或无 Sheet 时返回 (None, [])。"""
    p = Path(wb_path)
    if not p.exists() or p.suffix.lower() not in (".xlsx", ".xls"):
        return None, []
    wb = load_workbook(p, data_only=True)
    if sheet and sheet not in wb.sheetnames:
        wb.close()
        return None, []
    ws = wb[sheet] if sheet else wb.worksheets[0]
    header, data, _ = grid_to_header_data(read_sheet_grid(ws))
    wb.close()
    return header, data


def check_ranges(md: dict[str, Any], wb_path: str, sheet: str | None) -> list[str]:
    """2. 范围截断扫描：number 列字段说明范围 == 源数据实际 min/max。"""
    issues = []
    if not md["field_rows"]:
        return ["无字段说明表"]
    header, data = load_source_columns(wb_path, sheet)
    if header is None and not data:
        return [f"源不可读：{wb_path}" + (f"（Sheet: {sheet}）" if sheet else "")]
    # 列名对齐（位置优先，名字校验）
    expected_names = [r[0] for r in md["field_rows"]]
    if header is not None:
        # MD 列名经过统一转义（\n→空格、|→\|），与源表头按同一口径比较
        if expected_names != [_escape_cell(n) for n in header]:
            issues.append(f"字段说明列名与源表头不一致（MD {len(expected_names)} 列 vs 源 {len(header)} 列）")
            return issues
    else:
        expected = [f"列{i}" for i in range(max(len(r) for r in data))]
        if expected_names != expected:
            issues.append("无表头表字段说明列名与源列占位不一致")
            return issues
    width = len(expected_names)
    columns: list[list[str]] = [[] for _ in range(width)]
    for r in data:
        for j in range(width):
            if j < len(r):
                columns[j].append(r[j])
    for ci, row in enumerate(md["field_rows"]):
        name, ctype, _, extra = row[0], row[1], row[2], row[3]
        if ctype != "number":
            continue
        ser = pd.to_numeric(pd.Series(columns[ci]), errors="coerce").dropna()
        if len(ser) == 0:
            continue
        mn, mx = float(ser.min()), float(ser.max())
        actual = _fmt_range(mn, mx)
        if extra.strip() != actual:
            issues.append(f"列「{name}」字段说明 {extra.strip()} ≠ 数据实际 {actual}")
    return issues


def check_three_source(md: dict[str, Any], wb_path: str, sheet: str | None) -> list[str]:
    """3. 三源核对（数据行数/列数与源一致）。"""
    issues = []
    if not md["fm"].get("来源"):
        return ["frontmatter 缺「来源」"]
    header, data = load_source_columns(wb_path, sheet)
    if header is None and not data:
        return [f"源不可读：{wb_path}" + (f"（Sheet: {sheet}）" if sheet else "")]
    src_rows = len(data)
    src_cols = len(header) if header is not None else max((len(r) for r in data), default=0)
    if md["data_rows"] != src_rows:
        issues.append(f"数据行数 MD {md['data_rows']} ≠ 源 {src_rows}")
    if md["data_cols"] != src_cols:
        issues.append(f"列数 MD {md['data_cols']} ≠ 源 {src_cols}")
    return issues


def check_graph(md: dict[str, Any], graph_entry: dict[str, Any] | None) -> list[str]:
    """4. 图谱一致性（rows/columns/sourceHash 与 MD 实际一致）。"""
    issues = []
    if graph_entry is None:
        return ["图谱 files[] 未覆盖"]
    if graph_entry.get("rows") != md["data_rows"]:
        issues.append(f"图谱 rows {graph_entry.get('rows')} ≠ MD 实际 {md['data_rows']}")
    if graph_entry.get("columns") != md["data_cols"]:
        issues.append(f"图谱 columns {graph_entry.get('columns')} ≠ MD 实际 {md['data_cols']}")
    fm_hash = md["fm"].get("原始文件哈希", "")
    gh = graph_entry.get("sourceHash", "")
    if gh and fm_hash and gh != fm_hash:
        issues.append(f"图谱 sourceHash {gh[:12]}… ≠ frontmatter 哈希 {fm_hash[:12]}…")
    return issues


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def main() -> None:
    _reconfigure_stdout()
    parser = argparse.ArgumentParser(
        description="审核A 标准核对工具：管道行宽/范围截断/三源核对/图谱一致性"
    )
    parser.add_argument("md_dir", help="AI 可读 MD 目录")
    parser.add_argument("--source", help="源工作簿 xlsx（三源核对：Sheet 覆盖与行列比对）", default=None)
    parser.add_argument("--graph", help="dependency-graph.json 路径（files[] 覆盖与一致性）", default=None)
    args = parser.parse_args()

    md_dir = Path(args.md_dir)
    if not md_dir.is_dir():
        print(f"[错误] MD 目录不存在: {md_dir}")
        sys.exit(1)
    md_files = sorted(md_dir.glob("*.md"))
    if not md_files:
        print(f"[错误] MD 目录下无 .md 文件: {md_dir}")
        sys.exit(1)

    graph: dict[str, Any] | None = None
    if args.graph:
        gp = Path(args.graph)
        if not gp.exists():
            print(f"[错误] 图谱不存在: {gp}")
            sys.exit(1)
        graph = json.loads(gp.read_text(encoding="utf-8"))

    graph_files = graph.get("files", {}) if graph else {}
    graph_by_md = {
        Path(v.get("outputMd", "")).stem: v for v in graph_files.values() if v.get("outputMd")
    } if graph is not None else {}

    # 源工作簿 Sheet 覆盖（仅当 --source 给定）
    source_sheets: list[str] | None = None
    if args.source:
        sp = Path(args.source)
        if not sp.exists():
            print(f"[错误] 源工作簿不存在: {sp}")
            sys.exit(1)
        wb = load_workbook(sp, read_only=True)
        source_sheets = list(wb.sheetnames)
        wb.close()

    total_issues = 0
    for f in md_files:
        md = parse_md(f)
        stem = f.stem
        wb_path, sheet = load_source_sheet(md["fm"], args.source)
        issues: list[str] = []
        issues += check_widths(md)
        if wb_path:
            issues += check_ranges(md, wb_path, sheet)
            issues += check_three_source(md, wb_path, sheet)
        else:
            issues.append("frontmatter 缺「来源」且未传 --source")
        if graph is not None:
            issues += check_graph(md, graph_by_md.get(stem))
        status = "✅ 通过" if not issues else "❌ 问题"
        print(f"[{stem}.md] {status}")
        for i in issues:
            print(f"    - {i}")
            total_issues += 1

    # 源→MD 方向覆盖（--source 给定且 Sheet 行齐备时）
    if source_sheets is not None:
        md_stems = {f.stem for f in md_files}
        missing_md = [s for s in source_sheets if s not in md_stems]
        extra_md = [s for s in md_stems if s not in source_sheets]
        if missing_md:
            print(f"[覆盖] 源 Sheet 未找到对应 MD: {missing_md}")
            total_issues += 1
        if extra_md:
            print(f"[覆盖] MD 无对应源 Sheet: {extra_md}")
            total_issues += 1

    print(f"\n汇总: 检查 {len(md_files)} 个 MD，共 {total_issues} 项问题")
    sys.exit(1 if total_issues else 0)


if __name__ == "__main__":
    main()
