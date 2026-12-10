import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any

# Windows 控制台默认 GBK：中文报告会乱码、特殊字符会抛 UnicodeEncodeError 中断校验
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


DEFAULT_SCHEMA_PATH = (
    Path(__file__).resolve().parent / "testcase_output.schema.json"
)
SKELETON_SCHEMA_PATH = (
    Path(__file__).resolve().parent / "skeleton.schema.json"
)

# ── 闸2：验证目标内容 lint ──────────────────────────────────────────
# 契约：验证目标只写读者可见表现（references/shared/json-format.md「用例维度-验证目标格式」）。
# schema 只约束"维度-前缀 + 长度"，拦不住内容；本词表补上机器强制。
# 黑名单＝内部参数 / 配置字段名 / 配置表主键 / 内部计数 / 内部序位。
VERIFY_TARGET_PATTERNS: list[tuple[str, str]] = [
    (r"\b[Ii][Dd]\s*[:：=]?\s*\d+", "配置表主键（id+数字）"),
    (r"内部计数|计数器|计数(?:值)?(?:等于|为)", "内部计数"),
    (r"内部序位|序位|索引值|下标|列表第\s*\d+\s*位", "内部序位"),
    (r"权重|系数|概率(?:值|等于|为)", "内部参数"),
    (r"floatParameter|Task_Title|_?[A-Za-z]+_[A-Za-z]+_\d+", "配置字段名"),
]

# 实现术语（与知识库侧同源词表；可配置）
VERIFY_TERMS_DEFAULT = [
    "状态机", "放行", "引导步", "主相机", "场景对象", "静默失败", "静默缺省",
    "抽帧", "渲染通道", "叠加加载", "相机停用", "判定分支", "判空", "消息触发",
    "消息总线", "回调", "监听", "事件订阅", "资源加载", "序列化", "浮点",
    "隐藏权重", "概率判定", "判定公式", "内部状态", "调试消息", "调试面板",
    "状态切换消息", "取用主相机", "设为活动场景", "碰撞体", "预制体", "日志级别",
]

VERIFY_TERMS_FILE = Path(__file__).with_name("verify_terms.txt")

# 标了「无法测试」的行不参与内容 lint —— 该行已判定不可测、不计入交付
UNTESTABLE_MARKER = "【无法测试】"

# ── 前置条件执行值检查（phase3 落库前）────────────────────────────────
# 契约：references/shared/principles.md 原则14〈范围必须落成执行值〉。
# 只写范围（≥100 / >3 / 100~200 / 5 以上）= 执行者不知道摆多少，判不可执行。
# load_json 已做 NFKC，全角 ＞（）： 均折成半角，故正则同时吃两种写法。
RANGE_PATTERN = re.compile(r"[<>＜＞]|≥|≤|[~～]|以上|以下")
ADOPT_VALUE_PATTERN = re.compile(r"[（(]\s*采用\s*[：:]\s*[^）)]+[）)]")
# 带推测 / 待确认标记的项先免检（收尾必须清算，清算后仍需补采用值）
PENDING_MARKERS = ("【待确认", "【推测", UNTESTABLE_MARKER)


def load_verify_terms(cli_path: str | None) -> list[str]:
    """加载术语词表。格式：每行一个词，# 注释，空行忽略。缺省读同目录 verify_terms.txt。"""
    candidates = [Path(cli_path)] if cli_path else []
    candidates.append(VERIFY_TERMS_FILE)
    for p in candidates:
        if p.is_file():
            terms = [
                ln.strip()
                for ln in p.read_text(encoding="utf-8").splitlines()
                if ln.strip() and not ln.strip().startswith("#")
            ]
            if terms:
                return terms
    return VERIFY_TERMS_DEFAULT


def lint_case_content(
    case: dict[str, Any], prefix: str, terms: list[str]
) -> list[str]:
    """闸2 + 前置条件执行值：字段内容 lint（schema 之外的内容级检查）。

    闸2 = 验证目标可见性；前置条件 = 范围写法必须带执行值（`（采用：N）`）。
    闸4（观测面声明）由阶段2 流程与人工审核保障，本函数不校验。
    """
    errors: list[str] = []

    # 标了「无法测试」的行不参与（已判定不可测、不计入交付）
    remarks = case.get("备注") or []
    if isinstance(remarks, list) and any(
        UNTESTABLE_MARKER in str(r) for r in remarks
    ):
        return errors

    target = case.get("用例维度-验证目标")
    if isinstance(target, str) and target.strip():
        for pattern, label in VERIFY_TARGET_PATTERNS:
            m = re.search(pattern, target)
            if m:
                errors.append(
                    f"{prefix}: `用例维度-验证目标` 出现{label}「{m.group(0)}」"
                    f"——读者界面上无从对照，应改用可见对象（名称/图标位置/显示值）"
                )
        for term in terms:
            if term in target:
                errors.append(
                    f"{prefix}: `用例维度-验证目标` 出现实现术语「{term}」"
                    f"——读者无代码访问权，看不到此概念"
                )

    pre_conditions = case.get("前置条件")
    if isinstance(pre_conditions, list):
        for idx, item in enumerate(pre_conditions):
            text = str(item).strip()
            if not text or text == "无":
                continue
            if any(marker in text for marker in PENDING_MARKERS):
                continue
            if RANGE_PATTERN.search(text) and not ADOPT_VALUE_PATTERN.search(text):
                errors.append(
                    f"{prefix}: `前置条件[{idx}]` 用范围表达「{text}」但没给实际执行值"
                    f"——应写成 `{text}（采用：{{值}}）`，值须落在范围内并与验证目标/预期结果一致"
                )

    return errors


def load_json(json_path: Path) -> Any:
    encodings = ["utf-8", "utf-8-sig", "gbk", "gb2312"]

    last_error = None

    for encoding in encodings:
        try:
            with open(json_path, "r", encoding=encoding) as f:
                text = f.read()
            text = unicodedata.normalize("NFKC", text)
            return json.loads(text)
        except Exception as exc:
            last_error = exc

    raise ValueError(f"读取 JSON 失败: {json_path}\n{last_error}")


def load_schema(schema_path: Path | None = None) -> dict[str, Any]:
    schema_path = schema_path or DEFAULT_SCHEMA_PATH
    data = load_json(schema_path)
    if not isinstance(data, dict):
        raise ValueError("Schema 文件必须是 object")
    return data


def extract_cases(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return data

    if isinstance(data, dict):
        if "cases" in data:
            cases = data["cases"]
            if not isinstance(cases, list):
                raise ValueError("`cases` 必须是数组")
            return cases
        return [data]

    raise ValueError("JSON 根节点必须是对象、数组，或包含 `cases` 的对象")


def _normalize_text(value: str) -> str:
    return value.strip()


def _validate_string_field(
    value: Any, field_rules: dict[str, Any], field_path: str
) -> list[str]:
    errors: list[str] = []

    if not isinstance(value, str):
        return [f"{field_path} 必须是 string"]

    normalized_value = _normalize_text(value)
    min_length = field_rules.get("minLength")
    max_length = field_rules.get("maxLength")
    enum_values = field_rules.get("enum")

    if isinstance(min_length, int) and len(normalized_value) < min_length:
        errors.append(f"{field_path} 不允许为空字符串")

    if isinstance(max_length, int) and len(value) > max_length:
        errors.append(f"{field_path} 长度不能超过 {max_length}")

    if isinstance(enum_values, list) and value not in enum_values:
        joined_values = " / ".join(str(item) for item in enum_values)
        errors.append(f"{field_path} 仅允许取值: {joined_values}")

    # Pattern validation
    pattern = field_rules.get("pattern")
    if pattern:
        if not re.match(pattern, value):
            errors.append(f"{field_path}: '{value}' 不匹配格式要求 {pattern}")

    return errors


def _validate_array_field(
    value: Any, field_rules: dict[str, Any], field_path: str
) -> list[str]:
    errors: list[str] = []

    if not isinstance(value, list):
        return [f"{field_path} 必须是 array"]

    min_items = field_rules.get("minItems")
    max_items = field_rules.get("maxItems")
    item_rules = field_rules.get("items", {})
    item_type = item_rules.get("type")

    if isinstance(min_items, int) and len(value) < min_items:
        errors.append(f"{field_path} 至少需要 {min_items} 项")

    if isinstance(max_items, int) and len(value) > max_items:
        errors.append(f"{field_path} 最多允许 {max_items} 项")

    for item_index, item in enumerate(value):
        item_path = f"{field_path}[{item_index}]"

        if item_type == "string":
            errors.extend(_validate_string_field(item, item_rules, item_path))
            continue

    return errors


def validate_case(
    case: Any, case_index: int, schema: dict[str, Any], terms: list[str]
) -> list[str]:
    errors: list[str] = []
    prefix = f"case[{case_index}]"
    # schema 根是 {"type":"array","items":{...}}，字段定义在 items 下
    case_schema = schema.get("items", schema)
    required_fields = case_schema.get("required", [])
    properties = case_schema.get("properties", {})
    forbid_extra_fields = case_schema.get("additionalProperties") is False

    if not isinstance(case, dict):
        return [f"{prefix}: 必须是 object"]

    actual_fields = set(case.keys())
    expected_fields = set(properties.keys())

    missing_fields = [field for field in required_fields if field not in case]
    extra_fields = (
        sorted(actual_fields - expected_fields) if forbid_extra_fields else []
    )

    for field in missing_fields:
        errors.append(f"{prefix}: 缺字段 `{field}`")

    for field in extra_fields:
        errors.append(f"{prefix}: 不允许额外字段 `{field}`")

    for field, rules in properties.items():
        if field not in case:
            continue

        value = case[field]
        expected_type = rules.get("type")

        if expected_type == "string":
            errors.extend(_validate_string_field(value, rules, f"{prefix}: `{field}`"))
            continue

        if expected_type == "array":
            errors.extend(_validate_array_field(value, rules, f"{prefix}: `{field}`"))
            continue

    # 闸2：schema 之外的内容级检查（验证目标可见性）
    errors.extend(lint_case_content(case, prefix, terms))

    return errors


def validate_json_data(
    data: Any, schema: dict[str, Any] | None = None, terms: list[str] | None = None
) -> list[str]:
    schema = schema or load_schema()
    # 未显式传词表时走完整配置链（--terms → verify_terms.txt → 内置默认），
    # 使内部调用方（如 export_testcases_xlsx 的聚合路径）也吃同一份词表
    terms = terms if terms is not None else load_verify_terms(None)
    cases = extract_cases(data)
    errors: list[str] = []

    if not cases:
        errors.append("未找到任何测试用例")
        return errors

    for index, case in enumerate(cases):
        errors.extend(validate_case(case, index, schema, terms))

    return errors


def _resolve_schema(
    json_path: Path, schema: dict[str, Any] | None
) -> dict[str, Any]:
    """未显式指定 schema 时，按文件名自动识别：骨架文件用 skeleton.schema.json，其余用主 schema。"""
    if schema is not None:
        return schema
    if "-骨架" in json_path.name:
        return load_schema(SKELETON_SCHEMA_PATH)
    return load_schema()


def validate_json_file(
    json_path: Path,
    schema: dict[str, Any] | None = None,
    terms: list[str] | None = None,
) -> list[str]:
    data = load_json(json_path)
    return validate_json_data(data, _resolve_schema(json_path, schema), terms)


def collect_json_files(
    input_path: Path, include_skeletons: bool = True
) -> list[Path]:
    """收集待处理 JSON。两个消费方对骨架的需求相反，故用参数分开：

    - 校验入口（默认 True）：骨架也收——骨架由 _resolve_schema 按文件名分流到
      skeleton.schema.json，目录批跑才真的校验骨架
    - 导出入口（传 False）：排除 `*-骨架.json`——骨架是阶段2 的空壳框架行（后 4 字段
      为空），不是用例，混进来会在 Excel 里多出步骤/预期全空的行
    """
    if input_path.is_file():
        return [input_path]

    if input_path.is_dir():
        candidates = sorted(input_path.rglob("*.json"))
        return [
            path
            for path in candidates
            if _should_include_json_file(path, input_path, include_skeletons)
        ]

    raise ValueError(f"路径不存在: {input_path}")


def _should_include_json_file(
    json_path: Path, base_dir: Path, include_skeletons: bool = True
) -> bool:
    relative_parts = {
        part.lower() for part in json_path.relative_to(base_dir).parts[:-1]
    }
    file_name = json_path.name.lower()

    if "reports" in relative_parts:
        return False

    if file_name == "manifest.json":
        return False

    if file_name.endswith("_report.json"):
        return False

    # 骨架文件默认**纳入**校验：此前目录批跑会排除 `-骨架.json`，于是"骨架由 schema 校验"
    # 只对显式传单文件成立，目录批跑从不校验骨架——声称有校验、实际没有。
    # 骨架的 schema 由 _resolve_schema 按文件名自动选择（skeleton.schema.json）。
    # 导出入口显式传 include_skeletons=False：骨架不是用例，导出后是多出的空行。
    if not include_skeletons and "-骨架" in file_name:
        return False

    return True


def build_validation_report(
    json_files: list[Path],
    schema: dict[str, Any] | None = None,
    terms: list[str] | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    report_items: list[dict[str, Any]] = []
    has_error = False

    for json_file in json_files:
        item: dict[str, Any] = {
            "file": str(json_file),
            "status": "passed",
            "errors": [],
        }
        try:
            errors = validate_json_file(json_file, schema, terms)
            if errors:
                has_error = True
                item["status"] = "failed"
                item["errors"] = errors
        except Exception as exc:
            has_error = True
            item["status"] = "failed"
            item["errors"] = [str(exc)]
        report_items.append(item)

    return report_items, has_error


def write_validation_report(
    report_path: Path, report_items: list[dict[str, Any]]
) -> None:
    report_path.parent.mkdir(parents=True, exist_ok=True)
    passed_count = sum(1 for item in report_items if item["status"] == "passed")
    failed_count = len(report_items) - passed_count
    payload = {
        "summary": {
            "total": len(report_items),
            "passed": passed_count,
            "failed": failed_count,
        },
        "items": report_items,
    }
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="校验 AI 生成的测试用例 JSON 是否符合 testcase_output.schema.json 规则"
        "，并做闸2 内容检查（验证目标可见性）"
    )
    parser.add_argument("input_path", help="JSON 文件或目录")
    parser.add_argument(
        "--schema",
        default=None,
        help="手动指定 Schema 文件路径（默认按文件名自动识别：骨架用 skeleton.schema.json，完整用例用 testcase_output.schema.json）",
    )
    parser.add_argument(
        "--terms",
        default=None,
        help="实现术语词表文件（每行一个词，# 注释）。缺省读同目录 verify_terms.txt，再无则用内置默认",
    )
    parser.add_argument("--report-out", help="可选：把校验结果输出为 JSON 报告文件")
    return parser


def main() -> None:
    args = build_arg_parser().parse_args()
    input_path = Path(args.input_path)
    schema = load_schema(Path(args.schema)) if args.schema else None
    terms = load_verify_terms(args.terms)
    json_files = collect_json_files(input_path)

    if not json_files:
        print("未找到 JSON 文件")
        return

    report_items, has_error = build_validation_report(json_files, schema, terms)

    for item in report_items:
        file_name = Path(item["file"]).name
        if item["status"] == "passed":
            print(f"[通过] {file_name}")
            continue

        print(f"[失败] {file_name}")
        for error in item["errors"]:
            print(f"  - {error}")

    if args.report_out:
        write_validation_report(Path(args.report_out), report_items)

    if has_error:
        raise SystemExit(1)

    print("全部 JSON 校验通过")


if __name__ == "__main__":
    main()
