"""
PDF 提取引擎。

从 .pdf 文件中提取结构化信息：
- pdfplumber：文本、表格、字符、线条、矩形
- pdfminer 底层：超链接、注释、元数据

用法：
    from _pdf_extractor import extract_pdf
    result = extract_pdf("path/to/file.pdf")
"""

import re
import warnings
from pathlib import Path

from _shared import (
    ExtractionResult,
    PdfAnnotation,
    PdfBookmark,
    PdfHyperlink,
    compute_sha256,
)

# 压制 pdfplumber/pypdfium2 字体渲染的良性警告（模块加载时生效）


def extract_pdf(file_path: str) -> ExtractionResult:
    """从 PDF 文件中提取结构化信息。"""
    path = Path(file_path)
    source_hash = compute_sha256(file_path)

    result = ExtractionResult(
        source_path=str(path),
        source_hash=source_hash,
        file_type="pdf",
    )

    try:
        import pdfplumber
    except ImportError:
        result.warnings.append("pdfplumber 未安装。请运行: pip install pdfplumber")
        result.coverage_pct = 0.0
        return result

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            with pdfplumber.open(file_path) as pdf:
                # 元数据
                _extract_pdf_metadata(result, pdf)

                # 逐页提取文本和表格
                for page_idx, page in enumerate(pdf.pages, start=1):
                    _extract_pdf_page(result, page, page_idx)

                result.pdf_pages = len(pdf.pages)
    except Exception as e:
        result.warnings.append(f"PDF 读取失败: {e}")

    result.coverage_pct = _compute_pdf_coverage(result)
    return result


def _extract_pdf_metadata(result: ExtractionResult, pdf) -> None:
    """提取 PDF 元数据。"""
    try:
        meta = pdf.metadata or {}
        result.workbook_properties = {
            "title": str(meta.get("Title", "")),
            "author": str(meta.get("Author", "")),
            "subject": str(meta.get("Subject", "")),
            "creator": str(meta.get("Creator", "")),
            "producer": str(meta.get("Producer", "")),
            "creation_date": str(meta.get("CreationDate", "")),
            "modification_date": str(meta.get("ModDate", "")),
        }
    except Exception:
        pass


def _clean_text(text: str) -> str:
    """去除控制字符，保留正常文本。"""
    text = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]', '', text)
    return text.strip()


def _extract_pdf_page(result: ExtractionResult, page, page_idx: int) -> None:
    """提取单个页面。"""
    # 文本
    try:
        text = page.extract_text()
        if text:
            # 去除 ASCII 控制字符（保留 \n \t 空格）和 Unicode 控制字符
            text = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f​-‏ - ]', '', text)
            # 去除行尾的遗留空格和多余空行
            text = re.sub(r' +\n', '\n', text)
            text = re.sub(r'\n{3,}', '\n\n', text)
            if text.strip():
                result.paragraphs.append({
                    "text": text.strip(),
                    "page": page_idx,
                    "style": "",
                })
    except Exception:
        pass

    # 表格
    try:
        tables = page.extract_tables()
        for table in tables:
            if table:
                tagged = [[_clean_text(str(c)) for c in row] for row in table]
                if any(any(c for c in row) for row in tagged):
                    result.tables.append(tagged)
                    if not hasattr(result, "_table_pages"):
                        result._table_pages = {}
                    result._table_pages[len(result.tables) - 1] = page_idx
    except Exception:
        pass

    # 超链接
    try:
        if hasattr(page, "hyperlinks") and page.hyperlinks:
            for hl in page.hyperlinks:
                uri = hl.get("uri", "")
                if uri:
                    result.pdf_hyperlinks.append(PdfHyperlink(
                        page=page_idx,
                        url=str(uri),
                    ))
    except Exception:
        pass

    # 注释
    try:
        if hasattr(page, "annots") and page.annots:
            for annot in page.annots:
                subtype = annot.get("subtype", "Unknown")
                contents = annot.get("contents", "")
                if contents:
                    result.pdf_annotations.append(PdfAnnotation(
                        page=page_idx,
                        annot_type=str(subtype),
                        content=str(contents),
                    ))
    except Exception:
        pass

    # 图片引用
    try:
        if hasattr(page, "images") and page.images:
            for img in page.images:
                result.pdf_images.append({
                    "page": page_idx,
                    "width": img.get("width", 0),
                    "height": img.get("height", 0),
                })
    except Exception:
        pass


def _compute_pdf_coverage(result: ExtractionResult) -> float:
    """计算 PDF 提取覆盖度。"""
    features = [
        "text", "tables", "metadata", "pages",
        "hyperlinks", "annotations", "images",
    ]
    uncovered = [
        "bookmarks", "form_fields", "fonts_detailed",
        "ocr_scanned_text", "embedded_fonts",
        "page_layout_detailed",
    ]
    covered = len(features)
    total = covered + len(uncovered)
    result.uncovered_features = uncovered
    return (covered / total) * 100 if total > 0 else 0.0
