#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""commit-to-changelog-kbchange · 步骤 1 收集粗筛

读一段 git 提交区间，扫各子系统知识库文件的「附录 7 证据索引」，
join 出候选（子系统 × 改动文件 × 提交），以及未命中任何证据索引的文件。

用法：
    python collect_commit_scope.py --range abc1234..def5678 \
        --kb 开发侧产出/ [--repo .] [--out scope.json]

输出：
    stdout —— 人读的摘要
    --out  —— 结构化 JSON（不指定则只打印，不落盘）

退出码：0 = 正常；1 = 出错（git 失败 / 路径不存在）
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

# 门禁脚本绝不能因为"打印结果"而崩——Windows 控制台默认非 UTF-8
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

US = "\x1f"  # 字段分隔符，比 | 安全（提交消息里可能含 |）
HEADING = re.compile(r"^(#{1,6})\s*(.*)$")
# 证据索引区里的文件路径：含扩展名、不含冒号（避免吞掉 :行号）
# 路径字符类含中日文字符——知识库文件名常是中文，漏掉会整条证据解析不出来
PATH_RE = re.compile(
    r"[A-Za-z0-9_一-鿿][-A-Za-z0-9_./\\一-鿿]*\.[A-Za-z0-9]{1,5}"
)
E_REF = re.compile(r"\bE(?:-[A-Z]{2,4})?-\d+\b")

# 防御：万一这些名字出现在 {系统模块}/ 下，不当子系统文件解析。
# （正常形态下 `{系统模块}/{缩写}-{子系统名}.md` 是唯一居民——
# 反哺文档归 code-to-design 且落在 变更报告/ 下，不在这里）
NON_SUBSYSTEM = {"README.md"}


def run_git(repo, args):
    proc = subprocess.run(
        ["git", "-c", "core.quotepath=false", "-C", repo] + args,
        capture_output=True,
    )
    if proc.returncode != 0:
        msg = proc.stderr.decode("utf-8", errors="replace").strip()
        raise SystemExit("git 命令失败：git {}\n{}".format(" ".join(args), msg))
    return proc.stdout.decode("utf-8", errors="replace")


def normalize_path(p):
    p = p.replace("\\", "/")
    while p.startswith("./"):
        p = p[2:]
    return p.strip("/")


def paths_match(a, b):
    """粗筛匹配：任一方是另一方的路径后缀即算命中。

    代码根与知识库根的相对位置可能不同（如 Unity 工程在 Game/ 子目录下），
    所以不做精确匹配——多命中只是多看一眼，漏掉才是问题。
    """
    if a == b:
        return True
    return a.endswith("/" + b) or b.endswith("/" + a)


def collect_commits(repo, rng):
    out = run_git(
        repo, ["log", "--format={}%H{}%aI{}%s".format(US, US, US), "--name-only", rng]
    )
    commits, cur = [], None
    for line in out.splitlines():
        if line.startswith(US):
            parts = line.split(US)
            cur = {
                "hash": parts[1],
                "date": parts[2],
                "subject": parts[3] if len(parts) > 3 else "",
                "files": [],
            }
            commits.append(cur)
        elif line.strip() and cur is not None:
            cur["files"].append(normalize_path(line.strip()))
    return commits


def parse_evidence_section(text):
    """定位「证据索引」区，逐行抽 (编号, 路径) 对。

    区界判定与 code-to-design 的 validate_kb.py 同逻辑：
    标题含「证据索引」进入；遇 level<=2 且标题不含「证据索引」的 heading 退出。
    """
    records = []
    in_sec = False
    for line in text.splitlines():
        m = HEADING.match(line)
        if m:
            level, title = len(m.group(1)), m.group(2)
            if "证据索引" in title:
                in_sec = True
            elif in_sec and level <= 2:
                in_sec = False
            continue
        if not in_sec:
            continue
        ids = E_REF.findall(line)
        paths = [normalize_path(p) for p in PATH_RE.findall(line)]
        if not paths:
            continue
        for p in paths:
            records.append({"id": ids[0] if ids else None, "path": p})
    return records


def scan_kb(kb_root):
    """返回 [{label, kb_file, abbr, name, records:[{id,path}]}]"""
    subsystems = []
    for md in sorted(Path(kb_root).glob("*/*.md")):
        if md.name in NON_SUBSYSTEM:
            continue
        stem = md.stem
        abbr, _, name = stem.partition("-")
        records = parse_evidence_section(
            md.read_text(encoding="utf-8", errors="replace")
        )
        subsystems.append(
            {
                "label": "{}/{}".format(md.parent.name, name or stem),
                "system": md.parent.name,
                "subsystem": name or stem,
                "abbr": abbr,
                "kb_file": md.as_posix(),
                "records": records,
            }
        )
    return subsystems


def build_scope(commits, subsystems):
    for sub in subsystems:
        sub["hits"] = {}

    matched_files = set()
    for commit in commits:
        for f in commit["files"]:
            for sub in subsystems:
                for rec in sub["records"]:
                    if not paths_match(f, rec["path"]):
                        continue
                    entry = sub["hits"].setdefault(
                        f, {"file": f, "evidence": [], "commits": []}
                    )
                    if rec["id"] and rec["id"] not in entry["evidence"]:
                        entry["evidence"].append(rec["id"])
                    if commit["hash"] not in entry["commits"]:
                        entry["commits"].append(commit["hash"])
                    matched_files.add(f)

    all_files = {f for c in commits for f in c["files"]}
    unmatched = sorted(all_files - matched_files)

    return subsystems, unmatched, sorted(all_files)


def main():
    ap = argparse.ArgumentParser(description="收集提交区间内的改动并 join 证据索引")
    ap.add_argument("--range", required=True, help="git 区间，如 abc1234..def5678")
    ap.add_argument("--kb", required=True, help="知识库根目录（含 {系统模块}/ 子目录）")
    ap.add_argument("--repo", default=".", help="代码仓库根（默认当前目录）")
    ap.add_argument("--out", default=None, help="输出 JSON 路径（不指定则只打印）")
    args = ap.parse_args()

    kb_root = Path(args.kb)
    if not kb_root.is_dir():
        print("知识库目录不存在：{}".format(kb_root), file=sys.stderr)
        return 1
    if not Path(args.repo).is_dir():
        print("仓库目录不存在：{}".format(args.repo), file=sys.stderr)
        return 1

    commits = collect_commits(args.repo, args.range)
    subsystems = scan_kb(kb_root)
    subsystems, unmatched, all_files = build_scope(commits, subsystems)
    hit_subs = [s for s in subsystems if s["hits"]]

    result = {
        "range": args.range,
        "repo": str(Path(args.repo).resolve()),
        "kb_root": str(kb_root.resolve()),
        "commits": commits,
        "subsystems": [
            {
                "label": s["label"],
                "abbr": s["abbr"],
                "kb_file": s["kb_file"],
                "evidence_count": len(s["records"]),
                "hits": sorted(s["hits"].values(), key=lambda x: x["file"]),
            }
            for s in subsystems
        ],
        "unmatched": unmatched,
        "stats": {
            "commits": len(commits),
            "files": len(all_files),
            "matched": len(all_files) - len(unmatched),
            "unmatched": len(unmatched),
            "subsystems_scanned": len(subsystems),
            "subsystems_hit": len(hit_subs),
        },
    }

    if args.out:
        Path(args.out).write_text(
            json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
        )

    print("collect_commit_scope: range={} commits={}".format(args.range, len(commits)))
    print("  扫描子系统 {} 个，其中命中 {} 个".format(len(subsystems), len(hit_subs)))
    print(
        "  改动文件 {} 个：命中证据索引 {} 个，未命中 {} 个".format(
            len(all_files), len(all_files) - len(unmatched), len(unmatched)
        )
    )
    for s in subsystems:
        if s["hits"]:
            n_ev = sum(len(h["evidence"]) for h in s["hits"].values())
            print(
                "  [{}] {} 处文件命中 / {} 条证据引用".format(
                    s["label"], len(s["hits"]), n_ev
                )
            )
    if unmatched:
        print("  未命中（需粗看 diff 确认）：")
        for f in unmatched[:20]:
            print("    - {}".format(f))
        if len(unmatched) > 20:
            print("    ... 另有 {} 个，见 JSON".format(len(unmatched) - 20))
    if not hit_subs:
        print("  警告：没有任何文件命中证据索引——检查知识库是否缺少「附录 7 证据索引」")
    return 0


if __name__ == "__main__":
    sys.exit(main())
