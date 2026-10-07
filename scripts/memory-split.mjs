#!/usr/bin/env node
/**
 * memory-split —— 单体记忆迁移（MEMORY.md → 分层结构）
 *
 * 用法:
 *   node memory-split.mjs --root <dir> [--apply] [--dry-run] [--harness <name>] [--json] [--help]
 *
 * 默认（不带 --apply）为 dry-run，绝不写盘。
 * `--apply` 与 `--dry-run` 同时给出 → 安全优先，按 dry-run 处理（不写）。
 *
 * 退出码: 0=成功（含 dry-run）  1=守恒闸门不通过或错误  2=用法错误
 *
 * 迁移范围（lead 裁决 F1）: §1 + §4 + §6 + §7
 *   §4/§6 的 `### ADR-XXXX：` 块 → memory/decisions.md
 *   §7 的 `### 本次会话已完成（…）` 块 → memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md
 *
 * 单位: 码点（codepoint, [...str].length）。
 *
 * 关键不变量:
 *   - 忠实内容零丢失（每个 ADR / 每个会话正文都必须在某个产物中原样出现）
 *   - 全库码点守恒 < 2%（兜底闸门）
 *   - 幂等：重复 --apply 不产生重复内容、文件集稳定
 *   - 重复编号（ADR-0028 双胞胎）两块都保留，绝不覆盖
 */
import fs from 'node:fs';
import path from 'node:path';

const EXIT_OK = 0, EXIT_ERROR = 1, EXIT_USAGE = 2;
const DEFAULT_HARNESS = 'unknown';
const CONSERVATION_TOLERANCE = 0.02;

const HELP = `memory-split —— 单体记忆迁移（MEMORY.md → 分层结构）

用法:
  node memory-split.mjs --root <dir> [选项]

选项:
  --root <dir>        必填。工作区根目录
  --apply             真正写盘（默认仅 dry-run）
  --dry-run           只分析不写盘（默认行为；与 --apply 同时给出时以本项为准）
  --harness <name>    会话文件名里的 harness 标识，默认 ${DEFAULT_HARNESS}
  --sections <list>   额外把整节迁到 memory/reference/，逗号分隔（如 1,6）
                      每节写成 memory/reference/section-<N>.md，原处留一行指针
  --prune-header      把文件头部那段「版本行 / 最近更新 / 此前：…」变更史
                      迁到 memory/sessions/，头部只留一行当前版本指针
                      （该内容是会话级历史，不该常驻注入层）
  --json              以 JSON 输出
  --help              显示本帮助

退出码:
  0  成功（含 dry-run）
  1  守恒闸门不通过，或发生错误
  2  用法错误

迁移内容:
  §4 / §6 的 ### ADR-XXXX：…      → memory/decisions.md（单文件，全文）
  §7 的 ### 本次会话已完成（…）    → memory/sessions/YYYY-MM-DD-<harness>-<NNNN>.md
  --sections 指定的整节            → memory/reference/section-<N>.md
  在 §4 插入 ADR 索引骨架（含「一句话约束」列，留空待人工提炼）

单位: 码点。守恒闸门: 只对「内容丢失（收缩）」判失败；增长不算失败。
`;

class UsageError extends Error {}

// ---------------------------------------------------------------- utils
function cpLen(s) { let n = 0; for (const _ of s) n++; return n; }
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const readUtf8 = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

/** 原子写: 临时文件 + rename */
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + `.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, Buffer.from(text, 'utf8'));
  fs.renameSync(tmp, file);
}

/** 递归收集 root 下所有 .md 文件（跳过 .git / node_modules / _build） */
function walkMd(root, base = root, out = []) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(root, e.name);
    if (e.isDirectory()) walkMd(p, base, out);
    else if (e.isFile() && /\.md$/i.test(e.name)) out.push(path.relative(base, p));
  }
  return out;
}

function totalCodepoints(root) {
  let total = 0;
  for (const rel of walkMd(root)) {
    try { total += cpLen(countable(root, rel)); } catch { /* ignore */ }
  }
  return total;
}

/**
 * 用于「体积记账」的文本：**先归一换行再数**。
 *
 * 为什么必须归一：CRLF→LF 是换行风格统一，不是内容增删。
 * 若不归一，混合换行的文档在迁移后会被记成"收缩 2.857%"从而被闸门拒绝写盘
 * （实测 05-encoding 用例）。体积闸门关心的是「有没有丢内容」，不是「换行符长什么样」。
 *
 * 注意：这与「逐块保真」不冲突 —— 保真核对比的是归一后的正文是否原样出现。
 */
function countable(root, rel) {
  return normalizeEol(readUtf8(path.join(root, rel)));
}

/**
 * 围栏感知的标题扫描。
 *
 * 关键：围栏必须「成对」才生效。
 * 未闭合的孤立围栏（奇数个）一律忽略，绝不让它把后续内容整体隐藏
 * —— 这是「一个未配对 ``` 吞掉全部后续章节」事故的修复。
 *
 * 支持 ``` 与 ~~~，允许行首缩进，忽略 info string。
 */
function scanHeadings(text) {
  // 统一换行：CRLF / 单独 CR / LF 全部归一为 LF 再解析。
  // 否则行尾的 \r 会让 /^(#{2,4})\s+(.*)$/ 的 $ 失配（\r 不是 \s 的终止），
  // 导致 CRLF 文档"一节都识别不出来"。
  const lines = text.replace(/\r\n?/g, '\n').split('\n');

  // 1) 收集所有围栏切换行号
  const fences = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fences.push(i);
  }
  // 2) 成对配对（第 1-2、3-4…）；落单的最后一个忽略
  const hidden = [];  // [start, end] 闭区间
  for (let k = 0; k + 1 < fences.length; k += 2) {
    hidden.push([fences[k], fences[k + 1]]);
  }
  const inHidden = (i) => hidden.some(([s, e]) => i > s && i < e);

  // 3) 扫描标题
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    if (inHidden(i)) continue;
    const m = /^(#{2,4})\s+(.*)$/.exec(lines[i]);
    if (m) heads.push({ level: m[1].length, text: m[2].trim(), line: i });
  }
  return { heads, lines };
}

/** 下一个 level<=maxLevel 的标题行号（用作块边界），无则文件末 */
function blockEnd(heads, fromLine, maxLevel = 3, totalLines) {
  for (const h of heads) {
    if (h.line > fromLine && h.level <= maxLevel) return h.line - 1;
  }
  return totalLines - 1;
}

/**
 * 把块的结束行回退到最后一个**非空行**。
 *
 * 原因：块边界取到"文件末"时会吞掉文件自身的尾部空行；
 * 切走这些行会让 MEMORY.md 少一个换行（实测 -1 字符 = 守恒用例失败）。
 * 尾部空行属于"文件级填充"，不属于块内容。
 */
function trimBlockEnd(lines, start, end) {
  let e = end;
  while (e > start && lines[e].trim() === '') e--;
  return e;
}

// ---------------------------------------------------------------- 解析
/**
 * 抽取 ADR 块。
 * 边界规则（lead 裁决坑 1）：到「下一个 level<=3 的标题」为止，h4 属于 ADR 内部。
 */
function findAdrBlocks(text) {
  const { heads, lines } = scanHeadings(text);
  const total = lines.length;
  const out = [];
  for (const h of heads) {
    const m = /^(ADR-\d{4})\s*[：:]?\s*(.*)$/.exec(h.text);
    if (!m || h.level !== 3) continue;
    const rawEnd = blockEnd(heads, h.line, 3, total);
    const end = trimBlockEnd(lines, h.line, rawEnd);   // 不吞尾部空行
    out.push({
      num: m[1].slice(4),
      id: m[1],
      title: m[2].trim(),
      start: h.line,
      end,
      body: lines.slice(h.line, end + 1).join('\n'),
    });
  }
  return out;
}

/** 抽取会话块（只认 `### 本次会话已完成（…）`） */
function findSessionBlocks(text) {
  const { heads, lines } = scanHeadings(text);
  const total = lines.length;
  const out = [];
  for (const h of heads) {
    if (h.level !== 3) continue;
    const m = /^本次会话已完成\s*[（(]\s*(.*?)\s*[）)]\s*$/.exec(h.text);
    if (!m) continue;
    const rawEnd = blockEnd(heads, h.line, 3, total);
    const end = trimBlockEnd(lines, h.line, rawEnd);   // 不吞尾部空行
    out.push({
      label: m[1],
      start: h.line,
      end,
      body: lines.slice(h.line, end + 1).join('\n'),
    });
  }
  return out;
}

/** 抽取整节（## N. … 到下一个 ## 之前）。携带逐行副本，便于剔除已迁移子块。 */
function findSectionBlocks(text, wanted) {
  const { heads, lines } = scanHeadings(text);
  const total = lines.length;
  const out = [];
  for (const h of heads) {
    if (h.level !== 2) continue;
    const m = /^(\d+)\./.exec(h.text);
    if (!m) continue;
    const num = Number(m[1]);
    if (!wanted.includes(num)) continue;
    const end = blockEnd(heads, h.line, 2, total);
    const seg = lines.slice(h.line, end + 1);
    // 幂等关键：**已是「指针小节」的节不再迁移**。
    // 否则二次运行会把指针本身当作节内容搬走，导致 MEMORY.md 反复变化、reference 被覆盖成指针。
    const isPointer = seg.some(l => /本节目录已迁至\s*`?memory\/reference\/section-/.test(l));
    if (isPointer) continue;
    out.push({
      num, start: h.line, end,
      body: lines.slice(h.line, end + 1).join('\n'),
      seg,   // 逐行副本，供剔除子块用
    });
  }
  return out;
}

/**
 * 渲染整节产物 —— **必须剔除已单独迁移的子块**（ADR 块 / 会话块）。
 *
 * 若不剔除，同一份 ADR 会同时出现在 decisions.md 和 reference/section-6.md，
 * 会话块同时出现在 sessions/ 与 reference/section-7.md：
 *   - 检索同一件事命中两处，两处各自漂移
 * 这正是分层要消灭的形态（lead 裁决 F2「内容哈希逐块」）。
 *
 * @param section  findSectionBlocks 的产物
 * @param innerRanges  已迁移子块的全局行区间 [{start,end}]
 */
function renderSection(section, innerRanges = []) {
  const kept = [];
  for (let k = 0; k < section.seg.length; k++) {
    const globalLine = section.start + k;
    if (innerRanges.some(r => globalLine >= r.start && globalLine <= r.end)) continue;
    kept.push(section.seg[k]);
  }
  // 不做 strip / 不压缩空行：任何修剪都是净丢失字符，会触发守恒误报，也破坏"逐字保真"。
  const body = kept.join('\n');
  return body.endsWith('\n') ? body : body + '\n';
}

/** 从会话标签中解析日期 */
function parseDate(label) {
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(label);
  if (iso) return { date: `${iso[1]}-${iso[2]}-${iso[3]}`, kind: 'iso' };
  const short = /(\d{2})-(\d{2})/.exec(label);
  if (short) return { date: `0000-${short[1]}-${short[2]}`, kind: 'no-year', raw: short[0] };
  return { date: null, kind: 'unparsed' };
}

// ---------------------------------------------------------------- 主流程
/** 归一换行：CRLF / 孤立 CR → LF。所有解析与写盘都基于归一后的文本。 */
const normalizeEol = (s) => s.replace(/\r\n?/g, '\n');

/**
 * 路径统一为 POSIX 形式（正斜杠）。
 * 所有「路径比较」必须走这里 —— 否则 Windows 下 path.relative() 的反斜杠
 * 与模板里的正斜杠永不相等，会让集合排除失效（实测导致守恒闸门惰性）。
 */
const toPosix = (p) => String(p).split('\\').join('/');

function analyze(root, harness, wantedSections = [], pruneHeader = false) {
  let headerShortLine = null;
  const memoryPath = path.join(root, 'MEMORY.md');
  if (!isFile(memoryPath)) {
    return { error: `找不到 MEMORY.md: ${memoryPath}` };
  }
  // 归一换行后再解析与重建，保证 CRLF / 混合换行的文档与 LF 文档行为一致，
  // 且产物中不残留 \r。
  const original = normalizeEol(readUtf8(memoryPath));
  const lines = original.split('\n');

  const adrBlocks = findAdrBlocks(original);
  const sessBlocks = findSessionBlocks(original);
  const sectionBlocks = wantedSections.length ? findSectionBlocks(original, wantedSections) : [];
  // 已单独迁移的子块区间（ADR + 会话块）——整节产物必须剔除它们，避免 100% 重复
  const innerRanges = [
    ...adrBlocks.map(a => ({ start: a.start, end: a.end })),
    ...sessBlocks.map(s => ({ start: s.start, end: s.end })),
  ];

  // 去重键：编号 + 正文（保证 ADR-0028 双胞胎都保留，且重复 apply 不重复追加）
  const adrKeys = new Set();
  const adrs = [];
  for (const a of adrBlocks) {
    const key = a.id + '\u0000' + a.body;
    if (adrKeys.has(key)) continue;   // 同一块重复出现（幂等）
    adrKeys.add(key);
    adrs.push(a);
  }

  // 会话文件命名: YYYY-MM-DD-<harness>-<NNNN>.md
  // ⚠️ 关键：必须避开【磁盘上已存在的文件】，而不只是本次批次内去重。
  // 否则同名会被判为"已存在 → 幂等跳过"，而块又已从 MEMORY.md 切除 → 静默数据丢失。
  const sessionsDir = path.join(root, 'memory', 'sessions');
  const onDisk = new Set(isDir(sessionsDir) ? fs.readdirSync(sessionsDir) : []);
  // 内容级去重索引：body → 已存在的文件名。
  // 幂等必须按【内容】判定，不能按【文件名】判定 ——
  // 否则新内容撞上同名文件会被误判为"已存在"而跳过写入（块已切除 → 静默丢失）。
  const bodyIndex = new Map();
  if (isDir(sessionsDir)) {
    for (const f of onDisk) {
      if (!/\.md$/.test(f)) continue;
      try {
        const t = readUtf8(path.join(sessionsDir, f)).replace(/\s*$/, '');
        if (!bodyIndex.has(t)) bodyIndex.set(t, f);
      } catch { /* ignore */ }
    }
  }
  const usedNames = new Set();
  const sessions = [];
  const skipped = [];
  let seq = 0;
  for (const s of sessBlocks) {
    const p = parseDate(s.label);
    const bodyKey = s.body.replace(/\s*$/, '');
    // ① 内容已存在 → 真幂等：复用该文件，不再写
    if (bodyIndex.has(bodyKey)) {
      sessions.push({ ...s, filename: bodyIndex.get(bodyKey), dateKind: p.kind, parsedDate: p.date, alreadyPresent: true });
      continue;
    }
    // ② 新内容 → 必须找一个【磁盘与本批次都未占用】的名字，确保一定会被写入。
    // 冲突时**递增序号**（-0002、-0003…），而不是追加 `-N` 后缀：
    // 追加后缀会造出 `…-0001-1.md`，既违反 spec 的 YYYY-MM-DD-<harness>-<NNNN>.md、
    // 又会让 lint 的 L5 对 split 自己产出的文件报警（split 与 lint 契约必须一致）。
    // 关键：候选名必须每次都重新带上「本批次已用」检查，否则两轮同日期块会撞名。
    let candidateSeq = seq;
    let base;
    let finalName;
    for (;;) {
      candidateSeq += 1;
      base = p.date
        ? `${p.date}-${harness}-${String(candidateSeq).padStart(4, '0')}`
        : `0000-00-00-${harness}-${String(candidateSeq).padStart(4, '0')}`;
      finalName = `${base}.md`;
      if (!onDisk.has(finalName) && !usedNames.has(finalName)) break;
    }
    seq = candidateSeq;
    usedNames.add(finalName);
    sessions.push({ ...s, filename: finalName, dateKind: p.kind, parsedDate: p.date, alreadyPresent: false });
    if (p.kind === 'no-year') skipped.push({ label: s.label, reason: `缺年份（按 ${p.date} 归位）` });
  }

  // 需要切除的行区间（ADR 块 + 会话块 + 整节）——并集，避免重叠重复切
  const cut = new Set();
  for (const a of adrs) for (let i = a.start; i <= a.end; i++) cut.add(i);
  for (const s of sessions) for (let i = s.start; i <= s.end; i++) cut.add(i);
  for (const s of sectionBlocks) for (let i = s.start; i <= s.end; i++) cut.add(i);

  // --prune-header：把「版本行 / 最近更新 / 此前：…」变更史迁出注入层。
  // 该段是会话级历史，是 6.6k 码点的最大单块，且与 sessions/ 重复。
  let headerArchived = null;
  if (pruneHeader) {
    // 头部 = 第一个 `## N.` 之前的所有行
    let firstSec = lines.findIndex(l => /^##\s+\d+\./.test(l));
    if (firstSec < 0) firstSec = lines.length;
    const head = lines.slice(0, firstSec);
    // 认出版本行：以 `> 版本` 或 `> 版本：` 开头的那一行（可能极长）
    const vIdx = head.findIndex(l => /^>\s*版本[:：]/.test(l) || /^>\s*版本\s/.test(l));
    if (vIdx >= 0) {
      const versionLine = head[vIdx];
      // 保留 `> 版本：vX.Y` 前缀（到第一个 `|` 或 `（` 为止），其余归档
      const ARCHIVE_NAME = `${harness}-header-changelog.md`;
      const ARCHIVE_REL = `memory/reference/${ARCHIVE_NAME}`;
      const m = /^>\s*(版本[:：]\s*[^\s|（(]+)/.exec(versionLine);
      const shortLine = m
        ? `> ${m[1]}　|　完整变更史见 \`${ARCHIVE_REL}\``
        : `> 版本：见 \`${ARCHIVE_REL}\``;
      // 幂等：若归档已存在（说明此前已 prune 过），
      //   - 去重键 = 版本行结尾特征；若该行是「已 prune 的短行」则不再归档，
      //     否则会把短行自己再归档一遍（实测：二次运行把 81 字符的指针写进归档，覆盖真正的 6.4k 变更史）。
      const alreadyPruned = /完整变更史见|变更史见 memory\//.test(versionLine);
      if (!alreadyPruned) {
        headerArchived = {
          filename: ARCHIVE_NAME,
          body: '# 头部变更史归档（原 MEMORY.md 版本行）\n\n' + versionLine + '\n',
          savedChars: cpLen(versionLine) - cpLen(shortLine),
        };
        cut.add(vIdx);
        headerShortLine = shortLine;
      }
    }
  }

  const keptLines = lines.filter((_, i) => !cut.has(i));
  // 把短版本行插回头部（在标题之后）。
  // 幂等关键：若头部已存在等价短行，则**不再插入** ——
  // 否则每跑一次就多一个空行，MEMORY.md 永远在变（实测 456→457→458…）。
  if (headerShortLine) {
    const already = keptLines.some(l => l.trim() === headerShortLine.trim());
    if (!already) {
      const at = keptLines.findIndex(l => /^#\s/.test(l));
      const insertAt = at >= 0 ? at + 1 : 0;
      // 先吃掉紧随标题的连续空行，再统一插入「一个空行 + 短行」，保证结果稳定
      let j = insertAt;
      while (j < keptLines.length && keptLines[j].trim() === '') j++;
      keptLines.splice(insertAt, j - insertAt, '', headerShortLine);
    }
  }

  // 插入 ADR 索引骨架（幂等：marker 存在则跳过）——**必须在插入整节指针之前做**，
  // 因为骨架会让行号偏移，之后再插指针会覆盖掉它。
  // 注意：骨架是【净增】内容。守恒闸门因此只对「收缩（内容丢失）」判失败。
  const MARKER = '<!-- ADR 索引骨架 -->';
  let skeletonAdded = false;
  const workLines = keptLines.slice();
  if (adrs.length > 0 && !workLines.join('\n').includes(MARKER) && !/一句话约束/.test(workLines.join('\n'))) {
    const nums = [...new Set(adrs.map(a => a.num))].sort();
    const rows = nums.map(n => `| ${n} | （待人工提炼） | | |`).join('\n');
    const block = [
      MARKER,
      '',
      '### ADR 索引（完整理由见 memory/decisions.md）',
      '',
      '| 编号 | 一句话约束 | 日期 | 状态 |',
      '|---|---|---|---|',
      rows,
      '',
    ];
    const idx4 = workLines.findIndex(l => /^##\s+4\./.test(l));
    if (idx4 >= 0) workLines.splice(idx4 + 1, 0, '', ...block);
    else workLines.push('', ...block);
    skeletonAdded = true;
  }

  // 为迁走的整节插入「指针」小节（保持文档可导航 + lint 的 §N 引用仍可解析）
  for (const s of sectionBlocks) {
    const titleM = /^##\s+\d+\.\s*(.*)$/.exec(lines[s.start]);
    const title = titleM ? titleM[1].trim() : `§${s.num}`;
    const stubTitle = `## ${s.num}. ${title}`;
    if (workLines.some(l => l.trim() === stubTitle.trim())) continue;  // 幂等
    const pointer = [
      stubTitle,
      '',
      `> 本节目录已迁至 \`memory/reference/section-${s.num}.md\`。按需检索：打开该文件，或 \`git grep\`。`,
      `> 原体积 ${cpLen(s.body)} 码点；迁移时间与原因见 git 历史。`,
      '',
    ];
    // 按章节号顺序插到正确位置（保持 §0…§8 顺序）
    let insertAt = workLines.length;
    for (let i = 0; i < workLines.length; i++) {
      const m = /^##\s+(\d+)\./.exec(workLines[i]);
      if (m && Number(m[1]) > s.num) { insertAt = i; break; }
    }
    workLines.splice(insertAt, 0, ...pointer);
  }

  let newMemory = workLines.join('\n');
  // MEMORY.md 必须以单个 \n 结尾：否则污染后续 git blame / git grep / diff。
  if (!newMemory.endsWith('\n')) newMemory += '\n';

  // decisions.md 追加（按 编号+正文 去重，绝不覆盖重复编号）
  const decisionsPath = path.join(root, 'memory', 'decisions.md');
  const decBefore = isFile(decisionsPath) ? readUtf8(decisionsPath) : '# 决策记录（ADR 全文）\n';
  const existingKeys = new Set(findAdrBlocks(decBefore).map(a => a.id + '\u0000' + a.body));
  const toAppend = adrs.filter(a => !existingKeys.has(a.id + '\u0000' + a.body));

  let decAfter = decBefore;
  if (toAppend.length > 0) {
    const parts = [decBefore.replace(/\s*$/, ''), ''];
    for (const a of toAppend) parts.push(a.body, '');
    decAfter = parts.join('\n') + '\n';
  }

  return {
    root, memoryPath, decisionsPath, original, newMemory,
    adrs, sessions, skipped, toAppend, decBefore, decAfter,
    sectionBlocks, skeletonAdded, headerArchived, innerRanges, cutCount: cut.size, harness,
  };
}

/** 独立核算：给定一套"将要写入"的文件内容，算全库码点 */
function projectTotal(root, plan) {
  // 先算现有全库，再替换 MEMORY.md / decisions.md，并加上新 session 文件
  let total = 0;
  // ⚠️ 路径表示必须统一：walkMd 返回 path.relative()（Windows 下含反斜杠），
  // 而排除键是正斜杠模板 —— 直接比较永不相等，会让"将被替换的文件"
  // 既算进现有总量、又再加一次新内容 ⇒ post 虚增 ⇒ 丢失率恒为 0 ⇒ 闸门惰性。
  const memRel = toPosix(path.relative(root, plan.memoryPath));
  const decRel = toPosix(path.relative(root, plan.decisionsPath));
  const sessRel = new Set(plan.sessions.map(s => `memory/sessions/${s.filename}`));
  const secRel = new Set((plan.sectionBlocks || []).map(s => `memory/reference/section-${s.num}.md`));

  for (const r of walkMd(root)) {
    const key = toPosix(r);
    if (key === memRel) continue;             // 用新内容替代
    if (key === decRel) continue;
    if (sessRel.has(key)) continue;
    if (secRel.has(key)) continue;            // 整节产物
    total += cpLen(countable(root, r));
  }
  total += cpLen(plan.newMemory);
  total += cpLen(plan.decAfter);
  for (const s of plan.sessions) total += cpLen(renderSession(s, plan.harness));
  for (const s of (plan.sectionBlocks || [])) total += cpLen(renderSection(s, plan.innerRanges));
  if (plan.headerArchived) total += cpLen(plan.headerArchived.body);
  return total;
}

/**
 * 会话文件内容 = **原块逐字**（verbatim）。
 *
 * 为什么不加 harness/session/date 抬头：任何抬头都是净增字符，
 * 会破坏"内容守恒"并让闸门在小 fixture 上误报。
 * 溯源头由**文件名**承担（YYYY-MM-DD-<harness>-<NNNN>.md），零字符成本。
 */
function renderSession(s, harness) {
  // 字节保真：body 是 lines.slice(start,end+1).join('\n')，本身不含行尾换行。
  // 不做任何 strip —— 任何修剪都是净丢失字符（曾实测 -2 字符导致守恒用例失败）。
  return s.body.endsWith('\n') ? s.body : s.body + '\n';
}

// ---------------------------------------------------------------- 输出
/** 丢失率 = 只统计收缩，增长不算丢失 */
function lostRatioOf(pre, post) {
  return pre > 0 ? Math.max(0, pre - post) / pre : 0;
}

function renderReport(plan, pre, post, applied) {
  const L = [];
  L.push('memory-split —— ' + (applied ? 'APPLY（已写盘）' : 'DRY-RUN（未写盘）'));
  L.push('─'.repeat(60));
  L.push(`root: ${plan.root}`);
  L.push(`ADR 块: ${plan.adrs.length}（其中待追加 ${plan.toAppend.length}）`);
  L.push(`会话块: ${plan.sessions.length}`);
  L.push(`切除行: ${plan.cutCount}`);
  L.push(`索引骨架: ${plan.skeletonAdded ? '将插入' : '已存在，跳过'}`);
  L.push('─'.repeat(60));
  L.push(`全库码点: ${pre} → ${post}  (delta ${post - pre >= 0 ? '+' : ''}${post - pre})`);
  L.push(`丢失率: ${(lostRatioOf(pre, post) * 100).toFixed(3)}%   闸门(<${(CONSERVATION_TOLERANCE * 100).toFixed(0)}% 收缩): ${lostRatioOf(pre, post) < CONSERVATION_TOLERANCE ? 'PASS' : 'FAIL'}`);
  if (plan.skipped.length) {
    L.push('─'.repeat(60));
    L.push(`跳过/告警 ${plan.skipped.length} 条:`);
    for (const s of plan.skipped) L.push(`  - ${s.reason}: ${s.label}`);
  }
  L.push('─'.repeat(60));
  if (plan.sessions.length) {
    L.push('将写入的会话文件:');
    for (const s of plan.sessions.slice(0, 8)) L.push(`  memory/sessions/${s.filename}`);
    if (plan.sessions.length > 8) L.push(`  … 其余 ${plan.sessions.length - 8} 个`);
  }
  L.push(applied ? '结果: 已应用' : '结果: 未写盘（加 --apply 才写入）');
  return L.join('\n');
}

// ---------------------------------------------------------------- main
function parseArgs(argv) {
  const out = { root: null, apply: false, dryRun: false, harness: DEFAULT_HARNESS, sections: [], pruneHeader: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--prune-header') out.pruneHeader = true;
    else if (a === '--root') out.root = argv[++i];
    else if (a.startsWith('--root=')) out.root = a.slice(7);
    else if (a === '--harness') out.harness = argv[++i];
    else if (a.startsWith('--harness=')) out.harness = a.slice(10);
    else if (a === '--sections') out.sections = String(argv[++i] || '').split(',').map(s => Number(s.trim())).filter(Number.isFinite);
    else if (a.startsWith('--sections=')) out.sections = a.slice(11).split(',').map(s => Number(s.trim())).filter(Number.isFinite);
    else throw new UsageError(`未知参数: ${a}`);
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

  // 安全优先：--apply 与 --dry-run 同时给出 → 不写
  const shouldApply = args.apply && !args.dryRun;

  const plan = analyze(root, args.harness, args.sections, args.pruneHeader);
  if (plan.error) {
    // --json 时也必须输出可解析 JSON（契约要求），错误走 JSON 字段而非裸 stderr
    if (args.json) {
      process.stdout.write(JSON.stringify({
        tool: 'memory-split', version: 1, root, unit: 'codepoints',
        applied: false, error: plan.error, pass: false,
        preChars: 0, postChars: 0, adrBlocks: 0, sessionBlocks: 0,
      }, null, 2) + '\n');
    } else {
      process.stderr.write(`错误: ${plan.error}\n`);
    }
    process.exit(EXIT_ERROR);
  }

  const pre = totalCodepoints(root);
  const post = projectTotal(root, plan);

  // 守恒语义（lead 裁决 F1/F2）:
  //   骨架是【净增】内容（索引/表头），小 fixture 上增长率可达数十 %。
  //   故闸门只对【收缩 = 内容丢失】判失败；增长不是失败条件。
  //   真正的保真闸门是「逐块内容核对」：每个 ADR / 每个会话正文必须原样出现在产物中。
  const lostRatio = pre > 0 ? Math.max(0, pre - post) / pre : 0;
  const conservationOk = lostRatio < CONSERVATION_TOLERANCE;

  // 逐块保真核对（主闸门）
  const projectedText = plan.newMemory + '\n' + plan.decAfter + '\n'
    + plan.sessions.map(s => renderSession(s, args.harness)).join('\n')
    + '\n' + (plan.sectionBlocks || []).map(s => renderSection(s, plan.innerRanges)).join('\n')
    + '\n' + (plan.headerArchived ? plan.headerArchived.body : '');
  const missing = [];
  for (const a of plan.adrs) {
    if (!projectedText.includes(a.body)) missing.push(a.id);
  }
  for (const s of plan.sessions) {
    if (!projectedText.includes(s.body)) missing.push(`session:${s.label.slice(0, 40)}`);
  }
  // 整节的保真判据：剔除已迁子块后，**剩余的每一行**都必须出现在产物里。
  // 不能拿 section.body 整体比对 —— 它含被单独迁走的 ADR/会话块，
  // 那些行按设计不再出现在 reference 文件中（否则就是 100% 重复）。
  for (const s of (plan.sectionBlocks || [])) {
    const rendered = renderSection(s, plan.innerRanges);
    const keptLinesInSection = rendered.split('\n').filter(l => l.trim() !== '');
    const lost = keptLinesInSection.filter(l => !projectedText.includes(l));
    if (lost.length) missing.push(`section:§${s.num}(${lost.length} 行)`);
  }
  const fidelityOk = missing.length === 0;
  const gateOk = conservationOk && fidelityOk;

  let applied = false;
  if (shouldApply) {
    if (!gateOk) {
      const reason = !fidelityOk
        ? `保真闸门不通过: ${missing.length} 个块在产物中缺失（${missing.slice(0, 5).join(', ')}），拒绝写盘`
        : `守恒闸门不通过: ${pre} → ${post} 码点（丢失 ${(lostRatio * 100).toFixed(3)}% >= ${(CONSERVATION_TOLERANCE * 100).toFixed(0)}%），拒绝写盘`;
      if (args.json) {
        process.stdout.write(JSON.stringify({
          tool: 'memory-split', applied: false, reason,
          preChars: pre, postChars: post, lostRatio, missingBlocks: missing, pass: false,
        }, null, 2) + '\n');
      } else {
        process.stderr.write(reason + '\n');
      }
      process.exit(EXIT_ERROR);
    }
    // 写入顺序：**先写落点，最后才改 MEMORY.md**。
    // 理由：MEMORY.md 是被"切除"的一方；一旦它先落盘而落点写失败，
    // 内容就真的没了（实测：sessions/ 不可建时会切掉正文）。
    // 反过来先写落点，最坏情况是内容重复出现一次（可人工清理），不会丢。
    for (const s of plan.sessions) {
      if (s.alreadyPresent) continue;   // 内容已在磁盘 → 真幂等，不重写
      const p = path.join(root, 'memory', 'sessions', s.filename);
      atomicWrite(p, renderSession(s, args.harness));
    }
    for (const s of (plan.sectionBlocks || [])) {
      const p = path.join(root, 'memory', 'reference', `section-${s.num}.md`);
      atomicWrite(p, renderSection(s, plan.innerRanges));   // 内容确定，直接原子写（幂等）
    }
    if (plan.headerArchived) {
      const p = path.join(root, 'memory', 'reference', plan.headerArchived.filename);
      // 幂等 + 防覆盖：归档若已存在则**不重写**（已在 MEMORY.md 里做过 alreadyPruned 判断，
      // 这里是第二道闸，防止任何路径下把真变更史覆盖成指针）。
      if (!isFile(p)) atomicWrite(p, plan.headerArchived.body);
    }
    if (plan.toAppend.length > 0) atomicWrite(plan.decisionsPath, plan.decAfter);
    // 最后才动 MEMORY.md：此时所有落点已就位，切除是安全的
    atomicWrite(plan.memoryPath, plan.newMemory);
    applied = true;
  }

  const payload = {
    tool: 'memory-split', version: 1, root, unit: 'codepoints',
    applied,
    dryRun: !shouldApply,
    preChars: pre, postChars: post,
    deltaChars: post - pre,
    lostRatio,
    conservationPass: conservationOk,
    fidelityPass: fidelityOk,
    missingBlocks: missing,
    adrBlocks: plan.adrs.length, adrAppended: plan.toAppend.length,
    sessionBlocks: plan.sessions.length,
    sectionBlocks: (plan.sectionBlocks || []).map(s => s.num),
    skeletonAdded: plan.skeletonAdded,
    sessions: plan.sessions.map(s => ({ filename: s.filename, dateKind: s.dateKind })),
    skipped: plan.skipped,
    pass: gateOk,
  };

  if (args.json) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  else process.stdout.write(renderReport(plan, pre, post, applied) + '\n');

  process.exit(gateOk ? EXIT_OK : EXIT_ERROR);
}

main();