# skills/ — 五个自研 Skill

这五个 Skill 是我在 2026.05 – 2026.12 期间写的，用来把「游戏测试用例生产」这件事拆成 AI 能稳定执行的流水线。
它们不是一次性提示词，是带工具脚本、参考手册、自校验工具、契约文档的完整 Skill 工程：**合计 103 个文件 / 约 1.65 MB**。

> 脱敏说明：所有 Skill 里不含公司名、内网地址、真实项目名。示例统一使用虚构项目「星尘快递」。
> 真实项目里的业务口径从未写进 Skill——Skills 里只有判据，没有我们的私有配置。

---

## 一、五个 Skill 的关系

```
       策划案 / 配置表（Word / PDF / Excel）
                    │
                    ▼
     ① document-ai-converter
        文档 → AI 可读 Markdown + 依赖图（含增量更新）
                    │
                    ▼
     ② game-test-framework
        通用知识库（存档/资源/UI 等全局规则）+ 测试框架总览表（8 列，前三列 = 设计树三层）
                    │
        ┌───────────┴────────────┐
        │                        │
        │              ④ code-to-design-knowledgebase
        │                 没有策划文档时，从解包代码 + 配置表反推设计规则
        ▼
     ③ game-test-writecase
        阶段1 整理知识库 → 阶段2 抽测试点（含可达性标注）→ 阶段3 生成用例
                    │
                    ▼
            Excel / JSON 用例集
                    │
                    ▼
     ⑤ commit-to-changelog-kbchange
        代码有新提交时，按提交区间同步知识库，产出 changelog.xlsx 与逐字段前后对比
```

**为什么拆成五个而不是一个大的**：每个阶段的产物都是可审核的中间件。
一份需求丢给 AI 一次生成全部用例，出来的是「看着对、实际测不了」的用例——问题定位不到是生成链条的哪一步。拆开之后，每一步都能单独审、单独回滚。

---

## 二、逐个说明

### ① document-ai-converter

| | |
|---|---|
| 解决什么 | 策划案是 Word / PDF / Excel，AI 读不了原始文件；配置表动辄几十个 sheet 互相引用 |
| 输入 | 策划案（docx / doc / pdf）、配置表（xlsx） |
| 输出 | AI 可读的 Markdown 目录树 + 依赖图索引，支持源文件变更后的增量更新 |
| 规模 | 22 文件 / 249.8 KB |
| 提交 | 44 次，2026.07.13 – 2026.11.20 |
| 入口 | `SKILL.md` |

带 9 个可执行工具：docx / doc / pdf / xlsx 转 Markdown、xlsx 拆表、配置表 diff、Markdown 表格校验。

### ② game-test-framework

| | |
|---|---|
| 解决什么 | 没有测试框架，用例就是散的；框架一旦建错，后面几千条用例全歪 |
| 输入 | 策划案 + 配置表（人机交互模式），或解包代码 + 配置表（代码直出模式） |
| 输出 | 通用知识库（全局规则）+ 测试框架总览表（8 列，前三列即设计树三层） |
| 规模 | 15 文件 / 260.1 KB |
| 提交 | 104 次，2026.05.27 – 2026.11.23 |
| 入口 | `SKILL.md` |

入口先做路由：首轮人机交互 / 首轮代码直出 / 迭代重入 / 框架同步轮四种模式。
带 `validate_framework.py`（45 KB）和 `export_framework_multiformat.py`，框架可一次产出 md / xmind / xlsx 三份同源文件。

### ③ game-test-writecase

整个流水线的主体，也是体量最大的一个。

| | |
|---|---|
| 解决什么 | 从一个功能描述到一批「真能测」的用例，中间缺可审核的中间产物 |
| 输入 | ① 的 Markdown + ② 的框架表 |
| 输出 | 三阶段产物：`01-知识库/` → `02-测试分析/` → `03-测试用例/`（JSON + Excel） |
| 规模 | 48 文件 / 约 900 KB |
| 提交 | 164 次，2026.05.27 – 2026.12.07 |
| 入口 | `SKILL.md` |

三个阶段各自有 workflow 手册（阶段 2 的 `workflow.md` 单文件 73 KB），配套工具：

- `validate_kb.py`（32 KB）— 知识库 lint
- `check_reachability.py` / `selftest_reachability.py` — 「设计上应该有 / 本版本真能测」的可达性检查
- `check_crosslayer.py`（20 KB）— 跨层一致性
- `export_testcases_xlsx.py`（68 KB）— JSON → Excel，含合并单元格、行高预计算、平铺版（导多维表格用）
- `rebuild_projections.py` / `selftest_projections.py` — 投影重建与自检
- 两套 JSON Schema + 一组夹具项目（可直接跑）

### ④ code-to-design-knowledgebase

| | |
|---|---|
| 解决什么 | 项目一份策划文档都没有，但代码和配置表在 |
| 输入 | 测试框架 + 可读代码 + 配置表 |
| 输出 | 每个子系统一份八章自包含的策划设计规则文档 |
| 规模 | 8 文件 / 153.5 KB |
| 提交 | 51 次，2026.08.24 – 2026.11.20 |
| 入口 | `SKILL.md` |

难点不在「读代码」，在**防止代码自身的 bug 污染设计文档**——所以有 `diff_framework.py` 做框架差异比对，有规则拆分与写作规范限制「看到的」和「应该是」分开写。

### ⑤ commit-to-changelog-kbchange

| | |
|---|---|
| 解决什么 | 代码一直在改，知识库会过期；手工同步没人做得到 |
| 输入 | git 提交区间 + 现有知识库 |
| 输出 | 规则级改动就地更新 + `changelog.xlsx` + 逐字段前后对比 |
| 规模 | 6 文件 / 70.7 KB |
| 提交 | 16 次，2026.09.21 – 2026.11.20 |
| 入口 | `SKILL.md` |

带 `collect_commit_scope.py`（按提交收集影响面）和 `build_changelog_xlsx.py`。

---

## 三、怎么用

这五个 Skill 是 **Claude Code / DeepSeek Harness 的 Skill 格式**（`SKILL.md` + `references/` + `tools/`）。

把目录整个拷进你的 Skill 目录即可：

```powershell
# Claude Code
Copy-Item .\03-game-test-writecase -Destination "$HOME\.claude\skills\" -Recurse

# DeepSeek Harness
Copy-Item .\03-game-test-writecase -Destination "$HOME\.dsh\skills\" -Recurse
```

依赖：Python 3.10+，`openpyxl` / `pandas` / `python-docx` / `pdfplumber`。工具脚本都带 `--help`。

---

## 四、和 docs/ 的关系

- `docs/` 讲**方法和案例**（为什么这么设计、在哪个项目验证过）
- `skills/` 是**可执行的原件**（怎么跑、判据是什么）

先读 `docs/01-methodology.md` 建立概念，再进具体 Skill 看实现。

`pipeline-skeleton/` 是这五个 Skill 的**抽象骨架**：只有三阶段目录约定和门禁清单模板，没有任何业务口径。想看「这套东西最简形态长什么样」，读它。
