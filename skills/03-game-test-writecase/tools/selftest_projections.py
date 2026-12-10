# -*- coding: utf-8 -*-
"""
投影链自测（无 pytest 依赖：纯 assert + 退出码）。

覆盖：
  T1 幂等        rebuild 连跑两次 → --check-only 为 0
  T2 md 是源     改 md 一句 → --check-only 命中 → rebuild 后骨架随之变
  T3 骨架只读    手改骨架 → --check-only 命中 → rebuild 后手改消失
  T4 前6只读     手改完整 JSON 前 6 → rebuild 覆盖；后 3 字段不动
  T5 执行列是源  手写执行列 → rebuild 后仍在，且不参与 --check
  T6 Excel 只读  手改 Excel 10 列 → --check 命中 → rebuild 后恢复
  T7 无孤儿      完整 JSON 有、骨架无 → rebuild 报错

用法：python selftest_projections.py
退出码：0 全过；1 有失败
"""

from __future__ import annotations

import json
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

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

FIXTURE = HERE / "fixtures" / "project"
MODULE_DIR = Path("03-测试用例/json合集/购买系统/购买系统-GM")
ANALYSIS = Path("02-测试分析/购买系统/购买系统-道具购买-测试点分析.md")
SKELETON = MODULE_DIR / "GM-01-F01-骨架.json"
FULL = MODULE_DIR / "GM-01-F01.json"
XLSX = Path("03-测试用例/购买系统.xlsx")
XLSX_FLAT = Path("03-测试用例/购买系统-平铺.xlsx")

failures: list[str] = []
passed: list[str] = []


def run(project: Path, *args: str) -> tuple[int, str]:
    proc = subprocess.run(
        [sys.executable, str(HERE / "rebuild_projections.py"), "--project", str(project), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def run_check(project: Path, *args: str) -> tuple[int, str]:
    proc = subprocess.run(
        [sys.executable, str(HERE / "check_crosslayer.py"), "--project", str(project), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def check(name: str, ok: bool, detail: str = "") -> None:
    if ok:
        passed.append(name)
        print(f"  ✅ {name}")
    else:
        failures.append(f"{name}{('：' + detail) if detail else ''}")
        print(f"  ❌ {name}  {detail}")


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path: Path, data) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def case_by_id(cases, cid: str):
    for c in cases:
        if c.get("测试用例ID") == cid:
            return c
    return None


def read_xlsx_cell(path: Path, sheet: str, row: int, col: int) -> str:
    from openpyxl import load_workbook

    wb = load_workbook(filename=str(path), data_only=True)
    ws = wb[sheet]
    value = ws.cell(row=row, column=col).value
    wb.close()
    return "" if value is None else str(value)


def write_xlsx_cells(path: Path, sheet: str, edits: list[tuple[int, int, str]]) -> None:
    from openpyxl import load_workbook

    wb = load_workbook(filename=str(path))
    ws = wb[sheet]
    for row, col, value in edits:
        ws.cell(row=row, column=col).value = value
    wb.save(str(path))
    wb.close()


def header_index(path: Path, sheet: str) -> dict[str, int]:
    from openpyxl import load_workbook

    wb = load_workbook(filename=str(path), data_only=True)
    ws = wb[sheet]
    idx: dict[str, int] = {}
    for col, cell in enumerate(ws[1], start=1):
        if cell.value is not None:
            idx[str(cell.value)] = col
    wb.close()
    return idx


def main() -> int:
    print(f"夹具：{FIXTURE}")
    if not FIXTURE.exists():
        print("[错误] 夹具不存在")
        return 1

    work = Path(tempfile.mkdtemp(prefix="selftest-proj-"))
    project = work / "project"
    shutil.copytree(FIXTURE, project)
    try:
        # 起始：先 rebuild 一次，保证基线干净（夹具里骨架是提交态，可能缺 Excel）
        code, out = run(project)
        check("T0 首轮 rebuild 成功", code == 0, out[-400:] if code else "")

        # T1 幂等
        code2, out2 = run(project, "--check-only")
        check("T1 rebuild 幂等（--check-only 为 0）", code2 == 0, out2[-400:])

        # T2 md 是源：改 md 一句 → 命中 → rebuild 后骨架跟随
        md = project / ANALYSIS
        original_md = md.read_text(encoding="utf-8")
        md.write_text(
            original_md.replace("正向-金币100时购买成功且道具入包", "正向-金币100时购买成功且道具进背包"),
            encoding="utf-8",
        )
        code3, out3 = run(project, "--only", "skeleton", "--check-only")
        check("T2a 改 md → 骨架漂移被检出", code3 == 1 and "骨架漂移" in out3, out3[-300:])
        run(project, "--only", "skeleton")
        skel = case_by_id(read_json(project / SKELETON), "GM-01-F01-01")
        check(
            "T2b rebuild 后骨架跟随 md（md 是唯一源）",
            skel is not None and skel["用例维度-验证目标"] == "正向-金币100时购买成功且道具进背包",
            str(skel.get("用例维度-验证目标") if skel else None),
        )

        # T3 骨架只读：手改骨架 → 被检出 → rebuild 覆盖
        sk = project / SKELETON
        cases = read_json(sk)
        cases[0]["优先级"] = "P3"
        write_json(sk, cases)
        code4, out4 = run(project, "--only", "skeleton", "--check-only")
        check("T3a 手改骨架被检出", code4 == 1 and "骨架漂移" in out4, out4[-300:])
        run(project, "--only", "skeleton")
        back = case_by_id(read_json(sk), "GM-01-F01-01")
        check("T3b rebuild 覆盖手改（骨架不可写）", back is not None and back["优先级"] == "P0", str(back))

        # T4 前 6 只读 / 后 3 是源
        full = project / FULL
        data = read_json(full)
        target = case_by_id(data, "GM-01-F01-01")
        target["优先级"] = "P3"                      # 前 6：应被覆盖
        target["预期结果"] = ["手改的预期结果"]        # 后 3：应保留
        target["前置条件"] = ["手改的前置"]             # 后 3：应保留
        write_json(full, data)
        code5, out5 = run(project, "--only", "fields", "--check-only")
        check("T4a 手改前 6 字段被检出", code5 == 1 and "前6字段漂移" in out5, out5[-300:])
        run(project, "--only", "fields")
        after = case_by_id(read_json(full), "GM-01-F01-01")
        check("T4b 前 6 字段被骨架覆盖", after["优先级"] == "P0", str(after["优先级"]))
        check(
            "T4c 后 3 字段不被覆盖（它们是源）",
            after["预期结果"] == ["手改的预期结果"] and after["前置条件"] == ["手改的前置"],
            f"{after['预期结果']} / {after['前置条件']}",
        )

        # 还原后 3 字段，让 Excel 层内容可预期
        data = read_json(full)
        t = case_by_id(data, "GM-01-F01-01")
        t["预期结果"] = ["显示购买成功提示", "金币从100变为0"]
        t["前置条件"] = ["拥有金币100（采用：100）"]
        write_json(full, data)
        run(project, "--only", "excel")

        # T5 执行列是源：写值 → rebuild 后仍在，且不影响 --check
        flat = project / XLSX_FLAT
        check("T5a 平铺版已生成", flat.exists())
        if flat.exists():
            idx = header_index(flat, "Sheet1")
            exec_col = idx.get("执行结果\n(一轮)")
            check("T5b 平铺版含执行列", exec_col is not None, str(list(idx)[:12]))
            if exec_col:
                write_xlsx_cells(flat, "Sheet1", [(2, exec_col, "PASS")])
                code6, out6 = run(project, "--only", "excel", "--check-only")
                check("T5c 执行列不参与 --check（不报漂移）", code6 == 0, out6[-300:])
                run(project, "--only", "excel")
                survived = read_xlsx_cell(flat, "Sheet1", 2, exec_col)
                check("T5d rebuild 后执行记录仍在（未被清空）", survived == "PASS", repr(survived))

                # T6 Excel 10 列只读
                val_col = idx.get("预期结果")
                if val_col:
                    write_xlsx_cells(flat, "Sheet1", [(2, val_col, "被手改的预期")])
                    code7, out7 = run(project, "--only", "excel", "--check-only")
                    check("T6a 手改 Excel 10 列被检出", code7 == 1 and "Excel 漂移" in out7, out7[-300:])
                    run(project, "--only", "excel")
                    restored = read_xlsx_cell(flat, "Sheet1", 2, val_col)
                    check("T6b rebuild 后 Excel 10 列恢复", "被手改的预期" not in restored, restored[:60])
                    still = read_xlsx_cell(flat, "Sheet1", 2, exec_col)
                    check("T6c 恢复 10 列时执行列仍保留", still == "PASS", repr(still))

        # T7 孤儿骨架：骨架文件存在但 md 里已无该测试点
        stray = project / MODULE_DIR / "GM-01-F09-骨架.json"
        write_json(
            stray,
            [{"测试用例ID": "GM-01-F09-01", "优先级": "P0", "子系统": "购买系统",
              "功能模块": "道具购买", "测试点": "已删除的测试点", "用例维度-验证目标": "正向-x",
              "前置条件": [], "测试步骤": [], "预期结果": [], "备注": []}],
        )
        code8, out8 = run(project, "--only", "skeleton", "--check-only")
        check("T7 孤儿骨架被报（md 无该测试点）", code8 == 1 and "孤儿骨架" in out8, out8[-300:])
        stray.unlink()

        # T8 引用完整性：分析 md 引用框架表里不存在的功能模块
        fw = project / "夹具游戏_测试模块框架.md"
        original_fw = fw.read_text(encoding="utf-8")
        fw.write_text(
            original_fw.replace("| 购买系统 | 购买系统 | GM | 道具购买 | 规则·购买判定 | 金币校验、道具入包 | P0 | 实装 |", ""),
            encoding="utf-8",
        )
        code9, out9 = run_check(project, "--skip-projection")
        check(
            "T8 分析 md 引用框架表不存在的功能模块 → 报引用失效",
            code9 == 1 and "引用失效" in out9,
            out9[-400:],
        )
        fw.write_text(original_fw, encoding="utf-8")

        # T9 框架行指纹：改一行状态 → 报「框架行过期」并列出下游
        codeA, _ = run_check(project, "--accept", "--skip-projection")
        check("T9a --accept 建立指纹基线", codeA == 0, "")
        fw.write_text(original_fw.replace("| 金币校验、道具入包 | P0 | 实装 |", "| 金币校验、道具入包、折扣 | P0 | 实装 |"), encoding="utf-8")
        codeB, outB = run_check(project, "--skip-projection")
        check(
            "T9b 框架行内容变了 → 报框架行过期并列出受影响下游",
            codeB == 1 and "框架行过期" in outB and ("购买系统/购买系统/道具购买" in outB),
            outB[-500:],
        )
        codeC, outC = run_check(project, "--accept", "--skip-projection")
        check("T9c --accept 刷新快照后归零", codeC == 0, outC[-300:])

        # ---- T10/T11：跨子系统 + T 类 4 段子块（夹具 multisub） ----
        multi_src = HERE / "fixtures" / "multisub"
        if multi_src.exists():
            multi = work / "multisub"
            shutil.copytree(multi_src, multi)
            codeD, outD = run(multi, "--only", "skeleton")
            check("T10a 跨子系统 md 重算成功", codeD == 0, outD[-300:])
            gm = multi / "03-测试用例/json合集/多子系统/道具购买-GM/GM-01-F01-骨架.json"
            xp = multi / "03-测试用例/json合集/多子系统/芯片系统-XP/XP-01-T01-骨架.json"
            check("T10b GM 测试点落到自己的子系统目录", gm.exists(), str(gm))
            check("T10c XP 测试点落到自己的子系统目录（不是最后一个子系统）", xp.exists(), str(xp))
            stray = list((multi / "03-测试用例/json合集/多子系统").rglob("XP-01-T01-001-骨架.json"))
            check("T11a T 类 4 段子块不单独产骨架文件", not stray, str(stray))
            if xp.exists():
                rows = read_json(xp)
                check(
                    "T11b T 类一个测试点一个文件（两个实例共 4 行）",
                    len(rows) == 4 and {r["测试用例ID"] for r in rows}
                    == {"XP-01-T01-001-01", "XP-01-T01-001-02", "XP-01-T01-002-01", "XP-01-T01-002-02"},
                    str([r["测试用例ID"] for r in rows]),
                )
                # 子块没写优先级 → 必须继承父测试点的 P1，否则 schema 校验不过
                prios = {r["优先级"] for r in rows}
                check("T11d T 类子块继承父测试点优先级", prios == {"P1"}, str(prios))
                names = {r["测试点"] for r in rows}
                check("T11e T 类子块共用父测试点名", names == {"芯片效果遍历"}, str(names))
            # 幂等
            codeE, outE = run(multi, "--only", "skeleton", "--check-only")
            check("T11c 跨子系统重算后 --check-only 为 0", codeE == 0, outE[-300:])

        # ---- T12：旧格式裸维度行必须报错，不许静默跳过 ----
        legacy = work / "legacy"
        (legacy / "02-测试分析/旧模块").mkdir(parents=True, exist_ok=True)
        (legacy / "02-测试分析/旧模块/旧模块-旧-测试点分析.md").write_text(
            "# 旧模块 - 测试点分析报告\n\n## 三、功能测试点\n\n"
            "### 子系统：旧模块（OLD）\n\n### 功能模块：旧模块\n\n"
            "#### OLD-01-F01：旧测试点\n- 正向（基准：金币=N）\n- 反向（缺失态：金币=N-1）\n",
            encoding="utf-8",
        )
        codeF, outF = run(legacy, "--only", "skeleton", "--check-only")
        check(
            "T12 旧格式裸维度行 → 报 [旧格式] 并指向 --migrate-md",
            codeF == 1 and "[旧格式]" in outF and "--migrate-md" in outF,
            outF[-400:],
        )

    finally:
        shutil.rmtree(work, ignore_errors=True)

    print(f"\n通过 {len(passed)} 项，失败 {len(failures)} 项")
    if failures:
        for f in failures:
            print("  - " + f)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
