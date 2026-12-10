r"""
配置表转 Markdown 工具

将单个配置表 XLSX/CSV 文件转换为 Markdown 格式：
- 自动推断每列数据类型（string/number/enum/date/boolean）
- 生成字段说明表
- 全量数据转 MD 表格
- 长文本附录：>60 字符截断单元格的全文收录到「长文本附录 [截断全文]」节
- 附枚举值汇总
- 单元格数 > 20,000 时输出警告
- 智能表头检测（跳过空首行、尾部全空列剔除）；无表头表用 列{i} 中性占位 + 提示人工标注
- 列名/字段说明/数据单元格统一转义（\n→空格、|→\|）
- 内嵌 4 项必检（行宽一致性 / number 范围回验 / frontmatter 完整性 / 表头质量兜底），
  不合格报 ERROR（退出码 1）且不写出 MD
- frontmatter 三级溯源：--source-workbook 传入原始工作簿时，来源/哈希指向工作簿，
  --sheet 传入 Sheet 名（多 Sheet 工作簿场景）

用法：
    python convert_table_to_md.py <文件路径> [--output-dir <输出目录>] [--filter <筛选条件>]
        [--source-workbook <原始工作簿路径>] [--sheet <Sheet名>]

示例：
    python convert_table_to_md.py 技能配置表.xlsx
    python convert_table_to_md.py 物品表.csv --filter "type==武器" --output-dir 分类/
    python convert_table_to_md.py 配置表/Journey.xlsx --source-workbook 配置表.xlsx --sheet Journey
"""

import argparse
import sys
import warnings
from datetime import datetime
from pathlib import Path
from typing import Any

import pandas as pd
import numpy as np
from openpyxl import load_workbook

from _shared import (
    BIG_TABLE_THRESHOLD, compute_sha256, grid_to_header_data,
    read_csv_flexible, read_sheet_grid, split_md_row, write_md_with_frontmatter,
)

warnings.filterwarnings("ignore", category=UserWarning, module="pandas")


# ---------------------------------------------------------------------------
# 数据类型推断
# ---------------------------------------------------------------------------

_DEFAULT_INFERENCE = {"type": "string", "values": None, "range": None, "unit": None}


def _infer_column_type(series: pd.Series) -> dict[str, Any]:
    """
    推断单列的数据类型。

    返回 {"type": str, "values": list | None, "range": tuple | None, "unit": str | None}
    """
    # 去空
    non_empty = series.dropna()
    non_empty = non_empty[non_empty.astype(str).str.strip() != ""]

    if len(non_empty) == 0:
        return dict(_DEFAULT_INFERENCE)

    unique_vals = non_empty.unique()
    unique_count = len(unique_vals)

    # 尝试 boolean（单值列不判 boolean——全 0 单值列曾被误判）
    bool_set = {"true", "false", "TRUE", "FALSE", "是", "否", "0", "1", "True", "False"}
    if unique_count > 1 and all(str(v).strip() in bool_set for v in unique_vals):
        return {"type": "boolean", "values": None, "range": None, "unit": None}

    # 尝试数值
    numeric_vals = pd.to_numeric(non_empty, errors="coerce")
    if numeric_vals.notna().sum() / len(non_empty) > 0.9:
        min_val = float(numeric_vals.min())
        max_val = float(numeric_vals.max())
        # ≤10 个不同值 → enum（但标记为 number-enum）
        if unique_count <= 10 and all(float(v).is_integer() for v in numeric_vals.dropna()):
            enum_vals = sorted([str(int(v)) for v in numeric_vals.dropna().unique()])
            return {"type": "enum", "values": enum_vals, "range": (min_val, max_val), "unit": None}
        return {"type": "number", "values": None, "range": (min_val, max_val), "unit": None}

    # 尝试日期：先正则粗筛再 to_datetime（消除 dateutil UserWarning 噪音）
    if non_empty.astype(str).str.contains(r"\d{4}[-/]\d{1,2}", regex=True, na=False).any():
        date_vals = pd.to_datetime(non_empty, errors="coerce")
        if date_vals.notna().sum() / len(non_empty) > 0.9:
            return {"type": "date", "values": None, "range": None, "unit": None}

    # ≤10 个不同值 → enum
    if unique_count <= 10:
        return {"type": "enum", "values": sorted([str(v) for v in unique_vals]),
                "range": None, "unit": None}

    # 默认 string
    return {"type": "string", "values": None, "range": None, "unit": None}


# ---------------------------------------------------------------------------
# 读取表格（智能表头 / 无表头检测）
# ---------------------------------------------------------------------------

def _load_table(file_path: str) -> tuple[pd.DataFrame, bool, bool]:
    """读取表格 → (df, no_header, multiblock)。

    xlsx 走 openpyxl 网格（保留原样列名、合并单元格填充、不产生 Unnamed/重命名）；
    csv 走多编码读取。表头检测与占位逻辑在 _shared.grid_to_header_data。
    """
    path = Path(file_path)
    if path.suffix.lower() in (".xlsx", ".xls"):
        wb = load_workbook(file_path, data_only=True)
        ws = wb.worksheets[0]
        grid = read_sheet_grid(ws)
        wb.close()
    elif path.suffix.lower() == ".csv":
        raw = read_csv_flexible(file_path, header=None)
        grid = raw.values.tolist()
    else:
        raise ValueError(f"不支持的文件格式: {path.suffix}")

    header, data, multiblock = grid_to_header_data(grid)
    if header is None:
        width = max((len(r) for r in data), default=0)
        header = [f"列{i}" for i in range(width)]
        no_header = True
    else:
        no_header = False
    df = pd.DataFrame(data, columns=header)
    return df, no_header, multiblock


# ---------------------------------------------------------------------------
# 格式化
# ---------------------------------------------------------------------------

def _escape_cell(text: Any) -> str:
    """单元格转义：\\n→空格、|→\\|（列名/字段说明/数据单元格统一调用）。"""
    return str(text).replace("\n", " ").replace("|", "\\|")


def _fmt_range(min_v: float, max_v: float) -> str:
    """范围格式化：整数值输出 int，否则按原值（:g 不截断小数位）。"""
    def _f(v: float) -> str:
        vf = float(v)
        return str(int(vf)) if vf.is_integer() else f"{vf:g}"
    return f"{_f(min_v)} ~ {_f(max_v)}"


def _format_field_description(
    df: pd.DataFrame,
    inferences: list[dict[str, Any]],
    header_comments: dict[str, tuple[str, str]] | None = None,
) -> str:
    """生成字段说明表（Markdown 表格）。
    header_comments: {列名: (作者, 内容)} 的表头批注映射，会嵌入到"说明"列。
    """
    lines = ["## 字段说明 [脚本推断]", ""]
    lines.append("| 字段名 | 类型 | 说明 | 枚举值/范围 |")
    lines.append("|--------|------|------|------------|")

    for ci in range(df.shape[1]):
        col = df.columns[ci]
        info = inferences[ci] if ci < len(inferences) else dict(_DEFAULT_INFERENCE)
        col_type = info["type"]

        if col_type == "enum" and info["values"]:
            extra = " / ".join(_escape_cell(v) for v in info["values"])
        elif col_type == "number" and info["range"]:
            min_v, max_v = info["range"]
            extra = _fmt_range(min_v, max_v)
            if info["unit"]:
                extra += f" {info['unit']}"
        elif col_type == "date":
            extra = "日期"
        elif col_type == "boolean":
            extra = "true / false"
        else:
            extra = "—"

        # 表头批注注入到"说明"列
        desc = "—"
        if header_comments and col in header_comments:
            author, text = header_comments[col]
            text_one_line = text.split("\n")[0][:80]
            desc = f"📝{author}: {text_one_line}"

        lines.append(f"| {_escape_cell(col)} | {col_type} | {_escape_cell(desc)} | {extra} |")

    lines.append("")
    return "\n".join(lines)


def _format_data_table(df: pd.DataFrame,
                       truncation_records: list[dict[str, Any]] | None = None) -> str:
    """将 DataFrame 转换为 Markdown 表格。

    truncation_records: 传入列表时收集截断记录（行序号 1 计 / 转义后列名 / 全文），
    供长文本附录使用；None 表示不收集。
    """
    lines = ["## 表格数据", ""]

    cols = list(df.columns)
    lines.append("| " + " | ".join(_escape_cell(c) for c in cols) + " |")
    lines.append("|" + "|".join(["---"] * len(cols)) + "|")

    for ri, (_, row) in enumerate(df.iterrows(), start=1):
        cells = []
        for ci in range(df.shape[1]):
            val = row.iloc[ci]
            if pd.isna(val) or str(val).strip() == "":
                cells.append("—")
            else:
                text = _escape_cell(val)
                if len(text) > 60:
                    text = text[:57] + "…[截断]"
                    if truncation_records is not None:
                        truncation_records.append({
                            "row": ri,
                            "col": _escape_cell(cols[ci]),
                            "full": str(val).replace("\n", " "),
                        })
                cells.append(text)
        lines.append("| " + " | ".join(cells) + " |")

    lines.append("")
    return "\n".join(lines)


def _format_truncation_appendix(records: list[dict[str, Any]]) -> str:
    """生成长文本附录节（截断单元格全文）；无记录返回空串（不生成节）。"""
    if not records:
        return ""
    lines = ["## 长文本附录 [截断全文]", ""]
    for rec in records:
        lines.append(f"- **第 {rec['row']} 行 · {rec['col']}**：{rec['full']}")
    lines.append("")
    return "\n".join(lines)


def _format_enum_summary(inferences: list[dict[str, Any]], columns: list[str]) -> str:
    """生成枚举值汇总。"""
    enum_cols = [(ci, col, info) for ci, (col, info) in enumerate(zip(columns, inferences))
                 if info["type"] == "enum" or (info["type"] == "number" and info["values"])]

    if not enum_cols:
        return ""

    lines = ["## 枚举值汇总 [脚本推断]", ""]
    lines.append("> 注：枚举值内 `\\|` 表示多值组合（如 `1002\\|\\|1003` = \"1002 或 1003\"）。")
    lines.append("")
    for ci, col, info in enum_cols:
        if info["values"]:
            vals = info["values"]
            lines.append(f"- **{col}**：{' / '.join(vals)}（{len(vals)}种）")
        elif info["range"]:
            lines.append(f"- **{col}**（number）：{_fmt_range(info['range'][0], info['range'][1])}")
    lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 内嵌必检（转换完成即自动校验，不合格报 ERROR 且不写出 MD）
# ---------------------------------------------------------------------------

def _check_table_widths(md_content: str) -> list[str]:
    """每张 MD 表所有行管道数一致（含 \\| 转义语义）。"""
    errors = []
    in_table = False
    width = 0
    for i, line in enumerate(md_content.split("\n")):
        if line.startswith("|"):
            cells = split_md_row(line)
            if not in_table:
                width = len(cells)
                in_table = True
            elif len(cells) != width:
                errors.append(f"行宽断裂：第 {i + 1} 行 行宽 {len(cells)} ≠ 表宽 {width}：{line[:90]}")
        else:
            in_table = False
    return errors


def _check_range_values(df: pd.DataFrame, inferences: list[dict[str, Any]]) -> list[str]:
    """number 列字段说明范围 == 数据实际 min/max。"""
    errors = []
    for ci in range(df.shape[1]):
        info = inferences[ci]
        if info["type"] != "number" or not info["range"]:
            continue
        ser = pd.to_numeric(df.iloc[:, ci], errors="coerce").dropna()
        if len(ser) == 0:
            continue
        mn, mx = float(ser.min()), float(ser.max())
        written = _fmt_range(info["range"][0], info["range"][1])
        actual = _fmt_range(mn, mx)
        if written != actual:
            errors.append(f"范围失真：列「{df.columns[ci]}」字段说明 {written} ≠ 数据实际 {actual}")
    return errors


def _check_header_quality(columns: list[Any]) -> list[str]:
    """表头质量兜底：Unnamed 表头中止（疑似空首行被误当表头）。"""
    unnamed = [str(c) for c in columns if str(c).startswith("Unnamed")]
    if unnamed:
        return [f"表头质量异常：{len(unnamed)} 个 Unnamed 列（{unnamed[:5]}…），"
                f"疑似空首行被误当表头，请修复输入后重转"]
    return []


# ---------------------------------------------------------------------------
# 主转换逻辑
# ---------------------------------------------------------------------------

def convert_table(file_path: str, output_dir: str | None = None,
                  filter_expr: str | None = None,
                  source_workbook: str | None = None,
                  sheet: str | None = None) -> dict[str, Any]:
    """
    转换单个配置表文件为 Markdown。

    返回 {"md_path": str, "rows": int, "columns": int, "cells": int, "big_warning": bool}
    """
    path = Path(file_path)
    if not path.exists():
        raise FileNotFoundError(f"文件不存在: {file_path}")

    # 读取文件（智能表头 / 无表头检测 / 多区块检测）
    df, no_header, multiblock = _load_table(file_path)

    # 应用筛选
    if filter_expr:
        try:
            df = df.query(filter_expr)
        except Exception as e:
            print(f"[警告] 筛选条件无效，忽略: {filter_expr} ({e})")

    rows, cols = df.shape
    cells = rows * cols
    big_warning = cells > BIG_TABLE_THRESHOLD

    # 推断每列类型（位置遍历，兼容重复列名）
    inferences: list[dict[str, Any]] = [
        _infer_column_type(df.iloc[:, ci]) for ci in range(df.shape[1])
    ]

    # 生成输出目录和文件名
    out_dir = Path(output_dir) if output_dir else path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{path.stem}.md"

    # 生成 MD 内容
    truncation_records: list[dict[str, Any]] = []
    parts = [f"# {path.stem}", ""]
    parts.append(_format_field_description(df, inferences))
    parts.append(_format_data_table(df, truncation_records))
    parts.append(_format_enum_summary(inferences, list(df.columns)))
    appendix = _format_truncation_appendix(truncation_records)
    if appendix:
        parts.append(appendix)

    if no_header:
        parts.append("⚠️ **未检测到表头行**：列名已用 `列{i}` 中性占位，字段语义请人工标注（写入图谱/知识库）。")
        parts.append("")

    if big_warning:
        parts.append(f"⚠️ **本表共 {rows} 行 × {cols} 列 = {cells} 个单元格 "
                     f"（> {BIG_TABLE_THRESHOLD}），建议使用副键筛选拆分。**")
        parts.append(f"   原始文件：`{file_path}`")
        parts.append("")

    md_content = "\n".join(parts)

    # 内嵌必检（不合格报 ERROR，不写出 MD）
    source_path = source_workbook or str(path)
    errors: list[str] = []
    errors += _check_table_widths(md_content)
    errors += _check_range_values(df, inferences)
    errors += _check_header_quality(list(df.columns))
    if not compute_sha256(source_path):
        errors.append("frontmatter 完整性：源文件哈希计算失败（源文件不可读）")
    if errors:
        raise ValueError(
            f"内嵌必检未通过（{len(errors)} 项），已中止，未写出 MD：\n- " + "\n- ".join(errors))

    write_md_with_frontmatter(out_path, md_content, source_path, sheet)

    if no_header:
        print("⚠ 未检测到表头行：列名已用 列{i} 中性占位，请人工标注字段语义")
    if multiblock:
        print("⚠ 该表为多区块布局：右区块列名保留原样或中性占位（列{i}），语义待下游标注")

    return {
        "md_path": str(out_path),
        "rows": rows,
        "columns": cols,
        "cells": cells,
        "big_warning": big_warning,
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="将配置表 XLSX/CSV 转换为 Markdown（含字段说明和枚举汇总）"
    )
    parser.add_argument("file", help="XLSX 或 CSV 文件路径")
    parser.add_argument(
        "--output-dir",
        help="输出目录（默认与源文件同目录）",
        default=None,
    )
    parser.add_argument(
        "--filter",
        help="筛选条件，如 'type==\"武器\"'（使用 pandas query 语法）",
        default=None,
    )
    parser.add_argument(
        "--deep",
        action="store_true",
        help="启用深度提取（提取注释、公式、超链接、数据验证、条件格式等额外结构信息）",
    )
    parser.add_argument(
        "--source-workbook",
        help="原始工作簿路径（frontmatter 三级溯源：来源/哈希指向工作簿而非拆分文件）",
        default=None,
    )
    parser.add_argument(
        "--sheet",
        help="Sheet 名（多 Sheet 工作簿场景，写入 frontmatter Sheet 行）",
        default=None,
    )
    return parser


def main() -> None:
    # Windows 控制台默认 GBK 编码，⚠ 等符号会报错——统一转 UTF-8 输出
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    args = build_arg_parser().parse_args()

    try:
        if args.deep:
            _main_deep(args)
        else:
            result = convert_table(args.file, args.output_dir, args.filter,
                                   source_workbook=args.source_workbook, sheet=args.sheet)

            print(f"[成功] {Path(args.file).name} → {Path(result['md_path']).name}")
            print(f"  行数: {result['rows']}, 列数: {result['columns']}, "
                  f"单元格: {result['cells']}")

            if result["big_warning"]:
                print(f"  ⚠️ 警告: 单元格数 {result['cells']} > {BIG_TABLE_THRESHOLD}，建议使用副键筛选拆分")
    except Exception as e:
        print(f"[错误] {e}", file=sys.stderr)
        sys.exit(1)


def _main_deep(args) -> None:
    """深度提取模式：提取所有结构化信息 + 字段推断 + 枚举汇总。"""
    from pathlib import Path
    from _shared import read_table
    from _xlsx_extractor import extract_xlsx
    from _md_writer import render_md

    path = Path(args.file)
    out_dir = Path(args.output_dir) if args.output_dir else path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{path.stem}.md"

    # 深度提取 + pandas 读取（需要 df 做字段推断和注释列名映射）
    extraction = extract_xlsx(args.file)
    df = read_table(args.file)

    # 提取表头批注（第1行单元格的注释）→ 注入字段说明表
    header_comments: dict[str, tuple[str, str]] = {}
    if extraction.sheets and extraction.sheets[0].cells:
        cols = list(df.columns)
        header_row = extraction.sheets[0].cells[0]
        for ci, cell in enumerate(header_row):
            if cell.comment:
                col_name = cols[ci] if ci < len(cols) else f"Col{ci}"
                header_comments[col_name] = (cell.comment.author, cell.comment.text)

    deep_md = render_md(extraction)

    # 字段推断（复用现有逻辑，基于 pandas）
    if args.filter:
        try:
            df = df.query(args.filter)
        except Exception as e:
            print(f"[警告] 筛选条件无效，忽略: {args.filter} ({e})")

    inferences = [_infer_column_type(df.iloc[:, ci]) for ci in range(df.shape[1])]
    field_section = _format_field_description(df, inferences, header_comments if header_comments else None)
    enum_section = _format_enum_summary(inferences, list(df.columns))

    # 拼接：H1 → 字段说明 → 深度MD → 枚举汇总
    md_content = f"# {path.stem}\n\n{field_section}\n{deep_md}\n{enum_section}"

    # 大表警告
    rows, cols = df.shape
    cells = rows * cols
    if cells > BIG_TABLE_THRESHOLD:
        md_content += (
            f"\n⚠️ **本表共 {rows} 行 × {cols} 列 = {cells} 个单元格 "
            f"（> {BIG_TABLE_THRESHOLD}），建议使用副键筛选拆分。**\n"
            f"   原始文件：`{args.file}`\n\n"
        )

    write_md_with_frontmatter(out_path, md_content, args.file)

    print(f"[成功] {path.name} → {out_path.name}")
    print(f"  行数: {rows}, 列数: {cols}, 单元格: {cells}")
    print(f"  覆盖度: {extraction.coverage_pct:.0f}%")
    if cells > BIG_TABLE_THRESHOLD:
        print(f"  ⚠️ 警告: 单元格数 {cells} > {BIG_TABLE_THRESHOLD}，建议使用副键筛选拆分")


if __name__ == "__main__":
    main()
