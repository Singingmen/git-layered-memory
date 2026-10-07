// spec §4 要求的 node --test 套件：每个脚本的正常路径 / 边界 / 失败路径。
// 全部在 os.tmpdir() 下构造夹具，绝不触碰真实 MEMORY.md / AGENTS.md / memory/。
//
// 运行：node --test tests/    （在本目录的上一级执行）
//
// 环境事实：本沙箱下带管道 stdio 的子进程会被拒（EPERM），因此运行被测脚本时
// 一律用「文件描述符重定向」拿真实退出码与输出（与 verifier 的 harness 做法一致）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, '..', 'scripts');
const SCRIPT_NAMES = ['memory-lint.mjs', 'memory-split.mjs', 'memory-init.mjs', 'memory-find.mjs'];

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memtest-'));
process.on('exit', () => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

let seq = 0;
function run(script, args, opts = {}) {
  const id = `${process.pid}-${++seq}`;
  const o = path.join(TMP, `s${id}.out`);
  const e = path.join(TMP, `s${id}.err`);
  const ofd = fs.openSync(o, 'w');
  const efd = fs.openSync(e, 'w');
  let r;
  try {
    r = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
      cwd: opts.cwd || TMP,
      stdio: ['ignore', ofd, efd],
      windowsHide: true,
      timeout: 120000,
    });
  } finally {
    fs.closeSync(ofd);
    fs.closeSync(efd);
  }
  const stdout = fs.existsSync(o) ? fs.readFileSync(o, 'utf8') : '';
  const stderr = fs.existsSync(e) ? fs.readFileSync(e, 'utf8') : '';
  return { status: r.status, stdout, stderr, combined: stdout + stderr };
}

function mkRoot(label) {
  const d = fs.mkdtempSync(path.join(TMP, `${label}-`));
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(d, 'memory', 'reference'), { recursive: true });
  fs.mkdirSync(path.join(d, 'memory', 'archive'), { recursive: true });
  return d;
}
function w(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, { encoding: 'utf8' });
}
function adrBlock(n, title = '标题', date = '2026-01-01') {
  const id = String(n).padStart(4, '0');
  return `### ADR-${id}：${title}\n- 日期：${date}\n- 决策：fixture ${id}\n\n`;
}
function memoryDoc({ adrs = [], sessions = [] }) {
  const parts = ['# MEMORY.md —— fixture', '', '## 0. 概览', '', '## 4. 决策日志（ADR）', ''];
  for (const a of adrs) parts.push(adrBlock(a.n, a.title ?? '标题', a.date ?? '2026-01-01'));
  parts.push('---', '', '## 7. 当前状态与下一步', '');
  for (const s of sessions) parts.push(`### 本次会话已完成（${s.date}）`, '', `- ${s.body ?? 'x'}`, '');
  return parts.join('\n');
}
function decisionsDoc(adrs = []) {
  return ['# 决策记录（ADR 全文）', '', ...adrs.map((a) => adrBlock(a.n, a.title ?? '标题', a.date ?? '2026-01-01'))].join('\n');
}
function walk(root, base = root) {
  const out = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else out.push({ rel: path.relative(base, p), mtimeMs: fs.statSync(p).mtimeMs, sha: sha(p) });
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}
function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function countFFFD(buf) {
  let n = 0;
  for (let i = 0; i + 2 < buf.length; i++) if (buf[i] === 0xef && buf[i + 1] === 0xbf && buf[i + 2] === 0xbd) n++;
  return n;
}

// ---------------------------------------------------------------- 契约
test('契约：每个脚本 --help 退出码 0 且有输出', () => {
  const problems = [];
  for (const n of SCRIPT_NAMES) {
    const r = run(n, ['--help']);
    if (r.status !== 0) problems.push(`${n} --help -> ${r.status}`);
    if (!r.combined.trim()) problems.push(`${n} --help 无输出`);
  }
  assert.deepEqual(problems, []);
});

test('契约：未知参数退出码 2', () => {
  for (const n of SCRIPT_NAMES) {
    const r = run(n, ['--definitely-not-a-flag']);
    assert.equal(r.status, 2, `${n} 未知参数应 exit 2，实际 ${r.status}`);
  }
});

test('契约：缺少 --root 退出码 2（安全默认，绝不猜测根目录）', () => {
  for (const n of SCRIPT_NAMES) {
    const r = run(n, ['q'], { cwd: TMP });
    assert.equal(r.status, 2, `${n} 无 --root 应 exit 2，实际 ${r.status}`);
  }
});

test('契约：--root 指向文件时报错，不是静默通过', () => {
  const d = mkRoot('rootfile');
  const f = path.join(d, 'notadir');
  w(f, 'x');
  for (const n of SCRIPT_NAMES) {
    const r = run(n, ['q', '--root', f]);
    assert.notEqual(r.status, 0, `${n} --root 指向文件不应 exit 0`);
    assert.ok(!/^\s*at .*\(node:/m.test(r.stderr), `${n} 泄漏了调用栈`);
  }
});

// ---------------------------------------------------------------- lint
test('lint：超预算 exit 1，且输出点名 L1', () => {
  const d = mkRoot('lint-over');
  w(path.join(d, 'AGENTS.md'), 'a'.repeat(100));
  w(path.join(d, 'MEMORY.md'), 'm'.repeat(100));
  const r = run('memory-lint.mjs', ['--root', d, '--budget', '150']);
  assert.equal(r.status, 1);
  assert.match(r.combined, /L1/i);
});

test('lint：恰好等于预算 exit 0（<= budget 为闭区间）', () => {
  const d = mkRoot('lint-exact');
  w(path.join(d, 'AGENTS.md'), 'a'.repeat(100));
  w(path.join(d, 'MEMORY.md'), 'm'.repeat(100));
  const r = run('memory-lint.mjs', ['--root', d, '--budget', '200']);
  assert.equal(r.status, 0, r.combined.slice(0, 300));
});

test('lint：预算按【码点】计，非 UTF-16 单元（非 BMP 字符不得算 2）', () => {
  // 纯 ASCII 夹具分辨不出码点与 UTF-16 单元（两者相等），必须用非 BMP 字符。
  // 10 个 📐 = 10 码点 / 20 UTF-16 单元；配 10 个 ASCII ⇒ 真值 20 码点。
  // 若实现误用 `String.length`，会算成 30 并在 budget=20 时误判超预算。
  const d = mkRoot('lint-astral');
  w(path.join(d, 'AGENTS.md'), 'a'.repeat(10));
  w(path.join(d, 'MEMORY.md'), '\u{1F4D0}'.repeat(10));
  const r = run('memory-lint.mjs', ['--root', d, '--budget', '20', '--json']);
  assert.equal(r.status, 0, `20 码点应恰好等于预算 20；若按 UTF-16 会算成 30。${r.combined.slice(0, 300)}`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.stats.injectChars, 20, `注入层应为 20 码点，实际 ${j.stats.injectChars}`);
});

test('lint：ADR 编号重复 exit 1 并点名编号（真实事故 ADR-0028 ×2）', () => {
  const d = mkRoot('lint-dup');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 28, title: 'cloud' }, { n: 28, title: 'codex' }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 28 }, { n: 28 }]));
  const r = run('memory-lint.mjs', ['--root', d]);
  assert.equal(r.status, 1);
  assert.match(r.combined, /0028/);
});

test('lint：warn 不影响退出码', () => {
  const d = mkRoot('lint-warn');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  w(path.join(d, 'memory', 'sessions', 'not-a-date.md'), 'x');
  const r = run('memory-lint.mjs', ['--root', d]);
  assert.equal(r.status, 0, r.combined.slice(0, 300));
  assert.match(r.combined, /L5|YYYY-MM-DD/i);
});

test('lint：--json 输出可解析且含数字总数', () => {
  const d = mkRoot('lint-json');
  w(path.join(d, 'AGENTS.md'), 'a'.repeat(10));
  w(path.join(d, 'MEMORY.md'), 'm'.repeat(20));
  const r = run('memory-lint.mjs', ['--root', d, '--budget', '10', '--json']);
  const j = JSON.parse(r.stdout);
  const nums = [...JSON.stringify(j).matchAll(/\d+/g)].map((m) => Number(m[0]));
  assert.ok(nums.includes(30), `--json 未报告真实总数 30：${JSON.stringify(j).slice(0, 300)}`);
});

test('lint：只读，不改动被检查的树', () => {
  const d = mkRoot('lint-ro');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const before = JSON.stringify(walk(d));
  run('memory-lint.mjs', ['--root', d]);
  assert.equal(JSON.stringify(walk(d)), before, 'lint 改动了文件树');
});

// ---------------------------------------------------------------- split
test('split：默认（不带 --apply）不写盘', () => {
  const d = mkRoot('split-default');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'BODY' }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const before = JSON.stringify(walk(d));
  run('memory-split.mjs', ['--root', d]);
  assert.equal(JSON.stringify(walk(d)), before, '默认运行写盘了');
});

test('split：--dry-run 不写盘（内容 + mtime 双证）', () => {
  const d = mkRoot('split-dry');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'BODY' }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const before = JSON.stringify(walk(d));
  const r = run('memory-split.mjs', ['--root', d, '--dry-run']);
  assert.equal(JSON.stringify(walk(d)), before, `--dry-run 写盘了：${r.combined.slice(0, 200)}`);
});

test('split：--apply 与 --dry-run 同时给 → 失败安全（不写）', () => {
  const d = mkRoot('split-conflict');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'BODY' }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const before = JSON.stringify(walk(d));
  run('memory-split.mjs', ['--root', d, '--apply', '--dry-run']);
  assert.equal(JSON.stringify(walk(d)), before, '矛盾参数未失败安全');
});

test('split：--apply 迁移 ADR 与会话，内容逐字守恒且无净丢失（<2%）', () => {
  const d = mkRoot('split-apply');
  const sessions = [];
  const bodies = [];
  for (let i = 1; i <= 5; i++) {
    const body = 'B'.repeat(400) + `_TAIL_${i}`;
    bodies.push(body);
    sessions.push({ date: `2026-09-0${i}`, body });
  }
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1, title: '一' }, { n: 2, title: '二' }], sessions }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const total = (root) => walk(root).reduce((a, f) => a + fs.readFileSync(path.join(root, f.rel), 'utf8').length, 0);
  const beforeTotal = total(d);
  const r = run('memory-split.mjs', ['--root', d, '--apply']);
  const afterTotal = total(d);
  assert.equal(r.status, 0, r.combined.slice(0, 400));

  // 主判据（lead 裁决 F2）：正文逐字落地 —— 这是唯一能抓「静默丢数据」的检查。
  const joined = walk(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');
  for (const b of bodies) assert.ok(joined.includes(b), `会话正文丢失：${b.slice(0, 20)}`);
  assert.match(joined, /ADR-0001/, 'ADR-0001 未迁移');

  // 兜底：允许脚手架造成的净增（索引/表头），但不允许净丢失超过 2%。
  const loss = (beforeTotal - afterTotal) / beforeTotal;
  assert.ok(loss < 0.02, `净丢失 ${(loss * 100).toFixed(2)}% >= 2%（${beforeTotal} → ${afterTotal}）`);
  assert.ok(fs.readdirSync(path.join(d, 'memory', 'sessions')).length >= 5, '会话文件未全部产出');
});

test('split：中文/emoji 往返保真，无 U+FFFD，正文逐字保留', () => {
  const d = mkRoot('split-cjk');
  const body = '中文正文 🎯𠮷 é‌مرحبا 测试';
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1, title: '中文决策 🎯' }], sessions: [{ date: '2026-09-26 · 凌晨', body }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  run('memory-split.mjs', ['--root', d, '--apply']);
  const files = walk(d);
  const joined = files.map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');
  assert.ok(joined.includes(body), '会话正文在迁移中丢失或被改写');
  for (const f of files) {
    assert.equal(countFFFD(fs.readFileSync(path.join(d, f.rel))), 0, `${f.rel} 出现 U+FFFD`);
  }
});

test('split：重复编号的两个正文都保留（不静默覆盖）', () => {
  const d = mkRoot('split-dup');
  const md = ['# MEMORY.md', '', '## 4. 决策日志（ADR）', '',
    adrBlock(28, 'cloud deploy'), 'DUP_CLOUD', '',
    adrBlock(28, 'codex tool'), 'DUP_CODEX', '', '## 7. 当前状态', ''].join('\n');
  w(path.join(d, 'MEMORY.md'), md);
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  run('memory-split.mjs', ['--root', d, '--apply']);
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  assert.ok(dec.includes('DUP_CLOUD') && dec.includes('DUP_CODEX'), '重复编号的一个正文被覆盖');
  // 计数而不只是存在性：`includes()` 只能抓「丢块」，抓不到「重复追加」。
  // ADR-0028 在源文档里恰好 2 次，产物里也必须恰好 2 次（多一次同样是失真）。
  const n0028 = (dec.match(/^###\s*ADR-0028\b/gm) || []).length;
  assert.equal(n0028, 2, `decisions.md 里 ADR-0028 应恰好 2 次（源文档 2 个不同正文），实际 ${n0028} 次`);
});

test('split：--apply 幂等（跑两次产物一致）', () => {
  const d = mkRoot('split-idem');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }, { n: 2 }], sessions: [{ date: '2026-09-26 · x', body: 'IDEM' }] }));
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  run('memory-split.mjs', ['--root', d, '--apply']);
  const snap1 = walk(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  run('memory-split.mjs', ['--root', d, '--apply']);
  const snap2 = walk(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  assert.deepEqual(snap2, snap1, '第二次 --apply 改变了产物');
});

// ---------------------------------------------------------------- init
test('init：默认不写盘', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'init-default-'));
  const before = JSON.stringify(walk(d));
  run('memory-init.mjs', ['--root', d]);
  assert.equal(JSON.stringify(walk(d)), before, 'init 默认写了盘');
});

test('init：--apply 建目录与 decisions.md', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'init-apply-'));
  w(path.join(d, 'AGENTS.md'), '# AGENTS.md\n\n## 1. x\n');
  const r = run('memory-init.mjs', ['--root', d, '--apply']);
  assert.equal(r.status, 0, r.combined.slice(0, 300));
  for (const sub of ['sessions', 'reference', 'archive']) {
    assert.ok(fs.existsSync(path.join(d, 'memory', sub)), `memory/${sub} 未创建`);
  }
  assert.ok(fs.existsSync(path.join(d, 'memory', 'decisions.md')));
});

test('init：幂等 —— 跑两次结果逐字节一致，marker 只有一对', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'init-idem-'));
  w(path.join(d, 'AGENTS.md'), '# AGENTS.md\n\n## 1. 接手检查清单\n\n- 读宪法\n');
  run('memory-init.mjs', ['--root', d, '--apply']);
  const snap1 = walk(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  run('memory-init.mjs', ['--root', d, '--apply']);
  const snap2 = walk(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  assert.deepEqual(snap2, snap1, 'init 不幂等');
  const agents = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  assert.equal((agents.match(/git-layered-memory:begin/g) || []).length, 1, 'begin marker 数量不为 1');
  assert.equal((agents.match(/git-layered-memory:end/g) || []).length, 1, 'end marker 数量不为 1');
});

test('init：绝不覆盖已存在的 MEMORY.md', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'init-keep-'));
  const original = '# MEMORY.md\n\n> 版本：v9.9\n\nDO NOT LOSE ME\n';
  w(path.join(d, 'MEMORY.md'), original);
  w(path.join(d, 'AGENTS.md'), '# AGENTS.md\n');
  run('memory-init.mjs', ['--root', d, '--apply']);
  assert.equal(fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8'), original, 'init 覆盖了 MEMORY.md');
});

test('init：保留 AGENTS.md 的其余内容', () => {
  const d = fs.mkdtempSync(path.join(TMP, 'init-preserve-'));
  w(path.join(d, 'AGENTS.md'), '# AGENTS.md —— 宪法\n\n## 0. 一句话使命\n\n> 保留我\n\n## 6. 审查与演进\n\n*宪法正文结束。*\n');
  run('memory-init.mjs', ['--root', d, '--apply']);
  const a = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  assert.ok(a.includes('保留我'), '头部内容丢失');
  assert.ok(a.includes('宪法正文结束。'), '尾部内容丢失');
  assert.ok(a.includes('<!-- git-layered-memory:begin') && a.includes('<!-- git-layered-memory:end'));
});

// ---------------------------------------------------------------- find
test('find：返回 文件:行:内容，中文与 emoji 原样', () => {
  const d = mkRoot('find-hit');
  w(path.join(d, 'MEMORY.md'), '# MEMORY.md\n\n## 1. x\n\nNEEDLE 在这里 🎯\n');
  w(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const r = run('memory-find.mjs', ['NEEDLE', '--root', d]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /MEMORY\.md:\d+:.*NEEDLE/);
  const r2 = run('memory-find.mjs', ['🎯', '--root', d]);
  assert.equal(countFFFD(Buffer.from(r2.combined, 'utf8')), 0, 'find 输出出现 U+FFFD');
  assert.ok(r2.stdout.includes('🎯'));
});

test('find：零匹配时明确报告，不假装成功', () => {
  const d = mkRoot('find-miss');
  w(path.join(d, 'MEMORY.md'), '# MEMORY.md\n');
  w(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const r = run('memory-find.mjs', ['ZZZ_NO_SUCH_TOKEN', '--root', d]);
  assert.notEqual(r.status, 0);
  assert.match(r.combined, /0\s*匹配|未找到|no match/i);
});

test('find：正则元字符查询不崩溃（按字面匹配）', () => {
  const d = mkRoot('find-meta');
  w(path.join(d, 'MEMORY.md'), '# MEMORY.md\n\n.* ( [a-z]+ a|b \\ $^\n');
  w(path.join(d, 'memory', 'decisions.md'), '# d\n');
  for (const q of ['.*', '(', '[a-z]+', 'a|b', '\\', '$^']) {
    const r = run('memory-find.mjs', [q, '--root', d]);
    assert.ok(!/Invalid regular expression|Unterminated group/i.test(r.stderr), `查询 ${q} 报正则错误`);
    assert.notEqual(r.status, null, `查询 ${q} 挂起`);
  }
});

test('find：--limit 生效', () => {
  const d = mkRoot('find-limit');
  let body = '# MEMORY.md\n\n## 1. x\n\n';
  for (let i = 0; i < 50; i++) body += `hit ${i} COMMON\n`;
  w(path.join(d, 'MEMORY.md'), body);
  w(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const r = run('memory-find.mjs', ['COMMON', '--root', d, '--limit', '5']);
  assert.ok(r.stdout.split('\n').filter((l) => l.includes('COMMON')).length <= 5);
});

test('find：只读', () => {
  const d = mkRoot('find-ro');
  w(path.join(d, 'MEMORY.md'), '# MEMORY.md\n\nNEEDLE\n');
  w(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const before = JSON.stringify(walk(d));
  run('memory-find.mjs', ['NEEDLE', '--root', d]);
  assert.equal(JSON.stringify(walk(d)), before, 'find 写盘了');
});

test('find：--history 在非 git 仓库明确失败（exit 1），不静默退化', () => {
  const d = mkRoot('find-history');
  w(path.join(d, 'MEMORY.md'), '# MEMORY.md\n\nNEEDLE\n');
  w(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const r = run('memory-find.mjs', ['NEEDLE', '--root', d, '--history']);
  assert.notEqual(r.status, 0, '--history 在非 git 仓库不应 exit 0');
  assert.ok(r.combined.trim().length > 0, '--history 静默失败');
  assert.ok(!/^\s*at .*\(node:/m.test(r.stderr), '泄漏调用栈');
});

// ---------------------------------------------------------------- 安全
test('安全：四个脚本全量扫描都绝不触碰真实工作区的记忆文件', () => {
  const REPO = path.resolve(HERE, '..', '..', '..');
  const protectedFiles = ['MEMORY.md', 'AGENTS.md'].map((f) => path.join(REPO, f));
  const snap = protectedFiles.map((p) => (fs.existsSync(p) ? `${fs.statSync(p).size}:${fs.statSync(p).mtimeMs}` : 'ABSENT'));
  const d = mkRoot('safety');
  w(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26', body: 'x' }] }));
  w(path.join(d, 'AGENTS.md'), '# AGENTS.md\n');
  w(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  for (const n of SCRIPT_NAMES) {
    for (const extra of [[], ['--dry-run'], ['--apply'], ['--json'], ['--apply', '--json']]) {
      run(n, ['q', '--root', d, ...extra]);
    }
  }
  const after = protectedFiles.map((p) => (fs.existsSync(p) ? `${fs.statSync(p).size}:${fs.statSync(p).mtimeMs}` : 'ABSENT'));
  assert.deepEqual(after, snap, '脚本触碰了真实工作区的记忆文件');
});