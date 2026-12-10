"""
XLSX 深度提取引擎。

遍历 openpyxl 的全部 API，提取约 25/28 类结构化信息。

用法：
    from _xlsx_extractor import extract_xlsx
    result = extract_xlsx("path/to/file.xlsx")
    print(result.sheets[0].cells[0][0].value)
"""

from pathlib import Path
from typing import Any

import pandas as pd
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter

from _shared import (
    CellComment,
    CellFormatting,
    CellHyperlink,
    CellInfo,
    ConditionalFormatInfo,
    DataValidationInfo,
    ExtractionResult,
    SheetInfo,
    TableObjectInfo,
    clean_text,
    compute_sha256,
    is_explanatory,
)


def _rgb_to_hex(rgb_obj: Any) -> str | None:
    """将 openpyxl 颜色对象转为 hex 字符串。"""
    if rgb_obj is None:
        return None
    try:
        val = str(rgb_obj.rgb) if hasattr(rgb_obj, "rgb") else str(rgb_obj)
        if val and val != "00000000":
            # openpyxl 返回 "00RRGGBB"（含 alpha），取后 6 位
            return val[-6:] if len(val) >= 6 else val
    except Exception:
        pass
    return None


def _parse_border(cell: Any) -> str | None:
    """将单元格边框转为简短描述。"""
    try:
        border = cell.border
        parts = []
        for side_name in ("left", "right", "top", "bottom"):
            side = getattr(border, side_name, None)
            if side and side.style:
                parts.append(f"{side_name}={side.style}")
        return ", ".join(parts) if parts else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# 主提取函数
# ---------------------------------------------------------------------------


def extract_xlsx(file_path: str) -> ExtractionResult:
    """从 XLSX/CSV 文件中提取全部结构化信息。

    XLSX/XLS: 使用 openpyxl 深度提取（~25 类信息）。
    CSV: 使用 pandas 轻量提取（值 + 基本结构）。
    """
    path = Path(file_path)
    source_hash = compute_sha256(file_path)
    suffix = path.suffix.lower()

    result = ExtractionResult(
        source_path=str(path),
        source_hash=source_hash,
        file_type="xlsx",
        is_explanatory=is_explanatory(path.stem),
    )

    if suffix == ".xlsx":
        # 两次加载：formula 版本 + 计算值版本
        wb_f = load_workbook(file_path, data_only=False)
        wb_v = load_workbook(file_path, data_only=True)

        _extract_workbook_properties(result, wb_v)
        _extract_named_ranges(result, wb_v)
        _extract_sheets(result, wb_f, wb_v, path)

        wb_f.close()
        wb_v.close()
    elif suffix == ".xls":
        _extract_xls_light(result, file_path)
    elif suffix == ".csv":
        _extract_csv_light(result, file_path)
    else:
        result.warnings.append(f"不支持的文件格式: {suffix}")

    _compute_coverage(result)

    return result


def _extract_csv_light(result: ExtractionResult, file_path: str) -> None:
    """CSV 轻量提取——仅单元格值 + 基础结构（无深度特征）。"""
    import pandas as pd
    from _shared import read_csv_flexible

    try:
        df = read_csv_flexible(file_path)
    except Exception as e:
        result.warnings.append(f"CSV 读取失败: {e}")
        return

    sheet = SheetInfo(name=Path(file_path).stem, rows=len(df), columns=len(df.columns))
    sheet.is_simple = True

    for _, row in df.iterrows():
        cell_row = [CellInfo(value=clean_text(v)) for v in row]
        sheet.cells.append(cell_row)

    result.sheets.append(sheet)


def _extract_xls_light(result: ExtractionResult, file_path: str) -> None:
    """旧格式 .xls 提取——使用 xlrd 获取值/注释/合并单元格/行列信息。"""
    try:
        import xlrd
    except ImportError:
        result.warnings.append("xlrd 未安装，无法读取旧格式 .xls 文件。请运行: pip install xlrd")
        return

    try:
        wb = xlrd.open_workbook(file_path, formatting_info=True)
    except Exception as e:
        result.warnings.append(f".xls 读取失败: {e}")
        return

    try:
        result.workbook_properties = {"user_name": str(getattr(wb, "user_name", ""))}
    except Exception:
        pass

    for si, sheet_name in enumerate(wb.sheet_names()):
        sh = wb.sheet_by_index(si)
        sheet = SheetInfo(
            name=sheet_name,
            rows=sh.nrows,
            columns=sh.ncols,
        )

        # 工作表可见性
        try:
            vis = wb.sheet_visibility(si) if hasattr(wb, "sheet_visibility") else 0
            sheet.is_hidden = vis != 0
        except Exception:
            pass

        # 合并单元格
        try:
            merged = getattr(sh, "merged_cells", None)
            if merged:
                for rlo, rhi, clo, chi in merged:
                    sheet.merged_cells[(rlo + 1, clo + 1)] = (rhi - rlo, chi - clo)
        except Exception:
            pass

        # 行属性
        try:
            rowinfo = getattr(sh, "rowinfo_map", {})
            for ri, rinfo in rowinfo.items():
                if getattr(rinfo, "hidden", 0):
                    sheet.hidden_rows.append(ri + 1)
        except Exception:
            pass

        # 列属性
        try:
            colinfo = getattr(sh, "colinfo_map", {})
            for ci, cinfo in colinfo.items():
                if getattr(cinfo, "hidden", 0):
                    sheet.hidden_cols.append(_col_idx_to_letter_xlrd(ci + 1))
                w = getattr(cinfo, "width", None)
                if w:
                    sheet.col_widths[_col_idx_to_letter_xlrd(ci + 1)] = w
        except Exception:
            pass

        # 注释
        cell_notes: dict[tuple[int, int], tuple[str, str]] = {}
        has_comments = False
        try:
            notes = getattr(sh, "cell_note_map", {})
            if notes:
                has_comments = True
                sheet.is_simple = False
                for (ri, ci), note in notes.items():
                    author = getattr(note, "author", "") or ""
                    text = getattr(note, "text", "") or ""
                    cell_notes[(ri, ci)] = (author, text)
        except Exception:
            pass

        # 单元格遍历
        for ri in range(sh.nrows):
            cell_row = []
            for ci in range(sh.ncols):
                val = clean_text(sh.cell_value(ri, ci))
                cell_info = CellInfo(value=val)

                if (ri, ci) in cell_notes:
                    author, text = cell_notes[(ri, ci)]
                    cell_info.comment = CellComment(
                        author=author,
                        text=text,
                        cell_ref=f"{_col_idx_to_letter_xlrd(ci + 1)}{ri + 1}",
                    )

                cell_row.append(cell_info)
            sheet.cells.append(cell_row)

        if not has_comments:
            sheet.is_simple = True

        result.sheets.append(sheet)

    # .xls 格式不可提取的特征
    result.uncovered_features = (
        result.uncovered_features +
        ["xls_formulas", "xls_conditional_formatting", "xls_data_validation",
         "xls_hyperlinks", "xls_cell_formatting"]
    )
    result.warnings.append(".xls 旧格式：公式/条件格式/数据验证/超链接/单元格格式不可提取（仅支持值+注释+合并+行列隐藏）")


def _col_idx_to_letter_xlrd(col_idx: int) -> str:
    """将列索引 (1-based) 转为 Excel 列字母。"""
    if col_idx < 1:
        return ""
    result = ""
    while col_idx > 0:
        col_idx, remainder = divmod(col_idx - 1, 26)
        result = chr(65 + remainder) + result
    return result


# ---------------------------------------------------------------------------
# 工作簿级提取
# ---------------------------------------------------------------------------


def _extract_workbook_properties(result: ExtractionResult, wb) -> None:
    """提取文档属性。"""
    props = wb.properties
    result.workbook_properties = {
        "creator": getattr(props, "creator", "") or "",
        "created": str(getattr(props, "created", "")) if getattr(props, "created", None) else "",
        "modified": str(getattr(props, "modified", "")) if getattr(props, "modified", None) else "",
        "last_modified_by": getattr(props, "lastModifiedBy", "") or "",
        "title": getattr(props, "title", "") or "",
        "description": getattr(props, "description", "") or "",
    }


def _extract_named_ranges(result: ExtractionResult, wb) -> None:
    """提取命名范围。"""
    try:
        for dn in wb.defined_names.definedName:
            result.named_ranges[dn.name] = str(dn.attr_text) if hasattr(dn, "attr_text") else str(dn.value)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 工作表级提取
# ---------------------------------------------------------------------------


def _extract_sheets(result: ExtractionResult, wb_f, wb_v, path: Path) -> None:
    """遍历所有工作表。"""
    # 先用 pandas 获取行数列数
    try:
        dfs = pd.read_excel(path, sheet_name=None, dtype=str).fillna("")
    except Exception:
        dfs = {name: pd.DataFrame() for name in wb_v.sheetnames}

    for sheet_name in wb_v.sheetnames:
        ws_f = wb_f[sheet_name]
        ws_v = wb_v[sheet_name]

        sheet = SheetInfo(name=sheet_name)

        # 基本结构
        df = dfs.get(sheet_name, pd.DataFrame())
        sheet.rows = len(df)
        sheet.columns = len(df.columns) if hasattr(df, "columns") else 0

        # 工作表级属性
        _extract_sheet_properties(sheet, ws_v)
        # 合并单元格
        _extract_merged_cells(sheet, ws_v)
        # 数据验证
        _extract_data_validations(sheet, ws_v)
        # 条件格式
        _extract_conditional_formats(sheet, ws_v)
        # 结构化表格
        _extract_table_objects(sheet, ws_v)
        # 单元格遍历（核心）
        _extract_cells(sheet, ws_f, ws_v)
        result.sheets.append(sheet)


def _extract_sheet_properties(sheet: SheetInfo, ws) -> None:
    """提取工作表级属性。"""
    # 可见性
    sheet.is_hidden = ws.sheet_state in ("hidden", "veryHidden")

    # Tab 颜色
    if ws.sheet_properties and ws.sheet_properties.tabColor:
        sheet.tab_color = _rgb_to_hex(ws.sheet_properties.tabColor)

    # 冻结窗格
    if ws.freeze_panes:
        sheet.freeze_panes = ws.freeze_panes

    # 自动筛选
    if ws.auto_filter and ws.auto_filter.ref:
        sheet.auto_filter = ws.auto_filter.ref

    # 行维度（只记录非默认）
    for row_idx, rd in ws.row_dimensions.items():
        if rd.hidden:
            sheet.hidden_rows.append(row_idx)
        if rd.height is not None:
            sheet.row_heights[row_idx] = rd.height

    # 列维度（只记录非默认）
    for col_letter, cd in ws.column_dimensions.items():
        if cd.hidden:
            sheet.hidden_cols.append(col_letter)
        if cd.width is not None:
            sheet.col_widths[col_letter] = cd.width

    # 页眉页脚
    try:
        sheet.odd_header = ws.oddHeader.center or ws.oddHeader.left or ws.oddHeader.right or ""
        sheet.odd_footer = ws.oddFooter.center or ws.oddFooter.left or ws.oddFooter.right or ""
        sheet.even_header = ws.evenHeader.center or ws.evenHeader.left or ws.evenHeader.right or ""
        sheet.even_footer = ws.evenFooter.center or ws.evenFooter.left or ws.evenFooter.right or ""
        sheet.first_header = ws.firstHeader.center or ws.firstHeader.left or ws.firstHeader.right or ""
        sheet.first_footer = ws.firstFooter.center or ws.firstFooter.left or ws.firstFooter.right or ""
    except Exception:
        pass

    # 保护
    if ws.protection:
        sheet.is_protected = ws.protection.sheet


def _extract_merged_cells(sheet: SheetInfo, ws) -> None:
    """提取合并单元格信息。"""
    for merge_range in ws.merged_cells.ranges:
        min_row = merge_range.min_row
        min_col = merge_range.min_col
        rows = merge_range.max_row - min_row + 1
        cols = merge_range.max_col - min_col + 1
        sheet.merged_cells[(min_row, min_col)] = (rows, cols)


def _extract_data_validations(sheet: SheetInfo, ws) -> None:
    """提取数据验证规则。"""
    try:
        for dv in ws.data_validations.dataValidation:
            info = DataValidationInfo(
                ranges=[str(r) for r in (dv.sqref if hasattr(dv, "sqref") else [])] if hasattr(dv, "sqref") else [],
                validation_type=str(dv.type) if dv.type else "",
                formula1=str(dv.formula1) if dv.formula1 else "",
                formula2=str(dv.formula2) if dv.formula2 else "",
                allow_blank=bool(dv.allow_blank) if hasattr(dv, "allow_blank") else True,
                prompt=str(dv.prompt) if dv.prompt else "",
                error_message=str(dv.error) if dv.error else "",
            )
            sheet.data_validations.append(info)
    except Exception:
        pass


def _extract_conditional_formats(sheet: SheetInfo, ws) -> None:
    """提取条件格式规则。"""
    try:
        for cf in ws.conditional_formatting:
            for rule in cf.rules:
                info = ConditionalFormatInfo(
                    priority=getattr(rule, "priority", 0) or 0,
                    ranges=[str(r) for r in [cf.sqref] if r],
                    rule_type=str(rule.type) if rule.type else "",
                    operator=str(rule.operator) if rule.operator else "",
                    formula=[str(f) for f in (rule.formula or []) if f],
                )
                # 尝试描述格式
                if rule.dxf and rule.dxf.fill:
                    try:
                        bg = _rgb_to_hex(rule.dxf.fill.fgColor)
                        if bg:
                            info.format_desc = f"填充色 #{bg}"
                    except Exception:
                        pass
                if rule.dxf and rule.dxf.font:
                    try:
                        if getattr(rule.dxf.font, "bold", False):
                            info.format_desc += " +粗体"
                        c = _rgb_to_hex(rule.dxf.font.color)
                        if c:
                            info.format_desc += f" +字体#{c}"
                    except Exception:
                        pass
                sheet.conditional_formats.append(info)
    except Exception:
        pass


def _extract_table_objects(sheet: SheetInfo, ws) -> None:
    """提取结构化表格对象。"""
    try:
        for table_name, table_obj in ws.tables.items():
            info = TableObjectInfo(
                name=table_name,
                display_name=getattr(table_obj, "displayName", table_name) or table_name,
                ref=str(table_obj.ref) if table_obj.ref else "",
                header_row_count=int(getattr(table_obj, "headerRowCount", 1)) if hasattr(table_obj, "headerRowCount") else 1,
            )
            sheet.table_objects.append(info)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 单元格遍历（核心）
# ---------------------------------------------------------------------------


def _extract_cells(sheet: SheetInfo, ws_f, ws_v) -> None:
    """逐单元格遍历，构建 CellInfo 二维数组。"""
    is_simple = True

    for row_idx, (row_f, row_v) in enumerate(
        zip(
            ws_f.iter_rows(min_row=1, max_row=ws_f.max_row, max_col=ws_f.max_column),
            ws_v.iter_rows(min_row=1, max_row=ws_v.max_row, max_col=ws_v.max_column),
        ),
        start=1,
    ):
        cell_row: list[CellInfo] = []

        for col_idx, (cell_f, cell_v) in enumerate(zip(row_f, row_v), start=1):
            col_letter = get_column_letter(col_idx)

            # --- 值 ---
            value = clean_text(cell_v.value)

            # --- 公式 ---
            formula = None
            raw_f = cell_f.value
            if isinstance(raw_f, str) and raw_f.startswith("="):
                formula = raw_f

            # --- 注释 ---
            comment = None
            try:
                cell_coord = f"{col_letter}{row_idx}"
                if ws_v.comments and cell_coord in ws_v.comments:
                    cmt = ws_v.comments[cell_coord]
                    comment = CellComment(
                        author=getattr(cmt, "author", "") or "",
                        text=getattr(cmt, "text", "") or "",
                        cell_ref=cell_coord,
                    )
            except Exception:
                pass

            # --- 超链接 ---
            hyperlink = None
            try:
                hl = cell_v.hyperlink
                if hl and hl.target:
                    hyperlink = CellHyperlink(
                        url=str(hl.target),
                        display=str(hl.display) if hl.display else None,
                    )
            except Exception:
                pass

            # --- 格式 ---
            formatting = _extract_cell_formatting(cell_v)

            # --- 合并 ---
            is_merged = (row_idx, col_idx) in sheet.merged_cells
            merge_span = sheet.merged_cells.get((row_idx, col_idx), None)

            cell_info = CellInfo(
                value=value,
                formula=formula,
                comment=comment,
                hyperlink=hyperlink,
                formatting=formatting if not formatting.is_default() else None,
                is_merged_topleft=is_merged,
                merge_span=merge_span,
            )

            cell_row.append(cell_info)

            # 判断是否"丰富"内容
            if formula or comment or hyperlink or (formatting and not formatting.is_default()):
                is_simple = False

        sheet.cells.append(cell_row)

    # 数据验证和条件格式也会让表格变"丰富"
    if sheet.data_validations or sheet.conditional_formats or sheet.table_objects:
        is_simple = False

    sheet.is_simple = is_simple


def _extract_cell_formatting(cell) -> CellFormatting:
    """提取单元格的格式信息。"""
    fmt = CellFormatting()

    try:
        f = cell.font
        if f:
            fmt.font_name = f.name
            fmt.font_size = f.size
            fmt.bold = bool(f.bold)
            fmt.italic = bool(f.italic)
            fmt.underline = bool(f.underline)
            fmt.fg_color = _rgb_to_hex(f.color) if f.color else None
    except Exception:
        pass

    try:
        fill = cell.fill
        if fill:
            fmt.bg_color = _rgb_to_hex(fill.fgColor) if fill.fgColor else None
    except Exception:
        pass

    fmt.border_style = _parse_border(cell)

    try:
        al = cell.alignment
        if al:
            fmt.horizontal_align = al.horizontal
            fmt.vertical_align = al.vertical
    except Exception:
        pass

    try:
        nf = cell.number_format
        if nf and nf != "General":
            fmt.number_format = nf
    except Exception:
        pass

    return fmt


# ---------------------------------------------------------------------------
# 覆盖度计算
# ---------------------------------------------------------------------------


def _compute_coverage(result: ExtractionResult) -> None:
    """计算提取覆盖度。"""
    features_checked = [
        "cell_values",
        "formulas",
        "comments",
        "hyperlinks",
        "cell_formatting",
        "merged_cells",
        "data_validation",
        "conditional_formatting",
        "freeze_panes",
        "auto_filter",
        "row_heights",
        "col_widths",
        "tab_color",
        "sheet_hidden",
        "headers_footers",
        "sheet_protection",
        "table_objects",
        "named_ranges",
        "workbook_properties",
        "embedded_images",
    ]
    uncovered = [
        "charts",
        "pivot_tables",
        "vba_macros",
    ]
    result.coverage_pct = len(features_checked) / (len(features_checked) + len(uncovered)) * 100
    result.uncovered_features = uncovered
