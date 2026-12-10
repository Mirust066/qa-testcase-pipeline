# -*- coding: utf-8 -*-
"""game-test-framework · 测试模块框架 lint 校验脚本

本脚本 = 各字段格式约束的可执行版（同源原则）。
改动需同步 SKILL.md〈产物契约〉·产物2 与 references/workflow-mode1-phase2.md 步骤7。
层级判据见 references/分块判据.md（层级 = 设计树深度；本脚本只做提醒，不判拆并）。

硬校验（不通过即打回）：
  1. 总览表 8 列结构完整、每行字段非空
  1b. 测试单位列：每行必填，格式 {基名}·{对象}，基名封闭四值（实例/流程/规则/空间）。
      「测试单位」列的值就是测试对象——一个测试对象一行，一个功能模块可占多行。
  2. 子系统缩写 2-4 大写字母、全局唯一；--config-dir 传入时检测与配置表字段/id 撞名；
     撞名经裁定无害的，框架 md 可加 <!-- lint-allow-collisions: XX, YY --> 声明豁免
  3. 测试范围：顿号分隔关键词；无"验证…"完整句；无具体数值（数字后跟量词的计数除外）；
     "见XX"指向真实缩写；【推测】/【待确认】紧跟所修饰关键词（可挂行尾或关键词后）、内容非空
  3b. 测试范围实现术语：关键词命中实现术语词表即违规（词表可配置：--terms → 同目录
     framework_terms.txt → 内置默认）；裁定为玩家用语的可加 <!-- lint-allow-terms: XX, YY -->
     声明豁免（须留【裁定】记录）
     ——同源判据见 SKILL.md〈判据〉关键词闸与 references/分块判据.md §4.4
  4. 优先级 ∈ {P0, P1, P2, P3}
  5. 功能模块标记：不写【独立】（无标记即独立）；标【耦合】⟺ 该模块下有带耦合标记的关键词
     ——两级互证，任一侧落空即违规
  6. 关键词耦合：调用方关键词标【→对端】、被调用方关键词标【←对端】，对端 = 功能模块中文全名
     （重名时写 系统模块·功能模块）。判违规：悬空对端、对端名不唯一、标记未紧跟关键词、对端为自身；
     镜像缺失——A 的关键词有【→B】而 B 无关键词标【←A】（缺另一侧 / 孤儿）
  7. 优先级统计表与实际计数一致

> 子系统说明表已废（2026-10-15）——耦合信息只活在总览表的关键词标记上，不再有第二处。

提醒类（列出清单，不判违规）：
  8. 多行关键词清单：同一关键词出现在多行时列出，交人/AI 裁定归属
  9. 计数清单：提取所有"N 种/M 项/7 类"计数列出，提示对照通用知识库索引复核
 10. 耦合项过目清单：按关键词耦合标记列每条耦合的两端关键词，强制过目确认"两侧指的是同一个行为"
     （镜像由硬校验兜底，脚本判不了的是语义对应）
 11. 占行复核清单：系统模块/子系统名命中通用服务词表（疑似缺"能构造"→散入消费方）
     或排除项词表（性能/兼容/稳定性/本地化→不收录进框架）→ 提示走占行判据
 12. 规则组命名与归属清单：疑似复合关键词（C1）逐条列出 → 提示按命名规范拆分；
     层级体量只统计不判拆并（大就是大，体量进优先级与派发批次）
 13. 知识库正文实现术语（--universal-kb）：命中只提醒、不判违规——知识库允许写机制描述
     （"输入禁用使用引用计数，嵌套禁用/恢复需成对"），该门禁的权威源在 code-to-design
     的 validate_kb.py；此处提示逐条改写或写明保留理由

用法：
  python validate_framework.py <框架md路径> [--config-dir <AI可读配置表目录>] [--terms <词表文件>]
  python validate_framework.py --universal-kb <通用知识库md路径> [--terms <词表文件>]
"""

import argparse
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

# 控制台/管道编码兼容：管道捕获时转为 utf-8，避免中文乱码
try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

# ---------- 常量 ----------

TOTAL_HEADER = ["系统模块", "子系统", "子系统缩写", "功能模块", "测试单位", "测试范围", "优先级", "状态"]
# 测试单位列：基名封闭四值 + 「·」+ 单位对象，如 实例·武器
UNIT_RE = re.compile(r"^(实例|流程|规则|空间)[·・]\S+$")
STAT_HEADER = ["优先级", "数量", "说明"]

ABBR_RE = re.compile(r"^[A-Z]{2,4}$")
EMPTY_CONFIRM_RE = re.compile(r"【(?:待确认|暂缓)：】")
# 撞名豁免声明：<!-- lint-allow-collisions: XX, YY -->（撞名经裁定无害后由人写入框架 md）
ALLOW_COLLISIONS_RE = re.compile(r"<!--\s*lint-allow-collisions:\s*([A-Za-z0-9,\s]+?)\s*-->")
SEE_ABBR_RE = re.compile(r"见([A-Z]{2,4})")
# 具体数值检测：数字 token 后紧跟量词 = 计数（放行），否则 = 具体数值（违规）
NUM_TOKEN_RE = re.compile(r"\d+(?:[./~\-–—,，:：%％]*\d+)*")
COUNT_UNIT = "步种项类个把张条次档轮关层级路格面族键选波段组列色"
CN_COUNT_RE = re.compile(r"[一二三四五六七八九十百千万两]+[" + COUNT_UNIT + r"]")
NUM_COUNT_RE = re.compile(r"\d+[" + COUNT_UNIT + r"]")

PRIORITIES = ("P0", "P1", "P2", "P3")

# 占行复核词表（仅提醒，命中不等于违规——须走 SKILL.md〈判据〉占行判据）
# 通用服务：命中说明该节点疑似"缺能构造"，应散入消费方（行级散入宿主 / 补键）
GENERIC_SERVICE_WORDS = ("通用", "UI", "HUD", "音频", "音效", "特效",
                         "资源加载", "对象池", "事件总线", "工具", "框架", "本地化", "多语言")
# 排除项：非功能性维度，不收录进框架（归性能专项 / 文本校对与 LQA）
EXCLUDED_DIM_WORDS = ("性能", "图形", "画质", "兼容", "稳定性", "本地化", "多语言", "适配")

# 复合关键词（C1 命名规范）：用 与/和/及 把多个行为并进一个关键词，如"随机支线生成与奖励"
# 体量阈值已废（2026-11-04）：层级由设计树决定，拆并只凭设计证据，脚本不判
COMPOUND_KW_RE = re.compile(r"[与和及]")

# 实现术语词表（框架表测试范围列：命中即违规；可配置——--terms → 同目录 framework_terms.txt → 内置默认）
# 收录原则（同 code-to-design / writecase 的词表约定 L53-55）：只收"玩家语言里几乎不会出现"的词。
# 「门禁 / 快照 / 状态机 / 序列化 / 回调 / 监听 / 引用计数 / 碰撞体 / 预制体」这类在不同项目语境里
# 可能是正当表述（基地毁灭节点的门禁条件是机制名、战斗快照是玩家可感的存档状态点、碰撞体是策划也
# 读的引擎域词）——它们由 SKILL.md〈判据〉关键词闸与 references/分块判据.md §4.4 的事例管，
# 不入表；项目可按引擎/惯例在 framework_terms.txt 里自行扩词表。
FRAMEWORK_TERMS_DEFAULT = (
    "内部状态", "逐帧", "抽帧", "渲染通道", "日志级别",
    "取模", "创建与销毁", "失效节点", "处理器", "判空",
)
FRAMEWORK_TERMS_FILE = Path(__file__).with_name("framework_terms.txt")
# 术语豁免声明：<!-- lint-allow-terms: XX, YY -->（裁定为玩家用语后由人写入框架 md）。
# 注意：不能复用 ALLOW_COLLISIONS_RE 的字符类（[A-Za-z0-9,\s] 不含中文，套用会匹配失败）
ALLOW_TERMS_RE = re.compile(r"<!--\s*lint-allow-terms:\s*([^>]*?)\s*-->")

# 通用知识库（--universal-kb）：模板 7 章的必需章，按名匹配（容忍空格与后缀差异）。
# 实产允许在必需章之后追加扩展章（如「全局设置系统」「全局架构约束」「推断汇总清单」），
# 故只校验必需章齐全 + 相对顺序 + 文件信息收尾，不校验节名与表头（各项目写法不一，硬查会误伤）
UKB_REQUIRED = ("游戏基本信息", "全局资源系统", "全局品质", "全局操作方式", "全局UI规则", "存档机制")
UKB_LAST = "文件信息"
UKB_UPDATE = "更新记录"
CN_NUM = ("一", "二", "三", "四", "五", "六", "七", "八", "九", "十",
          "十一", "十二", "十三", "十四", "十五")

# 功能模块标记：无标记 = 独立；有耦合关键词时标【耦合】（【独立】已废，出现即违规）
COUPLED_TAG_RE = re.compile(r"【\s*耦合\s*】")
# 带内容的耦合标记（旧写法 `【耦合：说明】`）——须整段剥离，否则多行同模块会被当成不同模块
COUPLED_TAG_FULL_RE = re.compile(r"【\s*耦合\s*[:：][^】]*】")
INDEP_TAG_RE = re.compile(r"【\s*独立\s*】")
PRIO_SUFFIX_RE = re.compile(r"（\s*P[0-3]\s*）\s*$")

# 关键词耦合标记：【→对端】= 本关键词调用对端（本侧是消费方）；
# 【←对端】= 本关键词被对端调用（本侧是提供方）。对端 = 功能模块中文全名，重名时写 系统模块·功能模块
COUPLING_MARK_RE = re.compile(r"【\s*(→[^】：:]+|←[^】：:]+)\s*】")
STATUS_MARK_RE = re.compile(r"【[^】]*】")   # 其余标记（推测/待确认/暂缓…）不计入耦合
SYS_QUALIFIER_SEP = "·"


def module_name(func):
    """功能模块列 → 纯模块名（去掉【耦合】/【独立】（含其后的补充说明）与（P0）后缀）。

    新口径：一个功能模块可占多行（每个测试对象一行），多行同名的先决条件是
    "功能模块列逐字相同"；因此 `【耦合：说明文字】` 这类带内容的标记必须整段去掉，
    只留模块名，否则同一模块会因标记内容不同而被算成两个模块。
    """
    s = PRIO_SUFFIX_RE.sub("", func.strip())
    s = COUPLED_TAG_RE.sub("", s)
    s = INDEP_TAG_RE.sub("", s)
    s = COUPLED_TAG_FULL_RE.sub("", s)
    return s.strip()


def module_ref(row):
    """模块的定位三元组（跨行唯一）。"""
    return (row["sys"], row["sub"], module_name(row["func"]))


def scope_segments(scope):
    """测试范围单元格 → 逐关键词的原文分段（保留标记，供多格式导出渲染）。"""
    return [s.strip() for s in scope.split("、") if s.strip()]


def parse_scope_couplings(scope):
    """测试范围单元格 → [(关键词, [(direction, target), ...])]。

    direction："out" = 本关键词带【→X】（本侧调用对端）；"in" = 带【←X】（本侧被对端调用）。
    其余标记（推测/待确认/暂缓）不计入；关键词为空但带标记的段照收（供格式检查报"标记未紧跟关键词"）。
    """
    out = []
    for seg in scope.split("、"):
        marks = []

        def _take(m):
            raw = m.group(1).strip()
            if raw.startswith("→"):
                marks.append(("out", raw[1:].strip()))
            elif raw.startswith("←"):
                marks.append(("in", raw[1:].strip()))
            return ""

        rest = COUPLING_MARK_RE.sub(_take, seg)
        rest = STATUS_MARK_RE.sub("", rest)
        kw = re.sub(r"（[^（）]*）$", "", rest).strip()
        if kw or marks:
            out.append((kw, marks))
    return out


def build_module_index(rows):
    """模块名 → 行号 的两套索引：plain（全名）/ qualified（系统模块·全名）。

    新口径下同一模块占多行（每个测试对象一行），索引里每行各记一条——
    "对端名不唯一"只应在**不同节点**重名时触发，同一节点的多行不算重名。
    """
    plain, qualified = defaultdict(set), defaultdict(set)
    for i, r in enumerate(rows):
        name = module_name(r["func"])
        if not name:
            continue
        plain[name].add(module_ref(r))
        qualified[r["sys"]].add(module_ref(r))
    return plain, qualified


def resolve_target(target, plain, qualified):
    """对端字符串 → (行号, 错误)。错误 ∈ {None, "悬空", "不唯一"}。"""
    if SYS_QUALIFIER_SEP in target:
        sys_name, _, mod = target.partition(SYS_QUALIFIER_SEP)
        refs = [x for x in qualified.get(sys_name.strip(), set()) if x[2] == mod.strip()]
        return (next(iter(refs)), None) if refs else (None, "悬空")
    refs = plain.get(target, set())
    if not refs:
        return None, "悬空"
    if len(refs) > 1:
        return None, "不唯一"
    return next(iter(refs)), None


def row_of_module(rows, ref):
    """模块三元组 → 该模块的首行行号（多行模块任取一行即可，值相同）。"""
    for i, r in enumerate(rows):
        if module_ref(r) == ref:
            return i
    return None


def analyze_couplings(rows):
    """解析全部关键词耦合标记 → (edges, errs)。

    edges: (caller_ref, provider_ref) → {"caller_kws": set, "provider_kws": set}
           ref = (系统模块, 子系统, 模块名)
    errs: 悬空对端 / 对端名不唯一 / 标记未紧跟关键词 / 对端为自身。
    镜像缺失（缺一侧 / 孤儿）由 check_coupling_mirror 判——本函数只管单侧可解析性。
    """
    plain, qualified = build_module_index(rows)
    edges, errs = defaultdict(lambda: {"caller_kws": set(), "provider_kws": set()}), []
    for i, r in enumerate(rows):
        me = module_ref(r)
        for kw, marks in parse_scope_couplings(r["scope"]):
            for direction, target in marks:
                if not kw:
                    errs.append(f"{row_ref(i, r)}：耦合标记（对端「{target}」）未紧跟关键词——"
                                f"应写为「关键词【→对端】」/「关键词【←对端】」")
                    continue
                j, why = resolve_target(target, plain, qualified)
                if why == "悬空":
                    errs.append(f"{row_ref(i, r)}：关键词「{kw}」的耦合对端「{target}」不在总览表的功能模块列"
                                f"（悬空）——对端写功能模块中文全名，重名时写 系统模块·功能模块")
                    continue
                if why == "不唯一":
                    errs.append(f"{row_ref(i, r)}：关键词「{kw}」的耦合对端「{target}」在总览表里有多个同名功能模块"
                                f"——改写为「系统模块·功能模块」消歧（如 {r['sys']}{SYS_QUALIFIER_SEP}{target}）")
                    continue
                other = j
                if other == me:
                    errs.append(f"{row_ref(i, r)}：关键词「{kw}」的耦合对端是自身——耦合必须有对端")
                    continue
                if direction == "out":      # 本侧是调用方（消费方），对端是提供方
                    edges[(me, other)]["caller_kws"].add(kw)
                else:                       # 本侧是提供方，对端是调用方
                    edges[(other, me)]["provider_kws"].add(kw)
    return edges, errs


# ---------- md 解析 ----------

def read_lines(md_path):
    return Path(md_path).read_text(encoding="utf-8").splitlines()


def parse_md_table(md_path, header_first_cell):
    """解析 md 中首个首格为 header_first_cell 的表格，返回 (表头, 数据行)。

    只收首个匹配表格：表以 ## 标题或非 | 行（空行除外）结束即返回——
    防止后续章节出现同首格表格（如附录表）时跨表污染。
    """
    header, rows = None, []
    in_table = False
    for ln in read_lines(md_path):
        s = ln.strip()
        if in_table and (s.startswith("## ") or (s and not s.startswith("|"))):
            break
        if s.startswith("| " + header_first_cell):
            header = [c.strip() for c in s.strip("|").split("|")]
            in_table = True
            continue
        if in_table and s.startswith("|"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if all(re.fullmatch(r":?-+:?", c) for c in cells):
                continue
            rows.append(cells)
    return header, rows


def parse_total_table(md_path):
    """解析测试模块总览表，返回行 dict 列表（供本脚本与 export_framework_multiformat.py 共用）。"""
    header, rows = parse_md_table(md_path, "系统模块 | 子系统 |")
    if not header:
        return []
    out = []
    for cells in rows:
        if len(cells) < len(TOTAL_HEADER):
            continue
        out.append({
            "sys": cells[0], "sub": cells[1], "abbr": cells[2],
            "func": cells[3], "unit": cells[4], "scope": cells[5],
            "prio": cells[6], "status": cells[7],
        })
    return out


def strip_all_markers(scope):
    """移除整格内所有【推测】/【待确认】标记，保留关键词与（）短注。"""
    return re.sub(r"【[^】]*】", "", scope)


def row_ref(i, r):
    return f"第{i + 1}行 {r['sys']}/{r['sub']}/{r['func']}"


# ---------- 硬校验 ----------

def check_table_structure(md_path, rows):
    """1. 总览表 8 列结构完整、每行字段非空。"""
    errs = []
    header, raw = parse_md_table(md_path, "系统模块 | 子系统 |")
    if not header:
        return ["未找到测试模块总览表（表头需为：| 系统模块 | 子系统 | …）"]
    if header != TOTAL_HEADER:
        errs.append(f"总览表表头不符合 8 列规范：{header}")
    for i, r in enumerate(rows):
        if any(not c for c in r.values()):
            errs.append(f"{row_ref(i, r)}：存在空字段")
    return errs


def check_abbr(rows, config_dir, allowed_collisions):
    """2. 缩写格式；子系统级全局唯一（同一子系统始终同一缩写）；--config-dir 传入时检测配置表撞名（lint-allow-collisions 声明的缩写豁免）。"""
    errs = []
    abbr_subs = {}   # abbr -> set of (系统, 子系统)
    sub_abbr = {}    # (系统, 子系统) -> abbr
    for i, r in enumerate(rows):
        a = r["abbr"]
        if not ABBR_RE.match(a):
            errs.append(f"{row_ref(i, r)}：缩写「{a}」不符合 2-4 大写字母")
            continue
        abbr_subs.setdefault(a, set()).add((r["sys"], r["sub"]))
        prev = sub_abbr.get((r["sys"], r["sub"]))
        if prev is not None and prev != a:
            errs.append(f"{row_ref(i, r)}：子系统「{r['sub']}」使用了多个不同缩写（{prev} / {a}）")
        sub_abbr[(r["sys"], r["sub"])] = a
    for a, subs in abbr_subs.items():
        if len(subs) > 1:
            errs.append(f"缩写「{a}」被多个子系统共用：" + "、".join(f"{s}/{u}" for s, u in sorted(subs)))
    if config_dir:
        abbr_set = sorted({r["abbr"] for r in rows if ABBR_RE.match(r["abbr"])} - allowed_collisions)
        for a in abbr_set:
            pat = re.compile(r"(?<![A-Za-z0-9_])" + a + r"(?![A-Za-z0-9_])")
            hits = []
            for f in sorted(Path(config_dir).rglob("*.md")):
                for n, ln in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
                    if pat.search(ln):
                        hits.append(f"{f.name}:{n} {ln.strip()[:60]}")
                        if len(hits) >= 5:
                            break
                if len(hits) >= 5:
                    break
            if hits:
                errs.append(f"缩写「{a}」疑似与配置表字段/id 撞名（请裁定：改名或确认无害；已裁定无害可在框架 md 加 <!-- lint-allow-collisions: {a} --> 声明豁免）：\n    " + "\n    ".join(hits))
    return errs


def check_scope_format(rows, abbrs):
    """3. 测试范围格式：标记紧跟所修饰关键词（可挂行尾或关键词后）、无完整句、无具体数值、见XX 真实存在、括号配对。"""
    errs = []
    for i, r in enumerate(rows):
        body = strip_all_markers(r["scope"])
        ref = row_ref(i, r)
        if EMPTY_CONFIRM_RE.search(r["scope"]):
            errs.append(f"{ref}：【待确认：】/【暂缓：】冒号后内容为空")
        if "验证" in body or "是否" in body or re.search(r"[。；]", body):
            errs.append(f"{ref}：测试范围含完整句特征（验证/是否/句号），应写简短关键词")
        for m in NUM_TOKEN_RE.finditer(body):
            nxt = body[m.end():m.end() + 1]
            if nxt not in COUNT_UNIT:
                errs.append(f"{ref}：含具体数值「{m.group(0)}」——具体值会随配置表过时，应归配置表/知识库（数字后跟量词的计数除外）")
        for m in SEE_ABBR_RE.finditer(body):
            if m.group(1) not in abbrs:
                errs.append(f"{ref}：「见{m.group(1)}」指向不存在的子系统缩写")
        if body.count("（") != body.count("）"):
            errs.append(f"{ref}：括号未配对")
    return errs


def load_terms(cli_path):
    """加载实现术语词表：--terms 指定 → 同目录 framework_terms.txt → 内置默认。

    文件格式：每行一个词，# 开头为注释，空行忽略（同 code-to-design / writecase 的词表约定）。
    """
    candidates = [Path(cli_path)] if cli_path else []
    candidates.append(FRAMEWORK_TERMS_FILE)
    for p in candidates:
        if p.is_file():
            terms = [ln.strip() for ln in p.read_text(encoding="utf-8").splitlines()
                     if ln.strip() and not ln.strip().startswith("#")]
            if terms:
                return terms
    return list(FRAMEWORK_TERMS_DEFAULT)


def check_scope_terms(rows, terms, allowed_terms):
    """3b. 测试范围实现术语：关键词命中词表即违规（<!-- lint-allow-terms: XX --> 逐词豁免）。

    判据见 SKILL.md〈判据〉关键词闸与 references/分块判据.md §4.4——测试范围只写读者
    可构造/可观测的行为，机制细节归代码或知识库。
    """
    if not terms:
        return []
    errs = []
    for i, r in enumerate(rows):
        for kw in extract_keywords(strip_all_markers(r["scope"])):
            for term in terms:
                if term and term in kw and term not in allowed_terms:
                    errs.append(
                        f"{row_ref(i, r)}：测试范围关键词「{kw}」含实现术语「{term}」——"
                        f"测试范围只写读者可构造/可观测的行为，实现细节归代码或知识库"
                        f"（确为玩家用语可加 <!-- lint-allow-terms: {term} --> 声明豁免并留【裁定】记录）")
    return errs


def check_unit_column(rows):
    """1b. 测试单位列：非空、基名在封闭四值内、格式为 {基名}·{对象}。"""
    errs = []
    for i, r in enumerate(rows):
        v = r.get("unit", "")
        if not v:
            errs.append(f"{row_ref(i, r)}：测试单位列为空——每行必填"
                        f"（格式 {{基名}}·{{对象}}，基名 ∈ 实例/流程/规则/空间）")
            continue
        if not UNIT_RE.match(v):
            errs.append(f"{row_ref(i, r)}：测试单位「{v}」格式不符——应写 "
                        f"{{基名}}·{{对象}}，基名 ∈ 实例/流程/规则/空间（如 实例·武器、流程·章节）")
    return errs


def check_priority(rows):
    """4. 优先级 ∈ {P0, P1, P2, P3}。"""
    return [f"{row_ref(i, r)}：非法优先级「{r['prio']}」" for i, r in enumerate(rows) if r["prio"] not in PRIORITIES]


def check_func_module_labels(rows):
    """5. 功能模块标记：不写【独立】；标【耦合】⟺ 该模块下有带耦合标记的关键词（两级互证）。"""
    errs = []
    for i, r in enumerate(rows):
        func, ref = r["func"], row_ref(i, r)
        if INDEP_TAG_RE.search(func):
            errs.append(f"{ref}：功能模块列不再写【独立】（两分法已废——无标记即独立），删掉该标签")
        tags = COUPLED_TAG_RE.findall(func)
        if len(tags) > 1:
            errs.append(f"{ref}：功能模块列【耦合】出现 {len(tags)} 次，只标一次")
        marked = [kw for kw, marks in parse_scope_couplings(r["scope"]) if marks]
        if tags and not marked:
            errs.append(f"{ref}：模块标了【耦合】但测试范围里没有带耦合标记的关键词——"
                        f"耦合信息只写在关键词上（调用方【→对端】/ 被调用方【←对端】）")
        if marked and not tags:
            errs.append(f"{ref}：关键词带耦合标记但功能模块列未标【耦合】——"
                        f"（{'、'.join(kw or '（未紧跟关键词）' for kw in marked)}）")
    return errs


def check_coupling_mirror(rows):
    """6. 关键词级耦合镜像：A 的关键词标【→B】⟹ B 的某关键词标【←A】。

    判违规：
    - 单侧问题（analyze_couplings 出）：悬空对端 / 对端名不唯一 / 标记未紧跟关键词 / 对端为自身
    - 缺另一侧：A 的关键词声明调用 B，B 侧无关键词标【←A】
    - 孤儿：B 的关键词声明被 A 调用，A 侧无关键词标【→B】
    """
    edges, errs = analyze_couplings(rows)
    for (caller, provider), d in sorted(edges.items()):
        c_label = "/".join(caller)
        p_label = "/".join(provider)
        c_kws = "、".join(sorted(d["caller_kws"]))
        p_kws = "、".join(sorted(d["provider_kws"]))
        if d["caller_kws"] and not d["provider_kws"]:
            errs.append(f"{c_label} 的关键词「{c_kws}」声明调用 {p_label}，"
                        f"但 {p_label} 侧没有关键词标【←{caller[2]}】（缺另一侧）")
        if d["provider_kws"] and not d["caller_kws"]:
            errs.append(f"{p_label} 的关键词「{p_kws}」声明被 {c_label} 调用，"
                        f"但 {c_label} 侧没有关键词标【→{provider[2]}】（孤儿）")
    return errs


def check_priority_stats(md_path, rows):
    """5. 优先级统计表存在且与实际计数一致。"""
    header, stat_rows = parse_md_table(md_path, "优先级 | 数量")
    if not header:
        return ["未找到优先级统计表（表头需为：| 优先级 | 数量 | 说明 |）"]
    errs = []
    if header != STAT_HEADER:
        errs.append(f"优先级统计表表头不符合规范：{header}")
    actual = Counter(r["prio"] for r in rows)
    stat = {}
    for i, cells in enumerate(stat_rows):
        if len(cells) < 2:
            errs.append(f"优先级统计表第{i + 1}行：列数不足")
            continue
        key = cells[0]
        try:
            val = int(cells[1])
        except ValueError:
            errs.append(f"优先级统计表第{i + 1}行：数量「{cells[1]}」不是整数")
            continue
        if key in ("P0", "P1", "P2", "P3", "合计"):
            stat[key] = val
        else:
            errs.append(f"优先级统计表第{i + 1}行：未知行「{key}」（允许 P0-P3、合计）")
    for p in PRIORITIES:
        if p not in stat:
            errs.append(f"优先级统计表缺少 {p} 行")
        elif stat[p] != actual.get(p, 0):
            errs.append(f"优先级统计表 {p} = {stat[p]}，实际总览表 = {actual.get(p, 0)}")
    if "合计" in stat and stat["合计"] != len(rows):
        errs.append(f"优先级统计表合计 = {stat['合计']}，实际测试对象数（总览表行数）= {len(rows)}")
    return errs


# ---------- 提醒清单 ----------

def extract_keywords(body):
    """拆关键词：按顿号分段，剥离段尾（...）短注，返回关键词列表。"""
    kws = []
    for seg in body.split("、"):
        seg = re.sub(r"（[^（）]*）$", "", seg).strip()
        if seg:
            kws.append(seg)
    return kws


def reminder_multirow_keywords(rows):
    """6. 同一关键词出现在多行 → 列出，交人/AI 裁定归属。"""
    kw_rows = defaultdict(list)
    for i, r in enumerate(rows):
        for kw in extract_keywords(strip_all_markers(r["scope"])):
            kw_rows[kw].append(row_ref(i, r))
    multi = {kw: refs for kw, refs in kw_rows.items() if len(refs) >= 2}
    return sorted(multi.items(), key=lambda kv: -len(kv[1]))


def reminder_count_list(rows):
    """7. 提取所有计数（数字/中文数字+量词）列出，提示对照通用知识库索引复核。"""
    counts = []
    for i, r in enumerate(rows):
        body = strip_all_markers(r["scope"])
        for m in NUM_COUNT_RE.finditer(body):
            counts.append((row_ref(i, r), m.group(0)))
        for m in CN_COUNT_RE.finditer(body):
            counts.append((row_ref(i, r), m.group(0)))
    return counts


def reminder_coupling_items(rows):
    """10. 耦合项过目清单：按关键词耦合标记列每条耦合的两端关键词。

    提醒（不判违规）：镜像与可解析性已由硬校验兜底，脚本判不了的是**语义对应**——
    两端的这两个关键词是不是同一个行为。逐条过目确认。
    """
    edges, _ = analyze_couplings(rows)
    items = []
    for (caller, provider), d in sorted(edges.items()):
        items.append({
            "caller": "/".join(caller),
            "provider": "/".join(provider),
            "caller_kws": sorted(d["caller_kws"]),
            "provider_kws": sorted(d["provider_kws"]),
        })
    return items


def reminder_occupancy(rows):
    """13. 占行复核清单：系统模块/子系统名命中通用服务或排除项词表 → 提示走占行判据。

    提醒（不判违规）：脚本判不了语义，判据是「能构造/能观测/能判定」三条，只能人来过。
    只扫 系统模块/子系统 两级——通用服务的违规形态是"单列为子系统/系统模块"；行级散入宿主后的
    功能模块行（如"场景音乐与环境音"）本就是正确处置，不报。返回 (通用服务命中, 排除项命中)。
    """
    seen = []
    for r in rows:
        for level, name in (("系统模块", r["sys"]), ("子系统", r["sub"])):
            if name and (level, name) not in seen:
                seen.append((level, name))
    generic, excluded = [], []
    for level, name in seen:
        hit_ex = [w for w in EXCLUDED_DIM_WORDS if w in name]
        if hit_ex:
            excluded.append((level, name, hit_ex))
            continue
        hit_ge = [w for w in GENERIC_SERVICE_WORDS if w in name]
        if hit_ge:
            generic.append((level, name, hit_ge))
    return generic, excluded


def reminder_granularity(rows):
    """14. 规则组命名与归属清单（不判拆并）。

    提醒（不判违规）：层级由设计树决定，拆并只凭设计证据（references/分块判据.md §0.3），
    脚本判不了，因此这里只做两件机器可判的事：
      - C1 疑似复合关键词：含 与/和/及（确为单一机制、或「与」为逻辑运算符的由裁定放行）
      - 层级体量概览：各层节点数只统计，供派发参考，不触发任何结构动作
        （功能模块数按 (系统, 子系统, 模块名) 去重——一个模块挂多个测试对象仍算 1 个模块）
    返回 (规模概览, 复合词)。
    """
    sys_subs = defaultdict(set)
    sub_mods = defaultdict(set)      # (sys, sub) -> 去重后的模块名集合
    mod_kws = defaultdict(list)      # (sys, sub, 模块名) -> 该模块所有测试对象的关键词
    for r in rows:
        key = module_ref(r)
        sys_subs[r["sys"]].add(r["sub"])
        sub_mods[(r["sys"], r["sub"])].add(key[2])
        mod_kws[key].extend(extract_keywords(strip_all_markers(r["scope"])))

    scale = []
    for s in sorted(sys_subs):
        subs = sys_subs[s]
        mods = sum(len(sub_mods[(s, u)]) for u in subs)
        kws = sum(len(v) for k, v in mod_kws.items() if k[0] == s)
        scale.append(f"[系统] {s}：子系统 {len(subs)} / 功能模块 {mods} / 规则组 {kws}")

    compounds = []
    for (s, u, f), kws in mod_kws.items():
        for kw in kws:
            if COMPOUND_KW_RE.search(kw):
                compounds.append((s, u, f, kw))

    return scale, compounds


def _norm_head(s):
    """标题归一：去空格、全角括号转半角——跨「全局UI规则 / 全局 UI 规则」这类写法比对。"""
    return re.sub(r"\s+", "", s).replace("（", "(").replace("）", ")")


def check_universal_kb(md_path):
    """通用知识库章结构校验：必需章齐全 / 相对顺序正确 / 文件信息收尾 / 更新记录在场。

    返回 (errors, warnings)。**只查章级结构**——节名与表头写法因项目而异
    （实产有「4.5 具体按键映射」这类自定义节、以及多个扩展章），硬校验会误伤；
    节的内部格式由改动人按 references/universal-knowledge-template.md 自觉遵循。
    """
    text = Path(md_path).read_text(encoding="utf-8")
    chapters = []
    for n, ln in enumerate(text.splitlines(), 1):
        s = ln.strip()
        if s.startswith("## ") and not s.startswith("###"):
            chapters.append((n, s[3:].strip()))

    errs, warns = [], []
    if not chapters:
        return ["未找到任何章标题（`## ` 级）——通用知识库至少须有模板的 7 章"], warns

    heads = [(n, _norm_head(t)) for n, t in chapters]

    # 1) 必需章齐全
    for kw in UKB_REQUIRED:
        if not any(_norm_head(kw) in h for _, h in heads):
            errs.append(f"缺章：「{kw}」——模板 7 章的必需章，不可删")

    # 2) 必需章的相对顺序（模板顺序不可调）
    pos = []
    for kw in UKB_REQUIRED:
        for i, (_, h) in enumerate(heads):
            if _norm_head(kw) in h:
                pos.append((kw, i))
                break
    for (k1, i1), (k2, i2) in zip(pos, pos[1:]):
        if i1 > i2:
            errs.append(f"章序错：「{k1}」跑到了「{k2}」后面（模板的章顺序不可调）")

    # 3) 文件信息收尾
    fi = [i for i, (_, h) in enumerate(heads) if _norm_head(UKB_LAST) in h]
    if not fi:
        errs.append(f"缺章：「{UKB_LAST}」——通用知识库的收尾章")
    else:
        # 「更新记录」跟在文件信息之后是既有惯例（模板即如此），不算越位
        later = [t for _, t in chapters[fi[0] + 1:]
                 if _norm_head(UKB_UPDATE) not in _norm_head(t)]
        if later:
            warns.append(f"「{UKB_LAST}」之后还有：{' / '.join(later)}")

    # 4) 更新记录（每轮改动都要在其下追加一条）
    if _norm_head(UKB_UPDATE) not in _norm_head(text):
        warns.append(f"未见「{UKB_UPDATE}」——每轮改动都应在其下追加一条留痕")

    # 5) 章号连续性（提醒）
    seqs = []
    for _, t in chapters:
        for i, cn in enumerate(CN_NUM):
            if t.startswith(cn + "、"):
                seqs.append(i + 1)
                break
    if seqs and seqs != list(range(1, len(seqs) + 1)):
        warns.append("章号不连续：" + "、".join(CN_NUM[s - 1] for s in seqs))

    return errs, warns


def scan_ukb_terms(md_path, terms, allowed_terms):
    """知识库正文实现术语扫描——**只提醒不判违规**（--universal-kb 路径，见 docstring 提醒项 15）。

    知识库允许写机制描述（"输入禁用使用引用计数，嵌套禁用/恢复需成对"），硬校验会大面积误伤；
    术语门禁的权威源在 code-to-design 的 validate_kb.py，这里只提示逐条改写或写明保留理由。
    """
    if not terms:
        return []
    hits = []
    text = Path(md_path).read_text(encoding="utf-8")
    for n, ln in enumerate(text.splitlines(), 1):
        s = ln.strip()
        if not s:
            continue
        for term in terms:
            if term and term in s and term not in allowed_terms:
                hits.append(f"第 {n} 行：正文出现实现术语「{term}」——读者无代码访问权，看不到此概念"
                            f"（原文：{s[:40]}）")
                break
    if len(hits) > 12:
        hits = hits[:12] + [f"…（还有 {len(hits) - 12} 处，完整清单见 lint 输出）"]
    return hits


def run_universal_kb_check(md_path, terms=None, allowed_terms=None):
    """--universal-kb 的入口：打印结果并按结果退出（0 通过 / 1 打回）。"""
    print("=" * 60)
    print("通用知识库 lint 校验")
    print(f"文件：{md_path}")
    if not md_path.is_file():
        print(f"\n❌ 打回：文件不存在：{md_path}")
        sys.exit(1)

    errs, warns = check_universal_kb(md_path)
    warns = warns + scan_ukb_terms(md_path, terms or [], allowed_terms or set())

    print("\n--- 硬校验 ---")
    if errs:
        print(f"❌ 章结构：{len(errs)} 项")
        for e in errs:
            print("   - " + e)
    else:
        print("✅ 章结构（必需章齐全 / 顺序正确 / 文件信息收尾）")

    print("\n--- 提醒（不判违规）---")
    if warns:
        for w in warns:
            print("   · " + w)
    else:
        print("   · 无")

    print("=" * 60)
    if errs:
        print(f"结果：❌ 打回（{len(errs)} 项硬校验失败）")
        sys.exit(1)
    print("结果：✅ lint 通过")
    sys.exit(0)


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser(description="测试模块框架 / 通用知识库 lint 校验（格式约束的可执行版）")
    ap.add_argument("md", nargs="?", help="测试模块框架 md 路径")
    ap.add_argument("--universal-kb", default=None,
                    help="通用知识库 md 路径——传此项时改走通用知识库章结构校验（md 位置参数忽略）")
    ap.add_argument("--config-dir", default=None, help="AI 可读配置表目录（传入时做缩写撞名检测）")
    ap.add_argument("--terms", default=None,
                    help="实现术语词表文件（每行一个词，# 注释）。缺省读同目录 framework_terms.txt，再无则用内置默认")
    args = ap.parse_args()

    terms = load_terms(args.terms)

    if args.universal_kb:
        kb = Path(args.universal_kb)
        kb_allow = set()
        if kb.is_file():
            mt = ALLOW_TERMS_RE.search(kb.read_text(encoding="utf-8"))
            kb_allow = {t.strip() for t in mt.group(1).split(",") if t.strip()} if mt else set()
        run_universal_kb_check(kb, terms, kb_allow)  # 按结果退出，不返回

    if not args.md:
        print("缺参数：请给框架 md 路径，或用 --universal-kb <路径> 校验通用知识库", file=sys.stderr)
        sys.exit(1)

    md = Path(args.md)
    print("=" * 60)
    print("framework lint 校验")
    print(f"文件：{md}")
    if args.config_dir:
        print(f"配置表目录：{args.config_dir}（缩写撞名检测开启）")
    else:
        print("未传 --config-dir：配置表撞名检测跳过（提醒：TZ 教训——缩写勿撞配置表 id）")

    rows = parse_total_table(md)
    if not rows:
        print("\n❌ 打回：未解析到总览表数据行")
        sys.exit(1)

    # 撞名豁免声明解析（<!-- lint-allow-collisions: XX, YY -->，裁定无害后由人写入框架 md）
    m = ALLOW_COLLISIONS_RE.search(md.read_text(encoding="utf-8"))
    allowed = {a.strip().upper() for a in m.group(1).split(",") if a.strip()} if m else set()
    if allowed and args.config_dir:
        print(f"撞名豁免（lint-allow-collisions）：{', '.join(sorted(allowed))}")

    # 术语豁免声明解析（<!-- lint-allow-terms: XX, YY -->，裁定为玩家用语后由人写入框架 md）
    mt = ALLOW_TERMS_RE.search(md.read_text(encoding="utf-8"))
    allow_terms = {t.strip() for t in mt.group(1).split(",") if t.strip()} if mt else set()
    if allow_terms:
        print(f"术语豁免（lint-allow-terms）：{', '.join(sorted(allow_terms))}")

    abbrs = {r["abbr"] for r in rows}

    checks = [
        ("1. 总览表 8 列结构 + 每行非空", check_table_structure(md, rows)),
        ("1b. 测试单位列格式与词表", check_unit_column(rows)),
        ("2. 缩写格式/唯一/撞名", check_abbr(rows, args.config_dir, allowed)),
        ("3. 测试范围格式", check_scope_format(rows, abbrs)),
        ("3b. 测试范围实现术语", check_scope_terms(rows, terms, allow_terms)),
        ("4. 优先级合法", check_priority(rows)),
        ("5. 功能模块标记 + 两级互证", check_func_module_labels(rows)),
        ("6. 关键词耦合镜像", check_coupling_mirror(rows)),
        ("7. 优先级统计一致", check_priority_stats(md, rows)),
    ]

    print("\n--- 硬校验 ---")
    total_errs = 0
    for name, errs in checks:
        total_errs += len(errs)
        if errs:
            print(f"❌ {name}：{len(errs)} 项")
            for e in errs:
                print("   - " + e)
        else:
            print(f"✅ {name}")

    print("\n--- 提醒清单（不判违规）---")
    n_objs, n_mods = len(rows), len({module_ref(r) for r in rows})
    print(f"【规模】测试对象 {n_objs} 个（= 总览表行数）/ 功能模块 {n_mods} 个"
          f"（同一功能模块下可有多个测试对象，故行数 ≥ 模块数）")
    multi = reminder_multirow_keywords(rows)
    if multi:
        print(f"【多行关键词】共 {len(multi)} 个关键词出现在多行，逐条裁定归属（见XX 短注 / 关键词耦合标记）：")
        for kw, refs in multi:
            print(f"   · {kw} → " + "；".join(refs))
    else:
        print("【多行关键词】无")

    counts = reminder_count_list(rows)
    if counts:
        print(f"【计数清单】共 {len(counts)} 处计数，对照通用知识库索引复核：")
        for ref, text in counts:
            print(f"   · {text}（{ref}）")
    else:
        print("【计数清单】无")

    coupling_items = reminder_coupling_items(rows)
    if coupling_items:
        print(f"\n【耦合项过目清单】共 {len(coupling_items)} 条耦合，请逐条确认"
              f"\"两端关键词指的是同一个行为\"（镜像已由硬校验兜底）：")
        for item in coupling_items[:10]:  # 只输出前 10 条
            print(f"   · {item['caller']}  ⇄  {item['provider']}")
            print(f"     调用方关键词：{'、'.join(item['caller_kws']) or '（无）'}")
            print(f"     被调用方关键词：{'、'.join(item['provider_kws']) or '（无）'}")
        if len(coupling_items) > 10:
            print(f"   ...（还有 {len(coupling_items) - 10} 条，完整清单见 lint 输出）")
    else:
        print("\n【耦合项过目清单】无")

    generic, excluded = reminder_occupancy(rows)
    if excluded:
        print(f"\n【占行复核 · 排除项】{len(excluded)} 个系统模块/子系统疑似非功能性维度，按排除项确认不纳入"
              f"（性能/兼容/稳定性/本地化归性能专项 / 文本校对与 LQA）：")
        for level, name, words in excluded:
            print(f"   · [{level}] {name}（命中：{'、'.join(words)}）→ 剔除，并写排除项声明")
    if generic:
        print(f"\n【占行复核 · 通用服务】{len(generic)} 个系统模块/子系统疑似通用服务（缺\"能构造\"），逐条过占行判据：")
        for level, name, words in generic:
            print(f"   · [{level}] {name}（命中：{'、'.join(words)}）→ 三条全过则留行；否则行级散入宿主 / 补键")
    if not generic and not excluded:
        print("\n【占行复核】通用服务 / 排除项均无命中")

    scale, compounds = reminder_granularity(rows)
    if scale or compounds:
        print("\n【层级与规则组】层级由设计树决定，体量只做派发参考——拆并请按《分块判据》§0.3 四条体检人工裁定：")
        for m in scale:
            print(f"   · {m}")
        if compounds:
            print("   · 疑似复合关键词（C1 命名规范；确为单一机制、或「与」为逻辑运算符的由裁定放行）：")
            for s, u, f, kw in compounds[:8]:
                print(f"       「{kw}」（{s}/{u}/{f}）")
            if len(compounds) > 8:
                print(f"       ...（还有 {len(compounds) - 8} 处）")
    else:
        print("\n【层级与规则组】无提醒")

    print("=" * 60)
    if total_errs:
        print(f"结果：❌ 打回（{total_errs} 项硬校验失败）")
        sys.exit(1)
    print("结果：✅ lint 通过")


if __name__ == "__main__":
    main()
