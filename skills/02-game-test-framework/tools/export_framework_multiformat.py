# -*- coding: utf-8 -*-
"""game-test-framework · 多格式转换脚本 —— 测试模块框架 md → xmind + xlsx

用法：
  python export_framework_multiformat.py <框架md路径>

输出（与 md 同目录，文件名与 md 主干相同）：
  {主干}.xmind —— XMind 2020+ content.json 格式：系统 → 子系统（缩写） → 〔测试单位基名〕功能模块 [优先级] → 关键词（逐条）
                  一个测试对象一个功能节点（同一功能模块可出多个节点，标题前缀/关键词各不同）
                  测试单位前缀只出现在 xmind（如 〔实例〕近战武器 [P1]）；禁止用「·」作分隔（会撞限定名）
                  关键词 = 测试范围的最小单元，每个关键词一个子节点（为将来转成"大框套小框"的图铺路）；
                  耦合标记随关键词显示（【→对端】/【←对端】）
  {主干}.xlsx  —— sheet「测试模块框架」，9 列：系统模块/子系统/子系统缩写/功能模块/测试单位/测试范围/优先级/状态/待确认标记
                  功能模块列保持原名（不加前缀）；测试单位列照抄 md
                  待确认标记：含【待确认】（带不带冒号内容都算）→ 待确认；含【推测】→ 推测；含【暂缓】（带不带冒号内容都算）→ 暂缓；多者共存 → 按"待确认/推测/暂缓"顺序拼接

依赖：openpyxl（xlsx 部分）；xmind 部分仅用标准库 zipfile + json。
"""

import argparse
import json
import sys
import zipfile
from pathlib import Path

from validate_framework import module_name, parse_total_table, scope_segments

try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


# ---------- xmind ----------

def build_topic(tid, title, children=None):
    t = {"class": "topic", "id": tid, "title": title}
    if children is not None:
        t["children"] = {"attached": children}
    return t


def gen_xmind(stem, rows, out_path):
    """xmind 五层结构：系统 → 子系统（缩写）→ 功能模块 → 测试对象 → 关键词。

    新口径（分块判据 §0.5）下测试对象是第④层，位于功能模块与关键词之间：
      同一功能模块的多行 = 同一个功能模块节点下的多个测试对象节点，
      各自挂自己的关键词；否则「一个模块多个对象」在图上会变成多个同名模块节点。

    功能模块节点标题带〔基名〕前缀只在**单测试对象模块**上（信息不重）：
      多对象模块的每个孩子已经是 `〔基名〕对象名`，父节点再加前缀就冗余了。
    """
    counter = [0]

    def tid(prefix):
        counter[0] += 1
        return f"{prefix}-{counter[0]}"

    def unit_of(row):
        """测试单位 → (基名, 对象名)"""
        raw = (row.get("unit") or "").replace("・", "·")
        base, _, obj = raw.partition("·")
        return base.strip(), obj.strip()

    sys_nodes = []
    cur_sys = cur_sub = None
    # 功能模块节点缓存：(系统模块, 子系统, 功能模块名) → {"node": topic, "objs": {对象节点标题: 节点}}
    # 一个功能模块在 md 里可能占多行（每个测试对象一行）；同一测试对象的关键词装不进一个
    # `测试范围` 单元格时，同一对象也会占多行。图上一个对象只应有一个节点，故按
    # 「基名·对象」做二次归并，把同一对象的各段关键词挂到同一个节点下。
    func_nodes = {}
    for r in rows:
        if r["sys"] != cur_sys:
            cur_sys, cur_sub = r["sys"], None
            sys_nodes.append(build_topic(tid("sys"), r["sys"], children=[]))
            func_nodes = {}
        sub_node = None
        if r["sub"] != cur_sub:
            cur_sub = r["sub"]
            sub_node = build_topic(tid("sub"), f"{r['sub']}（{r['abbr']}）", children=[])
            sys_nodes[-1]["children"]["attached"].append(sub_node)

        # 关键词 = 测试范围的最小单元，挂在测试对象下
        kw_nodes = [build_topic(tid("kw"), seg) for seg in scope_segments(r["scope"])]
        base, obj = unit_of(r)

        fkey = (r["sys"], r["sub"], module_name(r["func"]))
        if fkey not in func_nodes:
            func_node = build_topic(tid("func"), module_name(r["func"]), children=[])
            cur_sub_node(func_nodes, fkey, func_node, r, sub_node, sys_nodes)

        # 第④层：测试对象节点 `〔基名〕对象名 [优先级]`，同名对象跨行合并为一个节点
        okey = (base, obj)
        entry = func_nodes[fkey]
        if okey not in entry["objs"]:
            obj_node = build_topic(tid("obj"), f"〔{base}〕{obj} [{r['prio']}]", children=[])
            entry["node"]["children"]["attached"].append(obj_node)
            entry["objs"][okey] = obj_node
        entry["objs"][okey]["children"]["attached"].extend(kw_nodes)

    # 收尾 1：关键词节点为空的对象节点去掉 children 键（XMind 对空 attached 处理不一致）
    # 收尾 2：单测试对象模块 → 把〔基名〕前缀提到功能模块节点上（该模块只有一个对象，前缀放父节点不丢信息）
    #   ⚠️ 昇级必须限定在功能模块层：不加层判会把前缀一路上溯到系统 / 子系统
    #      （单子系统 + 单模块的系统曾出现「〔规则〕战斗 → 〔规则〕技能（JN）→ 技能释放」）
    #   level：系统=1 子系统=2 功能模块=3 测试对象=4
    def finalize(node, level):
        kids = node.get("children", {}).get("attached", [])
        for k in kids:
            finalize(k, level + 1)
        if not kids:
            node.pop("children", None)
        elif level == 3 and len(kids) == 1 and kids[0]["title"].startswith("〔"):
            base = kids[0]["title"].split("〕")[0] + "〕"
            node["title"] = base + node["title"]

    for sys_n in sys_nodes:
        finalize(sys_n, 1)

    sheet = {
        "class": "sheet",
        "id": "sheet-1",
        "title": stem,
        "rootTopic": build_topic("t-root", stem, children=sys_nodes),
    }
    manifest = {"file-entries": {"content.json": {}, "metadata.json": {}}}
    metadata = {"creator": {"name": "Xmind", "version": "25.0.0"}, "version": "1.0.0"}
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("content.json", json.dumps([sheet], ensure_ascii=False, indent=1))
        z.writestr("metadata.json", json.dumps(metadata, ensure_ascii=False, indent=1))
        z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=1))


def cur_sub_node(func_nodes, fkey, func_node, r, sub_node, sys_nodes):
    """把功能模块节点挂到当前子系统下（首个对象行时调用一次）。

    注意：子系统节点只在首行创建，后续行 sub_node 为 None，
    此时从 sys_nodes 的最后一个子系统的 children 里取刚建好的那个。
    """
    target_sub = sub_node
    if target_sub is None:
        target_sub = sys_nodes[-1]["children"]["attached"][-1]
    target_sub["children"]["attached"].append(func_node)
    func_nodes[fkey] = {"node": func_node, "objs": {}}


# ---------- xlsx ----------

def marker_of(scope):
    parts = []
    if "【待确认" in scope:
        parts.append("待确认")
    if "【推测" in scope:
        parts.append("推测")
    if "【暂缓" in scope:
        parts.append("暂缓")
    return "/".join(parts) or None


def gen_xlsx(stem, rows, out_path):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill, Side, Border
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    ws = wb.active
    ws.title = "测试模块框架"

    headers = ["系统模块", "子系统", "子系统缩写", "功能模块", "测试单位", "测试范围", "优先级", "状态", "待确认标记"]
    ws.append(headers)

    header_fill = PatternFill("solid", fgColor="D9E1F2")
    header_font = Font(bold=True)
    thin = Side(style="thin", color="BFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    center = Alignment(horizontal="center", vertical="center")
    wrap = Alignment(vertical="center", wrap_text=True)

    for c in range(1, 10):
        cell = ws.cell(row=1, column=c)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = center
        cell.border = border

    for i, r in enumerate(rows, start=2):
        values = [r["sys"], r["sub"], r["abbr"], r["func"], r.get("unit", ""), r["scope"], r["prio"], r["status"], marker_of(r["scope"])]
        for c, v in enumerate(values, start=1):
            cell = ws.cell(row=i, column=c, value=v)
            cell.border = border
            cell.alignment = wrap if c in (1, 2, 4, 5, 6, 8) else center

    widths = [12, 16, 10, 18, 14, 40, 8, 10, 12]
    for c, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(c)].width = w
    ws.freeze_panes = "A2"

    wb.save(out_path)


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser(description="测试模块框架 md → xmind + xlsx")
    ap.add_argument("md", help="测试模块框架 md 路径")
    args = ap.parse_args()

    md = Path(args.md)
    rows = parse_total_table(md)
    if not rows:
        print("❌ 未解析到总览表数据行，请先确认 md 表头为 8 列规范")
        sys.exit(1)

    stem = md.stem
    out_dir = md.parent
    xmind_path = out_dir / f"{stem}.xmind"
    xlsx_path = out_dir / f"{stem}.xlsx"

    gen_xmind(stem, rows, xmind_path)
    print(f"✅ xmind 已生成: {xmind_path.name}（{len(rows)} 个测试对象节点）")
    gen_xlsx(stem, rows, xlsx_path)
    print(f"✅ xlsx 已生成: {xlsx_path.name}（{len(rows)} 行数据）")


if __name__ == "__main__":
    main()
