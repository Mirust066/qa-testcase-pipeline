"""
配置表差异对比工具（CLI 版）

对比新旧两个目录中的 Excel 配置表文件，逐行检测新增、修改、删除，
输出彩色 diff Excel 报告 + 文本摘要。

用法：
    python ExcelCompareTool.py --old <旧目录> --new <新目录> --out <输出目录> --key id

示例：
    python ExcelCompareTool.py --old old_batch/ --new new_batch/ --out diff_reports/ --key id
"""

import argparse
import glob
import os
import sys
from pathlib import Path

import pandas as pd
from openpyxl import Workbook
from openpyxl.styles import PatternFill, Font


# ---------------------------------------------------------------------------
# 颜色样式
# ---------------------------------------------------------------------------

FILLS = {
    "新增": PatternFill(start_color="C6EFCE", end_color="C6EFCE", fill_type="solid"),
    "修改-原值": PatternFill(start_color="F2F2F2", end_color="F2F2F2", fill_type="solid"),
    "修改-新值": PatternFill(start_color="FFFFFF", end_color="FFFFFF", fill_type="solid"),
    "高亮": PatternFill(start_color="FFEB9C", end_color="FFEB9C", fill_type="solid"),
    "删除": PatternFill(start_color="F2F2F2", end_color="F2F2F2", fill_type="solid"),
    "重复": PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid"),
}


# ---------------------------------------------------------------------------
# 核心对比逻辑
# ---------------------------------------------------------------------------

def compare_logic(old_dir: str, new_dir: str, out_dir: str, key_col: str) -> str:
    """执行核心对比逻辑，返回文本摘要。"""
    new_files = glob.glob(os.path.join(new_dir, "*.xls*"))
    summary: list[str] = []
    total_added = 0
    total_modified = 0
    total_deleted = 0
    total_duplicates = 0

    for nf in sorted(new_files):
        fname = os.path.basename(nf)
        of = os.path.join(old_dir, fname)
        if not os.path.exists(of):
            continue

        try:
            df_old_raw = pd.read_excel(of, dtype=str).fillna("")
            df_new_raw = pd.read_excel(nf, dtype=str).fillna("")

            if key_col not in df_new_raw.columns:
                summary.append(f"⚠️ {fname}: 找不到主键列 '{key_col}'，跳过")
                continue

            if key_col not in df_old_raw.columns:
                summary.append(f"⚠️ {fname}: 旧文件中找不到主键列 '{key_col}'，跳过")
                continue

            # 检测重复 ID
            df_new_duplicates = df_new_raw[df_new_raw.duplicated(subset=[key_col], keep=False)]

            # 按主键去重后建索引
            df_old = df_old_raw.drop_duplicates(subset=[key_col]).set_index(key_col)
            df_new = df_new_raw.drop_duplicates(subset=[key_col]).set_index(key_col)

            all_ids = df_new.index.union(df_old.index)
            all_cols = df_new.columns.tolist()

            wb = Workbook()
            ws = wb.active
            ws.append(["变更类型", key_col] + all_cols)

            added = 0
            modified = 0
            deleted = 0
            duplicates = 0

            for _id in all_ids:
                # 优先级1：重复 ID
                if not df_new_duplicates.empty and _id in df_new_duplicates[key_col].values:
                    dup_rows = df_new_duplicates[df_new_duplicates[key_col] == _id]
                    for _, r in dup_rows.iterrows():
                        ws.append(["重复ID", _id] + r.drop(key_col).tolist())
                        for cell in ws[ws.max_row]:
                            cell.fill = FILLS["重复"]
                    duplicates += 1
                    continue

                in_old = _id in df_old.index
                in_new = _id in df_new.index

                # 优先级2：新增
                if in_new and not in_old:
                    ws.append(["新增", _id] + df_new.loc[_id].values.tolist())
                    for cell in ws[ws.max_row]:
                        cell.fill = FILLS["新增"]
                    added += 1
                # 优先级3：删除
                elif in_old and not in_new:
                    ws.append(["删除", _id] + [df_old.loc[_id].get(c, "") for c in all_cols])
                    for cell in ws[ws.max_row]:
                        cell.fill = FILLS["删除"]
                        cell.font = Font(color="808080", strike=True)
                    deleted += 1
                # 优先级4：修改
                else:
                    r_o, r_n = df_old.loc[_id], df_new.loc[_id]
                    diffs = [c for c in all_cols if r_o.get(c, "") != r_n[c]]
                    if diffs:
                        ws.append(["修改-原值", _id] + [r_o.get(c, "") for c in all_cols])
                        for cell in ws[ws.max_row]:
                            cell.fill = FILLS["修改-原值"]
                        ws.append(["修改-新值", _id] + r_n.values.tolist())
                        for c_idx, c_name in enumerate(all_cols, start=3):
                            if c_name in diffs:
                                ws.cell(row=ws.max_row, column=c_idx).fill = FILLS["高亮"]
                        modified += 1

            total_changes = added + modified + deleted + duplicates
            if total_changes > 0:
                os.makedirs(out_dir, exist_ok=True)
                out_path = os.path.join(out_dir, f"对比_{os.path.splitext(fname)[0]}.xlsx")
                wb.save(out_path)
                detail = " | ".join([p for p in [f"新增{added}" if added else "",
                                                  f"修改{modified}" if modified else "",
                                                  f"删除{deleted}" if deleted else "",
                                                  f"重复ID{duplicates}" if duplicates else ""] if p])
                summary.append(f"✅ {fname}: {detail}")
            else:
                summary.append(f"— {fname}: 无变更")

            total_added += added
            total_modified += modified
            total_deleted += deleted
            total_duplicates += duplicates

        except Exception as e:
            summary.append(f"❌ {fname}: 出错 — {e}")

    # 统计摘要
    stats = [f"新增: {total_added}", f"修改: {total_modified}",
             f"删除: {total_deleted}", f"重复ID: {total_duplicates}"]
    summary.append("")
    summary.append("---")
    summary.append(" | ".join(s for s in stats if int(s.split(": ")[1]) > 0) or "无变更")

    return "\n".join(summary) if summary else "没有发现任何变更文件。"


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="对比新旧配置表文件夹，输出彩色 Excel diff 报告"
    )
    parser.add_argument("--old", required=True, help="旧批次文件夹路径")
    parser.add_argument("--new", required=True, help="新批次文件夹路径")
    parser.add_argument("--out", required=True, help="对比结果输出文件夹")
    parser.add_argument("--key", default="id", help="主键列名（默认: id）")
    return parser


def main() -> None:
    args = build_arg_parser().parse_args()

    if not os.path.isdir(args.old):
        print(f"[错误] 旧目录不存在: {args.old}", file=sys.stderr)
        sys.exit(1)
    if not os.path.isdir(args.new):
        print(f"[错误] 新目录不存在: {args.new}", file=sys.stderr)
        sys.exit(1)

    os.makedirs(args.out, exist_ok=True)
    result = compare_logic(args.old, args.new, args.out, args.key)
    print(result)


if __name__ == "__main__":
    main()
