---
name: document-ai-converter
description: Convert game design documents (策划案) and configuration tables (配置表) into AI-readable Markdown format, generate a dependency graph for file indexing, and support incremental updates when source files change. Use this skill when the user mentions "初始化项目", "转换策划案", "转换配置表", "增量更新", "检查策划案更新", or provides raw Word/PDF/Excel files that need conversion. This skill runs BEFORE game-test-framework and game-test-writecase — it prepares the AI-readable inputs that the other two skills consume.
---

# 文档 AI 可读化转换 Skill

将原始游戏策划文档和配置表转化为 AI 可读的标准化 Markdown 格式，维护文件依赖图谱，支持后续增量更新。

## 定位

**三个 skill 的协作链**：

```
document-ai-converter（本 skill）       game-test-framework        game-test-writecase
──────────────────────────────       ──────────────────        ───────────────────
原始文件 → (脚本驱动) → AI可读 MD + 图谱   图谱中的游戏类型/平台 →       图谱定位文件 → 阶段1~3
  ├── 功能1：初始化（convert_doc_to_md.py / convert_table_to_md.py）
  └── 功能2：增量更新（外置文件夹语义匹配 → 快照归档 → 转换 + diff）
```

- **上游**：原始 Word/PDF/Excel → 产出 AI 可读 MD + 依赖图谱
- **下游**：game-test-framework 从图谱和 AI 可读文件中提取通用知识库；game-test-writecase 通过图谱定位所需文件
- **增量更新触发下游**：策划案/配置表变更后，变更报告提示用户哪些模块需要重新生成用例

---

## 核心功能

### 功能 1：初始化项目

**触发词**："初始化项目"、"转换策划案"、"转换配置表"

**输入**：
- 所有原始策划文档（`.docx`, `.pdf`, `.md` 等）
- 所有配置表（`.xlsx`, `.csv` 等）

**输出**：
- AI 可读 MD 文件（按文件夹组织，每文件夹=一个源文件）
- 依赖图谱 `dependency-graph.json`
- 标准化的项目目录结构

**脚本驱动**：XLSX/CSV 配置表转换使用 `convert_table_to_md.py`（多 Sheet 工作簿先经 `split_xlsx.py` 拆分，见下方智能路由），策划案转换使用 `convert_doc_to_md.py`。`ExcelCompareTool.py` 是**独立工具**，按需手动调用（批量 Excel 差异对比），非自动工作流步骤。详见 `tools/README.md`。

**详细工作流**：见 `references/initialization-workflow.md`

### 功能 2：增量更新（外置文件夹语义匹配）

**触发词**："增量更新"、"检查策划案更新"、"配置表有改动"、"从外置文件夹更新"、"导入更新文件"、或直接提供文件夹路径

**唯一更新方式**：用户将新版策划案/配置表放在一个独立文件夹中，提供路径。AI 通过语义匹配判断每个文件是"更新"还是"新增"，展示更新简报让用户确认后，快照归档旧文件，再替换并转换。

**流程概览**：
1. AI 扫描外置文件夹 → 列出所有文件
2. AI 语义匹配：将外置文件与 `00-权威文件/原始文件/` 中现有文件匹配
3. **更新简报确认**：展示匹配结果，用户确认后继续
4. 快照归档：将当前 `00-权威文件/原始文件/` 完整复制到 `99-历史归档/{日期}_更新前/`
5. 替换文件 + 运行转换脚本 + 对比差异
6. 生成完整变更报告（AI 语义对比 + 配置表逐行 diff + Excel 差异报告）
7. **审核A'**（增量转换覆盖度）：AI 自验 + 受影响模块清单人工确认——清单为 AI 建议，最终由用户拍板（见 `references/audit-report.md`）

**优势**：
- 不依赖文件名匹配 → 解决"策划案v1.0 → v2.0"的文件名断链
- 更新简报确认 → 防止语义匹配失败导致文件替换错误
- 自动快照留档 → 原始文件历史版本可直接从归档目录查找（AI 产物历史与回退走 git 分支）
- 完整的差异分析 → 配置表有新旧两版同时在本机，脚本可精确逐行对比

**详细工作流**：见 `references/incremental-update-workflow.md`

---

## 标准化目录结构

本 skill 在项目中约定以下目录布局（详见 `references/directory-convention.md`）：

```
{项目根目录}/
├── 00-权威文件/
│   ├── 原始文件/
│   │   ├── 策划案/              # 用户手动放入或软链接
│   │   └── 配置表/
│   ├── AI可读/
│   │   ├── 策划案/
│   │   │   ├── 战斗系统/           # 一个文件夹 = 一个源文件
│   │   │   │   ├── 战斗系统.md
│   │   │   │   └── images/
│   │   │   │       ├── skill-tree.png
│   │   │   │       └── combat-flow.png
│   │   │   ├── 装备系统/
│   │   │   │   ├── 装备系统.md
│   │   │   │   └── images/
│   │   │   └── ...
│   │   └── 配置表/
│   │       ├── 技能配置表/
│   │       │   ├── 技能配置表.md    # 表前含AI生成的字段说明
│   │       │   └── images/
│   │       ├── 装备配置表/
│   │       │   ├── 装备配置表.md
│   │       │   └── images/
│   │       └── ...
│   └── 开发侧产出/                # code-to-design 产出的策划设计规则文档
│       └── {系统模块}/           # 系统模块 = 目录
│           └── {缩写}-{子系统名}.md   # 每子系统一份（八章自包含）
└── dependency-graph.json          # 文件依赖图谱（项目根目录）
```

**关键规则**：
- 每个源文件转换为**一个独立文件夹**，文件夹名使用源文件去掉扩展名的名称
- 该文件夹内包含：转换后的 `.md` + `images/` 子目录
- MD 中图片引用使用相对路径：`![](images/filename.png)`
- 依赖图谱放在项目根目录，git 追踪

---

## 智能路由逻辑

```python
# 步骤0：检测环境和已有文件（启动时执行）
graph_exists = 使用 Glob 检测 "dependency-graph.json"
ai_readable_dirs = 使用 Glob 检测 "00-权威文件/AI可读/策划案/*/" 和 "00-权威文件/AI可读/配置表/*/"
raw_files = 使用 Glob 检测 "00-权威文件/原始文件/策划案/*" 和 "00-权威文件/原始文件/配置表/*"

# 步骤1：识别用户意图
if 用户说"初始化" or 用户说"转换策划案" or 用户说"转换配置表":
    if not graph_exists:
        执行功能1：初始化
        → 阅读 references/initialization-workflow.md
        → 阅读 references/directory-convention.md
        → 阅读 references/conversion-rules.md
        → 阅读 references/dependency-graph-spec.md
        → 按文件类型路由脚本：
          - 策划案（.docx）→ 运行 convert_docx_to_md.py（提取正文+批注+修订+图片）
          - 策划案（.pdf）→ 运行 convert_pdf_to_md.py（提取文本+表格+超链接+注释）
          - 策划案（.md/.txt）→ AI 直接读取（调整引用路径）
          - 策划案（.xlsx/.csv）→ 运行 convert_doc_to_md.py（可选 --deep）
          - 配置表（.xlsx/.csv）→ 先运行 split_xlsx.py（大表分片），再运行 convert_table_to_md.py
    else:
        提示："已存在依赖图谱，你想：
        1. 增量更新（提供外置文件夹路径）
        2. 强制重新初始化（覆盖所有 AI 可读文件）"

	elif 用户提供文件夹路径 or 用户说"增量更新" or 用户说"导入更新" or 用户说"策划案更新了":
	    if graph_exists:
	        执行功能2：增量更新（外置文件夹语义匹配）
	        → 阅读 references/incremental-update-workflow.md
	        → 阅读 references/directory-convention.md（99-历史归档/ 约定）
	    else:
	        提示："未找到依赖图谱，请先执行初始化"
elif 用户提供原始文件路径（如 "帮我转换这个策划案.docx"）:
    if graph_exists:
        执行功能2：增量更新（单文件语义匹配）
        → 阅读 references/incremental-update-workflow.md（视为仅含一个文件的外置文件夹）
        → 将该文件与 00-权威文件/原始文件/ 现有文件语义匹配，识别"更新"（匹配到现有文件）或"新增"（无匹配）
        → 更新简报确认 → 快照归档 → 替换 + 转换 → 变更报告
    else:
        询问："你想要：
        1. 初始化整个项目（推荐）—— 我会引导你收集所有策划案和配置表
        2. 只转换这个文件（不会建立完整的目录结构）"

else:
    # 无法判断，询问用户
    询问："你想做什么？
    1. 初始化项目 —— 导入所有策划案和配置表
    2. 增量更新 —— 提供外置文件夹路径，语义匹配更新
    3. 查看依赖图谱 —— 展示项目文件结构"
```

---

## 与现有 skill 的接口

### 向 game-test-framework 提供

| 图谱/文件中的信息 | 对应通用知识库字段 |
|------------------|-------------------|
| 图谱 `projectMeta.type` | 通用知识库 §1.1 游戏类型 |
| 图谱 `projectMeta.platforms` | 通用知识库 §1.2 游戏平台 |
| 配置表 AI 可读文件中的资源枚举 | 通用知识库 §2 全局资源系统 |
| 配置表 AI 可读文件中的品质字段 | 通用知识库 §3 全局品质系统 |

**可供使用**：game-test-framework 可从图谱读取 `projectMeta` 填充 §1.1 和 §1.2。

### 向 game-test-writecase 提供

| 图谱/文件中的信息 | writecase 使用方式 |
|------------------|-------------------|
| 图谱 `files` 中的 `outputMd` + `summary` | 阶段1 步骤1：AI 通过图谱快速定位所需文件 |
| AI 可读 MD 文件 | 阶段1 步骤2：直接作为策划案/配置表输入 |
| 变更报告中的受影响模块 | 提示用户哪些模块的知识库/用例需要重新生成；受影响模块清单为 AI 建议，经审核A' 人工确认后生效 |

**可供使用**：writecase 可从图谱 `files[]` 数组加速文件定位。如果图谱中没有对应信息，回退到 Glob 搜索 + 交互式引导。

---

> 本 skill 有两种等价入口：`/document-ai-converter` 或触发词（"初始化项目"/"增量更新"等），响应相同。

## 快速开始

### 示例 1：首次初始化

```
用户：/document-ai-converter

AI：检测到你还没有初始化项目。让我帮你设置标准目录结构。
    请提供以下信息：
    1. 游戏名称
    2. 游戏类型（单机/联网）
    3. 目标平台（PC/移动端/多平台）

用户：星尘快递，单机游戏，PC

AI：✅ 目录结构已创建。现在请提供策划案和配置表文件。

用户：（拖入或指定文件路径）

AI：（并行运行脚本转换 → 生成图谱）
    ✅ 初始化完成！
    - 策划案：3 个文件 → 运行 convert_doc_to_md.py → 00-权威文件/AI可读/策划案/
    - 配置表：2 个文件 → 运行 convert_table_to_md.py → 00-权威文件/AI可读/配置表/
    - 依赖图谱：dependency-graph.json

    接下来你可以：
    1. 使用 /game-test-framework 设计测试框架
    2. 查看某个 AI 可读文件的内容
```

### 示例 2：增量更新（外置文件夹语义匹配）

```
用户：从 /path/to/新版本策划案/ 更新

AI：🔍 正在扫描外置文件夹...
    发现 3 个文件：
    · 战斗系统_v2.0.docx
    · 装备表_20260714.xlsx
    · 新模块_社交系统.md

    📊 语义匹配结果（更新简报）：
    
    确认（2 个匹配）：
    · 战斗系统_v2.0.docx → 匹配 战斗系统v1.5.docx（更新）
    · 装备表_20260714.xlsx → 匹配 装备表.xlsx（更新）
    新增（1 个）：
    · 新模块_社交系统.md → 无匹配（新增）
    不受影响：
    · 技能配置表.xlsx → 未被匹配（保留不动）

    ⚠️ 确认后将快照归档 → 替换文件 → 转换 → 生成变更报告。
    是否确认以上匹配？

用户：确认

AI：📸 正在快照归档 → 99-历史归档/2026-07-14_更新前/
    ✅ 快照完成
    🔄 替换 + 转换 + 对比差异...
    ✅ 2 个更新，1 个新增
    📊 变更报告：04-审查报告/变更报告/「2026-07-14战斗系统更新」/变更报告.md
    （含 AI 语义对比 + 配置表逐行 diff + Excel 差异报告）
```

---

## 开始使用

当用户调用本 skill 时：
1. 判断处于初始化还是增量更新模式
2. 读取对应的 workflow 文件
3. 读取必要的规范文件（directory-convention、conversion-rules、graph-spec）
4. 执行对应操作
5. **审核点状态机（每轮必走）**：
   ```
   工作完成 → STOP → 写 AI 自审进留档 → 引导人工审核
      ├─ 通过 → 继续下游
      └─ 打回 → 修复 → 回到原审核点重新判定（编号+1）→ 重审通过才继续
   任何上游修复/漏导入补齐，一律回到原审核点判定，不得以补注绕过
   ```

**重要**：本 skill 完成后不自动进入 game-test-framework。使用检查点机制，提示用户下一步操作。
完成初始化/增量更新时，提示该轮审核点（审核A/A'）并给出下游建议（如"下一步可用 /game-test-framework"），等待用户明确指令。

**审核执行要求**：执行前必须先读对应 workflow 文件（初始化 → `references/initialization-workflow.md`；增量 → `references/incremental-update-workflow.md`）与 `references/audit-report.md`；审核A 机器核对必须先跑 `tools/validate_table_md.py` 再下结论。
