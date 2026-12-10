"""
配置表差异对比工具

对比新旧两个 Excel/CSV 配置表文件，逐行检测新增、修改、删除，
输出结构化 diff 报告供 AI 增量更新工作流使用。

用法：
    python table_diff.py <旧文件路径> <新文件路径> [--key-column <列名>]

示例：
    python table_diff.py 技能配置表_v1.xlsx 技能配置表_v2.xlsx
    python table_diff.py 旧/装备表.csv 新/装备表.csv --key-column id

退出码：
    0 = 成功（无差异或有差异已输出）
    1 = 格式错误（文件无法读取或解析）
    2 = 列结构不一致（列名或列顺序不同）
"""

import argparse
import csv
import sys
from pathlib import Path
from typing import Any

import pandas as pd


# ---------------------------------------------------------------------------
# 文件读取
# ---------------------------------------------------------------------------

def _read_table(file_path: str) -> pd.DataFrame:
    """读取 Excel/CSV 并返回 DataFrame。自动处理编码。"""
    path = Path(file_path)

    if not path.exists():
        print(f"[错误] 文件不存在: {file_path}")
        sys.exit(1)

    suffix = path.suffix.lower()

    try:
        if suffix in (".xlsx", ".xls"):
            df = pd.read_excel(path, dtype=str).fillna("")
        elif suffix == ".csv":
            encodings = ["utf-8", "utf-8-sig", "gbk", "gb2312"]
            last_err = None
            for enc in encodings:
                try:
                    df = pd.read_csv(path, dtype=str, encoding=enc).fillna("")
                    break
                except Exception as e:
                    last_err = e
            else:
                raise ValueError(f"无法以任何编码读取 CSV: {last_err}")
        else:
            print(f"[错误] 不支持的文件格式: {suffix}")
            sys.exit(1)
    except Exception as e:
        print(f"[错误] 读取文件失败: {e}")
        sys.exit(1)

    # 清理列名和值的空白
    df.columns = df.columns.str.strip()
    for col in df.columns:
        df[col] = df[col].astype(str).str.strip()

    return df


# ---------------------------------------------------------------------------
# 列结构校验
# ---------------------------------------------------------------------------

def _validate_columns(old_df: pd.DataFrame, new_df: pd.DataFrame) -> None:
    """检查两个表的列结构是否一致。"""
    old_cols = list(old_df.columns)
    new_cols = list(new_df.columns)

    if old_cols != new_cols:
        only_old = set(old_cols) - set(new_cols)
        only_new = set(new_cols) - set(old_cols)
        parts = []
        if only_old:
            parts.append(f"旧表独有列: {', '.join(sorted(only_old))}")
        if only_new:
            parts.append(f"新表独有列: {', '.join(sorted(only_new))}")
        print("[错误] 列结构不一致")
        for p in parts:
            print(f"  {p}")
        print(f"  旧表列序: {' → '.join(old_cols)}")
        print(f"  新表列序: {' → '.join(new_cols)}")
        sys.exit(2)


# ---------------------------------------------------------------------------
# 关键列判定
# ---------------------------------------------------------------------------

def _determine_key_column(df: pd.DataFrame, user_key: str | None) -> str:
    """确定用于行匹配的关键列。"""
    if user_key:
        if user_key not in df.columns:
            print(f"[错误] 指定的关键列 '{user_key}' 不在表中")
            print(f"  可用列: {', '.join(df.columns)}")
            sys.exit(1)
        return user_key

    # 自动检测
    if len(df.columns) == 0:
        print("[错误] 输入文件无有效列，无法进行差异对比")
        sys.exit(1)
    first_col = df.columns[0]
    first_col_lower = first_col.lower()

    # 第一列名称像是 ID 列 → 使用第一列
    id_patterns = ["id", "编号", "序号", "code", "key"]
    if any(pattern in first_col_lower for pattern in id_patterns):
        return first_col

    # 检查第一列的值是否全部唯一（唯一 → 天然适合做 key）
    values = df[first_col].values
    if len(values) == len(set(values)):
        return first_col

    # 找第一个全列唯一的列
    for col in df.columns:
        vals = df[col].values
        if len(vals) == len(set(vals)):
            return col

    # 没有唯一列 → 用第一列（可能不精确，但这是最好的选择）
    return first_col


# ---------------------------------------------------------------------------
# 差异对比
# ---------------------------------------------------------------------------

def _format_row_summary(row: pd.Series, exclude_col: str | None = None) -> str:
    """将一行数据格式化为简短摘要。"""
    parts = []
    for col, val in row.items():
        if exclude_col and col == exclude_col:
            continue
        parts.append(str(val))
    return "  ".join(parts)


def _changed_fields(
    old_row: pd.Series, new_row: pd.Series, skip_col: str
) -> list[str]:
    """列出所有变更的字段。"""
    changes = []
    for col in old_row.index:
        if col == skip_col:
            continue
        old_val = str(old_row[col])
        new_val = str(new_row[col])
        if old_val != new_val:
            changes.append(f"{col}: {old_val}→{new_val}")
    return changes


def diff_tables(
    old_df: pd.DataFrame,
    new_df: pd.DataFrame,
    key_column: str,
) -> dict[str, list[dict[str, Any]]]:
    """
    对比两个表，返回变更清单。

    返回格式：
    {
        "added": [{"key": ..., "row_num": ..., "summary": ...}, ...],
        "modified": [{"key": ..., "row_num": ..., "changes": [...], "summary": ...}, ...],
        "deleted": [{"key": ..., "row_num": ..., "summary": ...}, ...]
    }
    """
    old_keys = dict(zip(old_df[key_column].values, old_df.iterrows()))
    new_keys = dict(zip(new_df[key_column].values, new_df.iterrows()))

    # 检测重复键
    old_dup = old_df[key_column].duplicated().sum()
    new_dup = new_df[key_column].duplicated().sum()
    if old_dup > 0 or new_dup > 0:
        print(f"  [!] 警告: 检测到重复键值 (旧文件 {old_dup} 行, 新文件 {new_dup} 行)，仅保留每个键的最后一行")

    old_key_set = set(old_keys.keys())
    new_key_set = set(new_keys.keys())

    result: dict[str, list[dict[str, Any]]] = {
        "added": [],
        "modified": [],
        "deleted": [],
    }

    # 新增
    for key in sorted(new_key_set - old_key_set, key=str):
        _, row = new_keys[key]
        result["added"].append({
            "key": str(key),
            "row_num": int(new_df.index.get_loc(new_df[new_df[key_column] == key].index[0])) + 1,
            "summary": _format_row_summary(row),
        })

    # 删除
    for key in sorted(old_key_set - new_key_set, key=str):
        _, row = old_keys[key]
        result["deleted"].append({
            "key": str(key),
            "row_num": int(old_df.index.get_loc(old_df[old_df[key_column] == key].index[0])) + 1,
            "summary": _format_row_summary(row),
        })

    # 修改
    for key in sorted(old_key_set & new_key_set, key=str):
        _, old_row = old_keys[key]
        _, new_row = new_keys[key]
        changes = _changed_fields(old_row, new_row, key_column)
        if changes:
            result["modified"].append({
                "key": str(key),
                "row_num": int(new_df.index.get_loc(new_df[new_df[key_column] == key].index[0])) + 1,
                "changes": changes,
                "summary": _format_row_summary(new_row),
            })

    return result


# ---------------------------------------------------------------------------
# 格式化输出
# ---------------------------------------------------------------------------

def format_diff_output(
    diff_result: dict[str, list[dict[str, Any]]],
    key_column: str,
) -> str:
    """将 diff 结果格式化为 AI 可读的标准输出。"""
    lines = []

    added = diff_result["added"]
    modified = diff_result["modified"]
    deleted = diff_result["deleted"]

    if not any([added, modified, deleted]):
        return "（无差异）"

    for item in added:
        lines.append(
            f"+ ADDED   row {item['row_num']}: {item['key']}  {item['summary']}"
        )

    for item in deleted:
        lines.append(
            f"- DELETED  row {item['row_num']}: {item['key']}  {item['summary']}"
        )

    for item in modified:
        changes_str = "  ".join(item["changes"])
        lines.append(
            f"~ MODIFIED row {item['row_num']}: {item['key']}  {changes_str}"
        )

    # 统计摘要
    lines.append("")
    parts = []
    if added:
        parts.append(f"新增 {len(added)} 行")
    if modified:
        parts.append(f"修改 {len(modified)} 行")
    if deleted:
        parts.append(f"删除 {len(deleted)} 行")
    lines.append(f"--- {' | '.join(parts)} ---")

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="对比新旧配置表文件，输出逐行变更报告"
    )
    parser.add_argument("old_file", help="旧版文件路径 (.xlsx / .csv)")
    parser.add_argument("new_file", help="新版文件路径 (.xlsx / .csv)")
    parser.add_argument(
        "--key-column",
        help="用于行匹配的关键列名（默认自动检测）",
        default=None,
    )
    return parser


def main() -> None:
    args = build_arg_parser().parse_args()

    old_df = _read_table(args.old_file)
    new_df = _read_table(args.new_file)

    _validate_columns(old_df, new_df)

    key_column = _determine_key_column(new_df, args.key_column)

    diff_result = diff_tables(old_df, new_df, key_column)
    output = format_diff_output(diff_result, key_column)

    print(output)

    # 返回 0 即使有差异（差异不是错误），仅真正的读取出错才返回 1
    sys.exit(0)


if __name__ == "__main__":
    main()
