"""
共享工具模块 —— document-ai-converter 所有脚本的统一依赖。

提供：
  - 常量 (EXPLANATORY_KEYWORDS, BIG_TABLE_THRESHOLD)
  - 工具函数 (CSV 多编码读取, SHA256, 文本清理等)
  - 数据结构 (ExtractionResult, SheetInfo, CellComment 等 dataclass)

用法：
    from _shared import (
        EXPLANATORY_KEYWORDS, is_explanatory, clean_text,
        read_csv_flexible, read_table, compute_sha256,
        ExtractionResult, SheetInfo, CellComment, CellHyperlink,
        CellFormatting, write_md_with_frontmatter,
    )
"""

import hashlib
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

import pandas as pd

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

EXPLANATORY_KEYWORDS = [
    "说明", "备注", "Note", "ReadMe", "Changelog", "readme",
    "changelog", "注释", "备忘", "版本记录", "更新日志",
]

BIG_TABLE_THRESHOLD = 20_000  # rows × columns


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def is_explanatory(name: str) -> bool:
    """检测 sheet 名或文件名是否为说明类。"""
    return any(kw.lower() in name.lower() for kw in EXPLANATORY_KEYWORDS)


def clean_text(value: Any) -> str:
    """清理单元格文本，保留可读性。"""
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return ""
    text = str(value).strip()
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text


def is_row_empty(row: list[str]) -> bool:
    """判断一行是否全空。"""
    return all(not cell.strip() for cell in row)


def safe_filename(name: str) -> str:
    """替换文件名中的非法字符，处理 Windows 保留名和尾部空格/点号。"""
    for ch in r'\/:*?"<>|':
        name = name.replace(ch, "_")
    # Windows: 去除尾部空格和点号
    name = name.rstrip(". ")
    # Windows: 检测保留名
    reserved = {"CON", "PRN", "AUX", "NUL"}
    reserved |= {f"COM{i}" for i in range(1, 10)}
    reserved |= {f"LPT{i}" for i in range(1, 10)}
    base = name.split(".")[0].upper()
    if base in reserved:
        name = "_" + name
    return name


def _cell_to_text(value: Any) -> str:
    """单元格值 → 规范文本（整数浮点去 .0，空值→""）。"""
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def read_sheet_grid(ws) -> list[list[str]]:
    """将 openpyxl 工作表读为二维文本网格：合并单元格左上值填充全区，空值→""。"""
    grid: list[list[str]] = []
    for row in ws.iter_rows():
        grid.append([_cell_to_text(cell.value) for cell in row])
    for rng in ws.merged_cells.ranges:
        top_val = _cell_to_text(ws.cell(rng.min_row, rng.min_col).value)
        for r in range(rng.min_row, rng.max_row + 1):
            if r - 1 >= len(grid):
                break
            for c in range(rng.min_col, rng.max_col + 1):
                if c - 1 < len(grid[r - 1]):
                    grid[r - 1][c - 1] = top_val
    return grid


def trim_empty_rows(grid: list[list[str]]) -> list[list[str]]:
    """去掉尾部全空行。"""
    while grid and all(c == "" for c in grid[-1]):
        grid.pop()
    return grid


_HEADER_SCAN_MAX = 15


def _cell_kind(c: str) -> str:
    """单元格类别：data（数值/颜色）/ ident（纯 ASCII 标识符或短中文词）/ other。"""
    if not c:
        return "empty"
    if re.fullmatch(r"[+-]?\d+(\.\d+)?([eE][+-]?\d+)?", c):
        return "data"
    if re.fullmatch(r"#[0-9A-Fa-f]{6,8}", c):
        return "data"
    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", c):
        return "ident"
    if re.fullmatch(r"[一-鿿]{1,6}", c):
        return "ident"
    return "other"


def detect_header_row(grid: list[list[str]]) -> tuple[int | None, bool, bool]:
    """智能表头检测。

    返回 (header_idx | None, no_header: bool, multiblock: bool)。
    规则：
    - 跳过首部全空行（仅扫描前 _HEADER_SCAN_MAX 行）
    - 首个非空行：ident 数量 ≥2 且 ≥ data 数量 → 表头；否则 → 无表头
      （Noun 首行 0 ident + 颜色值 → 无表头；Martial 表头 13 ident + 1 残值 → 表头）
    - 多区块布局两种签名：
      ① 表头行内存在"非空段 → 空列 → 非空段"（如 Weapons 左/右区块间隔空列）
      ② 表头行尾部空单元格，其对应列下方有数据（右区块表头缺失，如 Journey/LongTermProgress）
    - 扫描范围内找不到非空行 → 无表头
    """
    for i, row in enumerate(grid[:_HEADER_SCAN_MAX]):
        if all(c == "" for c in row):
            continue
        kinds = [_cell_kind(c) for c in row]
        n_ident = kinds.count("ident")
        n_data = kinds.count("data")
        if n_ident >= 2 and n_ident >= n_data:
            multiblock = False
            # 签名①：空列间隔后仍有非空段
            seen = False
            gap = 0
            for c in row:
                if c == "":
                    gap += 1
                else:
                    if gap >= 1 and seen:
                        multiblock = True
                    gap = 0
                    seen = True
            # 签名②：表头尾部空单元格 ≥3 列且对应列下方有数据（右区块表头缺失；
            # 阈值 3 排除尾部 1~2 个杂散空列的普通表，如 Debuff/Dreams）
            if not multiblock:
                last_nonempty = max((j for j, c in enumerate(row) if c != ""), default=-1)
                trailing_empties = len(row) - 1 - last_nonempty
                if trailing_empties >= 3:
                    data_rows = grid[i + 1:]
                    if data_rows and any(
                        any(r[j] != "" for r in data_rows)
                        for j in range(last_nonempty + 1, len(row))
                    ):
                        multiblock = True
            return i, False, multiblock
        return None, True, False
    return None, True, False


def grid_to_header_data(
    grid: list[list[str]],
) -> tuple[list[str] | None, list[list[str]], bool]:
    """网格 → (header | None, data_rows, multiblock)。

    - 表头空单元格补中性占位 列{i}（只转化不推测）
    - 尾部全空列（表头占位且数据全空）剔除
    - no_header 时 header=None、全部行作为数据
    - 数据行补齐/截齐到表头宽度
    """
    grid = trim_empty_rows(grid)
    if not grid:
        return None, [], False
    header_idx, no_header, multiblock = detect_header_row(grid)
    if no_header:
        rows = [list(r) for r in grid]
        width = max((len(r) for r in rows), default=0)
        rows = [r + [""] * (width - len(r)) for r in rows]
        # 尾部全空列剔除（如 Noun 第 4 列全 None）
        while width > 0 and all(r[width - 1] == "" for r in rows):
            width -= 1
            rows = [r[:-1] for r in rows]
        return None, rows, multiblock
    header: list[tuple[str, bool]] = []
    for i, c in enumerate(grid[header_idx]):
        header.append((c if c != "" else f"列{i}", c == ""))
    data = [list(r) for r in grid[header_idx + 1:]]
    while header and header[-1][1] and all(r[-1] == "" for r in data):
        header.pop()
        data = [r[:-1] for r in data]
    names = [h[0] for h in header]
    width = len(names)
    data = [r + [""] * (width - len(r)) if len(r) < width else r[:width] for r in data]
    return names, data, multiblock


def split_md_row(line: str) -> list[str]:
    """按 MD 表格语义切分一行：\\| 为转义不切分，裸 | 一律当分隔。"""
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    cells: list[str] = []
    buf: list[str] = []
    i = 0
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s) and s[i + 1] == "|":
            buf.append("|")
            i += 2
        elif s[i] == "|":
            cells.append("".join(buf).strip())
            buf = []
            i += 1
        else:
            buf.append(s[i])
            i += 1
    cells.append("".join(buf).strip())
    return cells


def compute_sha256(file_path: str | Path) -> str:
    """计算文件 SHA256 哈希。文件不存在时返回空字符串并输出警告。"""
    path = Path(file_path)
    if not path.exists():
        import sys
        print(f"  [!] 警告: 文件不存在，无法计算哈希: {file_path}", file=sys.stderr)
        return ""
    sha = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            sha.update(chunk)
    return sha.hexdigest()


def read_csv_flexible(file_path: str, header: int | None = 0) -> pd.DataFrame:
    """多编码尝试读取 CSV。依次尝试 UTF-8 / UTF-8-BOM / UTF-16 / GBK / GB2312。"""
    encodings = ["utf-8", "utf-8-sig", "utf-16", "utf-16-le", "gbk", "gb2312"]
    last_err = None
    for enc in encodings:
        try:
            return pd.read_csv(file_path, dtype=str, encoding=enc, header=header).fillna("")
        except Exception as e:
            last_err = e
    raise ValueError(f"无法读取 CSV (已尝试 {encodings}): {last_err}")


def read_table(file_path: str) -> pd.DataFrame:
    """统一读取 XLSX / CSV 为 DataFrame，CSV 自动检测编码。"""
    path = Path(file_path)
    suffix = path.suffix.lower()
    if suffix in (".xlsx", ".xls"):
        return pd.read_excel(file_path, dtype=str).fillna("")
    elif suffix == ".csv":
        return read_csv_flexible(file_path)
    else:
        raise ValueError(f"不支持的文件格式: {suffix}")


def write_md_with_frontmatter(
    out_path: Path,
    md_content: str,
    source_path: str,
    sheet: str | None = None,
) -> None:
    """写入带 YAML frontmatter 的 MD 文件。

    sheet 非空时写入三级溯源（多 Sheet 工作簿场景）：
    来源=原始工作簿路径 + Sheet 行 + 原始工作簿哈希。
    """
    source_hash = compute_sha256(source_path)
    header = (
        f"---\n"
        f"来源：{source_path}\n"
    )
    if sheet:
        header += f"Sheet：{sheet}\n"
    header += (
        f"转换时间：{datetime.now().isoformat()}\n"
        f"原始文件哈希：{source_hash}\n"
        f"---\n\n"
    )
    try:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(header + md_content)
    except (PermissionError, OSError) as e:
        import sys
        print(f"  [!] 错误: 无法写入文件 {out_path}: {e}", file=sys.stderr)
        raise


# ---------------------------------------------------------------------------
# 结构化数据模型
# ---------------------------------------------------------------------------

@dataclass
class CellComment:
    """单元格批注。"""
    author: str
    text: str
    cell_ref: str = ""  # e.g. "B3"


@dataclass
class CellHyperlink:
    """单元格超链接。"""
    url: str
    display: str | None = None


@dataclass
class CellFormatting:
    """单元格格式信息（仅记录偏离默认格式的属性）。"""
    font_name: str | None = None
    font_size: float | None = None
    bold: bool = False
    italic: bool = False
    underline: bool = False
    fg_color: str | None = None   # hex like "FF0000"
    bg_color: str | None = None   # hex like "FFFF00"
    border_style: str | None = None
    horizontal_align: str | None = None
    vertical_align: str | None = None
    number_format: str | None = None

    def is_default(self) -> bool:
        """是否全部为默认值（无特殊格式）。"""
        return not any([
            self.font_name, self.font_size, self.bold, self.italic,
            self.underline, self.fg_color, self.bg_color, self.border_style,
            self.horizontal_align, self.vertical_align, self.number_format,
        ])


@dataclass
class CellInfo:
    """单个单元格的完整信息。"""
    value: str
    formula: str | None = None          # 如 "=SUM(A1:A10)"
    comment: CellComment | None = None
    hyperlink: CellHyperlink | None = None
    formatting: CellFormatting | None = None
    is_merged_topleft: bool = False     # 是否为合并区域左上角
    merge_span: tuple[int, int] | None = None  # (行数, 列数)


@dataclass
class DataValidationInfo:
    """数据验证规则。"""
    ranges: list[str] = field(default_factory=list)
    validation_type: str = ""       # list / whole / decimal / date / textLength
    formula1: str = ""
    formula2: str = ""
    allow_blank: bool = True
    prompt: str = ""
    error_message: str = ""


@dataclass
class ConditionalFormatInfo:
    """条件格式规则。"""
    priority: int = 0
    ranges: list[str] = field(default_factory=list)
    rule_type: str = ""            # cellIs / expression / colorScale / dataBar
    operator: str = ""             # greaterThan / lessThan / between ...
    formula: list[str] = field(default_factory=list)
    format_desc: str = ""          # 人类可读的格式描述


@dataclass
class TableObjectInfo:
    """工作表内结构化表格。"""
    name: str = ""
    display_name: str = ""
    ref: str = ""                  # e.g. "A1:O120"
    header_row_count: int = 1


@dataclass
class SheetInfo:
    """单个工作表的完整元信息。"""
    name: str
    # 结构
    rows: int = 0
    columns: int = 0
    tab_color: str | None = None             # hex
    is_hidden: bool = False
    freeze_panes: str | None = None          # e.g. "A2"
    auto_filter: str | None = None           # e.g. "A1:Z100"
    hidden_rows: list[int] = field(default_factory=list)
    hidden_cols: list[str] = field(default_factory=list)
    row_heights: dict[int, float] = field(default_factory=dict)
    col_widths: dict[str, float] = field(default_factory=dict)
    # 合并单元格 → {(min_row, min_col): (row_span, col_span)}
    merged_cells: dict[tuple[int, int], tuple[int, int]] = field(default_factory=dict)
    # 数据
    cells: list[list[CellInfo]] = field(default_factory=list)
    # 验证与规则
    data_validations: list[DataValidationInfo] = field(default_factory=list)
    conditional_formats: list[ConditionalFormatInfo] = field(default_factory=list)
    # 结构化表格对象
    table_objects: list[TableObjectInfo] = field(default_factory=list)
    # 页眉页脚
    odd_header: str = ""
    odd_footer: str = ""
    even_header: str = ""
    even_footer: str = ""
    first_header: str = ""
    first_footer: str = ""
    # 保护
    is_protected: bool = False
    # 简单表标记：true 表示无 comment/formula/hyperlink/条件格式/特殊格式
    is_simple: bool = True


# ---------------------------------------------------------------------------
# DOCX 数据模型
# ---------------------------------------------------------------------------

@dataclass
class DocxComment:
    """Word 批注。"""
    comment_id: str
    author: str
    date: str
    text: str
    anchor_text: str = ""       # 批注锚定的正文文本（用于定位）


@dataclass
class TrackedChange:
    """修订追踪记录。"""
    change_type: str            # "insertion" / "deletion"
    author: str
    date: str
    text: str
    anchor_text: str = ""


@dataclass
class DocxImage:
    """嵌入图片引用。"""
    internal_path: str          # word/media/image1.png
    content_type: str           # image/png
    output_filename: str        # 提取后的文件名
    size_bytes: int = 0


# ---------------------------------------------------------------------------
# PDF 数据模型
# ---------------------------------------------------------------------------

@dataclass
class PdfAnnotation:
    """PDF 注释。"""
    page: int
    annot_type: str
    content: str
    rect: tuple[float, float, float, float] | None = None


@dataclass
class PdfHyperlink:
    """PDF 超链接。"""
    page: int
    url: str
    rect: tuple[float, float, float, float] | None = None
    display_text: str = ""


@dataclass
class PdfBookmark:
    """PDF 书签/大纲。"""
    title: str
    page: int
    level: int = 0              # 嵌套层级


# ---------------------------------------------------------------------------
# 统一提取结果
# ---------------------------------------------------------------------------

@dataclass
class ExtractionResult:
    """所有格式的统一提取结果。"""
    source_path: str
    source_hash: str
    file_type: str              # "xlsx" | "docx" | "pdf"
    is_explanatory: bool = False
    # 工作簿/文档级
    workbook_properties: dict[str, str] = field(default_factory=dict)
    named_ranges: dict[str, str] = field(default_factory=dict)  # name→ref
    # XLSX
    sheets: list[SheetInfo] = field(default_factory=list)
    # DOCX
    paragraphs: list[dict[str, Any]] = field(default_factory=list)
    tables: list[list[list[str]]] = field(default_factory=list)
    # 正文块顺序：段落/表格按文档原始顺序交错，[{"kind": "paragraph"|"table", "index": N}]
    body_blocks: list[dict[str, Any]] = field(default_factory=list)
    docx_comments: list[DocxComment] = field(default_factory=list)
    tracked_changes: list[TrackedChange] = field(default_factory=list)
    docx_images: list[DocxImage] = field(default_factory=list)
    headers: dict[str, str] = field(default_factory=dict)   # type→text
    footers: dict[str, str] = field(default_factory=dict)
    # PDF
    pdf_pages: int = 0
    pdf_annotations: list[PdfAnnotation] = field(default_factory=list)
    pdf_hyperlinks: list[PdfHyperlink] = field(default_factory=list)
    pdf_bookmarks: list[PdfBookmark] = field(default_factory=list)
    pdf_images: list[dict[str, Any]] = field(default_factory=list)
    # 通用
    warnings: list[str] = field(default_factory=list)
    # 覆盖度
    coverage_pct: float = 0.0
    uncovered_features: list[str] = field(default_factory=list)

    @property
    def has_rich_content(self) -> bool:
        """是否有需要深度渲染的内容。"""
        if self.docx_comments or self.tracked_changes:
            return True
        if self.pdf_annotations or self.pdf_hyperlinks or self.pdf_bookmarks:
            return True
        for s in self.sheets:
            if not s.is_simple:
                return True
        return False
