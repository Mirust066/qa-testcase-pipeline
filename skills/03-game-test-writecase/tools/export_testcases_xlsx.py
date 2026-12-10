import argparse
import math
import sys
from pathlib import Path
from typing import Any
import json
import re
import unicodedata

import pandas as pd
import xlsxwriter

sys.path.insert(0, str(Path(__file__).resolve().parent))

from validate_testcase_output import (
    collect_json_files,
    extract_cases,
    validate_json_data,
)


class JsonToFormattedXlsx:
    """
    JSON -> 格式化 XLSX

    功能：
    1. 读取 AI 输出 JSON
    2. 自动处理 UTF8 / BOM / GBK / Unicode
    3. 转换前自动执行 JSON 结构校验
    4. 两种输出模式：
       - 合并模式（默认）：树状+标题布局——左三列跨用例纵向合并（树状左栏）、
         子系统/功能模块彩色分隔标题行、用例块内除"预期结果"外跨行合并、
         斑马纹按测试点切换（前两列不参与）、行高按合并区间折行预计算
       - 平铺模式（--flat）：无合并单元格，两个工作表——
         `Sheet1`：每条用例一行，预期结果在单元格内用 \\n 拼接（筛选/排序/统计）
         `预期拆行`：每条预期结果一行，前面各列逐行重复（评审逐条勾选）
    5. 测试步骤 / 前置条件 / 备注 自动编号
    6. 自动设置：水平居中、垂直居中、自动换行、自动列宽、冻结首行、
       按单元格内容预计算行高（飞书粘贴后行高不随合并单元格自适应，需显式行高兜底）
    7. 合并版列序：
       子系统 | 功能模块 | 测试点 | 测试用例ID | 优先级 |
       用例维度-验证目标 | 前置条件 | 测试步骤 | 预期结果 | 用例备注
       （平铺版列序：测试用例ID 在前的 10 列，其余同；两个工作表列序一致）
    8. --aggregate 聚合输出两层排序：
       底序 = 自动发现 02-测试分析/**/*-测试点分析.md 的编排（兼容平铺与分组，无 → 回退测试用例ID顺序）；
       修改层 = --order-file 链只调整列出的项（原槽位内换位），未列出的保持底序
    """

    # 交付执行列（12 个空列，由执行时手填；不进 JSON，仅存在于交付 Excel；宽度统一 16 字符≈110px）
    EXEC_COLS = [
        "执行人\n(一轮)", "执行结果\n(一轮)", "执行时间\n(一轮)", "一轮备注",
        "执行人\n(二轮)", "执行结果\n(二轮)", "执行时间\n(二轮)", "二轮备注",
        "执行人\n(三轮)", "执行结果\n(三轮)", "执行时间\n(三轮)", "三轮备注",
    ]

    # Excel 列头（10 个中文字段；显示名"用例备注"对应 JSON 字段"备注"）+ 12 个交付执行列
    COLS_FLAT = [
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
    ] + EXEC_COLS

    # 合并版（树状+标题）列序：左三列树状合并 + 交付执行列
    TREE_COLS = [
        "子系统",
        "功能模块",
        "测试点",
        "测试用例ID",
        "优先级",
        "用例维度-验证目标",
        "前置条件",
        "测试步骤",
        "预期结果",
        "用例备注",
    ] + EXEC_COLS

    # 合并版每用例块内跨行合并的列（除"预期结果"与左三树列外；
    # 测试步骤不在此列——操作类用例按操作方式块（【键鼠】/【手柄】）另行分段合并，规则类用例整块合并）
    BLOCK_MERGE_COLS = {
        "测试用例ID",
        "优先级",
        "用例维度-验证目标",
        "前置条件",
        "用例备注",
    }

    # 合并版固定列宽（字符；与飞书模板 px 对照见 excel-format.md）：
    # 每次导出宽度恒定，前置条件/测试步骤/预期结果三列统一 26；执行列统一 16（≈110px）
    COL_WIDTHS = {
        "子系统": 12, "功能模块": 12, "测试点": 26, "测试用例ID": 18, "优先级": 8,
        "用例维度-验证目标": 24, "前置条件": 26, "测试步骤": 26, "预期结果": 26, "用例备注": 16,
        **{c: 16 for c in EXEC_COLS},
    }
    CENTER_COLS = {"测试用例ID", "优先级"}
    TREE_WHITE_COLS = {"子系统", "功能模块"}  # 前两列不参与斑马纹

    # 清新蓝配色 + 字体
    C_INK = "#1F4E79"
    C_INK2 = "#2E5B8F"
    C_HDR_BG = "#BDD7EE"
    C_HDR_LINE = "#9FC0DE"
    C_SUB_BG = "#BBD5EC"
    C_MOD_BG = "#DFEBF7"
    C_ZEBRA = "#F6FAFD"
    C_LINE = "#D9E6F2"
    FONT = "微软雅黑"

    def __init__(
        self,
        input_dir: str,
        output_dir: str | Path | None = None,
        order_file: str | None = None,
        enable_exec_backfill: bool = False,
        project_root: str | Path | None = None,
        exec_source_dir: str | Path | None = None,
    ):

        self.input_dir = Path(input_dir)
        self.output_dir = Path(output_dir) if output_dir else None
        self.order_file = order_file
        # 交付执行列回填：目标 xlsx 已存在时，把 12 个执行列的值按 (测试用例ID[, 预期结果])
        # 搬进新文件。执行列是执行人手填的源、JSON 里没有——不回填就等于每次重导清空执行记录。
        self.enable_exec_backfill = enable_exec_backfill
        # 项目根：排序权威源（框架表行序 + 测试点分析编排）从这里的 02/03 目录解析。
        # 显式传入时优先于「CWD + input_dir 上溯」，让脚本在任意工作目录下结果一致。
        self.project_root = Path(project_root) if project_root else None
        # 执行列回填的**读取来源目录**：正常导出时 = 输出目录（写前读旧文件）；
        # rebuild 先写临时目录时，靠这个参数指回项目里真正带执行记录的旧 xlsx。
        self.exec_source_dir = Path(exec_source_dir) if exec_source_dir else None

    def _search_bases(self) -> list[Path]:
        bases: list[Path] = []
        if self.project_root:
            bases.append(self.project_root)
        bases.append(Path.cwd())
        bases.extend(Path(self.input_dir).parents[:3])
        return bases

    # ---- 输出排序（--aggregate 聚合时生效）----
    # 两层排序：
    #   1. 底序 = 自动发现 02-测试分析/**/*-测试点分析.md 的编排（兼容平铺与分组，无 → 测试用例ID序），未命中殿后；
    #      跨子系统 / 跨功能模块的先后由框架总览表（*_测试模块框架.md）的行序决定，
    #      无框架表才回退子系统缩写字母序
    #   2. 修改层 = --order-file 链：每条目匹配的文件成组，组按链序排成整体块，插入到
    #      被移动项最靠前的原位置；未列出的保持原顺序——写全链 = 整体重排；
    #      大范围调整建议直接改测试点分析文件（底序）
    # 排序依据文件条目（出现顺序 = 排序顺序）：
    #   - 测试点条目：`#### KS-01-F01：描述` / `#### KS-02-T01-01：描述` / `#### ZX-01-L01：流程名` / 裸行 ID
    #     （捕获完整段前缀；3 段条目 `KS-02-T01` 按段边界匹配其下所有实例文件 KS-02-T01-XX.json）
    #   - 功能模块条目：`### 功能模块：名称（KS-01，P0）`——括号注记忽略，只取名称
    #   - 子系统条目：`### 子系统：名称（缩写）` / `子系统：名称`——括号注记忽略，只取名称
    # 文件匹配优先级：测试点ID（最具体者优先）→ 功能模块 → 子系统
    TP_RE = re.compile(
        r"^\s*#{0,6}\s*([A-Za-z]{2,4}-\d{2}-[FTL]\d{2}(?:-\d+)*)\s*[：:]\s*"
    )
    TP_BARE_RE = re.compile(
        r"^\s*#{0,6}\s*([A-Za-z]{2,4}-\d{2}-[FTL]\d{2}(?:-\d+)*)\s*$"
    )
    MOD_RE = re.compile(
        r"^\s*#{0,6}\s*功能模块\s*[：:]\s*([^（(]+?)\s*(?:[（(].*)?$"
    )
    SUB_RE = re.compile(
        r"^\s*#{0,6}\s*子系统\s*[：:]\s*([^（(]+?)\s*(?:[（(].*)?$"
    )

    # 框架总览表（排序权威源）：{游戏名}_测试模块框架.md
    FRAMEWORK_GLOB = "*_测试模块框架.md"
    BIG_RANK = 10 ** 9

    def _resolve_framework_table(self) -> Path | None:
        """
        自动发现框架总览表：{游戏名}_测试模块框架.md（先查 CWD，再往 input_dir 上层找项目根）。
        无 → 返回 None（跨子系统回退按缩写字母序）。
        """
        bases = self._search_bases()
        for base in bases:
            hits = sorted(base.glob(self.FRAMEWORK_GLOB))
            if hits:
                return hits[0]
        return None

    @staticmethod
    def _parse_framework_order(path: Path) -> tuple[dict[str, int], dict[tuple[str, str], int]]:
        """
        解析框架总览表行序，返回：
        - 子系统缩写 → 首次出现行号
        - (子系统缩写, 功能模块) → 首次出现行号
        表头须含「子系统缩写」「功能模块」两列；子系统缩写列做前向填充（合并单元格留空的行沿用上一个）。
        """
        abbr_rank: dict[str, int] = {}
        mod_rank: dict[tuple[str, str], int] = {}
        try:
            text = path.read_text(encoding="utf-8-sig", errors="replace")
        except Exception as e:
            print(f"[排序] 跳过无法读取的框架表 {path}: {e}")
            return abbr_rank, mod_rank

        abbr_i: int | None = None
        mod_i: int | None = None
        row_no = 0
        cur_abbr = ""
        for line in text.splitlines():
            s = line.strip()
            if not s.startswith("|"):
                if row_no > 0:  # 总览表已结束（后续表格不再参与）
                    break
                continue
            cells = [c.strip() for c in s.strip("|").split("|")]
            if abbr_i is None:
                if "子系统缩写" in cells and "功能模块" in cells:
                    abbr_i = cells.index("子系统缩写")
                    mod_i = cells.index("功能模块")
                continue
            if all(set(c) <= set("-: ") for c in cells):  # 表头分隔行
                continue
            abbr = cells[abbr_i] if abbr_i < len(cells) else ""
            mod = cells[mod_i] if mod_i is not None and mod_i < len(cells) else ""
            if abbr:
                cur_abbr = abbr
            if not mod or not cur_abbr:
                continue
            abbr_rank.setdefault(cur_abbr, row_no)
            mod_rank.setdefault((cur_abbr, mod), row_no)
            row_no += 1
        return abbr_rank, mod_rank

    def _sort_module_blocks(
        self,
        entries: list[tuple[str, str]],
        ranks: tuple[dict[str, int], dict[tuple[str, str], int]],
    ) -> list[tuple[str, str]]:
        """
        把排序依据条目按「子系统 / 功能模块」块重排为框架行序。
        块内测试点顺序保持原样（优先级 P0>P1>P2>P3、模块内 规则→实例→流程 由分析文件编排）。
        框架表未命中的块排在已命中块之后（保持原相对顺序）。
        """
        abbr_rank, mod_rank = ranks
        blocks: list[dict] = []
        prefix: list[tuple[str, str]] = []
        cur_sub = ""
        cur: dict | None = None
        for kind, value in entries:
            if kind == "sub":
                cur_sub = value
                cur = None
                continue
            if kind == "mod":
                cur = {"sub": cur_sub, "mod": value, "tps": []}
                blocks.append(cur)
                continue
            if cur is None:
                prefix.append((kind, value))
            else:
                cur["tps"].append((kind, value))

        if not blocks:
            return entries

        def block_key(item: tuple[int, dict]) -> tuple[int, int, int]:
            i, b = item
            abbr = ""
            for kind, value in b["tps"]:
                if kind == "tp":
                    abbr = value.split("-")[0]
                    break
            return (
                abbr_rank.get(abbr, self.BIG_RANK),
                mod_rank.get((abbr, b["mod"]), self.BIG_RANK),
                i,
            )

        ordered = [b for _, b in sorted(enumerate(blocks), key=block_key)]
        out = list(prefix)
        last_sub = None
        for b in ordered:
            if b["sub"] != last_sub:
                out.append(("sub", b["sub"]))
                last_sub = b["sub"]
            out.append(("mod", b["mod"]))
            out.extend(b["tps"])
        return out

    def _resolve_analysis_sources(self) -> list[Path] | None:
        """
        自动发现底序来源：02-测试分析/*-测试点分析.md（先查 CWD，再往 input_dir 上层找项目根）。
        兼容两种摆法：平铺 `02-测试分析/X-测试点分析.md` 与按系统模块分组 `02-测试分析/{系统模块}/X-测试点分析.md`。
        无 → 返回 None（底序回退为测试用例ID顺序）。
        """
        bases = self._search_bases()
        for base in bases:
            hits = sorted(base.glob("02-测试分析/*-测试点分析.md")) + \
                   sorted(base.glob("02-测试分析/*/*-测试点分析.md"))
            if hits:
                return hits
        return None

    def _rank_file(self, json_file: Path, cases: list[dict], tp_entries: list, keyed: dict) -> int | None:
        """文件在排序依据中的位次：测试点ID（最具体段前缀）→ 功能模块 → 子系统；无匹配 → None"""
        sid = json_file.stem
        first = cases[0] if cases else {}
        best = None
        for i, v in tp_entries:
            if sid == v or sid.startswith(v + "-"):
                if best is None or len(v) > len(tp_entries[best][1]):
                    best = i
        if best is not None:
            return best
        for kind, value in (("mod", first.get("功能模块")), ("sub", first.get("子系统"))):
            if value is None:
                continue
            r = keyed.get((kind, value))
            if r is not None:
                return r
        return None

    def _apply_order_entries(
        self,
        pairs: list[tuple[Path, list[dict]]],
        entries: list[tuple[str, str]],
        label: str,
        unmatched_at_end: bool,
    ) -> list[tuple[Path, list[dict]]]:
        """
        按排序依据条目重排测试点。
        - unmatched_at_end=True（底序，如分析文件）：有位次的按位次排，无位次的排末尾（保持相对顺序）
        - unmatched_at_end=False（修改层，--order-file 链）：每条目匹配的文件构成一组，
          组按链序（出现顺序）排成整体块，块插入到被移动文件最靠前的原位置；
          未列出的保持原顺序（原位不动）——局部微调（如 1-2-3-4 写 3、2 → 1-3-2-4）；
          单条目 = 位置不变；写全链 = 整体重排
        """
        tp_entries = [(i, v) for i, (k, v) in enumerate(entries) if k == "tp"]
        keyed = {
            (kind, value): i for i, (kind, value) in enumerate(entries) if kind != "tp"
        }
        ranks = [self._rank_file(f, c, tp_entries, keyed) for f, c in pairs]

        if unmatched_at_end:
            inf = 10**9
            ranked = sorted(
                zip(ranks, range(len(pairs)), pairs),
                key=lambda x: (x[0] if x[0] is not None else inf, x[1]),
            )
            new_pairs = [(f, c) for _, _, (f, c) in ranked]
            unmatched = sum(1 for r in ranks if r is None)
            print(
                f"[排序] 已按{label}排列 {len(new_pairs)} 个测试点"
                f"（{unmatched} 个未命中，排在末尾）"
            )
            return new_pairs

        moved = [i for i, r in enumerate(ranks) if r is not None]
        if not moved:
            print(f"[排序] 已按{label}调整 0 个测试点（无匹配），输出不变")
            return pairs
        # 组块：同一条目（同一 rank）的文件为一组（组内保持底序），组按链序排成块
        groups: dict[int, list[int]] = {}
        for i, r in enumerate(ranks):
            if r is not None:
                groups.setdefault(r, []).append(i)
        block: list[int] = []
        for r in sorted(groups):
            block.extend(groups[r])
        anchor = moved[0]  # 块插入到被移动文件最靠前的原位置
        moved_set = set(moved)
        remaining = [i for i in range(len(pairs)) if i not in moved_set]
        new_order = remaining[:anchor] + block + remaining[anchor:]
        new_pairs = [pairs[i] for i in new_order]
        print(
            f"[排序] 已按{label}调整 {len(moved)} 个测试点位置"
            f"（其余 {len(pairs) - len(moved)} 个保持底序）"
        )
        return new_pairs

    def _parse_order_entries(
        self, paths: list[Path], apply_framework: bool = True
    ) -> list[tuple[str, str]]:
        """
        解析排序依据文件为有序条目 [(kind, value), ...]，kind ∈ {"tp", "mod", "sub"}。
        分析文件（apply_framework=True）按框架总览表行序合并：
        - 块（子系统 / 功能模块）按框架行序重排，块内测试点顺序保持分析文件编排
        - 文件之间也按框架行序（同一子系统内按功能模块首次行号）
        无框架表 / --order-file 链（apply_framework=False）→ 沿用旧口径（子系统缩写字母序 → 模块序号）。
        """
        per_file: list[tuple[list[tuple[str, str]], str, int]] = []
        for path in paths:
            entries: list[tuple[str, str]] = []
            sys_abbr, mod_num = "", 10**9
            try:
                text = path.read_text(encoding="utf-8-sig", errors="replace")
            except Exception as e:
                print(f"[排序] 跳过无法读取的排序依据文件 {path}: {e}")
                continue
            for line in text.splitlines():
                m = self.TP_RE.match(line) or self.TP_BARE_RE.match(line)
                if m:
                    tp = m.group(1)
                    entries.append(("tp", tp))
                    sys_abbr = sys_abbr or tp.split("-")[0]
                    mod_num = min(mod_num, int(tp.split("-")[1]))
                    continue
                m = self.MOD_RE.match(line)
                if m:
                    entries.append(("mod", m.group(1).strip()))
                    continue
                m = self.SUB_RE.match(line)
                if m:
                    entries.append(("sub", m.group(1).strip()))
            per_file.append((entries, sys_abbr, mod_num))

        ranks = None
        if apply_framework:
            framework = self._resolve_framework_table()
            if framework is not None:
                ranks = self._parse_framework_order(framework)
                if not ranks[0]:
                    print(f"[排序] 框架表未解析出总览表行序（缺「子系统缩写」/「功能模块」列）：{framework.name}")
                    ranks = None
                else:
                    print(f"[排序] 排序权威源：{framework.name}（框架总览表行序）")

        if ranks is None:
            # 旧口径：子系统缩写→模块序号；无测试点条目的文件（只有模块/子系统头）排最后
            per_file.sort(key=lambda x: (not bool(x[1]), x[1], x[2]))
        else:
            abbr_rank, mod_rank = ranks

            def file_key(item):
                entries_, abbr, mod_num = item
                mod_name = next((v for k, v in entries_ if k == "mod"), "")
                return (
                    not bool(abbr),
                    abbr_rank.get(abbr, self.BIG_RANK),
                    mod_rank.get((abbr, mod_name), self.BIG_RANK),
                    mod_num,
                )

            per_file.sort(key=file_key)

        merged: list[tuple[str, str]] = []
        for entries, _, _ in per_file:
            merged.extend(entries)
        if ranks is not None:
            merged = self._sort_module_blocks(merged, ranks)
        return merged


    def _iter_json_files(self) -> list[Path]:
        # 排除 `*-骨架.json`：骨架是阶段2 的空壳框架行（只有前 6 字段），不是用例，
        # 混进来会在 Excel 里多出步骤/预期全空的行（校验入口仍收骨架，故传参区分）
        return collect_json_files(self.input_dir, include_skeletons=False)

    def _check_consistency(self, pairs: list[tuple[Path, list[dict]]]) -> None:
        """
        导出前一致性检查（只警告，不阻断导出）：
        1. T-ID 重复：同一测试用例ID 出现在多个文件（或单文件内重复）
           → Excel 将包含重复用例，提示人工确认清理（重构/改名后旧文件残留的典型症状）
        2. 孤儿文件：完整 JSON 的 T-ID 不在同目录任何 *-骨架.json 的 T-ID 集中
           → 疑似删除测试点/改名后未清理的遗留文件（骨架缺失或为空时跳过本检查）
        """
        tid_occurrences: dict[str, list[str]] = {}
        for json_file, cases in pairs:
            for c in cases:
                tid = self._normalize_text(c.get("测试用例ID"))
                if tid:
                    tid_occurrences.setdefault(tid, []).append(json_file.name)

        duplicates = {
            tid: names for tid, names in tid_occurrences.items() if len(names) > 1
        }
        if duplicates:
            print("[警告] 检测到重复的测试用例ID（Excel 将包含重复用例），请确认后清理：")
            for tid, names in sorted(duplicates.items()):
                print(f"  - {tid}：出现于 {', '.join(names)}")
        else:
            print("[检查] 未发现重复的测试用例ID")

        # 骨架收集：直接按后缀匹配（_iter_json_files 已按导出需求排除骨架，孤儿检查反而需要骨架全集）
        skeleton_files = sorted(
            sk
            for sk in self.input_dir.rglob("*-骨架.json")
            if "reports" not in {p.lower() for p in sk.relative_to(self.input_dir).parts[:-1]}
        )
        if not skeleton_files:
            print("[提示] 目录下未找到 *-骨架.json，跳过孤儿文件检查")
            return

        known_tids: set[str] = set()
        for sk in skeleton_files:
            try:
                for c in extract_cases(self._safe_read_json(sk)):
                    tid = self._normalize_text(c.get("测试用例ID"))
                    if tid:
                        known_tids.add(tid)
            except Exception:
                pass
        if not known_tids:
            print("[提示] 骨架文件为空或无法读取，跳过孤儿文件检查")
            return

        orphans = [
            json_file.name
            for json_file, cases in pairs
            if cases
            and not any(self._normalize_text(c.get("测试用例ID")) in known_tids for c in cases)
        ]
        if orphans:
            print("[警告] 以下 JSON 文件不在任何骨架文件中（疑似重构/删除后的遗留文件，请确认是否清理）：")
            for name in orphans:
                print(f"  - {name}")
        else:
            print("[检查] 目录文件与骨架 ID 集一致，无孤儿文件")

    @staticmethod
    def _safe_read_json(json_path: Path):
        """
        安全读取 JSON
        自动处理：
        - UTF8
        - UTF8 BOM
        - GBK
        - Unicode标准化
        """

        encodings = ["utf-8", "utf-8-sig", "gbk", "gb2312"]

        last_error = None

        for encoding in encodings:

            try:

                with open(json_path, "r", encoding=encoding) as f:

                    text = f.read()

                # Unicode 标准化
                text = unicodedata.normalize("NFKC", text)

                # 去除 NULL
                text = text.replace("\x00", "")

                # 去除 BOM
                text = text.replace("﻿", "")

                # 统一换行
                text = text.replace("\r\n", "\n")
                text = text.replace("\r", "\n")

                return json.loads(text)

            except Exception as e:

                last_error = e

        raise ValueError(f"读取 JSON 失败:\n" f"{json_path}\n" f"{last_error}")

    @staticmethod
    def _get_actual_width(text: Any) -> int:
        """
        计算字符串实际显示宽度
        中文=2
        英文=1
        """

        if pd.isna(text):
            return 0

        max_line_width = 0

        for line in str(text).split("\n"):

            line_width = sum(2 if ord(char) > 127 else 1 for char in line)

            max_line_width = max(max_line_width, line_width)

        return max_line_width

    @staticmethod
    def _is_group_label(text: str) -> bool:
        """纯分组标记行，如「【键鼠】」——不编号、作为块标签（仅操作类用例有；步骤内勿写其他独占【…】）"""
        s = text.strip()
        return bool(s) and re.fullmatch(r"【[^】]{1,20}】", s) is not None

    @staticmethod
    def _split_step_groups(items: list) -> list[tuple[str | None, list[str]]]:
        """按纯【XX】标记行把操作步骤分成若干组。返回 [(label, [items]), ...]；无标记 → [(None, items)]"""
        groups: list[tuple[str | None, list[str]]] = []
        cur_label: str | None = None
        cur: list[str] = []
        for it in items:
            s = str(it).strip()
            if JsonToFormattedXlsx._is_group_label(s):
                if cur or cur_label is not None:
                    groups.append((cur_label, cur))
                cur_label = s
                cur = []
            elif s:
                cur.append(s)
        if cur or cur_label is not None:
            groups.append((cur_label, cur))
        if not groups:
            groups.append((None, []))
        return groups

    @staticmethod
    def _expected_prefix(text: str) -> str | None:
        """提取预期结果条目开头的操作方式前缀，如「【键鼠】攻击动画播放」→「【键鼠】」"""
        m = re.match(r"^(【[^】]{1,20}】)", text.strip())
        return m.group(1) if m else None

    @staticmethod
    def _has_step_prefix(text: str) -> bool:
        normalized_text = text.strip()

        prefix_patterns = [
            r"^\d+[\.、]\s*",
            r"^\d+\)\s*",
            r"^[①-⑳]\s*",
            r"^(?:[一二三四五六七八九十]+|第[一二三四五六七八九十]+)\s*[、.]\s*",
        ]

        return any(
            re.match(pattern, normalized_text)
            for pattern in prefix_patterns
        )

    @staticmethod
    def _format_list_with_number(items: list[str], prefix: str = "") -> str:
        """
        将列表格式化为带编号的字符串。
        如果元素本身已经带编号前缀，则直接保留原文，避免重复编号。
        items:
        [
            "条件1",
            "条件2"
        ]

        ->
        1.条件1
        2.条件2
        """

        if not items:
            return ""

        if items == ["无"]:
            return ""

        result = []

        for i, item in enumerate(items, start=1):

            item = str(item).strip()

            if not item:
                continue

            if JsonToFormattedXlsx._is_group_label(item):
                # 纯操作方式分组标记行：不编号
                result.append(item)
                continue

            if JsonToFormattedXlsx._has_step_prefix(item):
                result.append(item)
                continue

            result.append(f"{i}.{item}")

        return "\n".join(result)

    @staticmethod
    def _safe_get(data: dict, key: str, default=""):

        value = data.get(key, default)

        if value is None:
            return default

        return value

    @staticmethod
    def _normalize_text(text: Any) -> str:
        """
        文本标准化
        """

        if text is None:
            return ""

        text = str(text)

        text = unicodedata.normalize("NFKC", text)

        text = text.replace("\x00", "")

        text = text.replace("﻿", "")

        text = text.strip()

        return text

    @staticmethod
    def _ensure_list(value: Any) -> list[Any]:
        """
        统一把 JSON 字段转成列表，兼容字符串或缺失值。
        """

        if value is None:
            return []

        if isinstance(value, list):
            return value

        if isinstance(value, str):
            value = value.strip()
            return [value] if value else []

        return [value]

    def _build_rows_from_cases(
        self, cases: list[dict]
    ) -> tuple[list[dict], list[tuple[int, int]]]:
        """
        每个预期结果拆成一行。
        返回 (rows, merge_spans)：
          - rows: 展开后的行列表
          - merge_spans: 每条用例在 rows 中的起止索引 [(start, end), ...]

        列序：
          测试用例ID | 优先级 | 子系统 | 功能模块 | 测试点 |
          用例维度-验证目标 | 前置条件 | 测试步骤 | 预期结果 | 备注
        """

        rows: list[dict] = []
        merge_spans: list[tuple[int, int]] = []

        for case in cases:

            expected_results = self._ensure_list(case.get("预期结果", []))

            if not expected_results:
                expected_results = [""]

            # 操作步骤按操作方式分组（【键鼠】/【手柄】块，仅操作类用例），与预期结果前缀分组对齐
            steps_items = [self._normalize_text(x) for x in self._ensure_list(case.get("测试步骤", []))]
            step_groups = self._split_step_groups(steps_items)

            exp_group_labels: list[str | None] = []
            exp_group_counts: list[int] = []
            cur_label: object = object()
            for lab in [self._expected_prefix(str(x)) for x in expected_results]:
                if lab != cur_label:
                    exp_group_labels.append(lab)
                    exp_group_counts.append(0)
                    cur_label = lab
                exp_group_counts[-1] += 1

            step_labels = [g[0] for g in step_groups]
            aligned = (
                len(step_groups) == len(exp_group_labels)
                and step_labels == exp_group_labels
            )

            def fmt_group(label, group_items):
                parts = []
                if label:
                    parts.append(label)
                numbered = self._format_list_with_number(group_items)
                if numbered:
                    parts.append(numbered)
                return "\n".join(parts)

            if aligned:
                group_texts = [fmt_group(lab, its) for lab, its in step_groups]
                item2group: list[int] = []
                for gi, cnt in enumerate(exp_group_counts):
                    item2group.extend([gi] * cnt)
            else:
                # not aligned：含单组标签不一致（如步骤带【键鼠】而预期不带前缀）——一律告警，不再只在多组时报
                print(
                    f"[警告] {case.get('测试用例ID', '?')}: 操作步骤分组与预期结果分组不一致，测试步骤退回单块合并"
                )
                group_texts = ["\n".join(fmt_group(lab, its) for lab, its in step_groups)]
                item2group = [0] * len(expected_results)

            pre_conditions = self._format_list_with_number(
                [
                    self._normalize_text(x)
                    for x in self._ensure_list(case.get("前置条件", []))
                ]
            )

            remarks = self._format_list_with_number(
                [
                    self._normalize_text(x)
                    for x in self._ensure_list(case.get("备注", []))
                ]
            )

            start_row = len(rows)

            for i, expected in enumerate(expected_results):

                row = {
                    "测试用例ID": self._normalize_text(self._safe_get(case, "测试用例ID")),
                    "优先级": self._normalize_text(self._safe_get(case, "优先级")),
                    "子系统": self._normalize_text(self._safe_get(case, "子系统")),
                    "功能模块": self._normalize_text(self._safe_get(case, "功能模块")),
                    "测试点": self._normalize_text(self._safe_get(case, "测试点")),
                    "用例维度-验证目标": self._normalize_text(self._safe_get(case, "用例维度-验证目标")),
                    "前置条件": pre_conditions,
                    "测试步骤": group_texts[item2group[i]],
                    "预期结果": self._normalize_text(expected),
                    "用例备注": remarks,
                }
                for exec_col in self.EXEC_COLS:
                    row[exec_col] = ""

                rows.append(row)

            end_row = len(rows) - 1
            merge_spans.append((start_row, end_row))

        return rows, merge_spans

    def _format_steps_grouped(self, items: list) -> str:
        """操作步骤整段格式化（平铺版用）：分组标记行不编号，组内独立编号"""
        parts: list[str] = []
        for label, group_items in self._split_step_groups(items):
            if label:
                parts.append(label)
            numbered = self._format_list_with_number(group_items)
            if numbered:
                parts.append(numbered)
        return "\n".join(parts)

    # 平铺版内第二个工作表：预期结果逐条拆行（评审逐条勾选用；Sheet1 仍是一条用例一行）
    SPLIT_SHEET = "预期拆行"

    def _flat_base_row(self, case: dict) -> dict:
        """平铺版两页共用的字段（含「预期结果」占位，保持列序）：备注会在拆行页逐行重复"""
        row = {
            "测试用例ID": self._normalize_text(self._safe_get(case, "测试用例ID")),
            "优先级": self._normalize_text(self._safe_get(case, "优先级")),
            "子系统": self._normalize_text(self._safe_get(case, "子系统")),
            "功能模块": self._normalize_text(self._safe_get(case, "功能模块")),
            "测试点": self._normalize_text(self._safe_get(case, "测试点")),
            "用例维度-验证目标": self._normalize_text(self._safe_get(case, "用例维度-验证目标")),
            "前置条件": self._format_list_with_number(
                [self._normalize_text(x) for x in self._ensure_list(case.get("前置条件", []))]
            ),
            "测试步骤": self._format_steps_grouped(
                self._ensure_list(case.get("测试步骤", []))
            ),
            "预期结果": "",  # 占位：两页各自填，列序与 COLS_FLAT 一致
            "用例备注": self._format_list_with_number(
                [self._normalize_text(x) for x in self._ensure_list(case.get("备注", []))]
            ),
        }
        for exec_col in self.EXEC_COLS:
            row[exec_col] = ""
        return row

    @staticmethod
    def _expected_items(case: dict) -> list:
        items = JsonToFormattedXlsx._ensure_list(case.get("预期结果", []))
        return items or [""]

    def _build_rows_flat(self, cases: list[dict]) -> list[dict]:
        """
        平铺模式 Sheet1：每条用例一行，预期结果用 \\n 拼接（带导出侧行首序号）。
        """
        rows: list[dict] = []
        for case in cases:
            row = self._flat_base_row(case)
            row["预期结果"] = self._format_list_with_number(self._expected_items(case))
            rows.append(row)
        return rows

    def _build_rows_split(self, cases: list[dict]) -> list[dict]:
        """
        平铺模式「预期拆行」：每条预期结果一行，其余列逐行重复。
        预期结果取 JSON 原文（不加导出侧行首序号），与合并版单元格文本一致。
        """
        rows: list[dict] = []
        for case in cases:
            for item in self._expected_items(case):
                row = self._flat_base_row(case)
                row["预期结果"] = self._normalize_text(item)
                rows.append(row)
        return rows

    # 行高预计算参数（单位 pt）：飞书粘贴后行高不随合并单元格自适应，
    # 必须把"合并单元格内容所需的行高"显式写进每一行
    LINE_H = 15.5  # 单行文本高度（含安全系数，兼容飞书默认字号）
    PAD = 4        # 单元格上下留白
    MIN_H = 26     # 最小行高
    MAX_H = 420    # 最大行高（防单行超长文本撑爆）

    def _wrapped_lines(self, text: Any, col_chars: float) -> int:
        """估算文本在给定列宽下折行后的行数（中文=2 宽、英文=1 宽）"""
        if pd.isna(text) or not str(text).strip():
            return 1
        if col_chars <= 1:
            col_chars = 10
        total = 0
        for line in str(text).split("\n"):
            w = self._get_actual_width(line)
            total += max(1, math.ceil(w / col_chars))
        return total

    def _write_with_style(
        self,
        df: pd.DataFrame,
        save_path: Path,
        merge_spans: list[tuple[int, int]],
    ) -> None:
        """
        合并版（树状+标题）：
        - 左三列（子系统/功能模块/测试点）跨用例纵向合并，形成树状左栏
        - 每个子系统/功能模块开头插入彩色分隔标题行（边界清晰）
        - 用例块内除"预期结果"外跨行合并，预期结果逐行拆分
        - 斑马纹按测试点切换，前两列（子系统/功能模块）不参与
        - 行高按合并区间折行预计算显式写入（飞书粘贴不截断）
        """

        workbook = xlsxwriter.Workbook(str(save_path))
        worksheet = workbook.add_worksheet()

        cols = list(df.columns)
        column_map = {name: idx for idx, name in enumerate(cols)}
        n_cols = len(cols)

        # ---- 格式（清新蓝）----
        F_HDR = workbook.add_format({
            "font_name": self.FONT, "font_size": 10, "bold": True,
            "font_color": self.C_INK, "bg_color": self.C_HDR_BG,
            "align": "center", "valign": "vcenter",
            "bottom": 1, "bottom_color": self.C_HDR_LINE, "text_wrap": True})
        F_SUB = workbook.add_format({
            "font_name": self.FONT, "font_size": 10.5, "bold": True,
            "font_color": self.C_INK, "bg_color": self.C_SUB_BG,
            "align": "left", "valign": "vcenter"})
        F_MOD = workbook.add_format({
            "font_name": self.FONT, "font_size": 10, "bold": True,
            "font_color": self.C_INK2, "bg_color": self.C_MOD_BG,
            "align": "left", "valign": "vcenter"})

        def cell_fmt(center: bool, zebra: bool):
            fmt = {
                "font_name": self.FONT, "font_size": 10, "font_color": "#333333",
                "align": "center" if center else "left", "valign": "vcenter",
                "bottom": 1, "bottom_color": self.C_LINE, "text_wrap": True,
            }
            if zebra:
                fmt["bg_color"] = self.C_ZEBRA
            return workbook.add_format(fmt)

        F_TXT = cell_fmt(False, False)
        F_TXT_Z = cell_fmt(False, True)
        F_CTR = cell_fmt(True, False)
        F_CTR_Z = cell_fmt(True, True)

        # ---- 列宽（固定值：每次导出恒定，与飞书模板对齐）----
        # xlsxwriter 会吞掉与前一列相同宽度的列设置（相邻同宽丢失，实际渲染回默认宽），
        # 给每列加微小偏移 i*0.01 字符（≈0.7px，视觉无差）保证互不相同
        col_widths: dict[str, float] = {}
        for i, col in enumerate(cols):
            w = self.COL_WIDTHS.get(col, 24) + i * 0.01
            col_widths[col] = w
            worksheet.set_column(i, i, w)

        # ---- 表头（冻结行，加深底色；执行列两行表头）----
        for i, col in enumerate(cols):
            worksheet.write(0, i, col, F_HDR)
        worksheet.set_row(0, 30)

        # ---- 预统计标题行文案（按出现顺序去重）----
        sub_mods: dict[str, list[str]] = {}
        mod_tps: dict[tuple[str, str], list[str]] = {}
        sub_case_n: dict[str, int] = {}
        for start, end in merge_spans:
            sub = str(df.at[start, "子系统"])
            mod = str(df.at[start, "功能模块"])
            tp = str(df.at[start, "测试点"])
            sub_case_n[sub] = sub_case_n.get(sub, 0) + 1
            sub_mods.setdefault(sub, [])
            if not sub_mods[sub] or sub_mods[sub][-1] != mod:
                sub_mods[sub].append(mod)
            mod_tps.setdefault((sub, mod), [])
            if not mod_tps[(sub, mod)] or mod_tps[(sub, mod)][-1] != tp:
                mod_tps[(sub, mod)].append(tp)

        # ---- 写标题行 + 数据行 ----
        r = 1
        last_sub = last_mod = last_tp = None
        zebra = False
        tp_zebra: dict[str, bool] = {}
        row_zebra: dict[int, bool] = {}
        tree_spans: list[tuple[str, str, str, int, int]] = []  # (sub, mod, tp, block_start, n)
        merges: list[tuple[int, int, int, int]] = []  # (first_row, last_row, col_idx, lines)
        covered: set[tuple[int, int]] = set()
        written: list[tuple[int, int, Any]] = []  # (row, col_idx, text)

        for start, end in merge_spans:
            sub = str(df.at[start, "子系统"])
            mod = str(df.at[start, "功能模块"])
            tp = str(df.at[start, "测试点"])
            if sub != last_sub:
                worksheet.set_row(r, 22)
                worksheet.merge_range(
                    r, 0, r, n_cols - 1,
                    f"■ 子系统:{sub} · {len(sub_mods[sub])} 个功能模块 · {sub_case_n[sub]} 条用例",
                    F_SUB)
                r += 1
                last_sub = sub
                last_mod = None
            if mod != last_mod:
                worksheet.set_row(r, 20)
                worksheet.merge_range(
                    r, 0, r, n_cols - 1,
                    f"◆ 功能模块:{mod} · {len(mod_tps[(sub, mod)])} 个测试点",
                    F_MOD)
                r += 1
                last_mod = mod
            if tp != last_tp:
                zebra = not zebra
                last_tp = tp
                tp_zebra[tp] = zebra

            n = end - start + 1
            block_start = r
            for i in range(n):
                row = start + i
                worksheet.set_row(r + i, self.MIN_H)
                for col in cols:
                    idx = column_map[col]
                    text = df.at[row, col]
                    if col in self.TREE_WHITE_COLS:
                        fmt = F_TXT
                    elif col in self.CENTER_COLS:
                        fmt = F_CTR_Z if zebra else F_CTR
                    else:
                        fmt = F_TXT_Z if zebra else F_TXT
                    worksheet.write(r + i, idx, text, fmt)
                    written.append((r + i, idx, text))
                row_zebra[r + i] = zebra
            if n > 1:
                for col in self.BLOCK_MERGE_COLS:
                    idx = column_map[col]
                    text = df.at[start, col]
                    fmt = F_CTR_Z if (col in self.CENTER_COLS and zebra) else \
                          F_CTR if col in self.CENTER_COLS else \
                          F_TXT_Z if zebra else F_TXT
                    worksheet.merge_range(block_start, idx, block_start + n - 1, idx, text, fmt)
                    merges.append((block_start, block_start + n - 1, idx,
                                   self._wrapped_lines(text, col_widths[col])))
                    for rr in range(block_start, block_start + n):
                        covered.add((rr, idx))
                # 测试步骤按操作方式块分段合并：相邻行文本相同 = 同一组（操作类用例的【键鼠】/【手柄】块各自合并；规则类用例全块相同 → 整块合并）
                steps_idx = column_map["测试步骤"]
                seg_s = 0
                prev_text = df.at[start, "测试步骤"]
                for seg_i in range(1, n + 1):
                    cur_text = df.at[start + seg_i, "测试步骤"] if seg_i < n else None
                    if cur_text != prev_text:
                        seg_e = seg_i - 1
                        if seg_e > seg_s:
                            fmt = F_TXT_Z if row_zebra.get(block_start + seg_s, False) else F_TXT
                            worksheet.merge_range(
                                block_start + seg_s, steps_idx,
                                block_start + seg_e, steps_idx, prev_text, fmt)
                            merges.append((block_start + seg_s, block_start + seg_e, steps_idx,
                                           self._wrapped_lines(prev_text, col_widths["测试步骤"])))
                            for rr in range(block_start + seg_s, block_start + seg_e + 1):
                                covered.add((rr, steps_idx))
                        seg_s = seg_i
                        prev_text = cur_text
            tree_spans.append((sub, mod, tp, block_start, n))
            r += n

        # ---- 树状左三列跨用例合并（按标题行分段）----
        def merge_segments(rows: list[int], value: str, col: str) -> None:
            idx = column_map[col]
            row_set = set(rows)
            seg_start = None
            last = None
            segs: list[tuple[int, int]] = []
            for row in range(min(rows), max(rows) + 1):
                if row not in row_set:
                    if seg_start is not None and last > seg_start:
                        segs.append((seg_start, last))
                    seg_start = None
                    last = None
                else:
                    if seg_start is None:
                        seg_start = row
                    last = row
            if seg_start is not None and last > seg_start:
                segs.append((seg_start, last))
            for a, b in segs:
                if col in self.TREE_WHITE_COLS:
                    fmt = F_TXT
                elif col == "测试点":
                    fmt = F_TXT_Z if tp_zebra.get(value, False) else F_TXT
                else:
                    fmt = F_TXT_Z if row_zebra.get(a, False) else F_TXT
                worksheet.merge_range(a, idx, b, idx, value, fmt)
                merges.append((a, b, idx, self._wrapped_lines(value, col_widths[col])))
                for row in range(a, b + 1):
                    covered.add((row, idx))

        i = 0
        while i < len(tree_spans):
            sub = tree_spans[i][0]
            j = i
            while j < len(tree_spans) and tree_spans[j][0] == sub:
                j += 1
            sub_rows = [x for s in tree_spans[i:j] for x in range(s[3], s[3] + s[4])]
            merge_segments(sub_rows, sub, "子系统")
            m = i
            while m < j:
                mod = tree_spans[m][1]
                k = m
                while k < j and tree_spans[k][1] == mod:
                    k += 1
                mod_rows = [x for s in tree_spans[m:k] for x in range(s[3], s[3] + s[4])]
                merge_segments(mod_rows, mod, "功能模块")
                t = m
                while t < k:
                    tp = tree_spans[t][2]
                    u = t
                    while u < k and tree_spans[u][2] == tp:
                        u += 1
                    tp_rows = [x for s in tree_spans[t:u] for x in range(s[3], s[3] + s[4])]
                    merge_segments(tp_rows, tp, "测试点")
                    t = u
                m = k
            i = j

        # ---- 行高：合并区间均摊 + 非合并单元格按行 ----
        heights: dict[int, float] = {}
        for r1, r2, idx, lines in merges:
            share = (lines * self.LINE_H + self.PAD) / (r2 - r1 + 1)
            for row in range(r1, r2 + 1):
                heights[row] = max(heights.get(row, self.MIN_H), share)
        idx2col = {v: k for k, v in column_map.items()}
        for row, idx, text in written:
            if (row, idx) in covered:
                continue
            need = self._wrapped_lines(text, col_widths[idx2col[idx]]) * self.LINE_H + self.PAD
            heights[row] = max(heights.get(row, self.MIN_H), need)
        for row in sorted(heights):
            worksheet.set_row(row, min(self.MAX_H, heights[row]))

        # 冻结首行
        worksheet.freeze_panes(1, 0)

        workbook.close()

    def _flat_widths(self, df: pd.DataFrame) -> dict[str, float]:
        """平铺版列宽：执行列固定 16，其余按内容 +4（上限 120）；两个工作表共用同一套"""
        widths: dict[str, float] = {}
        for col in df.columns:
            if col in self.EXEC_COLS:
                widths[col] = self.COL_WIDTHS.get(col, 16)
            else:
                max_content = df[col].apply(self._get_actual_width).max()
                header_width = self._get_actual_width(col)
                widths[col] = min(max(max_content, header_width) + 4, 120)
        return widths

    def _style_flat_sheet(
        self,
        worksheet,
        frame: pd.DataFrame,
        widths: dict[str, float],
        cell_format,
        header_format,
        autofilter: bool = False,
    ) -> None:
        """平铺版工作表：表头、列宽、按内容预计算行高、冻结首行（可选自动筛选）"""
        for i, col in enumerate(frame.columns):
            worksheet.set_column(i, i, widths[col], cell_format)
            worksheet.write(0, i, col, header_format)
        worksheet.set_row(0, 30)  # 执行列两行表头

        for r, (_, row) in enumerate(frame.iterrows(), start=1):
            need = self.MIN_H
            for col in frame.columns:
                need = max(need, self._wrapped_lines(row[col], widths[col]) * self.LINE_H + self.PAD)
            worksheet.set_row(r, min(self.MAX_H, need))

        worksheet.freeze_panes(1, 0)
        if autofilter and len(frame):
            worksheet.autofilter(0, 0, len(frame), len(frame.columns) - 1)

    def _write_flat(
        self,
        df: pd.DataFrame,
        save_path: Path,
        split_rows: list[dict] | None = None,
    ) -> None:
        """
        平铺模式：无合并单元格，两个工作表，列宽两页共用。
        - Sheet1：每条用例一行，预期结果在单元格内用 \\n 拼接（筛选、排序、统计）
        - 预期拆行：每条预期结果一行，前面各列逐行重复（评审逐条勾选）
        行高按列宽预估折行后逐行写死（飞书粘贴后不自适应）。
        """

        df = df[self.COLS_FLAT]  # 列序固定为 COLS_FLAT（测试用例ID 在前的 10 列 + 12 执行列）
        widths = self._flat_widths(df)
        split_df = pd.DataFrame(split_rows or [], columns=self.COLS_FLAT)
        if split_df.empty and len(df):
            # 兜底：未传拆行行时退化为单页，不产出空表
            split_df = df.iloc[0:0]

        with pd.ExcelWriter(save_path, engine="xlsxwriter") as writer:

            df.to_excel(writer, index=False, sheet_name="Sheet1")
            split_df.to_excel(writer, index=False, sheet_name=self.SPLIT_SHEET)

            workbook = writer.book
            cell_format = workbook.add_format(
                {"align": "center", "valign": "vcenter", "text_wrap": True, "border": 1}
            )
            header_format = workbook.add_format(
                {"bold": True, "align": "center", "valign": "vcenter", "text_wrap": True, "border": 1}
            )

            self._style_flat_sheet(writer.sheets["Sheet1"], df, widths, cell_format, header_format)
            self._style_flat_sheet(
                writer.sheets[self.SPLIT_SHEET],
                split_df,
                widths,
                cell_format,
                header_format,
                autofilter=True,
            )

    def _build_output_path(self, json_file: Path, suffix: str = "") -> Path:
        if self.output_dir is None:
            return json_file.with_suffix(".xlsx")

        self.output_dir.mkdir(parents=True, exist_ok=True)
        stem = json_file.stem
        if suffix:
            stem = f"{stem}-{suffix}"
        return self.output_dir / f"{stem}.xlsx"

    def convert_json_data(self, data: Any, output_path: str | Path, flat: bool = False) -> str:
        validation_errors = validate_json_data(data)
        if validation_errors:
            raise ValueError("JSON Schema 校验失败:\n" + "\n".join(validation_errors))

        cases = extract_cases(data)
        save_path = Path(output_path)
        save_path.parent.mkdir(parents=True, exist_ok=True)

        if flat:
            rows = self._build_rows_flat(cases)
            df = pd.DataFrame(rows)
            self._write_flat(df, save_path, self._build_rows_split(cases))
        else:
            rows, merge_spans = self._build_rows_from_cases(cases)
            df = pd.DataFrame(rows)[self.TREE_COLS]
            self._write_with_style(df, save_path, merge_spans)

        return str(save_path)

    def convert_all(self, mode: str = "both") -> list[dict[str, str]]:
        """
        mode: "both" (default) | "merged" | "flat"
        """

        json_files = self._iter_json_files()
        report_items: list[dict[str, str]] = []

        for json_file in json_files:

            try:

                print(f"开始处理: {json_file.name}")

                data = self._safe_read_json(json_file)
                # 校验由 convert_json_data 内部执行（validate_json_data），此处不重复校验

                if mode in ("both", "merged"):
                    merged_path = self._build_output_path(json_file)
                    self.convert_json_data(data, merged_path, flat=False)
                    print(f"[成功] {json_file.name}  ->  {merged_path.name}")
                    report_items.append({
                        "json_file": str(json_file),
                        "xlsx_file": str(merged_path),
                        "type": "合并",
                        "status": "success",
                    })

                if mode in ("both", "flat"):
                    flat_path = self._build_output_path(json_file, suffix="平铺")
                    self.convert_json_data(data, flat_path, flat=True)
                    print(f"[成功] {json_file.name}  ->  {flat_path.name}（平铺）")
                    report_items.append({
                        "json_file": str(json_file),
                        "xlsx_file": str(flat_path),
                        "type": "平铺",
                        "status": "success",
                    })

            except Exception as e:

                print(f"[失败] {json_file.name}")
                print(e)
                report_items.append(
                    {"json_file": str(json_file), "xlsx_file": "", "status": "failed"}
                )

        print("全部转换完成")
        return report_items

    def aggregate_all(self, mode: str = "both") -> list[dict[str, str]]:
        """按目录聚合：将所有 JSON 合并为一个 XLSX，文件名取目录名。"""
        json_files = self._iter_json_files()
        if not json_files:
            print("[警告] 未找到 JSON 文件")
            return []

        # 读取所有 JSON 并按排序依据排测试点顺序（无依据 → 保持文件名序 = 测试用例ID序）
        pairs: list[tuple[Path, list[dict]]] = []
        for json_file in json_files:
            try:
                data = self._safe_read_json(json_file)
                cases = extract_cases(data)
                pairs.append((json_file, cases))
                print(f"  读取: {json_file.name} ({len(cases)} 条用例)")
            except Exception as e:
                print(f"  [跳过] {json_file.name}: {e}")

        # 导出前一致性检查：重复 T-ID / 孤儿文件（只警告，不阻断）
        self._check_consistency(pairs)

        # 1. 底序：自动发现测试点分析（无 → 保持文件名序 = 测试用例ID序）
        analysis_sources = self._resolve_analysis_sources()
        if analysis_sources:
            pairs = self._apply_order_entries(
                pairs,
                self._parse_order_entries(analysis_sources),
                "测试点分析顺序",
                unmatched_at_end=True,
            )
        else:
            print("[排序] 未找到 02-测试分析/**/*-测试点分析.md，按测试用例ID顺序输出（可用 --order-file 临时调整）")

        # 2. 修改层：--order-file 链只调整列出的项（原槽位内换位），其余保持底序
        if self.order_file:
            chain_path = Path(self.order_file)
            if chain_path.exists():
                pairs = self._apply_order_entries(
                    pairs,
                    self._parse_order_entries([chain_path], apply_framework=False),
                    "--order-file 链",
                    unmatched_at_end=False,
                )
            else:
                print(f"[排序] --order-file 不存在：{chain_path}，忽略")

        all_cases = [c for _, cases in pairs for c in cases]
        if not all_cases:
            print("[警告] 无有效用例数据")
            return []

        # 用输入目录名作为输出文件名（应为 {子系统名称-系统缩写}/）
        dir_name = Path(self.input_dir).name
        parent_names = {p.parent.name for p in json_files}
        if len(parent_names) > 1:
            print(
                "[警告] 输入目录含多个子系统（"
                + "/".join(sorted(parent_names))
                + f"），将聚合为单一文件 {dir_name}.xlsx"
            )
        output_base = self.output_dir or json_files[0].parent.parent
        output_base = Path(output_base)
        output_base.mkdir(parents=True, exist_ok=True)

        report_items: list[dict[str, str]] = []

        # 验证合并后的数据
        validation_errors = validate_json_data(all_cases)
        if validation_errors:
            print(f"[警告] 聚合数据校验发现问题:\n" + "\n".join(validation_errors[:10]))

        # 生成合并版
        if mode in ("both", "merged"):
            merged_path = output_base / f"{dir_name}.xlsx"
            rows, merge_spans = self._build_rows_from_cases(all_cases)
            rows = self._backfill_exec(rows, merged_path, "by_case_expected")
            df = pd.DataFrame(rows)[self.TREE_COLS]
            self._write_with_style(df, merged_path, merge_spans)
            print(f"[成功] 聚合合并版 → {merged_path.name}")
            report_items.append({
                "json_file": f"{dir_name}/ (聚合)",
                "xlsx_file": str(merged_path),
                "type": "合并",
                "status": "success",
            })

        # 生成平铺版
        if mode in ("both", "flat"):
            flat_path = output_base / f"{dir_name}-平铺.xlsx"
            rows = self._build_rows_flat(all_cases)
            rows = self._backfill_exec(rows, flat_path, "by_id")
            df = pd.DataFrame(rows)
            split_rows = self._build_rows_split(all_cases)
            split_rows = self._backfill_exec(split_rows, flat_path, "by_case_expected")
            self._write_flat(df, flat_path, split_rows)
            print(f"[成功] 聚合平铺版 → {flat_path.name}")
            report_items.append({
                "json_file": f"{dir_name}/ (聚合)",
                "xlsx_file": str(flat_path),
                "type": "平铺",
                "status": "success",
            })

        return report_items

    def _backfill_exec(
        self, rows: list[dict], target_path: Path, key_mode: str
    ) -> list[dict]:
        """把旧 xlsx 的 12 个交付执行列的值搬进待写行（执行列是源，重导不得清空）。"""
        if not self.enable_exec_backfill:
            return rows
        source = Path(target_path)
        if self.exec_source_dir:
            source = self.exec_source_dir / Path(target_path).name
        if not source.exists():
            return rows
        try:
            from projection_io import exec_backfill_maps, apply_exec_backfill
        except ImportError:
            print("[警告] 未找到 projection_io，跳过交付执行列回填（旧执行记录会丢失）")
            return rows
        try:
            maps = exec_backfill_maps(source)
        except Exception as exc:  # noqa: BLE001
            print(f"[警告] 读取旧 Excel 失败，跳过执行列回填：{exc}")
            return rows
        if not maps["by_id"] and not maps["by_case_expected"]:
            return rows
        orphaned = apply_exec_backfill(rows, maps, key_mode)
        if orphaned:
            print(
                f"[警告] {source.name}: {len(orphaned)} 条执行记录找不到对应行"
                f"（该行预期结果文本已变或该行已删除，记录不落进新文件）："
                f"{'、'.join(orphaned[:5])}{'…' if len(orphaned) > 5 else ''}"
            )
        return rows


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="把 AI 生成的测试用例 JSON 转成格式化 XLSX"
    )
    parser.add_argument("input_dir", help="JSON 文件或目录")
    parser.add_argument(
        "--output-dir", help="可选：指定 XLSX 输出目录，默认与输入 JSON 同目录"
    )
    parser.add_argument(
        "--flat",
        action="store_true",
        help="仅生成平铺版（无合并单元格，适用飞书多维表格粘贴）",
    )
    parser.add_argument(
        "--merged",
        action="store_true",
        help="仅生成合并单元格版（适用传统 Excel 表格）",
    )
    parser.add_argument(
        "--aggregate",
        action="store_true",
        help="按目录聚合：将目录下所有 JSON 合并为单个 XLSX（文件名取目录名）",
    )
    parser.add_argument(
        "--order-file",
        help="可选：临时顺序调整链（测试点ID/功能模块/子系统 条目按顺序列出）——"
        "只调整列出的项在其原位置换位，未列出的保持底序（分析顺序）；"
        "写全链 = 整体重排；大范围调整建议直接改 02-测试分析/**/*-测试点分析.md",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="漂移检测：重算到临时目录，与现有 xlsx 比 10 个用例列（忽略 12 个交付执行列）；"
        "有差异打印并 exit 1。Excel 是投影物，手改 10 列视为无效",
    )
    parser.add_argument(
        "--keep-exec",
        action="store_true",
        help="重导时保留现有 xlsx 的 12 个交付执行列（执行记录是源，默认关闭；"
        "rebuild_projections 会自动开启）",
    )
    return parser


def main() -> None:
    args = build_arg_parser().parse_args()

    if args.flat and not args.merged:
        mode = "flat"
    elif args.merged and not args.flat:
        mode = "merged"
    else:
        mode = "both"  # 默认为 both，或两个 flag 同时指定时也为 both

    if args.check:
        sys.exit(_run_check(args, mode))

    converter = JsonToFormattedXlsx(
        args.input_dir,
        output_dir=args.output_dir,
        order_file=args.order_file,
        enable_exec_backfill=args.keep_exec,
    )
    if args.aggregate:
        converter.aggregate_all(mode=mode)
    else:
        converter.convert_all(mode=mode)


def _run_check(args: argparse.Namespace, mode: str) -> int:
    """重算到临时目录，与现有 xlsx 比值；返回退出码（0 一致 / 1 漂移 / 2 环境问题）。"""
    import tempfile

    try:
        import projection_io as pio
    except ImportError:
        print("[错误] 未找到 projection_io.py（与本脚本同目录），无法做漂移检测")
        return 2

    input_dir = Path(args.input_dir)
    if not input_dir.is_dir():
        print(f"[错误] --check 需要目录输入：{input_dir}")
        return 2

    out_base = Path(args.output_dir) if args.output_dir else (
        input_dir.parent.parent if input_dir.parent else Path.cwd()
    )
    base = input_dir.name
    targets = []
    if mode in ("both", "merged"):
        targets.append((f"{base}.xlsx", out_base / f"{base}.xlsx"))
    if mode in ("both", "flat"):
        targets.append((f"{base}-平铺.xlsx", out_base / f"{base}-平铺.xlsx"))

    tmp_dir = Path(tempfile.mkdtemp(prefix="export-check-"))
    problems: list[str] = []
    try:
        converter = JsonToFormattedXlsx(str(input_dir), output_dir=tmp_dir, order_file=args.order_file)
        converter.aggregate_all(mode=mode)
        for name, existing in targets:
            produced = tmp_dir / name
            if not produced.exists():
                continue
            if not existing.exists():
                problems.append(f"[缺失] {existing}（JSON 已有用例但未导出）")
                continue
            try:
                diffs = pio.diff_sheets(existing, produced, pio.EXCEL_CASE_COLS)
            except Exception as exc:  # noqa: BLE001
                print(f"[错误] 读取 {existing} 失败（是否被 Excel 占用？）：{exc}")
                return 2
            if diffs:
                problems.append(f"[漂移] {existing.name}：{len(diffs)} 处差异\n      " + "\n      ".join(diffs[:10]))
    finally:
        import shutil

        shutil.rmtree(tmp_dir, ignore_errors=True)

    if problems:
        print(f"[不一致] {len(problems)} 个文件与 JSON 不同步：")
        for p in problems:
            print("  " + p)
        print("\nExcel 10 列是投影物：改动要落在 JSON（后 3 字段为源）/ 测试点分析 md（前 6 字段）。")
        print("修复：重新跑导出（去掉 --check 并加 --keep-exec 保留执行列），或直接跑 rebuild_projections。")
        return 1
    print("[一致] Excel 10 列与 JSON 一致。")
    return 0


if __name__ == "__main__":

    main()
