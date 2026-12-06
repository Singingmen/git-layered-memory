# git-layered-memory —— 接口规范 (v1)

> 开发规范。本文件是**契约**：team 成员必须按此实现，不得擅自改接口。
> 建立：2026-09-26

## 0. 目标

给**任意** AI coding agent harness 一套项目级长期记忆系统：
- **唯一真相 = markdown 文件**（任何工具都能读写，无插件、无数据库、无运行时依赖）
- **git = 存储与检索层**（历史、blame、跨版本 grep）
- **低注入成本**：每次会话强制注入 ≤ 预算（默认 15000 字符）
- **多 agent 安全**：并发写不互相覆盖

## 1. 目录布局（目标工作区）

```
<workspace>/
├── AGENTS.md              ①宪法 + 记忆协议块（注入）
├── MEMORY.md              ②核心：稳定事实 + ADR索引 + 当前状态（注入，≤预算）
└── memory/                ③④ 检索层（不注入）
    ├── decisions.md            ADR 全文（单文件）
    ├── sessions/               一会话一文件
    │   └── YYYY-MM-DD-<harness>-<NNNN>.md
    ├── reference/              参考文档
    └── archive/                超期内容
```

**硬规则**：
- `memory/` 下内容**不进注入**，靠 `git grep` 检索
- `decisions.md` **单文件**（ADR 之间互引多，拆分会断链）
- `sessions/` **一文件一会话**（并发安全的关键）

## 2. 脚本接口

所有脚本：ESM `.mjs`、零依赖、`node >= 18`、支持 `--help`。
**退出码**：`0` 成功 / `1` 校验失败或错误 / `2` 用法错误。

### 2.1 `memory-lint.mjs` —— 体积与一致性闸门

```
node memory-lint.mjs [--root <dir>] [--budget <chars>] [--json]
```

校验项（全部通过才 exit 0）：

| ID | 检查 | 失败级别 |
|---|---|---|
| L1 | 注入层字符数（AGENTS.md + MEMORY.md）≤ budget | error |
| L2 | `MEMORY.md` ADR 索引条目数 == `memory/decisions.md` 中 ADR 数（索引行支持区间 `NNNN-NNNN`，展开为集合后校验） | error |
| L3 | ADR 编号唯一 | error |
| L4 | `MEMORY.md` 与 `memory/` 中 `§N` 引用可解析 | error |
| L5 | `sessions/` 文件名符合 `YYYY-MM-DD-<harness>-<NNNN>.md` | warn |
| L6 | `memory/archive/` 中存在 >180 天的 `sessions/` 文件未归档 | warn |
| L7 | 被 git 跟踪的 `*.bak-*` 文件 | warn |

输出：人类可读表 + 可选 `--json`。**warn 不影响 exit code，error 影响。**

### 2.2 `memory-split.mjs` —— 单体记忆迁移

```
node memory-split.mjs [--root <dir>] [--apply] [--dry-run] [--json]
```

- **默认 `--dry-run`**（必须显式 `--apply` 才写盘）
- 功能：
  1. 解析 `MEMORY.md` 的 `## N.` 章节、`### ADR-XXXX` 块、`### 本次会话已完成` 块
  2. §7 会话块 → `memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md`
  3. ADR 块 → 追加进 `memory/decisions.md`
  4. 生成 ADR 索引骨架（编号 + 标题 + 日期；**一句话约束列留空待人工**）
  5. **字符守恒检查**：迁移前后总字符差 < 2%，超出则报错不写盘
- 幂等：重复执行不重复写入

### 2.3 `memory-init.mjs` —— 初始化（新工作区）

```
node memory-init.mjs [--root <dir>] [--harness <name>] [--apply] [--dry-run] [--json]
```

- 建 `memory/{sessions,reference,archive}` + 空 `decisions.md`
- 在 `AGENTS.md` 内插入/更新**协议块**（marker 包裹，幂等）
- **不覆盖**已存在的 `MEMORY.md`；缺则从 `templates/MEMORY.skeleton.md` 生成

### 2.4 `memory-find.mjs` —— 检索助手

```
node memory-find.mjs <query> [--root <dir>] [--history] [--who <file>:<line>] [--limit N]
```

- 默认搜工作树；`--history` 搜全部 git 历史（`git grep <q> $(git rev-list --all)`）
- `--who` 走 `git blame`
- 输出：文件:行:内容

## 3. 协议块（注入 `AGENTS.md` 的文本）

用 marker 包裹，便于幂等更新：

```markdown
<!-- git-layered-memory:begin v1 -->
## 记忆系统（git-layered-memory）
...（读取协议 / 高风险必读表 / 写入协议 / 检索命令）
<!-- git-layered-memory:end -->
```

**写入协议要点**：
1. 会话结束 → 新建 `memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md` 并 commit
2. 新决策 → 追加 `memory/decisions.md` + 在 `MEMORY.md` 索引加一行
3. 禁止用整体覆盖方式写 `MEMORY.md`
4. 动手改 `MEMORY.md` 前 `git blame` 该行；显示 `Not Committed Yet` = 他人正在改，停手

## 4. 测试要求

- `node --test tests/`，**零依赖**
- 每个脚本至少覆盖：正常路径 / 边界 / 失败路径
- 关键测试：
  - lint 在超预算时 exit 1
  - split 的 `--dry-run` **不写盘**（用临时目录断言文件未变）
  - split 字符守恒：构造已知输入，断言差额
  - 中文/emoji 往返保真（防 U+FFFD 事故）
  - init 幂等：跑两次结果一致

## 5. 非目标（YAGNI，明确不做）

- ❌ 向量检索 / embedding / RAG
- ❌ 数据库（SQLite 等）
- ❌ LLM 调用（自动摘要/蒸馏）
- ❌ 独立服务器/daemon
- ❌ git worktree（实测：工作区外不可写；区内污染且隔离方向相反）
- ❌ 依赖任何特定 harness 的 hook 机制

## 6. 硬约束（实测得出）

- **DSH 沙箱写不了工作区之外** → 所有产物必须能落在工作区内
- **多 AI 共管** → 禁止插件化；格式必须通用 markdown
- **中文保真**：所有文件读写显式 UTF-8，测试须覆盖 CJK
- **git 中文可用**（实测 `-S`/`grep`/`blame` 均正常）

## 7. 交付物

```
memory-skill/
├── SKILL.md                      技能入口（含 frontmatter）
├── scripts/
│   ├── memory-init.mjs
│   ├── memory-lint.mjs
│   ├── memory-split.mjs
│   └── memory-find.mjs
├── templates/
│   ├── AGENTS.protocol.md
│   ├── MEMORY.skeleton.md
│   └── session.template.md
├── tests/
│   └── *.test.mjs
└── README.md
```