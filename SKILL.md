---
name: git-layered-memory
description: 给任意 AI coding agent 的工作区加一套「git 分层记忆」——把长期记忆按注入预算拆成四层（① AGENTS.md 宪法 / ② MEMORY.md 核心 / ③ memory/decisions.md 决策 / ④ memory/sessions/ 会话），git 只当存储与检索层，纯 markdown、零依赖、无数据库无 LLM。触发场景：新工作区要建长期记忆/记忆系统、MEMORY.md 或 AGENTS.md 越写越大把注入预算撑爆、单体 MEMORY.md 需要迁移拆分、多个 AI 共管同一工作区要并发安全地记决策与会话、想按「当时为什么这么决定」检索全历史。关键词：分层记忆、长期记忆、MEMORY.md 瘦身、记忆迁移、决策日志、ADR、会话日志、git grep 检索、多 agent 并发写、注入预算。
agent_created: true
---

# git-layered-memory —— 分层长期记忆

给工作区一套**跨会话、跨 AI、可检索**的长期记忆。唯一真相是 markdown 文件，git 提供历史 / blame / 跨版本检索，不引入任何运行时依赖。

## 何时使用

| 场景 | 说明 |
|---|---|
| 新工作区要建长期记忆 | 用 `memory-init.mjs` 一条命令铺好四层骨架 |
| **注入预算被撑爆** | `AGENTS.md` + `MEMORY.md` 超预算（默认 15000 **码点**），每次会话都在为读不动的记忆付 token |
| 单体 `MEMORY.md` 要拆 | 一个文件里堆了环境事实 + 几十条 ADR + 几十个会话块，用 `memory-split.mjs` 迁移 |
| 多个 AI 共管同一工作区 | 并发写不能互相覆盖：会话**一会话一文件**，决策**只追加不改写** |
| 想问「当时为什么这么决定」 | `git grep` 全历史检索 + `git blame` 定位引入者 |

## 不适用（先看一眼，省得白折腾）

- 工作区不是 git 仓库 → 先 `git init`（本技能把 git 当检索层，没有 git 就只剩文件分层）
- 只是想把内容塞给模型当上下文（那是 RAG / 向量库的活）
- 期望「自动摘要、自动蒸馏、自动决策」→ 本技能**不调用任何 LLM**
- 单次任务、用完即弃的目录 → 分层记忆是长期维护设施，一次性目录直接加钱不值

## 核心概念：四象限分层

按**是否进注入**一刀切开，这是全部设计的分界线。

| 象限 | 文件 | 进注入？ | 谁维护 | 内容性质 |
|---|---|---|---|---|
| ① 宪法 | `AGENTS.md`（含协议块） | ✅ 每次会话 | 人类审批 | 规则与契约，极少改 |
| ② 核心 | `MEMORY.md` | ✅ 每次会话，≤预算 | 每次会话 | 稳定事实 + ADR 索引 + 当前状态 |
| ③ 决策 | `memory/decisions.md` | ❌ | 有新决策时追加 | ADR 全文，**单文件** |
| ④ 会话 | `memory/sessions/*.md` | ❌ | 每次会话新建 | 一会话一文件 |

**注入层有预算，检索层没有。** 所以「读」走 ①②（自动注入，不用敲命令），「查」走 ③④（`git grep` 按需捞）。② 里只留**索引**（编号 + 日期 + 一句话约束），ADR 正文沉到 ③。

两条硬规则：

- **`decisions.md` 必须单文件**：ADR 之间互引密集（本机实测 `MEMORY.md` 里 262 次 ADR 提及 / 42 个唯一编号 ≈ 平均 6.2 次互引），一条一文件必然断链。
- **`sessions/` 必须一会话一文件**：文件名 `YYYY-MM-DD-<harness>-<NNNN>.md`，`<harness>` 标来源、`<NNNN>` 是四位序号（`0001` 起）。两个 AI 同时收尾各建新文件，物理上不会互相覆盖。

> ⚠️ **`<NNNN>` 既不是时钟时间，也不是唯一 ID**（实测：`split` 对标题里写明 `03:47` 的块仍命名 `0001`；跨日期会重复出现 `...-0001.md`）。**唯一性由「日期 + harness + 序号」三者合起来保证，不能只靠末尾四位。** spec 把它写成 `<NNNN>` 属误导性命名，本页按实现统一为 `<NNNN>`。
>
> ⚠️ **撞名时递增序号**：目标名已被占用时，`split` 用 `-0002`、`-0003`…（实测 `2026-09-27-dsh-0001.md` 已存在 → 新块写作 `2026-09-27-dsh-0002.md`），**始终是规范的五段名，lint L5 零告警**；既有文件逐字保留、无覆盖。
> 早先版本曾产生 `...-0001-1.md` 这类后缀名，**现已不再产生**；lint 的正则仍保留 `(-\d+)?` 以**兼容历史遗留名字**，所以两种写法都不会被 L5 判 warn。

## 目录布局

```
<workspace>/
├── AGENTS.md              ① 宪法 + 记忆协议块（注入）
├── MEMORY.md              ② 核心：稳定事实 + ADR 索引 + 当前状态（注入，≤预算）
└── memory/                ③④ 检索层（不注入）
    ├── decisions.md           ADR 全文（单文件）
    ├── sessions/              一会话一文件
    ├── reference/             参考文档
    └── archive/               超期内容（>180 天会话归档处）
```

## 快速开始

> **脚本不在你的工作区里，而在本技能目录下。** 下面用 `$SKILL` 指代技能根目录，先设一次：
>
> ```bash
> # bash / Git Bash（本机 4 个 harness 均已安装）
> SKILL=~/.agents/skills/git-layered-memory
> ```
> ```powershell
> # PowerShell
> $SKILL = "$env:USERPROFILE\.agents\skills\git-layered-memory"
> ```
>
> 也可以直接把 `$SKILL` 换成绝对路径。**注意：`node scripts/memory-init.mjs` 这种写法只有在技能目录里才成立**，在你自己工作区跑会报 `Cannot find module`（`--root` 才是「对哪个工作区操作」，与脚本位置无关）。

新工作区，两条命令跑起来（`--root .` 表示操作当前工作区）：

```bash
node "$SKILL/scripts/memory-init.mjs" --root . --harness dsh --apply   # 建 memory/ 四层 + 向 AGENTS.md 注入协议块
node "$SKILL/scripts/memory-lint.mjs" --root .                          # 体积与一致性闸门，exit 0 = 健康
```

> **`--root` 必填**（四个脚本一致）：缺省 → **exit 2**，**绝不回退到当前目录**。真实 `MEMORY.md` 在本沙箱内可写，猜错根目录有改写唯一副本的风险，所以设计上宁可报错。

已有的**单体 `MEMORY.md`**（本机实测：`memory-lint.mjs` 读出注入层 `2731 + 212537 = 215268` **码点**，**是 15000 预算的 14.35 倍**；2038 行 / 43 个 ADR 块 / 25 个会话块）先跑 dry-run 看迁移计划，确认后再落盘：

> 📌 **上面是 2026-09-26 的快照数字，仅作量级参考**：真实记忆会持续增长（同一工作区稍后重测已到 `218653` 码点）。**判断自己的预算请直接读 `memory-lint.mjs` 的输出**，不要照抄这里的数。

```bash
# 1) 先 dry-run 看迁移计划（默认就是 dry-run，不写盘）
node "$SKILL/scripts/memory-split.mjs" --root . --harness dsh --sections 1,4,6,7
# 2) 确认无误后落盘（带码点守恒检查，差 >2% 会拒绝写盘）
node "$SKILL/scripts/memory-split.mjs" --root . --harness dsh --sections 1,4,6,7 --apply
# 3) 验证闸门
node "$SKILL/scripts/memory-lint.mjs" --root .
```

> **推荐命令（本仓库布局）**：`--sections 1,4,6,7 --prune-header --harness dsh`
> 实测 `1,4,6,7` 与 `1,6,7` **都达标、都零 warn**（≈8.9k vs ≈8.8k，仅差 78 码点）。选 **`1,4,6,7`** 的理由：§4 的 ADR 全文**反正已全量迁入 `memory/decisions.md`**，`MEMORY.md` 里只留一行指针即可，**不必在注入层多留一份重复内容**。
>
> | 配方 | 未注入协议块 | **已注入协议块**（`init` 后） |
> |---|---|---|
> | `--sections 1,4,6,7` | ~13.5k ✅ | ~15.3k ❌ 略超 |
> | `--sections 1,4,6,7 --prune-header` | ~7.1k ✅ | **~8.9k ✅** |
>
> ⚠️ **上表是数量级参考，不是精确值** —— 实测会随记忆增长与实现演进漂移（本表此前写死 13,461 / 15,265 / 7,055 / 8,859，随后实现改动即不再精确）。**引用前请用当前实现重测。**
>
> ⚠️ **结论：跑过 `memory-init` 的工作区，光靠 `--sections` 压不进预算，必须加 `--prune-header`。** 头部那条「此前：…」变更史是全篇最长的单行，归档它才达标。（两者都零 warn；`--prune-header` 把变更史归档到 `memory/reference/`，不受 L5 约束。）
>
> ⚠️ **`--sections` 的节号是「本仓库布局专属」，不是通用常量**：`1,4,6,7` 对应**本工作区那份单体 `MEMORY.md`**（§1 环境 / §4 决策日志 / §6 排障 / §7 当前状态）。
> **换布局就必须改号** —— 例如用 `templates/MEMORY.skeleton.md` 起步的仓库是 §3=ADR 索引、§4=当前状态、§5=维护约定；在骨架布局下照抄 `1,4,6,7`，**实测会把 §4「当前状态与下一步」整节搬出注入层**（而这节恰恰最该留在注入层）。
> **所以：`--sections` 首次务必先看 `--dry-run` 的计划输出（列出每节搬到哪）再 `--apply`。** 这正是 `split` 默认 dry-run 的价值所在。
>
> ⚠️ **迁移会让原本「潜伏」的 ADR 重号浮出水面**：实测本工作区迁移后注入层降到预算内，但 **lint exit 1** —— 因为 `L3` 抓到 `memory/decisions.md` 里 **`ADR-0028` 重复 2 次**。重号在迁移前就存在（`MEMORY.md` 里 `ADR-0028` 定义过两次），只是以前没有人检查它。**迁移后请按 lint 报的行号去重，再跑一次 lint 确认 exit 0**；这是 L3 该干的活，不是迁移的 bug。（**行号会随 `decisions.md` 重新生成而漂移，以 lint 实际输出为准**。）
> **注意去重后要同步补索引行**：实测只改编号会让 L2 立刻报「`ADR-0043` 在 `decisions.md` 但不在 `MEMORY.md`」—— 编号与索引必须一起动。

## 四个脚本

零依赖 ESM，`node >= 18`，全部支持 `--help`（四个都 exit 0）。

**`--root <dir>` 必填**，四个脚本一致：缺省 **exit 2** + 用法提示，**不回退 cwd**。脚本位置由 `import.meta.url` 推导，**不必在根目录下运行**。
**退出码**：`0` 成功 / `1` 校验失败或错误 / `2` 用法错误。**未知参数一律 exit 2。**

> `scripts/_lib.mjs` 是共享内部模块，**不是第五个脚本**，不要当 CLI 调用。

**`--json` 的保证**：给出 `--json` 时 **stdout 是纯 JSON**，可安全 `JSON.parse`（实测：即便存在 error，stdout 仍可解析、stderr 为 0 字节）。**没有 `--json` 时才是人类可读表格。**

### `--json` 字段（实测导出）

三个脚本的顶层字段**故意不统一**，照实写、别「美化」：

| 字段 | lint | split | init |
|---|---|---|---|
| `tool` | `"memory-lint"` | `"memory-split"` | `"memory-init"` |
| `root` | ✅ | ✅ | ✅ |
| `version` | ✅ `1` | ✅ `1` | ❌ 无 |
| `unit` | ✅ `"codepoints"` | ✅ | ❌ 无 |
| `applied` | ❌ | ✅ | ✅ |
| dry-run 标志 | ❌ | `dryRun` | **`dry_run`** ⚠️ |
| 通过标志 | `summary.pass` | `pass` | `ok` |

⚠️ 三处真实差异，**写脚本对接时必须按脚本分别处理**：`dryRun` 与 `dry_run` **命名风格不同**；`init` **没有** `version`/`unit`；通过标志三名各异。

```js
// lint
{ tool, version, root, unit, budget, stats, issues, summary }
// stats   : { unit, agentsChars, memoryChars, injectChars, budget,
//             agentMdPresent, memoryMdPresent, adrHeadingsInMemory,
//             adrIndexRowsInMemory, adrUniqueInMemory, adrInDecisions,
//             adrUniqueInDecisions, sectionCount, refCount, unresolvedRefs, sessionFiles }
// issues[]: { level:"info"|"warn"|"error", id:"L1".."L7", msg }   ← 含 info，通过项也进数组
// summary : { errors, warns, pass }

// split
{ tool, version, root, unit, applied, dryRun,
  preChars, postChars, deltaChars, lostRatio, conservationPass, fidelityPass, missingBlocks,
  adrBlocks, adrAppended, sessionBlocks, sectionBlocks, skeletonAdded, sessions, skipped, pass }
// sessions[]: { filename, dateKind:"iso"|"no-year"|"unparsed" }
// sectionBlocks: number[]（节号，非对象）

// init
{ tool, root, harness, applied, dry_run, actions, protocol_block, notes, ok }
// actions[]      : { path, action }   action ∈ exists|create|keep|create-from-template|…
// protocol_block : { action:"inserted"|"replaced"|"repaired-orphan"|"skip", begin_marker, end_marker }
```

### `memory-lint.mjs` —— 体积与一致性闸门

```bash
node "$SKILL/scripts/memory-lint.mjs" --help
node "$SKILL/scripts/memory-lint.mjs" --root <dir> [--budget <chars>] [--json]
```

| ID | 检查 | 级别 |
|---|---|---|
| L1 | 注入层**码点数**（`AGENTS.md` + `MEMORY.md`）≤ `--budget`（默认 15000） | error |
| L2 | `MEMORY.md` ADR 索引条目数 == `memory/decisions.md` 里 ADR 数 | error |
| L3 | ADR 编号唯一 | error |
| L4 | `MEMORY.md` 与 `memory/` 里的 `§N` 引用可解析 | error |
| L5 | `sessions/` 文件名符合 `YYYY-MM-DD-<harness>-<NNNN>.md`（正则另容忍历史遗留的 `(-\d+)?` 后缀） | warn |
| L6 | `archive/` 中有 >180 天的 `sessions/` 文件未归档 | warn |
| L7 | 被 git 跟踪的 `*.bak-*` 文件 | warn |

**warn 不影响退出码，error 影响。** 这是唯一一个该进 CI / pre-commit 的脚本。

> **单位是码点（codepoint），不是字节、也不是 UTF-16 单元。** 实测真实 `MEMORY.md` = **212537 码点 / 212540 UTF-16 单元 / 341024 字节**（三者互不相等，差值来自非 BMP 字符）；`📐` 这类非 BMP 字符在 UTF-16 下算 2、码点算 1。**要数字就信 `memory-lint.mjs` 的实测输出，别自己用 `String.length` 算。**

### `memory-split.mjs` —— 单体记忆迁移

```bash
node "$SKILL/scripts/memory-split.mjs" --help
node "$SKILL/scripts/memory-split.mjs" --root <dir> [--apply] [--dry-run] [--harness <name>] [--sections <list>] [--json]
```

**默认 `--dry-run`，必须显式 `--apply` 才写盘**（两者同时给出时以 `--dry-run` 为准）。做四件事：

1. 解析 `MEMORY.md` 的 `### ADR-XXXX` 块（§4 / §6）、`### 本次会话已完成（…）` 块（§7）
2. §7 会话块 → `memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md`（`<NNNN>` = 四位序号，`0001` 起；同名占用则递增为 `0002`、`0003`…；日期解析失败用 `0000-00-00` 占位并计入 `skipped`，**正文仍保留**）
3. ADR 块 → 追加进 `memory/decisions.md`（单文件，全文）
4. **码点守恒检查**：迁移前后总码点差 < 2%，超出则报错且不写盘

`--sections 1,6` 可把**整节**迁到 `memory/reference/section-<N>.md`，原处留一行指针。

> ⚠️ **节号随布局而变**（详见「快速开始」）：先用 `--dry-run` 确认每节搬到哪，再 `--apply`。**节号写错的后果是「搬错节」而不是报错**——实测在骨架布局下用 `1,4,6,7` 会把「当前状态与下一步」搬出注入层。
>
> ✅ **`--prune-header` 不触发任何 warn**（实测，落点已修正）：它把文件头的变更史归档为 `memory/reference/<harness>-header-changelog.md` —— `reference/` 不受 L5 命名约束，故 **L5 零告警**：
> ```
> --sections 1,4,6,7 --prune-header → 注入 7,055（未注入协议块）/ 8,859（已注入）  零 warn
> ```
> **它通常是「压进预算」的必要一步**，而非可选项——见「快速开始」的预算对照表。
> 幂等：二次运行不会把指针当变更史再归档一次（已实测逐字节一致）。

**`--harness` 默认是 `unknown`**（注意：与 `init` 的默认值不同），迁移时**务必显式传** `--harness dsh`，否则会得到 `2026-09-26-unknown-0001.md` 这种无名来源的文件。

幂等：重复执行不重复写入。

### `memory-init.mjs` —— 新工作区初始化

```bash
node "$SKILL/scripts/memory-init.mjs" --help
node "$SKILL/scripts/memory-init.mjs" --root <dir> [--harness <name>] [--apply] [--dry-run] [--json]
```

- 建 `memory/{sessions,reference,archive}` + 空的 `decisions.md`
- 在 `AGENTS.md` 内插入/更新**协议块**（marker 包裹，幂等；跑两次结果一致）
- **不覆盖**已存在的 `MEMORY.md`；缺则从 `templates/MEMORY.skeleton.md` 生成
- **`--harness` 默认是 `dsh`**（与 `split` 的 `unknown` 不同）

### `memory-find.mjs` —— 检索助手

```bash
node "$SKILL/scripts/memory-find.mjs" --help
node "$SKILL/scripts/memory-find.mjs" <query> --root <dir> [--history] [--who <file>:<line>] [--limit N]
```

- 默认搜工作树；`<query>` 是**字面匹配，不是正则**（正则元字符会被转义）
- `--history` 搜**全部 git 历史**（`git grep <q> $(git rev-list --all)`）——能捞到已删除/已改写的记忆
- `--who <file>:<line>` 走 `git blame`，回答「这行谁写的」；**给出 `--who` 时 `<query>` 可省略**
- `--limit N` 最多输出 N 条，**默认 200**
- 默认输出：`文件:行:内容`
- `--who` 输出 = git blame porcelain：`^<短sha> (<作者> <日期> <行号>) <该行原文>`，例：
  ```
  ^c01ab0f (tester 2026-09-26 5) 中文行 🎯 用于 blame
  ```
  含短 commit hash、作者、日期、行号四者；中文/emoji 保真
- **退出码**：`0` 有匹配 / `1` 无匹配或出错（含 git 不可用、文件不存在；给可读错误不泄漏调用栈）/ `2` 用法错误

## 日常协议

> 🔒 **最重要的一条：按格式写。** 这套设计「记忆能一直长、注入层不跟着长」**只对可迁移的形态成立**——实测一条 2,897 字符的 ADR 写成 `### ADR-XXXX` 块时只花 **+23 码点**注入预算（整块被抽进 `decisions.md`），**同样内容以散文堆进注入层就会全额占预算**。
> **决策 → `### ADR-XXXX` 块；会话 → §7 的 `### 本次会话已完成（…）` 块。别把大段内容直接写进注入层的散文段。**

### 1. 会话结束（每次都做）

新建 `memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md`（照 `templates/session.template.md`），然后 commit。

- **新建文件，不改旧文件** → 并发安全的关键，两个 AI 同刻收尾也不冲突
- 文件名自带 harness 与序号，天然可溯源，不需要额外的「谁写的」字段
- `<NNNN>` 用 `0001` 起的四位序号即可（`split` 就是这么生成的）；**别把它当全局唯一 ID**——跨日期会重复，唯一性靠「日期 + harness + 序号」
- **撞名时**（同名文件已存在）**递增序号**：`...-0002.md`、`...-0003.md`——始终是规范五段名，**lint L5 零告警**（实测）
- **不要用 `---` 开头**：会话日志不是 frontmatter，`---` 会被误当 YAML 头

### 2. 记一条新决策

```
追加 memory/decisions.md          ← ADR 全文，只追加，不改写历史条目
在 MEMORY.md 的 ADR 索引加一行   ← 编号 | 日期 | 一句话约束 | 指针
```

两处**必须同时改**，否则 lint 的 L2 直接报错。编号连续且**唯一**（L3 会抓重号——本机实测真实事故：`MEMORY.md` 里 `ADR-0028` 定义了两次）。

> **索引行编号写法**：**推荐**裸四位 `0001`；lint 实测**也接受** `ADR-0001`、`1`、带反引号、**区间 `0001-0192`** 等写法。无法识别时会直接给出**行号 + 格式要求**（不会再报成误导性的「不在 `MEMORY.md`」）。
> **区间行**（`| 0001-0192 |（说明）|`）把连续的历史编号段折成一行，展开为集合参与同一 L2 校验——集合语义不变，注入层从 O(条数×行宽) 降为 O(区间数×行宽)。适合折叠**已无导航价值的空标题段**；区间行非四位或起号>止号会得到专属诊断。
>
> ⚠️ **索引行的识别范围 = 「表头 + 其后连续的 `|` 行」**，**lint 不跳过代码块**。所以：索引表要留空，**格式示例必须放在空行之后的代码块里**（表范围之外）。实测反例：**无表头时，连代码块里的 `| 0001 |` 也会被当成真实条目**。

### 3. 改 `MEMORY.md` 前先查并发

```bash
git blame -L <起>,<止> MEMORY.md
```

看到 `Not Committed Yet` = **有人正在改这一行，停手**，别覆盖。这是本技能唯一的人工并发检查点——`sessions/` 靠一会话一文件天然免疫，`decisions.md` 靠只追加天然免疫，只有 `MEMORY.md` 是共享可变文件。

另外：**禁止整体覆盖写 `MEMORY.md`**。必须就地编辑（edit / str_replace），不要 read-全文 → write-全文。

## 检索速查

```bash
# 当前工作树里找
git grep -n "关键词"

# 全历史找（含已被删除/改写的内容）
git grep -n "关键词" $(git rev-list --all)

# 某行是谁、哪次提交引入的
git blame -L 100,140 MEMORY.md

# 哪次提交增删了这个词（决策演进史）
git log -S"关键词" --oneline -- memory/

# 只看某个决策文件的演进
git log --oneline -- memory/decisions.md
```

封装版（省掉记参数）：`node "$SKILL/scripts/memory-find.mjs" "关键词" --history`

## 常见问题与坑

| 坑 | 说明与处置 |
|---|---|
| **沙箱写不了工作区外** | DSH `workspace-write` 只能写会话工作区。所以所有产物（含 `memory/`）都必须落在工作区内；不要设计需要写 `~/.dsh` 或用户目录的方案 |
| **装这个技能本身也写不进 `~/.agents/skills`** | 实测：`workspace-write` 下在 `~/.agents/skills` 建子目录失败 → 安装该技能需**用户授权**，或换一个有写权限的 harness 执行。**技能装不上不影响工作区里已建好的 `memory/` 分层**——它是纯 markdown，任何工具直接读写即可，不依赖技能被安装 |
| **git worktree 不适用** | 实测：worktree 在工作区外则沙箱不可写；放在区内又污染且隔离方向相反（要的是「同一份记忆大家共用」，worktree 给的是「各自独立检出」）。**不要用 worktree 做记忆隔离** |
| **中文保真** | 所有文件读写**显式 UTF-8**。踩过的真实事故是编码不当导致 U+FFFD 替换字符；写入后建议 `git grep` 复读一遍关键词确认没变问号 |
| **Windows CRLF** | markdown 用 LF；`.gitattributes` 建议 `*.md text eol=lf`。CRLF 混入会让 `git blame` 的行归属和 `git grep` 的匹配出现噪音 |
| **`git rev-list --all` 命令行过长** | 历史很长的仓库里 `$(git rev-list --all)` 可能超过 Windows 命令行长度上限；改分批或用 `memory-find.mjs --history` |
| **`MEMORY.md` 是共享可变文件** | 唯一需要人工并发检查的地方，见「日常协议 §3」 |
| **`<NNNN>` 不是唯一 ID** | 跨日期会重复（`...-0001.md`）。别拿它当主键做去重或关联；唯一性靠「日期 + harness + 序号」 |
| **撞名不再产生怪名字** | 已修正：旧版会产 `...-0001-1.md`，现改为**递增序号** `...-0002.md`，L5 零告警。lint 正则仍容忍历史遗留后缀，老仓库不会被误报 |
| **漏传 `--harness`** | `split` 默认 `unknown` → 产物全叫 `...-unknown-0001.md`，来源信息丢失且事后难辨认。**迁移时显式传 `--harness dsh`** |
| **`--root` 漏写** | 四个脚本一律 exit 2，**不会回退到当前目录**。这是故意的安全设计，不是 bug |
| **把 `_lib.mjs` 当脚本调** | 它是共享内部模块，无 CLI。只有四个 `memory-*.mjs` 是入口 |
| **`templates/AGENTS.protocol.md` 缺失** | 它是**运行时依赖**（`init` 读它生成协议块）：缺失或 marker 不全 → **`exit 1` + 指名路径的错误，且在创建 `memory/` 之前失败（无半成品）**。**同步时 `scripts/` 与 `templates/` 必须成对**，只同步 `scripts/` 会踩这个 |
| **ADR 索引与正文不同步** | 两处必须同时改；lint L2 就是防这个 |
| **索引行识别范围** | lint 只解析「表头 + 其后连续 `|` 行」这一段，**不跳过代码块**（实测：无表头时代码块里的 `| 0001 |` 也算） | 索引表留空，格式示例放**空行之后**的代码块 |
| **占位索引行会被当真条目** | 表范围内的占位行没有对应 ADR → L2 报错（全新工作区 `init`→`lint` 即 exit 1） | 骨架已留空表；加了第一条真决策再填 |
| **把检索层内容塞回注入层** | `MEMORY.md` 只放索引不放全文，否则预算立刻再爆一次 |

## 非目标（YAGNI —— 明确不做，别加）

- ❌ 向量检索 / embedding / RAG
- ❌ 数据库（SQLite 等）
- ❌ LLM 调用（自动摘要、自动蒸馏、自动决策）
- ❌ 独立服务器 / daemon
- ❌ git worktree（理由见上表）
- ❌ 依赖任何特定 harness 的 hook 机制（协议块是纯 markdown，谁读都算数）
- ❌ 自动把会话内容总结成决策（**决策必须由人或 AI 显式写**，本技能不做推断）

## 配套文件

| 文件 | 用途 |
|---|---|
| `templates/AGENTS.protocol.md` | 注入 `AGENTS.md` 的协议块（marker 包裹，幂等可更新） |
| `templates/MEMORY.skeleton.md` | 新工作区的 `MEMORY.md` 骨架（ADR 索引表头 / 当前状态 / 高风险必读） |
| `templates/session.template.md` | 会话日志模板（harness / session / date 溯源头） |
| `README.md` | 项目首页 + 面向维护者的设计说明：为什么这么设计、如何扩展、如何回退 |
| `spec.md` | 接口契约 v1（目录布局 / 命令行 / 协议块 / 硬约束） |
| `tests/README.md` | 对抗性测试套件的说明与 findings |
| `LICENSE` | MIT —— 可商用，保留版权声明即可 |