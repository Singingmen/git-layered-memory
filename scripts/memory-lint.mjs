#!/usr/bin/env node
/**
 * memory-lint —— git-layered-memory 的体积与一致性闸门
 *
 * 用法:
 *   node memory-lint.mjs --root <dir> [--budget <chars>] [--json] [--help]
 *
 * 退出码: 0=通过（warn 不影响）  1=存在 error  2=用法错误
 *
 * 单位约定：全部使用「码点」（codepoint，[...str].length）。
 *   ⚠️ 三种计数互不相等，务必区分（真实 MEMORY.md 实测）：
 *     码点   [...s].length  = 212537  ← 本工具的口径
 *     UTF-16 s.length       = 212540  （3 个 📐 各占 2 个单元）
 *     字节   Buffer.length  = 341024  （UTF-8，中文 3 字节）
 *   要数字请信本工具的 --json 输出，不要用 String.length 或 PowerShell .Length 自己算。
 *
 * 注入集合（显式白名单）: AGENTS.md + MEMORY.md
 * 检索层（不注入，仅一致性检查）: memory/decisions.md, memory/sessions/*
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const DEFAULT_BUDGET = 15000;
const EXIT_OK = 0, EXIT_ERROR = 1, EXIT_USAGE = 2;

const HELP = `memory-lint —— 记忆系统体积与一致性闸门

用法:
  node memory-lint.mjs --root <dir> [选项]

选项:
  --root <dir>       必填。工作区根目录（含 AGENTS.md / MEMORY.md / memory/）
  --budget <chars>   注入层码点预算，默认 ${DEFAULT_BUDGET}
  --json             以 JSON 输出结果
  --help             显示本帮助

退出码:
  0  全部通过（warning 不影响退出码）
  1  存在 error 级问题
  2  用法错误

检查项:
  L1  注入层码点数 (AGENTS.md + MEMORY.md) <= budget
  L2  MEMORY.md 与 memory/decisions.md 的 ADR 集合一致（双向；索引行支持区间 NNNN-NNNN）
  L3  ADR 编号唯一、四位制、无跳号
  L4  §N 与 §N-M 引用可解析（§N 章节必须存在）
  L5  sessions/ 文件名符合 YYYY-MM-DD-<harness>-<NNNN>[-n].md   [warn]
  L6  sessions/ 中 >180 天未归档                              [warn]
  L7  被 git 跟踪的 *.bak-* 文件                              [warn]

单位: 码点（codepoint, [...str].length）。例（真实 MEMORY.md）:
  212537 码点 / 212540 UTF-16 单元 / 341024 字节。
  要数字请信 --json 输出，不要用 String.length 或 PowerShell .Length 自己算。
`;

class UsageError extends Error {}

// ---------------------------------------------------------------- helpers
/** 码点计数（astral-safe） */
function cpLen(s) { let n = 0; for (const _ of s) n++; return n; }

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readUtf8 = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

/**
 * 找一个可写的临时目录。
 * ⚠️ 不能无脑用 os.tmpdir()：受限沙箱里该目录可能不可写，会让 mkdtemp 抛 EPERM
 * 从而**让整个 lint 崩掉**（实测事故）。按候选顺序探测，全部失败则退回 null（调用方降级）。
 */
function pickTmpBase() {
  const cands = [];
  if (process.env.MEMSKILL_TMP) cands.push(process.env.MEMSKILL_TMP);
  cands.push(os.tmpdir());
  cands.push(path.join(process.cwd(), '.memory-lint-tmp'));
  for (const b of cands) {
    try {
      fs.mkdirSync(b, { recursive: true });
      const probe = fs.mkdtempSync(path.join(b, 'probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return b;
    } catch { /* try next */ }
  }
  return null;
}

/**
 * 安全执行 git：本沙箱禁止带管道 stdio 的嵌套子进程（EPERM），
 * 故优先用「文件 FD 重定向」，失败再回退 encoding。任何异常都不抛出。
 * 无可用临时目录时降级为「直接 spawn 且不捕获输出」（git 不可用不算 lint 失败）。
 */
function runGit(args, cwd) {
  const base = pickTmpBase();
  if (!base) {
    try {
      const r = spawnSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
      return { status: r.status, stdout: '' };
    } catch { return { status: null, stdout: '' }; }
  }
  let tmpDir;
  try { tmpDir = fs.mkdtempSync(path.join(base, 'memlint-')); }
  catch { return { status: null, stdout: '' }; }
  const outFile = path.join(tmpDir, 'out.txt');
  const errFile = path.join(tmpDir, 'err.txt');
  try {
    const fdOut = fs.openSync(outFile, 'w');
    const fdErr = fs.openSync(errFile, 'w');
    let r;
    try {
      r = spawnSync('git', args, { cwd, stdio: ['ignore', fdOut, fdErr], windowsHide: true });
    } finally {
      try { fs.closeSync(fdOut); } catch { /* ignore */ }
      try { fs.closeSync(fdErr); } catch { /* ignore */ }
    }
    return { status: r.status, stdout: fs.readFileSync(outFile, 'utf8') };
  } catch {
    try {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
      return { status: r.status, stdout: r.stdout || '' };
    } catch {
      return { status: null, stdout: '' };
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- parsers
/**
 * 收集 ADR 标识。返回 { valid: [{num,id,title,line,malformed:false}], malformed: [...] }
 * 接受 `### ADR-<digits>：标题`；非四位或非纯数字 → malformed。
 */
function collectAdrHeadings(text, where) {
  const valid = [], malformed = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // 标题形如: `### ADR-0001：标题` / `### ADR-0001: 标题` / `### ADR-12345：x`
    // 注意：中日韩冒号 `：` 不是空白字符，故 token 必须按 [^\s：:] 切，否则会吞掉标题。
    const m = /^###\s+(ADR-[^\s：:]*)\s*(?:[：:]\s*(.*))?$/.exec(lines[i]);
    if (!m) continue;
    const token = m[1];
    const dm = /^ADR-(\d{4})$/.exec(token);
    if (dm) {
      valid.push({ num: dm[1], id: token, title: (m[2] || '').trim(), line: i + 1, where });
    } else {
      malformed.push({ token, line: i + 1, where });
    }
  }
  return { valid, malformed };
}

/** 收集 H2 章节号（## N. ...） */
function collectSections(text) {
  const nums = new Set();
  for (const line of text.split('\n')) {
    const m = /^##\s+(\d+)\./.exec(line);
    if (m) nums.add(Number(m[1]));
  }
  return nums;
}

/** 收集 §N 与 §N-M 引用（都解析为章节 N） */
function collectSectionRefs(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const re = /§\s*(\d+)(?:\s*-\s*\d+)?/g;
    let m;
    while ((m = re.exec(lines[i])) !== null) {
      out.push({ raw: m[0], section: Number(m[1]), line: i + 1 });
    }
  }
  return out;
}

/**
 * 收集 ADR 索引表行。
 *
 * 规范写法（split 生成的形态）：
 *     | 0001 | （一句话约束） | 日期 | 状态 |
 *
 * 但**宽容接受**常见变体，避免"格式不对 → 报成'ADR 不在 MEMORY.md'"这种
 * 指向错误方向的诊断（实测踩坑）：
 *     | `ADR-0001` |   反引号 + ADR- 前缀
 *     | ADR-0001 |     ADR- 前缀
 *     | `0001` |       反引号
 *     | 1 |            未补零
 * 编号统一归一为补零四位，与 L3 的口径一致（L3 视 ADR-28 与 ADR-0028 为同一编号）。
 *
 * 返回 { nums:Set<四位字符串>, malformed:[{line,text}] }
 *   malformed = 第一列看起来像 ADR 引用但完全无法解析出编号的行（用于给出**正确**的诊断）。
 */
function collectIndex(text) {
  const nums = new Set();
  const malformed = [];
  let rangeRows = 0;
  const lines = text.split('\n');

  // 先定位「ADR 索引表」的表头行，只在该表范围内解析。
  // 否则真实 MEMORY.md 里大量**无关表格**（如 lib/index.js 的路径表）会被误判为畸形索引行
  // —— 实测过这个假阳性。
  const headerRe = /^\s*\|\s*(编号|ID|No\.?|#)\s*\|/i;
  const ranges = [];
  for (let i = 0; i < lines.length; i++) {
    if (!headerRe.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && /^\s*\|/.test(lines[j])) j++;
    ranges.push([i, j - 1]);
  }
  const inRange = (i) => ranges.some(([a, b]) => i >= a && i <= b);
  const hasIndexTable = ranges.length > 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*\|/.test(line)) continue;
    if (hasIndexTable && !inRange(i)) continue;          // 有索引表则只看它
    if (/^\s*\|\s*[-:|\s]+\|\s*$/.test(line)) continue;   // 分隔行
    const first = line.split('|')[1] ?? '';
    if (headerRe.test(line)) continue;                    // 表头
    if (first.trim() === '') continue;

    const cleaned = first.replace(/[`*_\s]/g, '');
    // 区间行：`| 0001-0192 |（说明）|` —— 折叠历史索引段；展开为集合后参与 L2 双向校验。
    // 宽松捕获 \d{1,4}：给「非四位 / 反向」的区间一个专属诊断（hint），而非通用 malformed 消息。
    const range = /^(\d{1,4})-(\d{1,4})$/.exec(cleaned);
    if (range) {
      if (range[1].length !== 4 || range[2].length !== 4 || Number(range[1]) > Number(range[2])) {
        malformed.push({ line: i + 1, text: line.trim().slice(0, 60),
          hint: `区间行须为 NNNN-NNNN 且起号 ≤ 止号（收到 \`${cleaned}\`）` });
      } else {
        for (let n = Number(range[1]); n <= Number(range[2]); n++) {
          nums.add(String(n).padStart(4, '0'));
        }
        rangeRows++;
      }
      continue;
    }
    const m = /^(?:ADR-?)?(\d{1,4})$/i.exec(cleaned);
    if (m) {
      nums.add(String(Number(m[1])).padStart(4, '0'));
      continue;
    }
    // 只有**看起来确实像 ADR 引用**时才判畸形；普通表格不打扰。
    if (/ADR/i.test(first)) {
      malformed.push({ line: i + 1, text: line.trim().slice(0, 60) });
    } else if (hasIndexTable && inRange(i)) {
      // 已在「编号」表内却解析不出编号 → 一定格式问题，直接指出（避免误导性诊断）
      malformed.push({ line: i + 1, text: line.trim().slice(0, 60) });
    } else if (!hasIndexTable && /`?\d{4}`?\s*\|/.test(line)) {
      // 无表头但首列是裸编号形态（兼容路径）
      const m2 = /(\d{4})/.exec(first);
      if (m2) nums.add(m2[1]);
    }
  }
  return { nums, malformed, rangeRows };
}

/** 兼容旧名（内部使用处已改用 collectIndex） */
function collectIndexNums(text) {
  return collectIndex(text).nums;
}

// ---------------------------------------------------------------- checks
function runChecks(root, budget) {
  const issues = [];
  const add = (level, id, msg, extra) => issues.push({ level, id, msg, ...extra });
  const stats = { unit: 'codepoints' };

  const agentsPath = path.join(root, 'AGENTS.md');
  const memoryPath = path.join(root, 'MEMORY.md');
  const memDir = path.join(root, 'memory');
  const decisionsPath = path.join(memDir, 'decisions.md');
  const sessionsDir = path.join(memDir, 'sessions');

  const agentsExists = isFile(agentsPath);
  const memoryExists = isFile(memoryPath);
  const agentsChars = agentsExists ? cpLen(readUtf8(agentsPath)) : 0;
  const memoryChars = memoryExists ? cpLen(readUtf8(memoryPath)) : 0;
  const injectChars = agentsChars + memoryChars;

  Object.assign(stats, {
    agentsChars, memoryChars, injectChars, budget,
    agentMdPresent: agentsExists, memoryMdPresent: memoryExists,
  });

  // ---- L1 注入层预算（显式白名单；缺 AGENTS.md 为 warn，不是 error）----
  if (!memoryExists) add('error', 'L1', `缺少 MEMORY.md: ${memoryPath}`);
  if (!agentsExists) add('warn', 'L1', `缺少 AGENTS.md（注入层仅计 MEMORY.md）`);
  if (injectChars > budget) {
    add('error', 'L1',
      `注入层 ${injectChars} 码点 超出预算 ${budget}（${(injectChars / budget).toFixed(2)}x，超 ${injectChars - budget}）`,
      { actual: injectChars, budget });
  } else {
    add('info', 'L1', `注入层 ${injectChars} / ${budget} 码点`);
  }

  // ---- ADR 收集 ----
  const memText = memoryExists ? readUtf8(memoryPath) : '';
  const mem = collectAdrHeadings(memText, 'MEMORY.md');
  const decText = isFile(decisionsPath) ? readUtf8(decisionsPath) : null;
  const dec = decText === null ? { valid: [], malformed: [] } : collectAdrHeadings(decText, 'memory/decisions.md');

  const memIdx = collectIndex(memText);
  const memNums = new Set([...mem.valid.map(a => a.num), ...memIdx.nums]);
  const decNums = new Set(dec.valid.map(a => a.num));
  Object.assign(stats, {
    adrHeadingsInMemory: mem.valid.length,
    adrIndexRowsInMemory: memIdx.nums.size,
    adrUniqueInMemory: memNums.size,
    adrInDecisions: dec.valid.length,
    adrUniqueInDecisions: decNums.size,
    adrIndexMalformed: memIdx.malformed.length,
    adrIndexRangeRows: memIdx.rangeRows,
  });

  // ---- L2 双向集合一致 ----
  // 先报"索引行格式无法识别"：否则下面会把格式问题误报成"ADR 不在 MEMORY.md"，
  // 把排查方向指反（实测踩坑）。
  for (const bad of memIdx.malformed) {
    add('error', 'L2',
      `ADR 索引行无法识别（MEMORY.md 第 ${bad.line} 行）: ${bad.text} —— `
      + (bad.hint
        ? bad.hint
        : `索引表第一列须为编号，推荐裸四位 \`| 0001 |\`（也接受 \`ADR-0001\` / \`1\` / 带反引号 / 区间 \`0001-0192\`）`));
  }

  if (decText === null) {
    if (memNums.size > 0) {
      add('error', 'L2', `MEMORY.md 有 ${memNums.size} 个 ADR，但 memory/decisions.md 不存在（全文无处安放）`);
    } else {
      add('warn', 'L2', `memory/decisions.md 不存在（尚无 ADR，可接受）`);
    }
  } else {
    const onlyMem = [...memNums].filter(n => !decNums.has(n)).sort();
    const onlyDec = [...decNums].filter(n => !memNums.has(n)).sort();
    for (const n of onlyMem) add('error', 'L2', `ADR-${n} 在 MEMORY.md 但不在 decisions.md`);
    for (const n of onlyDec) add('error', 'L2', `ADR-${n} 在 decisions.md 但不在 MEMORY.md`);
    if (onlyMem.length === 0 && onlyDec.length === 0) {
      add('info', 'L2', `ADR 集合一致（${memNums.size} 条）`);
    }
  }

  // ---- L3 编号唯一 / 四位制 / 跳号 ----
  for (const m of [...mem.malformed, ...dec.malformed]) {
    add('error', 'L3', `${m.where} L${m.line}: ADR 编号非四位数字格式（${m.token}）`);
  }
  const dupCheck = (list, where) => {
    const byNum = new Map();
    for (const a of list) {
      if (!byNum.has(a.num)) byNum.set(a.num, []);
      byNum.get(a.num).push(a);
    }
    for (const [num, arr] of byNum) {
      if (arr.length > 1) {
        add('error', 'L3', `${where} 中 ADR-${num} 重复 ${arr.length} 次（行: ${arr.map(x => x.line).join(', ')}）`,
          { adr: `ADR-${num}`, lines: arr.map(x => x.line) });
      }
    }
    return byNum;
  };
  dupCheck(mem.valid, 'MEMORY.md');
  dupCheck(dec.valid, 'memory/decisions.md');

  // 跳号（在所有文件中联合看）
  const allNums = [...new Set([...memNums, ...decNums])].map(Number).sort((a, b) => a - b);
  if (allNums.length > 1) {
    const gaps = [];
    for (let i = allNums[0]; i <= allNums[allNums.length - 1]; i++) {
      if (!allNums.includes(i)) gaps.push(String(i).padStart(4, '0'));
    }
    if (gaps.length) add('warn', 'L3', `ADR 编号跳号/缺失: ${gaps.join(', ')}（gap）`);
  }
  // 顺序不升序 —— 仅提示，不判错（真实文件 0011,0012 后才 0010,0009）
  const seenOrder = mem.valid.map(a => Number(a.num));
  const isAsc = seenOrder.every((v, i) => i === 0 || seenOrder[i - 1] <= v);
  if (!isAsc) add('info', 'L3', 'ADR 在文件中非升序排列（允许，不作判错）');

  // ---- L4 §N / §N-M 引用可解析 ----
  const sections = collectSections(memText);
  stats.sectionCount = sections.size;
  const refs = [...collectSectionRefs(memText)];
  if (decText) refs.push(...collectSectionRefs(decText));
  const dangling = refs.filter(r => !sections.has(r.section));
  for (const r of dangling) {
    add('error', 'L4', `引用 ${r.raw} 指向不存在的章节 §${r.section}（行 L${r.line}）`, { ref: r.raw, line: r.line });
  }
  stats.refCount = refs.length;
  stats.unresolvedRefs = dangling.length;
  if (refs.length && dangling.length === 0) add('info', 'L4', `${refs.length} 处 § 引用全部可解析`);

  // ---- L5 / L6 sessions 命名与归档（warn）----
  if (isDir(sessionsDir)) {
    // 允许可选的碰撞后缀 `-<n>`：并发写入时同名碰撞是正常工况，
    // split 会产生 `...-0001-1.md`。对正常工况报警会训练人们忽略 warn。
    const NAME_RE = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}(-\d+)?\.md$/;
    const files = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.md'));
    stats.sessionFiles = files.length;
    const cutoff = Date.now() - 180 * 24 * 3600 * 1000;
    for (const f of files) {
      if (!NAME_RE.test(f)) {
        add('warn', 'L5', `sessions/${f} 命名不符合 YYYY-MM-DD-<harness>-<NNNN>.md`);
      }
      const m = /^(\d{4})-(\d{2})-(\d{2})-/.exec(f);
      if (m) {
        const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
        if (Number.isFinite(t) && t < cutoff) {
          add('warn', 'L6', `sessions/${f} 超过 180 天未归档（应移入 memory/archive/）`);
        }
      }
    }
  }

  // ---- L7 被 git 跟踪的 *.bak-*（warn）----
  const gr = runGit(['-C', root, 'ls-files'], root);
  if (gr.status === 0) {
    const baks = gr.stdout.split('\n').map(l => l.trim()).filter(l => l && /\.bak-/.test(l));
    for (const b of baks) add('warn', 'L7', `被 git 跟踪的备份文件: ${b}`);
    stats.trackedBaks = baks.length;
  }

  return { issues, stats };
}

// ---------------------------------------------------------------- render
function render(res, budget) {
  const { issues, stats } = res;
  const errors = issues.filter(i => i.level === 'error');
  const warns = issues.filter(i => i.level === 'warn');
  const info = issues.filter(i => i.level === 'info');
  const L = [];
  L.push('memory-lint —— 记忆系统闸门');
  L.push('─'.repeat(60));
  L.push(`注入层: AGENTS.md ${stats.agentsChars} + MEMORY.md ${stats.memoryChars} = ${stats.injectChars} 码点（预算 ${budget}）`);
  L.push(`ADR: MEMORY.md 唯一 ${stats.adrUniqueInMemory} / decisions.md 唯一 ${stats.adrUniqueInDecisions}`);
  L.push(`引用: ${stats.refCount ?? 0} 处，未解析 ${stats.unresolvedRefs ?? 0}`);
  if (stats.sessionFiles !== undefined) L.push(`sessions/: ${stats.sessionFiles} 个文件`);
  L.push('─'.repeat(60));
  for (const i of info) L.push(`  ok    [${i.id}] ${i.msg}`);
  for (const w of warns) L.push(`  warn  [${w.id}] ${w.msg}`);
  for (const e of errors) L.push(`  ERROR [${e.id}] ${e.msg}`);
  L.push('─'.repeat(60));
  L.push(`${errors.length} error / ${warns.length} warn / ${info.length} info`);
  L.push(errors.length === 0 ? '结论: PASS' : '结论: FAIL');
  return L.join('\n');
}

// ---------------------------------------------------------------- main
function parseArgs(argv) {
  const out = { root: null, budget: DEFAULT_BUDGET, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--root') out.root = argv[++i];
    else if (a.startsWith('--root=')) out.root = a.slice(7);
    else if (a === '--budget') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--budget 需要正数`);
      out.budget = n;
    } else if (a.startsWith('--budget=')) {
      const n = Number(a.slice(9));
      if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--budget 需要正数`);
      out.budget = n;
    } else throw new UsageError(`未知参数: ${a}`);
  }
  return out;
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`用法错误: ${e.message}\n\n${HELP}`); process.exit(EXIT_USAGE); }
    throw e;
  }
  if (args.help) { process.stdout.write(HELP); process.exit(EXIT_OK); }
  if (!args.root) {
    process.stderr.write(`用法错误: --root 为必填（不接受默认值，避免误改真实记忆文件）\n\n${HELP}`);
    process.exit(EXIT_USAGE);
  }
  const root = path.resolve(args.root);
  if (!isDir(root)) { process.stderr.write(`用法错误: --root 不是目录: ${root}\n`); process.exit(EXIT_USAGE); }

  const res = runChecks(root, args.budget);
  const errors = res.issues.filter(i => i.level === 'error');

  if (args.json) {
    process.stdout.write(JSON.stringify({
      tool: 'memory-lint', version: 1, root, unit: 'codepoints', budget: args.budget,
      stats: res.stats, issues: res.issues,
      summary: {
        errors: errors.length,
        warns: res.issues.filter(i => i.level === 'warn').length,
        pass: errors.length === 0,
      },
    }, null, 2) + '\n');
  } else {
    process.stdout.write(render(res, args.budget) + '\n');
  }
  process.exit(errors.length === 0 ? EXIT_OK : EXIT_ERROR);
}

main();