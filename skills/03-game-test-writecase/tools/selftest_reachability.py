# -*- coding: utf-8 -*-
"""
可达性机检自测（无 pytest 依赖：纯 assert + 退出码）。

覆盖 check_reachability.py 的 6 类阻断项与 4 类合法样本，另测投影注入。

用法：
  python selftest_reachability.py            # 跑全部
  python selftest_reachability.py -v         # 打印每步

退出码：0 全过 / 1 有失败
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    if sys.stdout.encoding and sys.stdout.encoding.lower().replace("-", "") not in ("utf8", "utf"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

TOOLS = Path(__file__).resolve().parent
CHECK = TOOLS / "check_reachability.py"
REBUILD = TOOLS / "rebuild_projections.py"
FIXTURE = TOOLS / "fixtures" / "project"

PASSED: list[str] = []
FAILED: list[str] = []
VERBOSE = False

HEAD = """# 夹具项目 - 测试点分析报告

## 三、功能测试点

### 子系统：购买系统（GM）

### 功能模块：道具购买

"""


def check(name: str, ok: bool, detail: str = "") -> None:
    if ok:
        PASSED.append(name)
        if VERBOSE:
            print(f"  [ok] {name}")
    else:
        FAILED.append(f"{name}｜{detail}")
        print(f"  [FAIL] {name}｜{detail}")


def run(*args: str) -> tuple[int, str]:
    proc = subprocess.run(
        [sys.executable, *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def make_project(tmp: Path, body: str, with_framework: bool = False) -> Path:
    proj = tmp / "proj"
    analysis = proj / "02-测试分析" / "购买系统"
    analysis.mkdir(parents=True, exist_ok=True)
    (analysis / "购买系统-道具购买-测试点分析.md").write_text(HEAD + body, encoding="utf-8", newline="\n")
    if with_framework:
        shutil.copy2(FIXTURE / "夹具游戏_测试模块框架.md", proj / "夹具游戏_测试模块框架.md")
    return proj


def run_check(proj: Path) -> tuple[int, str]:
    return run(str(CHECK), "--project", str(proj))


def case(name: str, body: str, expect_ok: bool, expect_kw: str = "") -> None:
    """写一个临时项目跑 check_reachability，断言退出码与关键字。"""
    with tempfile.TemporaryDirectory() as td:
        proj = make_project(Path(td), body)
        code, out = run_check(proj)
        ok = (code == 0) if expect_ok else (code == 1)
        if expect_kw:
            ok = ok and (expect_kw in out)
        check(name, ok, f"exit={code} 关键字={expect_kw!r} 输出尾部={out.strip()[-300:]}")


# ── 合法样本 ──────────────────────────────────────────────

GOOD = """#### GM-01-F01：购买消耗品
**来源**：知识库 §三·一
**优先级**：P0
**落点**：商城界面/购买按钮
**起点**：主界面/商城入口按钮
**可达**：可达
**证据**：ShopUI.cs:412；Shop表.Price
- `GM-01-F01-01`："正向-金币100时购买成功且道具入包"
"""

PENDING = """#### GM-01-F02：限时折扣展示
**来源**：知识库 §三·二
**优先级**：P1
**落点**：商城界面/折扣标签
**起点**：主界面/商城入口按钮
**可达**：待实机
**证据**：表现未找到，已排除 ShopUI.cs／DiscountPanel.cs
- `GM-01-F02-01`："正向-限时折扣标签显示剩余时间"
"""

BROKEN_CLEAN = """#### GM-01-F03：已下架商品的购买入口
**来源**：知识库 §三·三
**优先级**：P2
**落点**：商城界面/商品列表
**起点**：主界面/商城入口按钮
**可达**：断链
**证据**：投放无产出源——Shop 表 OffShelf 行没有任何产出或展示引用
"""


def test_good_samples() -> None:
    print("\n[1] 合法样本")
    case("三值样本全通过（可达/待实机/断链清行）", GOOD + "\n" + PENDING + "\n" + BROKEN_CLEAN, True)


# ── 阻断项 ────────────────────────────────────────────────

def test_missing_lines() -> None:
    print("\n[2] 闸5 缺行")
    case(
        "缺落点 → error",
        GOOD.replace("**落点**：商城界面/购买按钮\n", ""),
        False,
        "缺 `**落点**`",
    )
    case(
        "缺起点 → error",
        GOOD.replace("**起点**：主界面/商城入口按钮\n", ""),
        False,
        "缺 `**起点**`",
    )
    case(
        "缺可达 → error",
        GOOD.replace("**可达**：可达\n", ""),
        False,
        "缺 `**可达**`",
    )


def test_vague() -> None:
    print("\n[3] 落点/起点含糊")
    case(
        "落点未写成界面/控件 → error",
        GOOD.replace("**落点**：商城界面/购买按钮", "**落点**：商城界面"),
        False,
        "未写成「界面/控件」",
    )
    case(
        "落点控件部分不具体 → error",
        GOOD.replace("**落点**：商城界面/购买按钮", "**落点**：商城界面/界面"),
        False,
        "不具体",
    )
    case(
        "起点写成「游戏内」→ error",
        GOOD.replace("**起点**：主界面/商城入口按钮", "**起点**：游戏内/主界面"),
        False,
        "不具体",
    )


def test_reach_values() -> None:
    print("\n[4] 结论词表")
    case(
        "结论不在词表 → error",
        GOOD.replace("**可达**：可达", "**可达**：可能可达"),
        False,
        "不在词表",
    )


def test_evidence() -> None:
    print("\n[5] 证据链")
    case(
        "可达无证据 → error",
        GOOD.replace("**证据**：ShopUI.cs:412；Shop表.Price\n", ""),
        False,
        "可达」但缺 `**证据**`",
    )
    case(
        "可达证据不是文件:行/表.列 → error",
        GOOD.replace("**证据**：ShopUI.cs:412；Shop表.Price", "**证据**：我查过了确实有"),
        False,
        "无法解析成",
    )
    case(
        "待实机未写已排除线索 → error",
        PENDING.replace("**证据**：表现未找到，已排除 ShopUI.cs／DiscountPanel.cs", "**证据**：表现没查到"),
        False,
        "须写已排除线索",
    )
    case(
        "待实机未点名哪一跳 → error",
        PENDING.replace("**证据**：表现未找到，已排除 ShopUI.cs／DiscountPanel.cs", "**证据**：已排除 A.cs，没有线索"),
        False,
        "未写明缺哪一跳",
    )
    case(
        "断链未给反面证据 → error",
        BROKEN_CLEAN.replace(
            "**证据**：投放无产出源——Shop 表 OffShelf 行没有任何产出或展示引用",
            "**证据**：投放还没看",
        ),
        False,
        "须给反面证据",
    )
    case(
        "可达只有表.列（无落地证据）→ error",
        GOOD.replace("**证据**：ShopUI.cs:412；Shop表.Price", "**证据**：Shop表.Price"),
        False,
        "只有 `表.列`",
    )
    case(
        "无代码环境：可达用策划案:§x 也认",
        GOOD.replace("**证据**：ShopUI.cs:412；Shop表.Price", "**证据**：策划案:§3.2"),
        True,
    )
    case(
        "证据只写文件名无行号 → error",
        GOOD.replace("**证据**：ShopUI.cs:412；Shop表.Price", "**证据**：ShopUI.cs"),
        False,
        "无法解析成",
    )
    case(
        "证据写成中文废话.废话 → error",
        GOOD.replace("**证据**：ShopUI.cs:412；Shop表.Price", "**证据**：我查过了.确实有"),
        False,
        "无法解析成",
    )
    case(
        "起点与落点相同 → error",
        GOOD.replace("**起点**：主界面/商城入口按钮", "**起点**：商城界面/购买按钮"),
        False,
        "与 `**落点**` 相同",
    )


def test_broken_with_rows() -> None:
    print("\n[6] 断链未清行")
    body = BROKEN_CLEAN + '- `GM-01-F03-01`："正向-已下架商品不出现在列表"\n'
    case("断链仍留维度行 → error", body, False, "仍有维度行")


# T 类：四行只写在 3 段父节点上，实例子块（4/5 段）不重复写
TCLASS = """#### ZB-01-T01：装备品质遍历
**来源**：知识库枚举段
**优先级**：P1
**落点**：背包界面/装备列表
**起点**：主界面/背包入口按钮
**可达**：可达
**证据**：BagUI.cs:120（列表渲染）；Equip表.Quality；投放：Equip表.DropGroup

#### ZB-01-T01-001：白色品质
- `ZB-01-T01-001-01`："正向-白色品质装备可穿戴"

#### ZB-01-T01-002：蓝色品质
- `ZB-01-T01-002-01`："正向-蓝色品质装备可穿戴"
"""

TCLASS_BROKEN = """#### ZB-01-T02：装备部位遍历
**来源**：知识库枚举段
**优先级**：P1
**落点**：背包界面/装备列表
**起点**：主界面/背包入口按钮
**可达**：断链
**证据**：投放无产出源——Equip 表 Slot 列无任何投放引用

#### ZB-01-T02-001：头盔
- `ZB-01-T02-001-01`："正向-头盔可穿戴"
"""

# T 类必须回答投放面（枚举实例不产出的来源）
TCLASS_NO_DROP = TCLASS.replace("；投放：Equip表.DropGroup", "")


def test_tclass_grouping() -> None:
    print("\n[6b] T 类子块分组（四行只写父节点）")
    case("T 类实例子块不要求各写四行", TCLASS, True)
    case(
        "T 类子块继承了父节点的断链维度行 → error",
        TCLASS_BROKEN,
        False,
        "仍有维度行",
    )
    case("T 类未回答投放面 → error", TCLASS_NO_DROP, False, "未回答「投放」面")


# ── 投影注入 ──────────────────────────────────────────────

def test_projection_injection() -> None:
    print("\n[7] 投影注入")
    with tempfile.TemporaryDirectory() as td:
        proj = make_project(Path(td), GOOD, with_framework=True)
        code, out = run(str(REBUILD), "--project", str(proj))
        check("重建退出码 0", code == 0, f"exit={code} {out[-300:]}")
        skels = list(proj.rglob("*-骨架.json"))
        check("骨架文件已生成", len(skels) == 1, f"找到 {len(skels)} 个")
        if skels:
            import json

            data = json.loads(skels[0].read_text(encoding="utf-8"))
            remarks = data[0].get("备注", [])
            check("落点注入备注", any(x == "落点：商城界面/购买按钮" for x in remarks), str(remarks))
            check("起点注入备注", any(x == "起点：主界面/商城入口按钮" for x in remarks), str(remarks))
            check(
                "可达/证据不投影",
                not any(x.startswith(("可达：", "证据：")) for x in remarks),
                str(remarks),
            )
        code2, out2 = run(str(REBUILD), "--project", str(proj), "--check-only")
        check("重建后无漂移", code2 == 0, f"exit={code2} {out2[-300:]}")


def test_report() -> None:
    print("\n[8] 报告产出")
    with tempfile.TemporaryDirectory() as td:
        proj = make_project(Path(td), GOOD + "\n" + PENDING + "\n" + BROKEN_CLEAN)
        code, out = run(str(CHECK), "--project", str(proj), "--report")
        check("带 --report 退出码 0", code == 0, f"exit={code} {out[-300:]}")
        report = proj / "04-审查报告" / "proj-可达性核查.md"
        check("报告已落盘", report.exists(), str(report))
        if report.exists():
            text = report.read_text(encoding="utf-8")
            check("报告含三值统计", "## 一、三值统计" in text, text[:200])
            check("报告含断链明细", "断链明细" in text and "GM-01-F03" in text, text[:400])
            check("报告含待实机清单", "待实机核实清单" in text and "GM-01-F02" in text, text[:400])


def main() -> int:
    global VERBOSE
    ap = argparse.ArgumentParser(description="可达性机检自测")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    VERBOSE = args.verbose

    if not CHECK.exists():
        print(f"[错误] 找不到 {CHECK}")
        return 2

    test_good_samples()
    test_missing_lines()
    test_vague()
    test_reach_values()
    test_evidence()
    test_broken_with_rows()
    test_tclass_grouping()
    test_projection_injection()
    test_report()

    total = len(PASSED) + len(FAILED)
    print(f"\n{'=' * 40}\n通过 {len(PASSED)}/{total}")
    if FAILED:
        print("失败项：")
        for f in FAILED:
            print(f"  - {f}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
