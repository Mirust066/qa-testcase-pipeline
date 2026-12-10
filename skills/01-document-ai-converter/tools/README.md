# 工具脚本

本目录存放 `document-ai-converter` skill 的 Python 辅助脚本。

> **衔接说明**：本文件是脚本参考手册。日常使用中转换脚本由 converter 自动路由调用，你通常无需手动执行；手动调用场景见 converter README「输入 → 输出」表。

---

## 脚本清单

### 转化脚本（入口）

| 脚本 | 用途 | 输入格式 |
|------|------|---------|
| `convert_doc_to_md.py` | 策划案 XLSX/CSV → MD（+ `--deep` 深度提取） | .xlsx, .csv |
| `convert_table_to_md.py` | 配置表 XLSX/CSV → MD + 字段推断 + 枚举汇总（+ `--deep`） | .xlsx, .csv |
| `convert_docx_to_md.py` | Word 策划案 → 增强 MD | .docx |
| `convert_pdf_to_md.py` | PDF 策划案 → 增强 MD | .pdf |

### 辅助脚本

| 脚本 | 用途 |
|------|------|
| `split_xlsx.py` | 独立工具 — 多 Sheet XLSX 拆分为独立文件，按需手动调用 |
| `table_diff.py` | 独立工具 — 对比两个 Excel/CSV 文件，输出逐行变更清单 |
| `ExcelCompareTool.py` | 独立工具 — 批量目录级 Excel 对比，生成彩色 diff 报告 |

### 校验脚本（强制前置）

| 脚本 | 用途 |
|------|------|
| `validate_table_md.py` | **审核A 与增量更新的前置门禁** — 校验 AI 可读 MD 的管道行宽/范围截断/三源核对/图谱一致性；有问题时退出码非 0，门禁不过 |

> 审核A（`references/audit-report.md` §五）与增量更新步骤 5.2 都要求先跑通本脚本；漏跑等于门禁空转。

### 内部模块（被上述脚本导入）

| 模块 | 用途 |
|------|------|
| `_shared.py` | 共享常量、工具函数、数据模型（ExtractionResult 等） |
| `_xlsx_extractor.py` | XLSX 深度提取引擎（openpyxl 全量 API） |
| `_docx_extractor.py` | DOCX 深度提取引擎（python-docx + OOXML） |
| `_pdf_extractor.py` | PDF 提取引擎（pdfplumber） |
| `_md_writer.py` | 统一 MD 渲染器 |

---

## 深度提取（`--deep` 标志）

`convert_doc_to_md.py` 和 `convert_table_to_md.py` 支持 `--deep` 标志，
启用后提取结构化信息（公式、批注、格式、合并单元格等）并内联到 MD 中。

```bash
python convert_table_to_md.py 技能配置表.xlsx --deep
```

深度提取的信息直接渲染在 MD 中：
- 隐藏行列、冻结窗格、Tab颜色 → 结构标注
- 数据验证规则、条件格式
- 超链接 URL、公式
- 覆盖度报告

---

## 转换脚本 — 深度提取产出格式

### MD 增强结构（仅富表）

```markdown
### 结构标注
| 结构类型 | 详情 |
|---------|------|
| 冻结窗格 | A2 |

### 格式偏差
| 位置 | 特殊格式 |
|------|---------|
| A1:H1 | 加粗，14pt，背景色 #4472C4 |

### 数据验证规则
| 范围 | 类型 | 条件 |
|------|------|------|
| C2:C120 | list | 绿,蓝,紫,金,红 |

### 表格数据
| id | name | cooldown |
|----|------|----------|
| SK_001 | 火球术 | 30 [ⓘ] |

### 批注
| 位置 | 作者 | 内容 |
|------|------|------|
| SK_001 / cooldown | 数值策划 | 冷却时间需确认 |

### 公式
| 位置 | 公式 | 计算值 |
|------|------|--------|
| D3 | =VLOOKUP(...) | 45 |
```

### 批注/公式/超链接的判定规则

| 内容类型 | 锚点位置 | 输出位置 |
|---------|---------|---------|
| 注释 | 表头行（第1行） | 嵌入字段说明表的"说明"列 |
| 注释 | 数据行（≥第2行） | 文末"批注"汇总表，单元格挂 `[ⓘ]` 标记 |
| 公式 | 任意 | 内联嵌入 `=FORMULA [=计算值]` |
| 超链接 URL | 任意 | MD 内联 + 批注区 |
| 修订追踪 | 任意 | MD 文末独立章节 |

---

## 脚本约定

1. **Python 版本**：3.10+
2. **依赖**：`pip install xlsxwriter pandas openpyxl python-docx pdfplumber`
3. **编码**：UTF-8（所有脚本，本目录无批处理文件）
4. **退出码**：0=成功，1=格式错误，2=列结构不一致
5. **不在 tools/ 中提交示例数据或测试文件**
