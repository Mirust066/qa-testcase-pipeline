"""
Word .docx 策划案转增强 Markdown。

将 .docx 文件转换为结构化 Markdown + JSON 侧录文件。
替代之前"AI 直接读取 .docx"的方式。

用法：
    python convert_docx_to_md.py <文件路径> [--output-dir <输出目录>]

示例：
    python convert_docx_to_md.py 战斗系统.docx
"""

import argparse
import sys
from pathlib import Path

from _docx_extractor import extract_docx
from _md_writer import render_md
from _shared import write_md_with_frontmatter


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="将 Word .docx 策划案转换为增强 Markdown + JSON 侧录文件"
    )
    parser.add_argument("file", help="DOCX 文件路径")
    parser.add_argument(
        "--output-dir",
        help="输出目录（默认与源文件同目录）",
        default=None,
    )
    return parser


def main() -> None:
    args = build_arg_parser().parse_args()
    path = Path(args.file)

    if not path.exists():
        print(f"[错误] 文件不存在: {args.file}", file=sys.stderr)
        sys.exit(1)

    out_dir = Path(args.output_dir) if args.output_dir else path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"{path.stem}.md"

    # 提取
    result = extract_docx(args.file, output_dir=str(out_dir))

    # 渲染 MD
    md_content = render_md(result)
    write_md_with_frontmatter(out_path, md_content, args.file)

    # 输出
    print(f"[成功] {path.name} → {out_path.name}")
    n_comments = len(result.docx_comments)
    n_changes = len(result.tracked_changes)
    n_images = len(result.docx_images)
    print(f"  段落: {len(result.paragraphs)}, 表格: {len(result.tables)}")
    print(f"  批注: {n_comments}, 修订追踪: {n_changes}, 图片: {n_images}")
    print(f"  覆盖度: {result.coverage_pct:.0f}%")
    if result.warnings:
        for w in result.warnings:
            print(f"  [!] {w}")
    print(f"  MD: {out_path}")


if __name__ == "__main__":
    main()
