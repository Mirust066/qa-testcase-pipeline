"""
DOCX 深度提取引擎。

从 .docx 文件中提取全部结构化信息：
- python-docx：正文段落、表格、格式、页眉页脚、图片、文档属性
- zipfile 解压 OOXML：批注（word/comments.xml）、修订追踪（word/document.xml）、
  脚注（word/footnotes.xml）、嵌入媒体（word/media/）

用法：
    from _docx_extractor import extract_docx
    result = extract_docx("path/to/file.docx")
"""

import shutil
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

from docx import Document

from _shared import (
    DocxComment,
    DocxImage,
    ExtractionResult,
    TrackedChange,
    compute_sha256,
    is_explanatory,
)

# OOXML 命名空间
NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
NS_WPML = "http://schemas.microsoft.com/office/word/2010/wordprocessingML"


def extract_docx(file_path: str, output_dir: str | None = None) -> ExtractionResult:
    """从 DOCX 文件中提取全部结构化信息。"""
    path = Path(file_path)
    source_hash = compute_sha256(file_path)
    output_base = Path(output_dir) if output_dir else path.parent

    result = ExtractionResult(
        source_path=str(path),
        source_hash=source_hash,
        file_type="docx",
        is_explanatory=is_explanatory(path.stem),
    )

    # 1. python-docx 高层提取
    _extract_docx_body(result, path)

    # 2. zipfile 提取 OOXML 批注/修订/脚注
    _extract_docx_ooxml(result, path)

    # 3. 提取嵌入图片
    _extract_docx_media(result, path, output_base)

    # 4. 文档属性
    _extract_docx_properties(result, path)

    # 覆盖度
    result.coverage_pct = _compute_docx_coverage(result)

    return result


# ---------------------------------------------------------------------------
# python-docx 正文提取
# ---------------------------------------------------------------------------


def _extract_docx_body(result: ExtractionResult, path: Path) -> None:
    """使用 python-docx 提取正文内容。"""
    try:
        doc = Document(str(path))
    except Exception as e:
        result.warnings.append(f"python-docx 读取失败: {e}")
        return

    # 段落
    for para_idx, para in enumerate(doc.paragraphs):
        style_name = para.style.name if para.style else ""
        text = para.text

        # 收集格式信息 + 检测内联图片
        runs_info = []
        has_image = _para_has_image(para)
        has_special_fmt = False

        for run in para.runs:
            info: dict[str, Any] = {"text": run.text}
            try:
                if run.bold:
                    info["bold"] = True
                    has_special_fmt = True
                if run.italic:
                    info["italic"] = True
                    has_special_fmt = True
                if run.underline:
                    info["underline"] = True
                if run.font.name:
                    info["font_name"] = run.font.name
                if run.font.size:
                    info["font_size"] = run.font.size.pt
                if run.font.color and run.font.color.rgb:
                    c = str(run.font.color.rgb)
                    if c not in ("000000", "FFFFFF"):
                        info["font_color"] = c
                        has_special_fmt = True
            except Exception:
                pass
            runs_info.append(info)

        result.paragraphs.append({
            "text": text,
            "style": style_name,
            "runs": runs_info,
            "has_image": has_image,
            "has_special_fmt": has_special_fmt,
            "para_index": para_idx,
        })

    # 表格
    for table in doc.tables:
        table_data: list[list[str]] = []
        for row in table.rows:
            row_data = [cell.text.replace("\n", " ") for cell in row.cells]
            table_data.append(row_data)
        result.tables.append(table_data)

    # 正文块顺序：段落/表格按文档原始顺序交错（表格不再统一置后）。
    # python-docx 的 doc.paragraphs / doc.tables 是两个平铺列表，丢掉了交错顺序；
    # 这里直接遍历 body 子元素，按 w:p / w:tbl 记录每块的序号。
    try:
        from docx.oxml.ns import qn
        p_idx, t_idx = 0, 0
        blocks: list[dict[str, Any]] = []
        for child in doc.element.body.iterchildren():
            if child.tag == qn("w:p"):
                blocks.append({"kind": "paragraph", "index": p_idx})
                p_idx += 1
            elif child.tag == qn("w:tbl"):
                blocks.append({"kind": "table", "index": t_idx})
                t_idx += 1
        result.body_blocks = blocks
    except Exception as e:
        result.warnings.append(f"正文块顺序解析失败: {e}")

    # 页眉
    for si, section in enumerate(doc.sections):
        try:
            if section.header and section.header.paragraphs:
                h_text = "\n".join(p.text for p in section.header.paragraphs if p.text.strip())
                key = f"section_{si}_header" if len(doc.sections) > 1 else "header"
                if h_text:
                    result.headers[key] = h_text
        except Exception:
            pass

        try:
            if section.footer and section.footer.paragraphs:
                f_text = "\n".join(p.text for p in section.footer.paragraphs if p.text.strip())
                key = f"section_{si}_footer" if len(doc.sections) > 1 else "footer"
                if f_text:
                    result.footers[key] = f_text
        except Exception:
            pass

    # 页眉（简化访问）
    try:
        for si, section in enumerate(doc.sections):
            _s = section
    except Exception:
        pass


def _para_has_image(para) -> bool:
    """检测段落 XML 中是否包含内联图片/绘图元素。"""
    try:
        xml = para._element.xml
        return any(tag in xml for tag in ("wp:inline", "wp:anchor", "a:blip"))
    except Exception:
        return False


# ---------------------------------------------------------------------------
# OOXML 批注/修订/脚注提取
# ---------------------------------------------------------------------------


def _extract_docx_ooxml(result: ExtractionResult, path: Path) -> None:
    """解压 DOCX 并提取批注、修订、脚注。"""
    try:
        with zipfile.ZipFile(path, "r") as z:
            doc_xml = None

            # 读取 document.xml（用于修订追踪 + 批注锚点）
            if "word/document.xml" in z.namelist():
                doc_xml = z.read("word/document.xml")

            # 批注（需要 document.xml 来定位锚点文本）
            if "word/comments.xml" in z.namelist():
                _parse_comments_xml(result, z.read("word/comments.xml"), doc_xml)

            # 修订追踪（插入/删除）
            if doc_xml:
                _parse_tracked_changes(result, doc_xml)

            # 脚注
            if "word/footnotes.xml" in z.namelist():
                _parse_footnotes(result, z.read("word/footnotes.xml"))
    except Exception as e:
        result.warnings.append(f"OOXML 解析失败: {e}")


def _parse_comments_xml(result: ExtractionResult, comments_bytes: bytes,
                        doc_xml: bytes | None) -> None:
    """解析 word/comments.xml + document.xml 获取批注内容和锚点文本。"""
    try:
        # 1. 从 document.xml 建立 commentId → 所在段落文本 映射
        anchor_map: dict[str, str] = {}
        if doc_xml:
            doc_root = ET.fromstring(doc_xml)
            for para in doc_root.iter(f"{{{NS_W}}}p"):
                # 检查该段落是否包含 commentRangeStart
                for crs in para.iter(f"{{{NS_W}}}commentRangeStart"):
                    cid = crs.get(f"{{{NS_W}}}id", "")
                    texts = []
                    for t in para.iter(f"{{{NS_W}}}t"):
                        if t.text:
                            texts.append(t.text)
                    anchor = "".join(texts).strip()[:60]
                    if anchor:
                        anchor_map[cid] = anchor

        # 2. 解析批注
        root = ET.fromstring(comments_bytes)
        for cmt in root.iter(f"{{{NS_W}}}comment"):
            cid = cmt.get(f"{{{NS_W}}}id", "")
            author = cmt.get(f"{{{NS_W}}}author", "")
            date = cmt.get(f"{{{NS_W}}}date", "")
            texts = []
            for t in cmt.iter(f"{{{NS_W}}}t"):
                if t.text:
                    texts.append(t.text)
            full_text = "".join(texts)
            result.docx_comments.append(DocxComment(
                comment_id=cid,
                author=author,
                date=date,
                text=full_text,
                anchor_text=anchor_map.get(cid, ""),
            ))
    except Exception as e:
        result.warnings.append(f"批注解析失败: {e}")


def _parse_tracked_changes(result: ExtractionResult, xml_bytes: bytes) -> None:
    """解析 word/document.xml 中的修订追踪。"""
    try:
        root = ET.fromstring(xml_bytes)
        for ins in root.iter(f"{{{NS_W}}}ins"):
            author = ins.get(f"{{{NS_W}}}author", "")
            date = ins.get(f"{{{NS_W}}}date", "")
            texts = []
            for t in ins.iter(f"{{{NS_W}}}t"):
                if t.text:
                    texts.append(t.text)
            full_text = "".join(texts)
            if full_text.strip():
                result.tracked_changes.append(TrackedChange(
                    change_type="insertion",
                    author=author,
                    date=date,
                    text=full_text,
                ))

        for del_elem in root.iter(f"{{{NS_W}}}del"):
            author = del_elem.get(f"{{{NS_W}}}author", "")
            date = del_elem.get(f"{{{NS_W}}}date", "")
            texts = []
            for t in del_elem.iter(f"{{{NS_W}}}delText"):
                if t.text:
                    texts.append(t.text)
            full_text = "".join(texts)
            if full_text.strip():
                result.tracked_changes.append(TrackedChange(
                    change_type="deletion",
                    author=author,
                    date=date,
                    text=full_text,
                ))
    except Exception as e:
        result.warnings.append(f"修订追踪解析失败: {e}")


def _parse_footnotes(result: ExtractionResult, xml_bytes: bytes) -> None:
    """解析 word/footnotes.xml。"""
    try:
        root = ET.fromstring(xml_bytes)
        count = 0
        for fn in root.iter(f"{{{NS_W}}}footnote"):
            if fn.get(f"{{{NS_W}}}id", "0") == "0":
                continue  # 跳过分隔符脚注
            texts = []
            for t in fn.iter(f"{{{NS_W}}}t"):
                if t.text:
                    texts.append(t.text)
            full_text = "".join(texts)
            if full_text.strip():
                if not hasattr(result, "_footnotes"):
                    result._footnotes = []
                result._footnotes.append(full_text)
                count += 1
        if count > 0:
            result.warnings.append(f"提取到 {count} 条脚注（暂未渲染到正文，将在后续版本支持）")
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 嵌入媒体提取
# ---------------------------------------------------------------------------


def _extract_docx_media(result: ExtractionResult, path: Path, output_base: Path) -> None:
    """从 DOCX 中提取嵌入图片到 images/ 子目录。"""
    try:
        with zipfile.ZipFile(path, "r") as z:
            media_entries = [n for n in z.namelist() if n.startswith("word/media/")]
            if not media_entries:
                return

            # 创建 images 目录
            images_dir = output_base / "images" if output_base.name != "images" else output_base
            images_dir.mkdir(parents=True, exist_ok=True)

            for i, entry in enumerate(media_entries, start=1):
                ext = Path(entry).suffix
                out_name = f"image_{i}{ext}"
                out_path = images_dir / out_name

                with z.open(entry) as src:
                    with open(out_path, "wb") as dst:
                        shutil.copyfileobj(src, dst)

                size = out_path.stat().st_size
                result.docx_images.append(DocxImage(
                    internal_path=entry,
                    content_type=f"image/{ext.lstrip('.')}",
                    output_filename=out_name,
                    size_bytes=size,
                ))
    except Exception as e:
        result.warnings.append(f"图片提取失败: {e}")


# ---------------------------------------------------------------------------
# 文档属性
# ---------------------------------------------------------------------------


def _extract_docx_properties(result: ExtractionResult, path: Path) -> None:
    """提取 DOCX 文档属性。"""
    try:
        doc = Document(str(path))
        props = doc.core_properties
        result.workbook_properties = {
            "creator": getattr(props, "author", "") or "",
            "created": str(getattr(props, "created", "")) if getattr(props, "created", None) else "",
            "modified": str(getattr(props, "modified", "")) if getattr(props, "modified", None) else "",
            "last_modified_by": getattr(props, "last_modified_by", "") or "",
            "revision": str(getattr(props, "revision", "")) if getattr(props, "revision", None) else "",
            "title": getattr(props, "title", "") or "",
        }
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 覆盖度
# ---------------------------------------------------------------------------


def _compute_docx_coverage(result: ExtractionResult) -> float:
    """计算 DOCX 提取覆盖度。"""
    features = [
        "paragraphs", "tables", "styles", "inline_formatting",
        "headers", "footers", "comments", "tracked_changes",
        "images", "document_properties",
    ]
    uncovered = [
        "text_boxes", "footnotes_detailed", "endnotes",
        "ole_objects", "smartart", "charts",
        "toc", "bookmarks",
    ]
    covered = len(features)
    total = covered + len(uncovered)
    result.uncovered_features = uncovered
    return (covered / total) * 100 if total > 0 else 0.0
