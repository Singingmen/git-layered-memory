#!/usr/bin/env node
// memory-init.mjs —— 新工作区初始化（spec §2.3）。
// 默认 dry-run；--apply 才写盘。幂等：重复执行结果逐字节一致。
//
// 安全约束（P0）：
//  - --root 必填，绝不回退到 process.cwd()；
//  - 绝不覆盖已存在的 MEMORY.md / decisions.md / 已有会话文件；
//  - 原子写（临时文件 + rename）；
//  - --dry-run 零写入。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT, DEFAULT_HARNESS, MARKER_BEGIN, MARKER_END,
  UsageError, runMain, readTextUtf8OrNull,
  parseArgv, resolveRoot, ensureDir, writeTextUtf8Atomic,
  writeJson, writeHuman, relativeTo,
} from './_lib.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(SCRIPT_DIR, '..', 'templates');

const HELP = `memory-init.mjs —— 初始化分层记忆（git-layered-memory）

用法：
  node memory-init.mjs --root <dir> [--harness <name>] [--apply] [--dry-run] [--json]

参数：
  --root <dir>      工作区根目录（必填。本工具不猜测根目录，避免误写真实记忆文件）
  --harness <name>  会话文件名里的 harness 段，默认 ${DEFAULT_HARNESS}
  --apply           真正写盘（默认只打印计划）
  --dry-run         只打印计划（默认行为；与 --apply 同时出现时失败安全 = 不写）
  --json            以 JSON 输出到 stdout
  --help            显示本帮助

做什么：
  1. 建 memory/{sessions,reference,archive}/ 与空的 memory/decisions.md
  2. 在 AGENTS.md 内插入/更新「协议块」（${MARKER_BEGIN} v1 --> ... ${MARKER_END} -->，幂等）
  3. 缺 MEMORY.md 时从 templates/MEMORY.skeleton.md 生成；**已有则绝不覆盖**

幂等：重复 --apply 结果逐字节一致；孤儿 marker（只有 begin 没有 end）会被修复而非繁殖。

退出码：
  0 成功（含 dry-run）   1 错误   2 用法错误

示例：
  node memory-init.mjs --root . --harness dsh            # 看计划
  node memory-init.mjs --root . --harness dsh --apply    # 落盘
`;

const PROTECTED_NOTE = '> 本区块由 memory-init.mjs 自动注入/更新';

/**
 * 协议块**唯一真相源 = `templates/AGENTS.protocol.md`**。
 *
 * 为什么必须是文件而不是内联字符串（2026-09-26 P0「影子交付物」事故）：
 *   此前协议块是**内联字符串**，而 spec §7 又把 `templates/AGENTS.protocol.md` 列为交付物 ——
 *   结果是「改了模板没有任何效果」，两份内容各自漂移，且**任何 hash/内容一致性检查都发现不了**
 *   （两边各自自洽，没人查"是否真被使用"）。实测：模板 2,405 字符 vs 注入 1,802 字符，
 *   注入版本缺 11 行关键内容（含"写入格式"硬规则与正确的 `$SKILL/scripts/…` 调用写法）。
 *   → 一个交付物只能有一个真相源。
 *
 * 模板缺失时**明确报错**，不静默退回旧内联版本（静默降级正是影子交付物的温床）。
 */
function buildProtocolBlock(harness) {
  const tplPath = path.join(TEMPLATES_DIR, 'AGENTS.protocol.md');
  const tpl = readTextUtf8OrNull(tplPath);
  if (tpl === null) {
    const e = new Error(`协议块模板缺失: ${tplPath}`);
    e.code = 'TEMPLATE_MISSING';
    throw e;
  }
  if (!tpl.includes(MARKER_BEGIN) || !tpl.includes(MARKER_END)) {
    const e = new Error(`协议块模板缺少 marker（应为 ${MARKER_BEGIN} … ${MARKER_END}）: ${tplPath}`);
    e.code = 'TEMPLATE_INVALID';
    throw e;
  }
  // ⚠️ 块**不带行尾结构** —— 行结构的所有权归 upsertProtocolBlock。
  //   若这里补 '\n'，而 upsert 的 tail 又保留了 marker 行的 '\n'，则每次替换净增一个空行
  //   → init 不再幂等（实测 run1 3345 → run2 3346 → run3 3347，永不收敛）。
  return tpl.replaceAll('<harness>', harness).replace(/\s*$/, '');
}

/**
 * 在 AGENTS.md 内插入或替换协议块。
 * - 有完整 begin...end → 整体替换（幂等）
 * - 只有孤立 begin（无 end）→ 从 begin 起替换到文件末尾前，修复而非繁殖
 * - 完全没有 → 追加到文件末尾
 */
export function upsertProtocolBlock(text, block) {
  const beginIdx = text.indexOf(MARKER_BEGIN);
  const endMarker = MARKER_END;
  if (beginIdx !== -1) {
    const endIdx = text.indexOf(endMarker, beginIdx);
    if (endIdx !== -1) {
      // tail 从 **marker 行的下一行** 开始（跳过该行自身的 '\n'），
      // 由本函数**自己补且只补一个 '\n'** —— 块本身不带行尾结构（见 buildProtocolBlock 注释）。
      // 否则「块的 \n + tail 保留的 \n」会让每次替换净增一个空行 → init 不幂等（实测永不收敛）。
      const endLineEnd = text.indexOf('\n', endIdx);
      const tail = endLineEnd === -1 ? '' : text.slice(endLineEnd + 1);
      return { text: text.slice(0, beginIdx) + block + '\n' + tail, action: 'replaced' };
    }
    // 孤儿 begin：只替换「协议块自身」的范围，不能吞掉后面的正文。
    // 启发式：从 begin 起，跳过协议块自己的 `## 记忆系统` 标题，找到下一个 `## ` 顶级章节即为正文起点。
    const afterBegin = text.slice(beginIdx).split('\n');
    let cut = null;
    for (let i = 1; i < afterBegin.length; i++) {
      if (/^##\s+/.test(afterBegin[i]) && !/^##\s*记忆系统/.test(afterBegin[i])) {
        cut = i;
        break;
      }
    }
    if (cut === null) {
      return { text: `${text.slice(0, beginIdx)}${block}\n`, action: 'repaired-orphan' };
    }
    return {
      text: `${text.slice(0, beginIdx)}${block}\n\n${afterBegin.slice(cut).join('\n')}`,
      action: 'repaired-orphan',
    };
  }
  const sep = text.endsWith('\n') ? '\n' : '\n\n';
  return { text: `${text}${sep}${block}\n`, action: 'inserted' };
}

export async function main(argv) {
  const args = parseArgv(argv, {
    boolean: ['apply', 'dry-run', 'json', 'help'],
    value: ['root', 'harness'],
    defaults: { harness: DEFAULT_HARNESS },
  });
  if (args.help) {
    writeHuman(HELP);
    return EXIT.OK;
  }
  if (args.root === undefined) {
    throw new UsageError('缺少必填参数 --root <dir>（本工具不猜测根目录，见 --help）');
  }
  const apply = Boolean(args.apply) && !args['dry-run'];
  const harness = String(args.harness || DEFAULT_HARNESS) || DEFAULT_HARNESS;
  const root = resolveRoot(args.root);

  const agentsPath = path.join(root, 'AGENTS.md');
  const memoryPath = path.join(root, 'MEMORY.md');
  const memoryDir = path.join(root, 'memory');
  const decisionsPath = path.join(memoryDir, 'decisions.md');
  const skeletonPath = path.join(TEMPLATES_DIR, 'MEMORY.skeleton.md');

  const agentsText = readTextUtf8OrNull(agentsPath);
  const existingMemory = readTextUtf8OrNull(memoryPath);
  const existingDecisions = readTextUtf8OrNull(decisionsPath);

  const notes = [];
  const actions = [];

  // 1) 目录
  for (const sub of ['sessions', 'reference', 'archive']) {
    const p = path.join(memoryDir, sub);
    const exists = fs.existsSync(p);
    actions.push({ path: relativeTo(root, p), action: exists ? 'exists' : 'create' });
    if (!exists) notes.push(`将新建目录 memory/${sub}/`);
  }

  // 2) decisions.md（绝不覆盖）
  if (existingDecisions === null) {
    actions.push({ path: 'memory/decisions.md', action: 'create' });
  } else {
    actions.push({ path: 'memory/decisions.md', action: 'keep' });
    notes.push('memory/decisions.md 已存在，保留不动');
  }

  // 3) MEMORY.md（绝不覆盖）
  let skeletonText = null;
  if (existingMemory === null) {
    skeletonText = readTextUtf8OrNull(skeletonPath);
    if (skeletonText === null) {
      skeletonText = `# MEMORY.md —— 项目长期记忆\n\n> 版本：v1.0　|　最近更新：<YYYY-MM-DD>\n\n---\n\n## 0. 项目概览\n\n| 项 | 值 |\n|---|---|\n| 项目目录 | \`${root}\` |\n\n---\n\n## 4. ADR 索引\n\n| 编号 | 日期 | 一句话约束 | 指针 |\n|---|---|---|---|\n\n---\n\n## 7. 当前状态与下一步\n\n### 本次会话已完成（<YYYY-MM-DD> · <主题>）\n\n- <做了什么>\n`;
      notes.push('未找到 templates/MEMORY.skeleton.md，使用内置骨架');
    } else {
      notes.push('将从 templates/MEMORY.skeleton.md 生成 MEMORY.md');
    }
    if (harness && skeletonText) {
      skeletonText = skeletonText.replace(/<harness>/g, harness);
    }
    actions.push({ path: 'MEMORY.md', action: 'create-from-template' });
  } else {
    actions.push({ path: 'MEMORY.md', action: 'keep' });
  }

  // 4) 协议块
  const block = buildProtocolBlock(harness);
  let newAgents = null;
  let blockAction = 'skip';
  if (agentsText === null) {
    newAgents = `# AGENTS.md —— 项目宪法\n\n${block}\n`;
    blockAction = 'create-file';
    actions.push({ path: 'AGENTS.md', action: 'create' });
    notes.push('AGENTS.md 不存在，将新建并注入协议块');
  } else {
    const res = upsertProtocolBlock(agentsText, block);
    blockAction = res.action;
    newAgents = res.text;
    if (agentsText === newAgents) {
      actions.push({ path: 'AGENTS.md', action: 'keep' });
      notes.push('协议块已是最新（幂等：无需改动）');
    } else {
      actions.push({ path: 'AGENTS.md', action: res.action === 'inserted' ? 'insert-protocol-block' : 'update-protocol-block' });
    }
  }

  const plan = {
    tool: 'memory-init',
    root,
    harness,
    applied: apply,
    dry_run: !apply,
    actions,
    protocol_block: { action: blockAction, begin_marker: MARKER_BEGIN, end_marker: MARKER_END },
    notes,
    ok: true,
  };

  if (args.json) {
    writeJson(plan);
  } else {
    const L = [];
    L.push(`memory-init ${apply ? '（--apply）' : '（dry-run，不写盘）'}  root=${root}  harness=${harness}`);
    for (const a of actions) L.push(`  ${a.action.padEnd(20)} ${a.path}`);
    if (agentsText !== null) L.push(`协议块：${blockAction}`);
    for (const n of notes) L.push(`注意：${n}`);
    L.push(apply ? '结果：已写盘' : '结果：未写盘（加 --apply 才写）');
    writeHuman(L.join('\n'));
  }

  if (!apply) return EXIT.OK;

  // ---------- 写盘（只创建缺失项，绝不覆盖） ----------
  ensureDir(memoryDir);
  for (const sub of ['sessions', 'reference', 'archive']) ensureDir(path.join(memoryDir, sub));

  if (existingDecisions === null) {
    writeTextUtf8Atomic(decisionsPath, '# 决策记录（ADR 全文）\n\n> ADR 按编号连续追加；**只追加，不改写历史条目**。\n> 索引在 `MEMORY.md`（两处必须同步，否则 `memory-lint.mjs` 的 L2 报错）。\n');
  }
  if (existingMemory === null && skeletonText !== null) {
    writeTextUtf8Atomic(memoryPath, skeletonText);
  }
  if (newAgents !== null && agentsText !== newAgents) {
    writeTextUtf8Atomic(agentsPath, newAgents);
  }

  if (!args.json) writeHuman('已完成。');
  return EXIT.OK;
}

// 无条件执行 main()，**不用 isMainModule guard**。
//
// 为什么去掉（2026-09-26 事故）：
//   带 guard 时，只要「argv[1] 与 import.meta.url 的路径表示不一致」且判定失败，
//   就会 **exit 0 但什么都不做** —— 「报成功却没干活」是最危险的失效形态
//   （用户以为建好了），而且它在全绿测试下不可见（测试都用真实路径调用）。
//   实测该 guard 曾在安装态（junction）下静默失效。
//
// 去掉的代价 = 0：① 另外三个脚本（lint/split/find）**本来就没有 guard**；
//   ② 全仓没有任何生产代码 import 本模块（guard 的"可被 import"价值是 YAGNI）。
// 收益：任何路径比较都不可能再让 main() 被静默跳过。
runMain(() => main(process.argv.slice(2)));