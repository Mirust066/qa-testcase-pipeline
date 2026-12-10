#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""commit-to-changelog-kbchange · 步骤 6 生成 changelog.xlsx

读一份 5 列 TSV（系统模块 / 子系统 / 动作 / 内容 / 依据），
补上版本列（首列全部填同一个版本号），写成 6 列 xlsx。

用法：
    python build_changelog_xlsx.py --version V0.5.95 --rows rows.tsv --out changelog.xlsx
    cat rows.tsv | python build_changelog_xlsx.py --version V0.5.95 --out changelog.xlsx

TSV 格式：
    - 制表符分隔，5 列，**不写表头**（表头由本脚本生成）
    - 空行忽略；`#` 开头的行忽略（可放注释）
    - 列顺序固定：系统模块 / 子系统 / 动作 / 内容 / 依据

退出码：0 = 成功；1 = 出错（列数不符 / 动作词非法 / 文件不可读）
"""

import argparse
import sys
from pathlib import Path

# 门禁脚本绝不能因为"打印结果"而崩——Windows 控制台默认非 UTF-8
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

try:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
except ImportError:
    print("缺少 openpyxl：pip install openpyxl", file=sys.stderr)
    sys.exit(1)

HEADER = ["版本", "系统模块", "子系统", "动作", "内容", "依据"]
COLUMNS = ["系统模块", "子系统", "动作", "内容", "依据"]
ACTIONS = ("新增", "调整", "修复", "删除")
WIDTHS = [14, 14, 14, 8, 72, 12]


def parse_rows(text, source):
    rows = []
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = raw.rstrip("\r\n")
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        cells = [c.strip() for c in line.split("\t")]
        if len(cells) != len(COLUMNS):
            raise SystemExit(
                "{} 第 {} 行：应有 {} 列（{}），实际 {} 列\n  {!r}".format(
                    source, lineno, len(COLUMNS), " / ".join(COLUMNS), len(cells), raw
                )
            )
        if cells[2] not in ACTIONS:
            raise SystemExit(
                "{} 第 {} 行：动作词「{}」非法，只允许 {}".format(
                    source, lineno, cells[2], " / ".join(ACTIONS)
                )
            )
        rows.append(cells)
    return rows


def build_xlsx(version, rows, out_path):
    wb = Workbook()
    ws = wb.active
    ws.title = "changelog"

    ws.append(HEADER)
    for c in range(1, len(HEADER) + 1):
        cell = ws.cell(row=1, column=c)
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="4F6228")
        cell.alignment = Alignment(vertical="center")

    for r in rows:
        ws.append([version] + r)

    for i, w in enumerate(WIDTHS, start=1):
        ws.column_dimensions[get_column_letter(i)].width = w
    for row in ws.iter_rows(min_row=2, max_row=ws.max_row):
        row[4].alignment = Alignment(wrap_text=True, vertical="top")
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = "A1:{}{}".format(get_column_letter(len(HEADER)), ws.max_row)

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_path)


def main():
    ap = argparse.ArgumentParser(description="把 changelog 的 5 列 TSV 转成 6 列 xlsx")
    ap.add_argument("--version", required=True, help="版本名，补进首列（如 V0.5.95）")
    ap.add_argument("--rows", default=None, help="5 列 TSV 路径；不指定则从 stdin 读")
    ap.add_argument("--out", required=True, help="输出 xlsx 路径")
    args = ap.parse_args()

    if args.rows:
        src = Path(args.rows)
        if not src.is_file():
            print("TSV 文件不存在：{}".format(src), file=sys.stderr)
            return 1
        text = src.read_text(encoding="utf-8", errors="replace")
        source = str(src)
    else:
        text = sys.stdin.read()
        source = "<stdin>"

    rows = parse_rows(text, source)
    if not rows:
        print("没有任何 changelog 行——不生成空 xlsx", file=sys.stderr)
        return 1

    build_xlsx(args.version, rows, args.out)
    print(
        "build_changelog_xlsx: version={} rows={} out={}".format(
            args.version, len(rows), args.out
        )
    )
    for r in rows:
        print("  [{action}] {sys} / {sub}：{text}".format(
            action=r[2], sys=r[0], sub=r[1], text=r[3][:40]
        ))
    return 0


if __name__ == "__main__":
    sys.exit(main())
