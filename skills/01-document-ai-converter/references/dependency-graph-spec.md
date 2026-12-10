# 依赖图谱规范

## 文件

**文件名**：`dependency-graph.json`
**位置**：项目根目录
**编码**：UTF-8
**版本管理**：git 追踪，直接覆盖更新

## 定位

**整个流水线的渐进式累积事实库。** 不是 converter 的一次性快照——三个 Skill 在各自阶段向其中追加和确认数据，下游继承上游已确认的结论。

---

## JSON Schema

```json
{
  "projectMeta": {
    "name": "星尘快递",
    "type": "单机游戏",
    "platforms": ["PC"],
    "createdAt": "2026-07-14",
    "status": "confirmed",
    "confirmedBy": "用户确认于初始化"
  },

  "files": {
    "skill-config": {
      "path": "00-权威文件/原始文件/配置表/技能配置表.xlsx",
      "outputMd": "00-权威文件/AI可读/配置表/技能配置表/技能配置表.md",
      "category": "config_table",
      "rows": 120,
      "columns": 8,
      "sourceHash": "a1b2c3d4e5f6...",

      "fields": {
        "id": {
          "type": "string",
          "status": "confirmed",
          "confirmedBy": "convert_table_to_md.py 推断 + 用户确认于 2026-07-14"
        },
        "quality": {
          "type": "enum",
          "values": ["绿", "蓝", "紫", "金", "红"],
          "status": "confirmed",
          "confirmedBy": "用户确认于 2026-07-14",
          "referencedBy": ["buff-config.quality_tier"]
        },
        "cooldown": {
          "type": "number",
          "range": [0, 300],
          "unit": "秒",
          "status": "inferred",
          "source": "convert_table_to_md.py 推断"
        },
        "unlock_level": {
          "type": "number",
          "range": [1, 50],
          "status": "stale",
          "staleReason": "源文件 SHA256 已变更 (2026-07-15)，待重新确认"
        }
      },

      "tags": ["技能", "战斗", "冷却"],
      "summary": "技能配置表：id、名称、品质、冷却时间、金币消耗、伤害系数"
    },

    "combat-system": {
      "path": "00-权威文件/原始文件/策划案/战斗系统.docx",
      "outputMd": "00-权威文件/AI可读/策划案/战斗系统/战斗系统.md",
      "category": "design_doc",
      "imageCount": 5,
      "sourceHash": "b2c3d4e5f6a1...",
      "tags": ["战斗", "技能", "伤害", "冷却"],
      "summary": "战斗系统核心策划：技能释放、冷却、伤害计算"
    }
  },

  "relationships": [
    {
      "from": "combat-system",
      "to": "skill-config",
      "reason": "战斗系统策划案引用技能配置表的技能列表和冷却时间",
      "status": "confirmed"
    }
  ],

  "changeLog": [
    {
      "date": "2026-07-15",
      "action": "update",
      "file": "skill-config",
      "change": "新增 3 个技能行 (SK_045-SK_047)；cooldown 字段值变更 (SK_012: 30→20)",
      "affectedFields": ["cooldown"],
      "reportPath": "04-审查报告/变更报告/冷却时间修改/变更报告.md"
    }
  ]
}
```

---

## 字段定义

### projectMeta — 项目元信息

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| name | string | 是 | 游戏名称 |
| type | string | 是 | 游戏类型："单机游戏" \| "联网游戏" |
| platforms | string[] | 是 | 目标平台列表 |
| createdAt | string | 是 | 初始化日期（ISO 8601） |
| status | string | 是 | "confirmed" — converter 初始化时用户确认 |
| confirmedBy | string | 是 | 确认来源和时间 |

**可供使用**：framework 可从图谱读取 `projectMeta` 预填通用知识库 §1.1 和 §1.2。

### files — 文件条目

以文件 id 为 key 的 map（id 由 converter 分配，使用英文短名）。

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| path | string | 是 | 原始文件路径（相对项目根目录） |
| outputMd | string | 是 | AI 可读 MD 文件完整路径 |
| category | string | 是 | "design_doc" \| "config_table" |
| rows | number | config_table 必填 | 数据行数 |
| columns | number | config_table 必填 | 数据列数 |
| sourceHash | string | 是 | 源文件 SHA256；拆分工件 = 所属工作簿哈希（与 frontmatter 一致），独立文件 = 自身哈希 |
| sheet | string | 拆分工件可选 | 所属工作簿 Sheet 名（split_xlsx 拆分工件时填写） |
| sourceWorkbook | string | 拆分工件可选 | 来源工作簿路径（与 frontmatter 三级溯源一致） |
| imageCount | number | design_doc 可选 | 提取的图片数量 |
| tags | string[] | 是 | 关键词标签（用于搜索和匹配） |
| summary | string | 是 | 一句话内容摘要 |
| fields | object | config_table 必填 | 字段级元数据（key=字段名） |

#### fields 子对象

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| type | string | 是 | "string" \| "number" \| "enum" \| "date" \| "boolean" |
| values | string[] | type=enum 时 | 枚举值列表 |
| range | [number, number] | type=number 时 | 最小值和最大值 |
| unit | string | 可选 | 单位（如"秒"、"金币"） |
| status | string | 是 | "inferred" \| "confirmed" \| "stale" |
| source | string | 可选 | 推断来源（status=inferred 时） |
| confirmedBy | string | 可选 | 确认来源和时间（status=confirmed 时） |
| staleReason | string | 可选 | 失效原因（status=stale 时） |
| referencedBy | string[] | 可选 | 被哪些其他配置表的字段引用（如 `buff-config.quality_tier`） |

### relationships — 引用关系

| 字段 | 类型 | 说明 |
|------|------|------|
| from | string | 引用方 file id |
| to | string | 被引用方 file id |
| reason | string | 关系的自然语言描述 |
| status | string | "inferred" \| "confirmed" |

### changeLog — 变更日志

| 字段 | 类型 | 说明 |
|------|------|------|
| date | string | 变更日期 |
| action | string | 操作类型："update" \| "confirm_fields" \| "add_file" \| "archive_file" |
| file | string | 受影响的 file id |
| change | string | 变更内容简述 |
| affectedFields | string[] | 受影响的字段名列表 |
| reportPath | string | 对应的变更报告文件路径 |

**改名表达**：文件/sheet 改名 = 两条 changeLog（add_file 新条目 + archive_file 旧条目），
变更报告注明改名关系。

---

## 字段状态生命周期

```
inferred ────→ confirmed ────→ stale
（脚本推断）   （用户确认）    （源文件变更）
                  │                │
                  │                └── 重新推断 → 重新确认 → confirmed
                  │
                  └── 用户纠正 → 直接 confirmed（覆盖 inferred 值）
```

**写入规则**：
- `inferred` → 脚本推断结果的初始状态
- `confirmed` → 经确认后的状态
- `stale` → 源文件已变更，待重新确认的状态

---

## 注意事项

1. **图谱是机器可读的累积事实库，不是一次性快照**
2. **写入规则严格**——converter 写 inferred 和 stale；confirmed 需经用户确认，确认上下文记入 confirmedBy（含初始化时 projectMeta 的 status: confirmed）
3. **已确认的字段不会被覆盖**——增量更新时只标记 stale，不自动改 confirmed 字段的值
4. **tags 质量影响搜索质量**——converter 生成 tags 时尽可能使用策划案和配置表中的正式术语
5. **changeLog 保留最近 20 条记录**——超出后删除最旧的条目，避免图谱膨胀
6. **图谱文件直接覆盖更新**——不使用版本号，git 追踪变更历史
7. **files[] 全字段更新**——增量更新时除 sourceHash/rows/columns 外，tags/summary 同步重估（AI 生成字段，源变更后可能过时）
8. **关系重估**——增量更新时旧 relationships[] 抽查重估（源文件大改时引用关系可能变化）
