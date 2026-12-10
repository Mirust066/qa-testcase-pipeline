"""
XLSX 工作表拆分工具

将多 Sheet 的 XLSX 文件拆分为独立文件，每个 Sheet 一个文件。
放在 {源文件名}/ 子目录中。不跳过任何 Sheet（包括隐藏 Sheet）。

含表头智能处理（Bug 1/2/8 修复）：
- 跳过空首行、识别真表头行；尾部全空列不识别为字段
- openpyxl 读 merged_cells，合并区左上值填充全区（合并单元格信息保留）
- 多区块表头识别：输出提示"该表为多区块布局，右区块列名保留原样或中性占位，语义待下游标注"
- 无表头表：数据行原样导出（不消费首行），由 convert_table_to_md 做中性占位
- 拆分后自动生成 README 索引（Sheet 名 → 输出文件名 → 数据条数）

用法：
    python split_xlsx.py <xlsx文件路径> [--output-dir <输出目录>]

示例：
    python split_xlsx.py 技能配置表.xlsx
    # → 技能配置表/
    #     ├── 技能列表.xlsx
    #     ├── 技能参数.xlsx
    #     ├── README.md
    #     └── 说明.xlsx
"""

import argparse
import sys
from pathlib import Path
from typing import Any

import pandas as pd
from openpyxl import load_workbook

from _shared import (
    grid_to_header_data, is_explanatory, read_sheet_grid, safe_filename,
)


def split_xlsx(file_path: str, output_dir: str | None = None) -> dict[str, Any]:
    """
    拆分 XLSX 文件的所有 Sheet 为独立文件。

    返回拆分摘要 dict。
    """
    path = Path(file_path)
    if not path.exists():
        raise FileNotFoundError(f"文件不存在: {file_path}")

    if path.suffix.lower() not in (".xlsx", ".xls"):
        raise ValueError(f"不支持的文件格式: {path.suffix}，仅支持 .xlsx / .xls")

    # 输出目录：{源文件名}/
    base_dir = Path(output_dir) if output_dir else path.parent
    out_dir = base_dir / path.stem
    out_dir.mkdir(parents=True, exist_ok=True)

    # 用 openpyxl 逐 Sheet 读取（智能表头 + 合并单元格填充）
    wb = load_workbook(path, data_only=True)
    sheet_names = wb.sheetnames
    hidden_sheets: set[str] = set()
    for name in sheet_names:
        if wb[name].sheet_state == "hidden":
            hidden_sheets.add(name)

    sheets_info: list[dict[str, Any]] = []
    exported_count = 0

    for name in sheet_names:
        try:
            ws = wb[name]
            header, data, multiblock = grid_to_header_data(read_sheet_grid(ws))

            safe_name = safe_filename(name)
            out_file = out_dir / f"{safe_name}.xlsx"

            if header is not None:
                df = pd.DataFrame(data, columns=header)
                df.to_excel(out_file, index=False, engine="openpyxl", header=True)
            else:
                width = max((len(r) for r in data), default=0)
                df = pd.DataFrame(data, columns=range(width))
                df.to_excel(out_file, index=False, engine="openpyxl", header=False)

            exported_count += 1
            sheets_info.append({
                "name": name,
                "rows": len(data),
                "columns": len(header) if header is not None else width,
                "hidden": name in hidden_sheets,
                "explanatory": is_explanatory(name),
                "no_header": header is None,
                "multiblock": multiblock,
                "output": str(out_file),
            })
        except Exception as e:
            sheets_info.append({
                "name": name,
                "rows": 0,
                "columns": 0,
                "hidden": name in hidden_sheets,
                "explanatory": is_explanatory(name),
                "error": str(e),
            })
            continue

    wb.close()

    # README 索引（Sheet 名 → 输出文件名 → 数据条数）
    readme_lines = ["# 拆分索引", ""]
    readme_lines.append("| Sheet 名 | 输出文件（转换后同名 .md） | 数据条数 |")
    readme_lines.append("|----------|--------------------------|----------|")
    for s in sheets_info:
        if "error" in s:
            readme_lines.append(f"| {s['name']} | 导出失败 | — |")
        else:
            stem = Path(s["output"]).stem
            readme_lines.append(f"| {s['name']} | {stem}.md | {s['rows']} |")
    readme_path = out_dir / "README.md"
    readme_path.write_text("\n".join(readme_lines) + "\n", encoding="utf-8")

    return {
        "source": str(path),
        "output_dir": str(out_dir),
        "total_sheets": len(sheet_names),
        "exported": exported_count,
        "sheets": sheets_info,
    }


# ---------------------------------------------------------------------------
# 格式化输出
# ---------------------------------------------------------------------------

def format_summary(result: dict[str, Any]) -> str:
    """将拆分结果格式化为可读摘要。"""
    lines = [f"源文件: {result['source']}"]
    lines.append(f"输出目录: {result['output_dir']}")
    lines.append(f"总 Sheet 数: {result['total_sheets']}，成功导出: {result['exported']}")
    lines.append("")
    lines.append(f"{'Sheet 名称':<20} {'行数':>6} {'列数':>6} {'隐藏':>4} {'说明类':>6} {'无表头':>6} {'多区块':>6}")
    lines.append("-" * 62)

    for s in result["sheets"]:
        if "error" in s:
            lines.append(f"{s['name']:<20} {'ERROR':>6}   {s['error']}")
        else:
            hidden_mark = "✓" if s["hidden"] else ""
            expl_mark = "✓" if s["explanatory"] else ""
            nohdr_mark = "✓" if s.get("no_header") else ""
            multi_mark = "✓" if s.get("multiblock") else ""
            lines.append(f"{s['name']:<20} {s['rows']:>6} {s['columns']:>6} "
                         f"{hidden_mark:>4} {expl_mark:>6} {nohdr_mark:>6} {multi_mark:>6}")

    multiblock_names = [s["name"] for s in result["sheets"]
                        if "error" not in s and s.get("multiblock")]
    if multiblock_names:
        lines.append("")
        lines.append("⚠ 以下表为多区块布局：右区块列名保留原样或中性占位（列{i}），语义待下游标注（只转化不推测）：")
        for n in multiblock_names:
            lines.append(f"  - {n}")

    no_header_names = [s["name"] for s in result["sheets"]
                       if "error" not in s and s.get("no_header")]
    if no_header_names:
        lines.append("")
        lines.append("⚠ 以下表未检测到表头：数据行原样导出，转换时将用 列{i} 占位并提示人工标注：")
        for n in no_header_names:
            lines.append(f"  - {n}")

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="拆分多 Sheet XLSX 文件为独立文件（智能表头检测）"
    )
    parser.add_argument("file", help="XLSX 文件路径")
    parser.add_argument(
        "--output-dir",
        help="输出目录（默认与源文件同目录）",
        default=None,
    )
    return parser


def main() -> None:
    # Windows 控制台默认 GBK 编码，✓/⚠ 等符号会报错——统一转 UTF-8 输出
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    args = build_arg_parser().parse_args()

    try:
        result = split_xlsx(args.file, args.output_dir)
        print(format_summary(result))
    except Exception as e:
        print(f"[错误] {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
