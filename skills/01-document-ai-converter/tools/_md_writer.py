"""
统一 Markdown 渲染器。

将 ExtractionResult 渲染为增强 MD，遵循混合策略的判定规则：
- 列标题注释 → 嵌入字段说明表
- 数据行注释 → `[ⓘ]` 标记 + 文末汇总
- 公式 → 内联 `=FORMULA [=value]`
- 修订追踪 → 独立章节
- 格式偏差 → 数据表前的紧凑表格

用法：
    from _md_writer import render_md, render_xlsx_md, render_docx_md, render_pdf_md
    md = render_md(result)
"""

from pathlib import Path
from typing import Any

from _shared import ExtractionResult, SheetInfo, DocxComment, TrackedChange


def render_md(result: ExtractionResult) -> str:
    """根据文件类型路由到对应的渲染器。"""
    if result.file_type == "xlsx":
        return render_xlsx_md(result)
    elif result.file_type == "docx":
        return render_docx_md(result)
    elif result.file_type == "pdf":
        return render_pdf_md(result)
    return ""


# ===========================================================================
# XLSX 渲染
# ===========================================================================


def render_xlsx_md(result: ExtractionResult) -> str:
    """将 XLSX ExtractionResult 渲染为增强 MD。"""
    parts = [f"# {Path(result.source_path).stem}", ""]

    for s_idx, sheet in enumerate(result.sheets):
        if s_idx > 0 or len(result.sheets) > 1:
            parts.append(f"## {sheet.name}")
            parts.append("")

        if sheet.is_simple:
            parts.append(_render_simple_table(sheet))
        else:
            parts.append(_render_rich_sheet(sheet, result))

        parts.append("")

    return "\n".join(parts)


def _render_simple_table(sheet: SheetInfo) -> str:
    """渲染简单表——仅数据表格（与旧版行为一致）。"""
    parts: list[str] = []
    if not sheet.cells:
        return ""

    num_cols = max(len(row) for row in sheet.cells)
    header = [c.value for c in sheet.cells[0]] if sheet.cells else [f"Col{i}" for i in range(num_cols)]

    parts.append("| " + " | ".join(header) + " |")
    parts.append("|" + "|".join(["---"] * num_cols) + "|")

    for row in sheet.cells[1:]:
        vals = [c.value or "—" for c in row]
        parts.append("| " + " | ".join(vals) + " |")

    parts.append("")
    return "\n".join(parts)


def _render_rich_sheet(sheet: SheetInfo, result: ExtractionResult) -> str:
    """渲染富表——带结构标注、格式偏差、批注、公式。"""
    parts: list[str] = []

    num_cols = max(len(row) for row in sheet.cells) if sheet.cells else 0

    # 1. 结构标注
    structure = _render_structure_annotations(sheet)
    if structure:
        parts.append(structure)

    # 2. 格式偏差
    format_table = _render_formatting_deviations(sheet)
    if format_table:
        parts.append(format_table)

    # 3. 数据验证规则
    dv_table = _render_data_validations(sheet)
    if dv_table:
        parts.append(dv_table)

    # 4. 条件格式规则
    cf_table = _render_conditional_formats(sheet)
    if cf_table:
        parts.append(cf_table)

    # 5. 数据表格（带内联注释/公式标记）
    parts.append("### 表格数据")
    parts.append("")
    parts.append(_render_enhanced_data_table(sheet))

    # 6. 批注汇总
    comments = _render_comments_section(sheet)
    if comments:
        parts.append(comments)

    # 7. 公式汇总
    formulas = _render_formulas_section(sheet)
    if formulas:
        parts.append(formulas)

    # 8. 工作簿属性（仅第1个sheet渲染）
    if sheet is result.sheets[0] and result.workbook_properties:
        parts.append(_render_workbook_props(result.workbook_properties))

    return "\n".join(parts)


def _render_structure_annotations(sheet: SheetInfo) -> str:
    """渲染结构标注表格。"""
    items: list[str] = []
    if sheet.freeze_panes:
        items.append(f"| 冻结窗格 | {sheet.freeze_panes} |")
    if sheet.auto_filter:
        items.append(f"| 自动筛选 | {sheet.auto_filter} |")
    if sheet.is_protected:
        items.append("| 工作表保护 | 已启用 |")
    if sheet.tab_color:
        items.append(f"| Tab 颜色 | #{sheet.tab_color} |")
    if sheet.hidden_rows:
        items.append(f"| 隐藏行 | {', '.join(str(r) for r in sheet.hidden_rows[:10])}{'...' if len(sheet.hidden_rows) > 10 else ''} |")
    if sheet.hidden_cols:
        items.append(f"| 隐藏列 | {', '.join(sheet.hidden_cols[:10])}{'...' if len(sheet.hidden_cols) > 10 else ''} |")

    if not items:
        return ""

    return "### 结构标注\n\n| 结构类型 | 详情 |\n|---------|------|\n" + "\n".join(items) + "\n\n"


def _render_formatting_deviations(sheet: SheetInfo) -> str:
    """渲染格式偏差表（仅列出非默认格式的单元格）。"""
    deviations: list[str] = []
    for ri, row in enumerate(sheet.cells, start=1):
        for ci, cell in enumerate(row, start=1):
            if cell.formatting:
                desc_parts = []
                f = cell.formatting
                if f.bold:
                    desc_parts.append("加粗")
                if f.italic:
                    desc_parts.append("斜体")
                if f.font_size:
                    desc_parts.append(f"{int(f.font_size) if f.font_size == int(f.font_size) else f.font_size}pt")
                if f.fg_color:
                    desc_parts.append(f"字体色 #{f.fg_color}")
                if f.bg_color:
                    desc_parts.append(f"背景色 #{f.bg_color}")
                if f.number_format:
                    desc_parts.append(f"格式: {f.number_format}")
                if f.border_style:
                    desc_parts.append(f"边框: {f.border_style}")
                if desc_parts:
                    col_letter = _col_idx_to_letter(ci)
                    deviations.append(f"| {col_letter}{ri} | {', '.join(desc_parts)} |")

    if not deviations:
        return ""

    return "### 格式偏差\n\n| 位置 | 特殊格式 |\n|------|---------|\n" + "\n".join(deviations) + "\n\n"


def _render_data_validations(sheet: SheetInfo) -> str:
    """渲染数据验证规则。"""
    if not sheet.data_validations:
        return ""

    lines = ["### 数据验证规则", "", "| 范围 | 类型 | 条件 | 提示 |", "|------|------|------|------|"]
    for dv in sheet.data_validations:
        ranges = ", ".join(dv.ranges)
        prompt = dv.prompt[:60] if dv.prompt else "—"
        formula = dv.formula1[:60] if dv.formula1 else "—"
        lines.append(f"| {ranges} | {dv.validation_type} | {formula} | {prompt} |")
    lines.append("")
    return "\n".join(lines)


def _render_conditional_formats(sheet: SheetInfo) -> str:
    """渲染条件格式规则。"""
    if not sheet.conditional_formats:
        return ""

    lines = ["### 条件格式规则", "", "| 优先级 | 范围 | 类型 | 条件 | 格式 |",
             "|--------|------|------|------|------|"]
    for cf in sheet.conditional_formats:
        ranges = ", ".join(cf.ranges)
        formula = ", ".join(cf.formula[:2]) if cf.formula else "—"
        lines.append(f"| {cf.priority} | {ranges} | {cf.rule_type} | {cf.operator} {formula} | {cf.format_desc or '—'} |")
    lines.append("")
    return "\n".join(lines)


def _render_enhanced_data_table(sheet: SheetInfo) -> str:
    """渲染数据表格——第1行作为表头，公式/行级注释内联。
    表头注释：挂 [📝] 标记（详细文本在批注区）。
    """
    if not sheet.cells:
        return ""

    num_cols = max(len(row) for row in sheet.cells)
    header = [
        f"{cell.value} [📝]" if cell.comment else cell.value
        for cell in sheet.cells[0]
    ] if sheet.cells else [f"Col{i}" for i in range(num_cols)]

    # 收集行级批注（用于在单元格值后挂 [ⓘ] 标记）
    data_comments: dict[tuple[int, int], str] = {}
    for ri, row in enumerate(sheet.cells[1:], start=2):
        for ci, cell in enumerate(row, start=1):
            if cell.comment:
                data_comments[(ri, ci)] = cell.comment.text

    lines = ["| " + " | ".join(header) + " |"]
    lines.append("|" + "|".join(["---"] * num_cols) + "|")

    for ri, row in enumerate(sheet.cells[1:], start=2):
        vals: list[str] = []
        for ci, cell in enumerate(row, start=1):
            v = cell.value or "—"
            # 行级注释标记
            if (ri, ci) in data_comments:
                v += " [ⓘ]"
            # 公式内联
            if cell.formula:
                v = f"{cell.formula} [={v}]" if cell.value else cell.formula
            vals.append(v)
        lines.append("| " + " | ".join(vals) + " |")

    lines.append("")

    # 注释标记说明
    if data_comments:
        lines.append("> ⓘ = 单元格有批注，详情见下方「批注」")
        lines.append("")

    return "\n".join(lines)


def _render_comments_section(sheet: SheetInfo) -> str:
    """渲染批注汇总表。"""
    comments: list[tuple[str, str, str]] = []  # (位置, 作者, 内容)
    has_header_comment = False

    for ri, row in enumerate(sheet.cells, start=1):
        for ci, cell in enumerate(row, start=1):
            if cell.comment:
                col_letter = _col_idx_to_letter(ci)
                ref = f"{col_letter}{ri}"
                # 第1行（表头）的注释在下方以独立段落渲染
                if ri == 1:
                    has_header_comment = True
                    continue
                # 用 ID 列（第1列）的值作为定位前缀
                id_val = row[0].value if row else ""
                loc = f"{id_val} / {sheet.cells[0][ci-1].value if sheet.cells else col_letter}" if id_val else f"{ref} ({sheet.cells[0][ci-1].value if sheet.cells and ci <= len(sheet.cells[0]) else col_letter})"
                comments.append((loc, cell.comment.author, cell.comment.text))

    if not comments and not has_header_comment:
        return ""

    lines = ["### 批注", ""]

    # 表头注释
    if has_header_comment:
        for ci, cell in enumerate(sheet.cells[0], start=1):
            if cell.comment:
                field_name = cell.value or f"Col{ci}"
                lines.append(f"- **{field_name}** 📝 *{cell.comment.author}*：{cell.comment.text}")
        if comments:
            lines.append("")

    if comments:
        lines.append("| 位置 | 作者 | 内容 |")
        lines.append("|------|------|------|")
        for loc, author, text in comments:
            text_clean = text.replace("\n", " ").replace("|", "\\|")
            lines.append(f"| {loc} | {author} | {text_clean} |")
        lines.append("")

    return "\n".join(lines)


def _render_formulas_section(sheet: SheetInfo) -> str:
    """渲染公式汇总表。"""
    formulas: list[tuple[str, str, str]] = []
    for ri, row in enumerate(sheet.cells, start=1):
        for ci, cell in enumerate(row, start=1):
            if cell.formula:
                col_letter = _col_idx_to_letter(ci)
                ref = f"{col_letter}{ri}"
                formulas.append((ref, cell.formula, cell.value))

    if not formulas:
        return ""

    lines = ["### 公式", "", "| 位置 | 公式 | 计算值 |", "|------|------|--------|"]
    for ref, formula, value in formulas:
        lines.append(f"| {ref} | `{formula}` | {value} |")
    lines.append("")
    return "\n".join(lines)


def _render_workbook_props(props: dict[str, str]) -> str:
    """渲染工作簿属性。"""
    lines = ["### 文档属性", "", "| 属性 | 值 |", "|------|----|"]
    for key, val in props.items():
        if val:
            lines.append(f"| {key} | {val} |")
    lines.append("")
    return "\n".join(lines)


# ===========================================================================
# DOCX 渲染
# ===========================================================================


def render_docx_md(result: ExtractionResult) -> str:
    """将 DOCX ExtractionResult 渲染为增强 MD。
    正文含内联格式渲染 + 图片占位 + 文档属性前移。
    """
    parts = [f"# {Path(result.source_path).stem}", ""]

    # 文档属性（前移到标题后）
    if result.workbook_properties:
        parts.append(_render_workbook_props(result.workbook_properties))

    # 正文内容
    all_imgs = result.docx_images

    img_idx = 0

    def _next_image_fname():
        nonlocal img_idx
        if img_idx < len(all_imgs):
            fname = all_imgs[img_idx].output_filename
        else:
            fname = f"image_{img_idx + 1}.png"
        img_idx += 1
        return fname

    def _render_para(para: dict) -> list[str]:
        """渲染单个段落（含图片占位），与原文渲染逻辑一致。"""
        lines: list[str] = []
        style = para.get("style", "")
        text = para.get("text", "")
        runs = para.get("runs", [])
        has_special_fmt = para.get("has_special_fmt", False)

        if not text.strip():
            lines.append("")
            # 检查是否在有特殊格式的空段落中有图片
            if para.get("has_image"):
                lines.append(f"![图片](images/{_next_image_fname()})")
                lines.append("")
            return lines

        # 渲染段落文本（标题跳过内联格式，其他段落保留粗体/斜体/颜色）
        is_heading = style.startswith("Heading") or style.startswith("heading")
        if has_special_fmt and runs and not is_heading:
            rendered = _render_formatted_paragraph(runs, style)
        else:
            rendered = text

        if is_heading:
            level = 1
            try:
                level = int(style.replace("Heading", "").replace("heading", "").strip())
            except ValueError:
                level = 2
            level = min(level, 6)
            lines.append(f"{'#' * level} {rendered}")
            lines.append("")
        elif style and "List" in style:
            lines.append(f"- {rendered}")
        else:
            lines.append(rendered)
            lines.append("")

        # 段落末尾的图片
        if para.get("has_image"):
            lines.append(f"![图片](images/{_next_image_fname()})")
            lines.append("")
        return lines

    def _render_table(idx: int) -> list[str]:
        """渲染单个表格（保留编号，位置内联在原文处）。"""
        table = result.tables[idx]
        return [_render_generic_table_md(table, f"表格 {idx + 1}"), ""]

    # 按文档原始顺序交错渲染段落与表格
    if result.body_blocks:
        for block in result.body_blocks:
            if block["kind"] == "paragraph":
                parts.extend(_render_para(result.paragraphs[block["index"]]))
            else:
                parts.extend(_render_table(block["index"]))
    else:
        # 兼容无 body_blocks 的数据：段落在前、表格统一在后（旧行为）
        for para in result.paragraphs:
            parts.extend(_render_para(para))
        for idx in range(len(result.tables)):
            parts.extend(_render_table(idx))

    # 页眉页脚
    if result.headers or result.footers:
        parts.append("---")
        parts.append("")
        parts.append("### 页眉页脚 [脚本提取]")
        parts.append("")
        for k, v in result.headers.items():
            parts.append(f"**{k}**：{v}")
            parts.append("")
        for k, v in result.footers.items():
            parts.append(f"**{k}**：{v}")
            parts.append("")

    # 修订追踪
    if result.tracked_changes:
        parts.append("---")
        parts.append("")
        parts.append(_render_tracked_changes(result.tracked_changes))

    # 批注
    if result.docx_comments:
        parts.append("---")
        parts.append("")
        parts.append(_render_docx_comments(result.docx_comments))

    return "\n".join(parts)


def _render_formatted_paragraph(runs: list[dict], style: str) -> str:
    """将格式化 runs 渲染为 Markdown（内联 HTML span 标记颜色）。
    颜色用 <span style="color:#RRGGBB">text</span> 包裹，清楚标识哪些文字被标色。
    """
    result = ""
    for r in runs:
        text = r.get("text", "")
        if not text:
            continue

        r_bold = r.get("bold", False)
        r_italic = r.get("italic", False)
        r_color = r.get("font_color", "")

        segment = text
        # 颜色标记：用 HTML span 包裹，明确范围和色值
        if r_color:
            segment = f'<span style="color:#{r_color}">{segment}</span>'
        # 粗体/斜体
        if r_bold:
            segment = f"**{segment}**"
        if r_italic:
            segment = f"*{segment}*"

        result += segment

    return result


def _render_generic_table_md(table: list[list[str]], label: str = "") -> str:
    """渲染任意二维表格为 MD 表格。label 可选如 "表格 1"。"""
    if not table:
        return ""
    lines = [f"**{label}**", ""] if label else []
    max_cols = max(len(row) for row in table)
    lines.append("| " + " | ".join(table[0]) + " |")
    lines.append("|" + "|".join(["---"] * max_cols) + "|")
    for row in table[1:]:
        padded = list(row) + ["—"] * (max_cols - len(row))
        lines.append("| " + " | ".join(padded[:max_cols]) + " |")
    lines.append("")
    return "\n".join(lines)


def _render_tracked_changes(changes: list[TrackedChange]) -> str:
    """渲染修订追踪记录。"""
    lines = ["### 修订追踪记录 [脚本提取]", ""]
    lines.append("| 操作 | 作者 | 时间 | 内容 |")
    lines.append("|------|------|------|------|")
    for tc in changes:
        icon = "➕ 插入" if tc.change_type == "insertion" else "➖ 删除"
        text = tc.text[:100].replace("\n", " ").replace("|", "\\|")
        lines.append(f"| {icon} | {tc.author} | {tc.date} | {text} |")
    lines.append("")
    return "\n".join(lines)


def _render_docx_comments(comments: list[DocxComment]) -> str:
    """渲染 DOCX 批注。"""
    lines = ["### 批注 [脚本提取]", ""]
    lines.append("| ID | 作者 | 时间 | 引用文本 | 批注内容 |")
    lines.append("|----|------|------|---------|---------|")
    for c in comments:
        anchor = c.anchor_text[:40].replace("\n", " ").replace("|", "\\|") if c.anchor_text else "—"
        text = c.text[:200].replace("\n", " ").replace("|", "\\|")
        date_short = c.date[:10] if c.date else "—"
        lines.append(f"| {c.comment_id} | {c.author} | {date_short} | {anchor} | {text} |")
    lines.append("")
    return "\n".join(lines)


# ===========================================================================
# PDF 渲染
# ===========================================================================


def render_pdf_md(result: ExtractionResult) -> str:
    """将 PDF ExtractionResult 渲染为增强 MD。
    按页交错渲染——有表格的页面优先渲染结构化表格，跳过破碎文本。
    """
    parts = [f"# {Path(result.source_path).stem}", ""]

    # 文档属性
    if result.workbook_properties:
        parts.append(_render_workbook_props(result.workbook_properties))

    # 表格→页号映射
    table_pages = getattr(result, "_table_pages", {})
    tables = result.tables  # flat list of [[str]]

    # 按页分组
    paras_by_page: dict[int, list] = {}
    for para in result.paragraphs:
        pg = para.get("page", 0)
        paras_by_page.setdefault(pg, []).append(para)

    imgs_by_page: dict[int, list] = {}
    for img in result.pdf_images:
        pg = img.get("page", 0)
        imgs_by_page.setdefault(pg, []).append(img)

    page_tables = {}
    for ti, table in enumerate(tables):
        pg = table_pages.get(ti, 0)
        page_tables.setdefault(pg, []).append(table)

    total_pages = result.pdf_pages
    table_idx = 1  # 全局表格序号

    for pg in range(1, total_pages + 1):
        pg_tables = page_tables.get(pg, [])
        pg_imgs = imgs_by_page.get(pg, [])

        if pg > 1 or table_pages:
            parts.append(f"### 第 {pg} 页")
            parts.append("")

        # 图片
        for img in pg_imgs:
            w, h = img.get("width", 0), img.get("height", 0)
            name = img.get("name", "?")
            parts.append(f"> 📷 图片 `{name}` ({w:.0f}×{h:.0f}px)")
            parts.append("")

        # 有表格 → 渲染表格
        if pg_tables:
            for t in pg_tables:
                parts.append(f"**表格 {table_idx}**")
                parts.append("")
                parts.append(_render_generic_table_md(t, f"表格 {table_idx}"))
                parts.append("")
                table_idx += 1
        # 纯文本页
        else:
            for para in paras_by_page.get(pg, []):
                text = para.get("text", "")
                if text.strip():
                    parts.append(text)
                    parts.append("")

    # 超链接
    if result.pdf_hyperlinks:
        parts.append("---")
        parts.append("")
        parts.append("### 超链接 [脚本提取]")
        parts.append("")
        for h in result.pdf_hyperlinks:
            parts.append(f"- 第{h.page}页：[{h.display_text or h.url}]({h.url})")
        parts.append("")

    # 注释
    if result.pdf_annotations:
        parts.append("---")
        parts.append("")
        parts.append("### 注释 [脚本提取]")
        parts.append("")
        for a in result.pdf_annotations:
            parts.append(f"- 第{a.page}页 [{a.annot_type}]：{a.content}")
        parts.append("")

    return "\n".join(parts)


# ===========================================================================
# 工具函数
# ===========================================================================


def _col_idx_to_letter(col_idx: int) -> str:
    """将列索引 (1-based) 转为 Excel 列字母。"""
    if col_idx < 1:
        return ""
    result = ""
    while col_idx > 0:
        col_idx, remainder = divmod(col_idx - 1, 26)
        result = chr(65 + remainder) + result
    return result
