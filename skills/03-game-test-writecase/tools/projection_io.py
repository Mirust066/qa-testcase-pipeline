# -*- coding: utf-8 -*-
"""
投影物读写与比对（rebuild_projections / check_crosslayer / export 共用）

口径要点：
- 比对一律走**值级**（JSON 解析后比对象、xlsx 读回比单元格文本），不比字节。
  xlsx 是 zip，openpyxl/xlsxwriter 写入会带当前时间戳，字节必然不同——
  字节级哈希会把「没改」判成「改了」，不可用。
- JSON 写出固定 10 键顺序 + indent=2 + 末尾换行 + 无 BOM，让内容级幂等成立。
- Excel 只把 10 个用例列当投影；12 个交付执行列是执行人填的源，比对时忽略、
  重建时回填（见 exec_backfill_map）。
"""

from __future__ import annotations

import json
from pathlib import Path

# 用例 10 字段（顺序即 JSON 写出顺序，勿改动——骨架/完整用例共用）
CASE_KEYS = [
    "测试用例ID",
    "优先级",
    "子系统",
    "功能模块",
    "测试点",
    "用例维度-验证目标",
    "前置条件",
    "测试步骤",
    "预期结果",
    "备注",
]

# 阶段2 填的前 6 字段（投影自测试点分析 md，阶段3 不得改）
SKELETON_KEYS = CASE_KEYS[:6]
# 阶段3 填的后 3 个数组字段（源：读配置表/知识库展开，不可从上游投影）
PHASE3_KEYS = CASE_KEYS[6:9]
# 备注：阶段2 极简标记（投影）+ 阶段3 展开（源）——混合，重建时按行合并而不整体覆盖
REMARK_KEY = CASE_KEYS[9]

# Excel 10 个用例列（投影）+ 12 个交付执行列（源）
EXCEL_CASE_COLS = [
    "测试用例ID",
    "优先级",
    "子系统",
    "功能模块",
    "测试点",
    "用例维度-验证目标",
    "前置条件",
    "测试步骤",
    "预期结果",
    "用例备注",
]
EXCEL_EXEC_COLS = [
    "执行人\n(一轮)", "执行结果\n(一轮)", "执行时间\n(一轮)", "一轮备注",
    "执行人\n(二轮)", "执行结果\n(二轮)", "执行时间\n(二轮)", "二轮备注",
    "执行人\n(三轮)", "执行结果\n(三轮)", "执行时间\n(三轮)", "三轮备注",
]

# 平铺版第二个工作表名（预期结果逐条拆行）
SPLIT_SHEET = "预期拆行"


# ---------------- JSON ----------------

def read_cases(path: Path) -> list[dict]:
    """读用例/骨架 JSON（容忍 BOM）。返回用例数组。"""
    text = Path(path).read_text(encoding="utf-8-sig")
    data = json.loads(text)
    if isinstance(data, dict):
        # 兼容 {"cases": [...]} 形态
        data = data.get("cases", [])
    return data if isinstance(data, list) else []


def canonicalize(case: dict) -> dict:
    """按 CASE_KEYS 固定顺序输出；缺失键补空。未知键丢弃（防止投影物夹带上游私货）。"""
    out = {}
    for key in CASE_KEYS:
        value = case.get(key)
        if key == REMARK_KEY or key in PHASE3_KEYS:
            out[key] = value if isinstance(value, list) else ([] if value is None else [value])
        else:
            out[key] = "" if value is None else value
    return out


def dump_cases(path: Path, cases: list[dict]) -> None:
    """写 JSON：10 键顺序、indent=2、ensure_ascii=False、末尾换行、无 BOM。"""
    payload = [canonicalize(c) for c in cases]
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    Path(path).write_text(text, encoding="utf-8", newline="\n")


def cases_equal(a: list[dict], b: list[dict]) -> bool:
    """值级比较两个用例数组（顺序敏感，键顺序不敏感）。"""
    if len(a) != len(b):
        return False
    for left, right in zip(a, b):
        for key in CASE_KEYS:
            lv = left.get(key)
            rv = right.get(key)
            if isinstance(lv, list) or isinstance(rv, list):
                lv = lv if isinstance(lv, list) else ([] if lv in (None, "") else [lv])
                rv = rv if isinstance(rv, list) else ([] if rv in (None, "") else [rv])
            if lv != rv:
                return False
    return True


def index_by_id(cases: list[dict]) -> dict[str, dict]:
    return {str(c.get("测试用例ID", "")).strip(): c for c in cases}


# ---------------- XLSX ----------------

def _load_workbook(path: Path):
    from openpyxl import load_workbook

    return load_workbook(filename=str(path), data_only=True)


def read_sheets(path: Path) -> dict[str, list[list[str]]]:
    """把 xlsx 读成 {工作表名: 行×列 的文本矩阵}。缺失值统一成空串。"""
    wb = _load_workbook(path)
    result: dict[str, list[list[str]]] = {}
    for ws in wb.worksheets:
        grid: list[list[str]] = []
        for row in ws.iter_rows(values_only=True):
            grid.append(["" if cell is None else str(cell) for cell in row])
        result[ws.title] = grid
    wb.close()
    return result


def _cell(grid: list[list[str]], r: int, c: int) -> str:
    if r < len(grid) and c < len(grid[r]):
        return grid[r][c]
    return ""


def diff_sheets(
    old_path: Path,
    new_path: Path,
    cols: list[str],
    header_row: int = 0,
) -> list[str]:
    """
    比较两个 xlsx 的指定列内容（值级、全行含标题行）。
    返回差异描述列表（空 = 一致）。只比 cols 里的列，执行列不参与。
    """
    old = read_sheets(old_path)
    new = read_sheets(new_path)
    diffs: list[str] = []

    if set(old) != set(new):
        diffs.append(f"工作表集合不同：现有={sorted(old)} 重建={sorted(new)}")
        return diffs

    for sheet in new:
        old_grid, new_grid = old[sheet], new[sheet]
        if len(old_grid) != len(new_grid):
            diffs.append(f"[{sheet}] 行数不同：现有 {len(old_grid)} 行，重建 {len(new_grid)} 行")
        header = new_grid[header_row] if new_grid else []
        idx_map = {name: i for i, name in enumerate(header)}
        missing = [c for c in cols if c not in idx_map]
        if missing:
            diffs.append(f"[{sheet}] 表头缺列：{missing}")
            continue
        targets = [(name, idx_map[name]) for name in cols]

        for r in range(max(len(old_grid), len(new_grid))):
            for name, c in targets:
                ov = _cell(old_grid, r, c)
                nv = _cell(new_grid, r, c)
                if ov != nv:
                    preview = lambda s: (s[:40] + "…") if len(s) > 40 else s
                    diffs.append(
                        f"[{sheet}] 第 {r + 1} 行「{name}」："
                        f"现有=「{preview(ov)}」 重建=「{preview(nv)}」"
                    )
                    if len(diffs) >= 200:
                        diffs.append("…（差异过多，已截断）")
                        return diffs
    return diffs


def exec_backfill_maps(old_path: Path) -> dict[str, dict]:
    """
    从现有 xlsx 抽出 12 个执行列的值，供重建后回填。三个工作表键口径不同：

    - `Sheet1`（合并版）：一行 = 一条预期结果，测试用例ID 纵向合并只落在块首行
      → 键 = (测试用例ID, 预期结果)
    - `Sheet1`（平铺版）：一行 = 一条用例 → 键 = 测试用例ID
    - `预期拆行`：一行 = 一条预期结果 → 键 = (测试用例ID, 预期结果)

    返回 {"by_id": {...}, "by_case_expected": {...}}；两份都给出，调用方按用途取。
    文件不存在 → 返回空映射（首次导出）。
    """
    result: dict[str, dict] = {"by_id": {}, "by_case_expected": {}}
    if not Path(old_path).exists():
        return result

    for sheet, grid in read_sheets(old_path).items():
        if not grid:
            continue
        header = grid[0]
        idx = {name: i for i, name in enumerate(header)}
        if "测试用例ID" not in idx:
            continue
        exec_idx = [(name, idx[name]) for name in EXCEL_EXEC_COLS if name in idx]
        if not exec_idx:
            continue
        exp_col = idx.get("预期结果")
        cur_id = ""
        for r in range(1, len(grid)):
            row = grid[r]
            case_id = _cell(grid, r, idx["测试用例ID"]).strip()
            if case_id:
                cur_id = case_id
            if not cur_id:
                continue
            values = {name: _cell(grid, r, c) for name, c in exec_idx}
            if not any(v.strip() for v in values.values()):
                continue
            if sheet == SPLIT_SHEET or (exp_col is not None and not case_id):
                # 一行一条预期结果
                expected = _cell(grid, r, exp_col) if exp_col is not None else ""
                result["by_case_expected"].setdefault((cur_id, expected), values)
            else:
                result["by_id"].setdefault(cur_id, values)
    return result


def apply_exec_backfill(
    rows: list[dict],
    maps: dict[str, dict],
    key_mode: str,
) -> list[str]:
    """
    把执行列值回填进待写行（原地改 rows），返回**旧文件里有执行记录、新文件里找不到对应行**的键。

    方向是「旧数据找不到家」，不是「新行在旧文件里没记录」——后者会把从没填过的行
    也报成丢失，一次重导就刷出几十条假告警，真正丢的那几条反而被淹掉。

    key_mode：
      - "by_id"：一行一条用例（平铺版 Sheet1）——改预期结果不影响回填
      - "by_case_expected"：一行一条预期结果（合并版 / 预期拆行）——预期文本变了就没有对应行
    """
    orphaned: list[str] = []
    if key_mode == "by_id":
        wanted: dict = maps.get("by_id", {})
        matched: set = set()
        for row in rows:
            case_id = str(row.get("测试用例ID", "")).strip()
            if not case_id:
                continue
            hit = wanted.get(case_id)
            if hit is None:
                continue
            matched.add(case_id)
            for name, value in hit.items():
                if name in row:
                    row[name] = value
        orphaned = [cid for cid in wanted if cid not in matched]
    else:
        wanted = maps.get("by_case_expected", {})
        matched = set()
        for row in rows:
            case_id = str(row.get("测试用例ID", "")).strip()
            if not case_id:
                continue
            key = (case_id, str(row.get("预期结果", "")))
            hit = wanted.get(key)
            if hit is None:
                continue
            matched.add(key)
            for name, value in hit.items():
                if name in row:
                    row[name] = value
        orphaned = [
            f"{cid}｜{expected[:20]}"
            for (cid, expected) in wanted
            if (cid, expected) not in matched
        ]
    return orphaned


def exec_columns_blank(rows: list[dict]) -> bool:
    """行里 12 个执行列是否全空（用于判断是否值得做回填）。"""
    for row in rows:
        for name in EXCEL_EXEC_COLS:
            if str(row.get(name, "")).strip():
                return False
    return True
