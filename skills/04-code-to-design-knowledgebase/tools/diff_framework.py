# -*- coding: utf-8 -*-
"""框架 diff 门禁：比对现行框架与候选框架，核对 changelog 是否覆盖每一处改动。

用法：
  python diff_framework.py <现行框架md> <候选框架md> [--changelog <changelog md>]

输出：
  ① 结构化 diff——行增删 / 单元格变更（缩写·优先级·耦合标记）/ 关键词级增删
  ② 传了 --changelog 时，逐项核对 changelog 的「落点」列是否认领了该项：
     改了没记 = 漏；记了没改 = 虚（changelog 里有、diff 里没有的落点）——两者都报。

退出码：无 --changelog 时 0；传了 --changelog 且有未覆盖 / 虚记项时 1。

背景见 references/framework-changelog-format.md §四——候选框架是直接改现行框架得来的，
上下文里没有"框架当初为什么这么定"，故每一处改动必须有 changelog 行认领。

本脚本自包含（不 import 其他 skill 的模块）：各 skill 设计上独立可用，互不引用。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

TOTAL_HEADER = ["系统模块", "子系统", "子系统缩写", "功能模块", "测试范围", "优先级"]
TAG_RE = re.compile(r"【[^】]*】")
PRIO_SUFFIX_RE = re.compile(r"（\s*P[0-3]\s*）\s*$")
COUPLED_RE = re.compile(r"【\s*耦合\s*】")


def read_lines(p: Path) -> list[str]:
    return p.read_text(encoding="utf-8").splitlines()


def parse_total_table(p: Path) -> list[dict]:
    """解析测试模块总览表 → 行 dict 列表（首个首格为「系统模块 | 子系统 |」的表）。"""
    header, rows, in_table = None, [], False
    for ln in read_lines(p):
        s = ln.strip()
        if in_table and (s.startswith("## ") or (s and not s.startswith("|"))):
            break
        if s.startswith("| 系统模块 | 子系统"):
            header = [c.strip() for c in s.strip("|").split("|")]
            in_table = True
            continue
        if in_table and s.startswith("|"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if all(re.fullmatch(r":?-+:?", c) for c in cells):
                continue
            rows.append(cells)
    out = []
    for cells in rows:
        if len(cells) < len(TOTAL_HEADER):
            continue
        out.append({
            "sys": cells[0], "sub": cells[1], "abbr": cells[2],
            "func": cells[3], "scope": cells[4], "prio": cells[5],
        })
    return out


def base_name(func: str) -> str:
    """功能模块列 → 纯模块名（去标记与优先级后缀）——行匹配键用，避免加个标记就变成增删两行。"""
    return TAG_RE.sub("", PRIO_SUFFIX_RE.sub("", func.strip())).strip()


def row_key(r: dict) -> tuple[str, str, str]:
    return (r["sys"], r["sub"], base_name(r["func"]))


def keywords(scope: str) -> list[str]:
    """测试范围 → 关键词列表（按顿号分段，剥段尾（…）短注；保留【…】标记）。"""
    out = []
    for seg in scope.split("、"):
        seg = re.sub(r"（[^（）]*）$", "", seg).strip()
        if seg:
            out.append(seg)
    return out


def diff_rows(cur: list[dict], new: list[dict]) -> list[dict]:
    """逐格 diff → [{"kind", "loc", "old", "new"}]，loc = [系统, 子系统, 模块(, 关键词)]。"""
    cur_map, new_map = {row_key(r): r for r in cur}, {row_key(r): r for r in new}
    items: list[dict] = []

    for k in cur_map:
        if k not in new_map:
            items.append({"kind": "行删除", "loc": list(k), "old": cur_map[k]["func"], "new": "无"})
    for k in new_map:
        if k not in cur_map:
            items.append({"kind": "行新增", "loc": list(k), "old": "无", "new": new_map[k]["func"]})

    for k, a in cur_map.items():
        b = new_map.get(k)
        if b is None:
            continue
        loc = list(k)
        for col, key in (("子系统缩写", "abbr"), ("优先级", "prio")):
            if a[key] != b[key]:
                items.append({"kind": f"{col}变更", "loc": loc, "old": a[key], "new": b[key]})
        ta, tb = bool(COUPLED_RE.search(a["func"])), bool(COUPLED_RE.search(b["func"]))
        if ta != tb:
            items.append({"kind": "耦合标记变更", "loc": loc,
                          "old": "【耦合】" if ta else "无标记", "new": "【耦合】" if tb else "无标记"})
        ka, kb = keywords(a["scope"]), keywords(b["scope"])
        sa, sb = set(ka), set(kb)
        # 关键词级改动的 loc 用剥标记后的名字——便于人按「·关键词」写 changelog 落点；
        # 完整的旧/新文本（含耦合标记）仍照原样报在 old/new 里。
        for kw in ka:
            if kw not in sb:
                # 同名关键词但标记变了 → 报"改写"，不是"删除"
                mate = next((x for x in kb if TAG_RE.sub("", x) == TAG_RE.sub("", kw)), None)
                if mate:
                    items.append({"kind": "关键词改写", "loc": loc + [TAG_RE.sub("", kw)],
                                  "old": kw, "new": mate})
                else:
                    items.append({"kind": "关键词删除", "loc": loc + [TAG_RE.sub("", kw)],
                                  "old": kw, "new": "无"})
        for kw in kb:
            if kw not in sa and not any(TAG_RE.sub("", x) == TAG_RE.sub("", kw) for x in ka):
                items.append({"kind": "关键词新增", "loc": loc + [TAG_RE.sub("", kw)],
                              "old": "无", "new": kw})
    return items


def parse_changelog_locs(p: Path) -> list[tuple[str, str]]:
    """解析 changelog 表 → [(编号, 落点)]（表头含「落点」的首个表格）。"""
    header, rows, in_table = None, [], False
    for ln in read_lines(p):
        s = ln.strip()
        if in_table and (s.startswith("## ") or (s and not s.startswith("|"))):
            break
        if not in_table and s.startswith("|") and "落点" in s:
            header = [c.strip() for c in s.strip("|").split("|")]
            in_table = True
            continue
        if in_table and s.startswith("|"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if all(re.fullmatch(r":?-+:?", c) for c in cells):
                continue
            rows.append(cells)
    if not header or "落点" not in header:
        return []
    idx = header.index("落点")
    out = []
    for cells in rows:
        if len(cells) <= idx:
            continue
        out.append((cells[0], cells[idx]))
    return out


def norm(s: str) -> str:
    return re.sub(r"[*\s]", "", s)


def main() -> int:
    ap = argparse.ArgumentParser(description="框架 diff 门禁（候选框架 vs 现行框架 + changelog 覆盖核对）")
    ap.add_argument("current", help="现行框架 md")
    ap.add_argument("candidate", help="候选框架 md（框架-新.md）")
    ap.add_argument("--changelog", default=None, help="框架变更 changelog md（传入时做覆盖核对）")
    args = ap.parse_args()

    cur_p, new_p = Path(args.current), Path(args.candidate)
    for p in (cur_p, new_p):
        if not p.is_file():
            print(f"❌ 文件不存在：{p}", file=sys.stderr)
            return 1

    cur, new = parse_total_table(cur_p), parse_total_table(new_p)
    if not cur or not new:
        print("❌ 有一侧未解析到总览表数据行（表头需为 6 列规范）", file=sys.stderr)
        return 1

    items = diff_rows(cur, new)
    print("=" * 60)
    print("框架 diff")
    print(f"现行：{cur_p.name}（{len(cur)} 行）")
    print(f"候选：{new_p.name}（{len(new)} 行）")
    print("-" * 60)
    if not items:
        print("（无差异——候选框架与现行框架一致）")
    for it in items:
        loc = "·".join(it["loc"])
        print(f"  [{it['kind']}] {loc}：{it['old']} → {it['new']}")

    if not args.changelog:
        print("=" * 60)
        print(f"共 {len(items)} 处改动；未传 --changelog，跳过覆盖核对")
        return 0

    cl_p = Path(args.changelog)
    if not cl_p.is_file():
        print(f"❌ changelog 不存在：{cl_p}", file=sys.stderr)
        return 1
    locs = parse_changelog_locs(cl_p)

    uncovered = []
    for it in items:
        parts = [norm(x) for x in it["loc"]]
        if not any(all(pt in norm(loc) for pt in parts) for _, loc in locs):
            uncovered.append(it)

    claimed = []
    for cid, loc in locs:
        n = norm(loc)
        hit = any(all(norm(pt) in n for pt in it["loc"]) for it in items)
        if not hit:
            claimed.append((cid, loc))

    print("-" * 60)
    print(f"changelog 覆盖核对（{cl_p.name}，{len(locs)} 行）")
    if uncovered:
        print(f"❌ diff 有改动而 changelog 未认领（改了没记）：{len(uncovered)} 项")
        for it in uncovered:
            print(f"   · [{it['kind']}] {'·'.join(it['loc'])}：{it['old']} → {it['new']}")
        print("   处置：补 changelog 行，落点照上面逐字抄（关键词级改动要精确到「·关键词」）")
    if claimed:
        print(f"❌ changelog 有落点而 diff 无对应改动（记了没改）：{len(claimed)} 项")
        for cid, loc in claimed:
            print(f"   · {cid} 落点「{loc}」")
    if not uncovered and not claimed:
        print("✅ changelog 覆盖 diff 全部条目，且无虚记")

    print("=" * 60)
    if uncovered or claimed:
        print(f"结果：❌ 打回（改动 {len(items)} 处 / 未认领 {len(uncovered)} / 虚记 {len(claimed)}）")
        return 1
    print(f"结果：✅ 通过（改动 {len(items)} 处，全部有 changelog 行认领）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
