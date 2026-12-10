"""
策划案表格转 Markdown 工具

将单个策划案 XLSX/CSV 文件转换为结构化 Markdown。
自动检测说明类 Sheet（名称含"说明/备注/Note/ReadMe/Changelog"）并切换为引用块模式。

用法：
    python convert_doc_to_md.py <文件路径> [--output-dir <输出目录>]

示例：
    python convert_doc_to_md.py 战斗系统.xlsx
    # → 战斗系统.md
"""

import argparse
import re
import sys
from pathlib import Path
from typing import Any

import pandas as pd
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter

from _shared import (
    EXPLANATORY_KEYWORDS, is_explanatory, clean_text, is_row_empty,
    safe_filename, compute_sha256, write_md_with_frontmatter,
    read_csv_flexible,
)


# ---------------------------------------------------------------------------
# 工具函数（本地）
# ---------------------------------------------------------------------------

def _get_merged_cells(ws) -> dict[tuple[int, int], tuple[int, int]]:
    """获取合并单元格映射：{左上角坐标 → (合并行数, 合并列数)}。"""
    merged = {}
    for merge_range in ws.merged_cells.ranges:
        min_row = merge_range.min_row
        min_col = merge_range.min_col
        rows = merge_range.max_row - min_row + 1
        cols = merge_range.max_col - min_col + 1
        merged[(min_row, min_col)] = (rows, cols)
    return merged


# ---------------------------------------------------------------------------
# 说明模式
# ---------------------------------------------------------------------------

def convert_explanatory(file_path: str) -> str:
    """将说明类 Sheet 转为引用块格式。"""
    path = Path(file_path)
    name = path.stem

    lines = [f"# {name}", "", "> 以下为原始说明内容，保留原文格式。", ""]

    if path.suffix.lower() in (".xlsx", ".xls"):
        df = pd.read_excel(file_path, dtype=str, header=None).fillna("")
        for _, row in df.iterrows():
            texts = [clean_text(v) for v in row if clean_text(v)]
            if texts:
                lines.append("> " + " | ".join(texts))
                lines.append(">")
    else:  # CSV
        df = read_csv_flexible(file_path, dtype=str, header=None).fillna("")
        for _, row in df.iterrows():
            texts = [clean_text(v) for v in row if clean_text(v)]
            if texts:
                lines.append("> " + " | ".join(texts))
                lines.append(">")

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 策划案模式
# ---------------------------------------------------------------------------

def convert_document(file_path: str) -> str:
    """将策划案 XLSX/CSV 转为结构化 Markdown。"""
    path = Path(file_path)
    name = path.stem

    lines = [f"# {name}", ""]

    if path.suffix.lower() in (".xlsx", ".xls"):
        lines.extend(_convert_xlsx_document(file_path, name))
    else:
        lines.extend(_convert_csv_document(file_path, name))

    return "\n".join(lines)


def _convert_xlsx_document(file_path: str, name: str) -> list[str]:
    """处理 XLSX 格式的策划案。"""
    lines: list[str] = []

    wb = load_workbook(file_path, data_only=True)
    merged_map = {}

    for sheet_name in wb.sheetnames:
        ws = wb[sheet_name]

        if sheet_name != wb.sheetnames[0]:
            lines.append(f"## {sheet_name}")
            lines.append("")

        merged_map = _get_merged_cells(ws)

        # 读取数据
        data: list[list[str]] = []
        for row in ws.iter_rows(min_row=1, max_row=ws.max_row, max_col=ws.max_column):
            data.append([clean_text(cell.value) for cell in row])

        if not data:
            continue

        # 检测是否包含内嵌表格（前 3 行中 ≥ 3 列有数据 → 可能是表格）
        has_embedded_table = _detect_embedded_table(data[:min(3, len(data))])

        if has_embedded_table:
            lines.extend(_format_as_table(data, merged_map))
        else:
            lines.extend(_format_as_paragraphs(data, merged_map))

    wb.close()
    return lines


def _convert_csv_document(file_path: str, name: str) -> list[str]:
    """处理 CSV 格式的策划案。"""
    lines: list[str] = []
    df = read_csv_flexible(file_path, dtype=str, header=None).fillna("")

    # 检测是否为表格
    has_table = _detect_embedded_table(
        [[clean_text(v) for v in df.iloc[i].values] for i in range(min(3, len(df)))]
    )

    if has_table:
        data = [[clean_text(v) for v in df.iloc[i].values] for i in range(len(df))]
        lines.extend(_format_as_table(data, {}))
    else:
        for _, row in df.iterrows():
            texts = [clean_text(v) for v in row if clean_text(v)]
            if texts:
                lines.append(" ".join(texts))
                lines.append("")

    return lines


def _detect_embedded_table(rows: list[list[str]]) -> bool:
    """检测数据是否呈现表格特征。"""
    if not rows:
        return False
    # 至少 3 列有非空内容 → 表格
    non_empty_cols = 0
    for row in rows:
        non_empty_cols = max(non_empty_cols, sum(1 for c in row if c))
    return non_empty_cols >= 3


def _format_as_table(data: list[list[str]],
                      merged: dict[tuple[int, int], tuple[int, int]]) -> list[str]:
    """将数据格式化为 Markdown 表格。"""
    lines: list[str] = []
    if not data:
        return lines

    num_cols = max(len(row) for row in data)

    # 展开合并单元格标注
    processed: list[list[str]] = []
    for row_idx, row in enumerate(data):
        new_row = list(row)
        # 补齐到 num_cols
        while len(new_row) < num_cols:
            new_row.append("")

        for col_idx in range(len(new_row)):
            cell_ref = (row_idx + 1, col_idx + 1)  # openpyxl 1-indexed
            if cell_ref in merged:
                rspan, cspan = merged[cell_ref]
                if rspan > 1 or cspan > 1:
                    label = f"[合并 {rspan}行 × {cspan}列]"
                    new_row[col_idx] = f"{new_row[col_idx]} {label}" if new_row[col_idx] else label

        processed.append(new_row)

    # 第一行作为表头
    if processed:
        header = processed[0]
        lines.append("| " + " | ".join(h for h in header if h or True) + " |")
        lines.append("|" + "|".join(["---"] * num_cols) + "|")

        for row in processed[1:]:
            # 跳过完全空行
            cells = [c for c in row]
            if all(not c for c in cells):
                lines.append("")
                continue
            lines.append("| " + " | ".join(cells) + " |")

    lines.append("")
    return lines


def _format_as_paragraphs(data: list[list[str]],
                           merged: dict[tuple[int, int], tuple[int, int]]) -> list[str]:
    """将数据格式化为段落文本。"""
    lines: list[str] = []
    for row in data:
        texts = [c for c in row if c]
        if texts:
            lines.append(" ".join(texts))
            lines.append("")
    return lines


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="将策划案 XLSX/CSV 转换为结构化 Markdown"
    )
    parser.add_argument("file", help="XLSX 或 CSV 文件路径")
    parser.add_argument(
        "--output-dir",
        help="输出目录（默认与源文件同目录）",
        default=None,
    )
    parser.add_argument(
        "--deep",
        action="store_true",
        help="启用深度提取（提取注释、公式、超链接、格式等额外结构信息）",
    )
    return parser


def main() -> None:
    args = build_arg_parser().parse_args()
    path = Path(args.file)

    if not path.exists():
        print(f"[错误] 文件不存在: {args.file}", file=sys.stderr)
        sys.exit(1)

    # 确定输出路径
    out_dir = Path(args.output_dir) if args.output_dir else path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{path.stem}.md"

    # 检测是否为说明类
    sheet_name = path.stem
    try:
        if path.suffix.lower() in (".xlsx", ".xls"):
            wb = load_workbook(path, data_only=True)
            sheet_name = wb.sheetnames[0] if wb.sheetnames else path.stem
            wb.close()
    except Exception:
        pass

    if args.deep:
        # 深度提取模式
        from _xlsx_extractor import extract_xlsx
        from _md_writer import render_md

        result = extract_xlsx(args.file)
        md_content = render_md(result)

        # 写入 MD
        write_md_with_frontmatter(out_path, md_content, args.file)

        print(f"[成功] {path.name} → {out_path.name}")
        print(f"  模式: {'说明' if is_explanatory(sheet_name) else '策划案'}")
        print(f"  覆盖度: {result.coverage_pct:.0f}%")
    elif is_explanatory(sheet_name):
        md_content = convert_explanatory(args.file)
        write_md_with_frontmatter(out_path, md_content, args.file)
        print(f"[成功] {path.name} → {out_path.name}")
        print(f"  模式: 说明")
    else:
        md_content = convert_document(args.file)
        write_md_with_frontmatter(out_path, md_content, args.file)
        print(f"[成功] {path.name} → {out_path.name}")
        print(f"  模式: 策划案")

    print(f"  输出: {out_path}")


if __name__ == "__main__":
    main()
