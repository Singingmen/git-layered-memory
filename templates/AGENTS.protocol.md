<!-- git-layered-memory:begin v1 -->
## 记忆系统（git-layered-memory）

> 本区块由 `memory-init.mjs` 自动注入/更新，**幂等**：marker 之间的内容整体替换，marker 之外不动。
> 手工改也可以，下次 `--apply` 会被同版本覆盖；改协议请**升版本号**（`v1` → `v2`）。

### 分层与注入

| 层 | 文件 | 进注入 |
|---|---|---|
| ① 宪法 | 本文件 | ✅ |
| ② 核心 | `MEMORY.md` | ✅（≤ 15000 字符预算） |
| ③ 决策 | `memory/decisions.md` | ❌ 靠检索 |
| ④ 会话 | `memory/sessions/*.md` | ❌ 靠检索 |

注入层越预算 → 每次会话都在为读不动的记忆付 token。**`MEMORY.md` 只放索引和稳定事实，不放全文。**

### 读取协议（每次会话开始）

1. 读 `MEMORY.md` 全文（这是被注入的唯一权威记忆）。
2. 按「高风险必读」表逐条读对应 ADR 正文（`memory/decisions.md`）。
3. 需要历史细节时检索 `memory/sessions/`，**不要**把会话日志读成注入上下文。

### 高风险必读

> 改动下列对象前，**必须先读对应 ADR 全文**——它们记录的是踩过的坑，不是可选项。

| 对象 | 必须读 | 为什么 |
|---|---|---|
| `<路径 / 配置项 / 模块>` | `ADR-XXXX` | `<一句话：不读会怎么翻车>` |
| `<路径 / 配置项 / 模块>` | `ADR-XXXX` | `<同上>` |

（首次初始化时本表只有表头，请按实际填。）

### 写入协议

> 🔒 **第一硬规则：遵守写入格式。** 「记忆能一直长、注入层不跟着长」**只对可迁移的形态成立**。实测：一条 2,897 字符的 ADR 写成 `### ADR-XXXX` 块时只花 **+23 码点**注入预算（整块被抽到 `decisions.md`）；**同样内容以散文堆进注入层，就会全额占预算**。
> **所以：决策 → 写成 `### ADR-XXXX` 块（进 §4/§6）；会话 → 写成 §7 的 `### 本次会话已完成（…）` 块。不要把大段内容直接写进注入层的散文段。**

1. **会话结束** → 新建 `memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md` 并 commit。
   - **新建文件，不改旧文件** —— 这是多 AI 并发安全的关键。
   - `<NNNN>` 是从 `0001` 起的四位序号，**不是唯一 ID**（跨日期会重复），唯一性靠「日期 + harness + 序号」。
   - 若目标名已存在，**递增序号**即可（`...-0002.md`、`...-0003.md`），始终是规范五段名，lint L5 零告警。
   - 文件名不要用 `---` 开头，以免被当成 frontmatter。
   - **内容照下面的最小骨架写**（本工作区没有模板文件，照抄即可；完整模板在技能目录 `$SKILL/templates/session.template.md`）：

     ```markdown
     # 会话日志：<主题一句话>

     | 溯源 | 值 |
     |---|---|
     | harness | `<dsh / codex / workbuddy / …>` |
     | session | `<会话 ID>` |
     | date | `<YYYY-MM-DD HH:MM>` |

     ## 任务
     - 用户要求：…
     ## 做了什么
     - …
     ## 验证（必须实跑，贴关键输出）
     - …
     ## 坑与沉淀
     - **现象** → 根因 → 处置
     ## 遗留与下一步
     - …
     ```
2. **新决策** → 两处同时改，缺一 lint 报错：
   - 在 `MEMORY.md` 里以 **`### ADR-XXXX：<标题>`** 的**块形态**书写（**这是会被迁移的形态**；散文形式不会）
   - 追加 ADR 全文到 `memory/decisions.md`（**只追加，不改写历史条目**）
   - 在 `MEMORY.md` 的 ADR 索引加一行，编号**推荐**裸四位 `0001`（也接受 `ADR-0001` / `1` / 带反引号）。连续的历史编号段可**折叠为区间行** `| 0001-0192 |（说明）|`——展开为集合参与同一校验，注入层按区间数计价，适合折叠已无导航价值的空标题段。该行须落在**索引表范围内**（表头之后的连续 `|` 行）才会被识别；格式示例请放在**空行之后的代码块**里 —— lint **不跳过代码块**，塞在表内的示例会被当成真条目。
   - 编号连续且**唯一**。
3. **禁止整体覆盖写 `MEMORY.md`** —— 必须就地编辑，不要「读全文 → 写全文」。
4. **改 `MEMORY.md` 前先查并发**：

   ```bash
   git blame -L <起>,<止> MEMORY.md
   ```

   出现 `Not Committed Yet` = 有人正在改这一行，**停手**。

### 检索命令

```bash
git grep -n "关键词"                          # 当前工作树
git grep -n "关键词" $(git rev-list --all)    # 全历史（含已删除内容）
git blame -L 100,140 MEMORY.md                # 某行谁写的
git log -S"关键词" --oneline -- memory/        # 决策演进史
```

### 闸门

> ⚠️ **脚本不在本工作区里，而在技能安装目录下**。本工作区只有 `AGENTS.md` / `MEMORY.md` / `memory/`。
> `$SKILL` = **本技能的安装目录**（如 `~/.agents/skills/git-layered-memory`，Windows：`%USERPROFILE%\.agents\skills\git-layered-memory`）。**先设一次**：
> ```bash
> SKILL=~/.agents/skills/git-layered-memory          # bash / Git Bash
> ```
> ```powershell
> $SKILL = "$env:USERPROFILE\.agents\skills\git-layered-memory"    # PowerShell
> ```
> **不要写 `node scripts/memory-lint.mjs`** —— 本工作区没有 `scripts/`，那样必然 `MODULE_NOT_FOUND`。`--root .` 才是「对哪个工作区操作」，与脚本位置无关。

```bash
node "$SKILL/scripts/memory-lint.mjs" --root .
```

exit `0` 健康 / `1` error（体积超预算、ADR 索引与正文不同步、编号重号、`§N` 引用断链）/ `2` 用法错误。
warn（会话文件名不规范、超 180 天未归档、被跟踪的 `*.bak-*`）不影响退出码。
<!-- git-layered-memory:end -->