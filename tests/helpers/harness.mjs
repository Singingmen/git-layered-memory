// Adversarial test harness for git-layered-memory scripts.
// Constraint discovered by probe: piped stdio (spawnSync default) => EPERM under this
// sandbox, so every child process is run with file-redirected stdio (exit codes still real).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 自定位：本文件位于 <memskill>/tests-adversarial/helpers/harness.mjs
//   HERE       = <memskill>/tests-adversarial
//   MEMSKILL   = <memskill>                     （含 scripts/ templates/ SKILL.md）
// 注意：<memskill> 既可能在开发布局 (<repo>/_build/memskill)，也可能是安装后的技能根。
// 之前的写法把 MEMSKILL 解析成了 <memskill> 的**父目录**，导致 scripts/ 找不到 → 全套
// 静默 SKIP（"no scripts delivered"）。这里显式向上探测，找到真正含 scripts/ 的那一层。
export const HERE_DIR = path.resolve(__dirname, '..');

function looksLikeSkillRoot(d) {
  if (!d || !fs.existsSync(d)) return false;
  if (fs.existsSync(path.join(d, 'scripts'))) return true;
  return SCRIPT_NAMES_SELF.some((n) => fs.existsSync(path.join(d, 'scripts', n)));
}
const SCRIPT_NAMES_SELF = ['memory-lint.mjs', 'memory-split.mjs', 'memory-init.mjs', 'memory-find.mjs'];

export const SKILL_ROOT = (() => {
  // An explicit override is REQUIRED for the mutation test (canary/): it plants deliberately
  // broken scripts in a scratch tree and must be graded against THOSE, not the real ones.
  // Without this, upward self-location finds the real <skill>/scripts and the canary silently
  // grades the wrong code (observed: 52 expected failures collapsed to 2).
  if (process.env.MEMSKILL_SKILL_ROOT) return path.resolve(process.env.MEMSKILL_SKILL_ROOT);
  let d = HERE_DIR;
  for (let i = 0; i < 4; i++) {
    if (looksLikeSkillRoot(d)) return d;
    const up = path.resolve(d, '..');
    if (up === d) break;
    d = up;
  }
  return HERE_DIR; // fall back; the delivered-script check will report clearly
})();

// 开发期工作区：仅用于 PROTECTED「真实文件未被触碰」的守卫断言。
//   默认 = SKILL_ROOT 上溯，找到含 MEMORY.md 的那一层；可用 MEMSKILL_REPO 覆盖。
export const REPO = path.resolve(
  process.env.MEMSKILL_REPO || (() => {
    let d = SKILL_ROOT;
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(d, 'MEMORY.md'))) return d;
      const up = path.resolve(d, '..');
      if (up === d) break;
      d = up;
    }
    return path.resolve(SKILL_ROOT, '..', '..');
  })(),
);

// ---------------------------------------------------------------- live-file snapshot
// Some suites exercise the scripts against the REAL workspace memory file. That file is a
// working document which OTHER sessions edit concurrently -- during this project it changed
// several times mid-run (mtime moved, sections appeared/disappeared), which made those suites
// flaky: a test read the file, the file changed, and the assertion failed for a reason that had
// nothing to do with the implementation.
//
// Fix: take ONE immutable snapshot per process, on first use, and have every test read that.
// Absolute-path results are identical, the whole run sees a single consistent document, and no
// test can be tripped by another agent's write. The snapshot is copied, never mutated.
let _liveSnapshot = null;
export function liveMemoryPath() {
  const src = path.join(REPO, 'MEMORY.md');
  if (_liveSnapshot) return _liveSnapshot;
  if (!fs.existsSync(src)) return src; // callers guard on existence
  const dir = fs.mkdtempSync(path.join(TMP, 'live-snapshot-'));
  const dst = path.join(dir, 'MEMORY.md');
  fs.copyFileSync(src, dst);
  _liveSnapshot = dst;
  return dst;
}

/** Snapshot of the live AGENTS.md, same rationale. */
let _liveAgentsSnapshot = null;
export function liveAgentsPath() {
  const src = path.join(REPO, 'AGENTS.md');
  if (_liveAgentsSnapshot) return _liveAgentsSnapshot;
  if (!fs.existsSync(src)) return src;
  const dir = fs.mkdtempSync(path.join(TMP, 'live-snapshot-agents-'));
  const dst = path.join(dir, 'AGENTS.md');
  fs.copyFileSync(src, dst);
  _liveAgentsSnapshot = dst;
  return dst;
}

export const MEMSKILL = SKILL_ROOT;
export const ADV = path.join(MEMSKILL, 'tests-adversarial');
// 安装后场景（技能不在开发工作区内）没有真实 MEMORY.md/AGENTS.md，
// 依赖它的「守卫」用例应跳过，而不是误报失败。
export const HAS_REAL_REPO = fs.existsSync(path.join(REPO, 'MEMORY.md'));

export const SCRIPT_NAMES = ['memory-lint.mjs', 'memory-split.mjs', 'memory-init.mjs', 'memory-find.mjs'];
export const SCRIPT_SEARCH_DIRS = [
  path.join(MEMSKILL, 'scripts'),
  path.join(MEMSKILL, 'memory-skill', 'scripts'),
  MEMSKILL,
  path.join(REPO, 'scripts'),
  path.join(REPO, 'memory-skill', 'scripts'),
];

export function findScript(name) {
  for (const d of SCRIPT_SEARCH_DIRS) {
    const p = path.join(d, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export const DELIVERED = Object.fromEntries(SCRIPT_NAMES.map((n) => [n, findScript(n)]));
export const ANY_DELIVERED = Object.values(DELIVERED).some(Boolean);

// Per-suite gating. A suite must skip only when the scripts IT exercises are absent --
// conflating "not delivered yet" with "broken" would manufacture false failures.
const SUITE_FILE = path.basename(process.argv[1] || '');
const SUITE_REQUIRES = {
  '01-contract.test.mjs': [], // guards per-script internally, so it can always run
  '02-lint-adversarial.test.mjs': ['memory-lint.mjs'],
  '03-split-adversarial.test.mjs': ['memory-split.mjs'],
  '04-init-adversarial.test.mjs': ['memory-init.mjs'],
  '05-encoding.test.mjs': ['memory-init.mjs', 'memory-split.mjs', 'memory-lint.mjs'],
  '06-find-and-failure.test.mjs': ['memory-find.mjs', 'memory-lint.mjs', 'memory-split.mjs', 'memory-init.mjs'],
  '07-f1-budget.test.mjs': ['memory-lint.mjs', 'memory-split.mjs', 'memory-init.mjs'],
  '08-installed-shape.test.mjs': [], // guards per-script internally; must run even if none delivered
};
const required = SUITE_REQUIRES[SUITE_FILE] ?? SCRIPT_NAMES;
const missingForSuite = required.filter((n) => !DELIVERED[n]);
export const SUITE_MISSING = missingForSuite;
export const SKIP_REASON = missingForSuite.length
  ? `${SUITE_FILE || 'suite'} needs ${missingForSuite.join(', ')} (not delivered yet; searched ${SCRIPT_SEARCH_DIRS.join(' | ')})`
  : false;

// ---------------------------------------------------------------- protected files
// HARD RULE: never mutate the real MEMORY.md / AGENTS.md / memory/.
export const PROTECTED = {
  memoryMd: path.join(REPO, 'MEMORY.md'),
  agentsMd: path.join(REPO, 'AGENTS.md'),
  memoryDir: path.join(REPO, 'memory'),
};

export function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function protectSnapshot() {
  const snap = {};
  for (const [k, p] of Object.entries(PROTECTED)) {
    if (!fs.existsSync(p)) snap[k] = 'ABSENT';
    else if (fs.statSync(p).isDirectory()) snap[k] = 'DIR:' + dirDigest(p);
    else snap[k] = sha256File(p);
  }
  return snap;
}

export function assertProtected(before, label) {
  const after = protectSnapshot();
  const drift = Object.keys(before).filter((k) => before[k] !== after[k]);
  if (drift.length) {
    throw new Error(
      `PROTECTED FILE MUTATED during "${label}": ${drift.map((k) => `${k} ${before[k]} -> ${after[k]}`).join(', ')}`,
    );
  }
}

function dirDigest(dir) {
  const h = crypto.createHash('sha256');
  const walkDir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkDir(p);
      else h.update(path.relative(dir, p) + ':' + sha256File(p));
    }
  };
  walkDir(dir);
  return h.digest('hex');
}

// ---------------------------------------------------------------- child processes
// TMP 解析顺序：环境显式指定 → os.tmpdir() → 系统临时区兜底
//
// ⚠️ 这里**故意不再回落 `process.cwd()`**。
// 曾经的候选里有 `path.join(process.cwd(), '.memadv-tmp')`：当整套测试**从交付树内**运行时，
// 该回落会在**交付件内部**造临时目录（实测：`staging/tests/_build/memskill/staging/tests/.tmp/...`
// 层层嵌套），污染交付物。临时状态**只能落在交付树之外**。
export const TMP = (() => {
  const cands = [];
  if (process.env.MEMSKILL_TMP) cands.push(process.env.MEMSKILL_TMP);
  cands.push(path.join(os.tmpdir(), 'memadv'));
  cands.push(path.join(os.tmpdir(), 'memskill-adv'));
  for (const base of cands) {
    try {
      fs.mkdirSync(base, { recursive: true });
      const d = fs.mkdtempSync(path.join(base, '-'));
      return d;
    } catch { /* try next */ }
  }
  throw new Error(
    `harness: no writable temp dir (tried: ${cands.join(', ')}).\n`
    + `提示：设 MEMSKILL_TMP=<可写目录> 后重跑，例如  $env:MEMSKILL_TMP="$env:TEMP"; node run.mjs\n`
    + `（临时目录必须位于交付树之外，避免污染交付物）`,
  );
})();
process.on('exit', () => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

let runSeq = 0;

/** Run node with file-redirected stdio. Returns real exit status + captured text. */
export function runNode(args, opts = {}) {
  const id = `${process.pid}-${++runSeq}`;
  const outF = path.join(TMP, `s${id}.out`);
  const errF = path.join(TMP, `s${id}.err`);
  const oFd = fs.openSync(outF, 'w');
  const eFd = fs.openSync(errF, 'w');
  let r;
  try {
    r = spawnSync(opts.bin || process.execPath, args, {
      cwd: opts.cwd || REPO,
      env: opts.env === null ? undefined : { ...process.env, ...(opts.env || {}) },
      stdio: ['ignore', oFd, eFd],
      windowsHide: true,
      timeout: opts.timeout ?? 120000,
    });
  } finally {
    fs.closeSync(oFd);
    fs.closeSync(eFd);
  }
  const res = {
    status: r.status,
    signal: r.signal,
    error: r.error ? String(r.error.code || r.error.message) : null,
    stdout: fs.existsSync(outF) ? fs.readFileSync(outF, 'utf8') : '',
    stderr: fs.existsSync(errF) ? fs.readFileSync(errF, 'utf8') : '',
  };
  if (!opts.keepIO) {
    try { fs.rmSync(outF, { force: true }); fs.rmSync(errF, { force: true }); } catch { /* ignore */ }
  } else {
    res.outF = outF; res.errF = errF;
  }
  res.combined = res.stdout + res.stderr;
  return res;
}

/** Run one of the four scripts by bare name. Throws a labelled error if undelivered. */
export function runScript(name, args = [], opts = {}) {
  const p = DELIVERED[name];
  if (!p) {
    const e = new Error(`SCRIPT_MISSING ${name}`);
    e.code = 'SCRIPT_MISSING';
    throw e;
  }
  return runNode([p, ...args], opts);
}

/** Run a script under a sandbox root, which is the only place it may write. */
export function runScriptIn(name, args, root, opts = {}) {
  const full = args.includes('--root') ? args : [...args, '--root', root];
  return runScript(name, full, { cwd: root, ...opts });
}

// ---------------------------------------------------------------- sandboxes
let sbSeq = 0;
/** Create an isolated workspace under os.tmpdir(). Never the real repo. */
export function mkSandbox(label = 'case') {
  const d = fs.mkdtempSync(path.join(TMP, `${label.replace(/[^\w.-]/g, '_')}-${++sbSeq}-`));
  return d;
}

// ---------------------------------------------------------------- filesystem snapshots
export function walkFiles(root, base = root) {
  const out = [];
  try {
    if (!fs.existsSync(root)) return out;
    const st = fs.statSync(root);
    if (!st.isDirectory()) return out;
  } catch { return out; }                       // 权限受限/竞态 → 视作空，不抛
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch { return out; }                       // 只读目录 scandir 会 EPERM（测试夹具的刻意场景）
  for (const e of entries) {
    const p = path.join(root, e.name);
    let s;
    try { s = fs.lstatSync(p); } catch { continue; }
    if (s.isDirectory()) out.push(...walkFiles(p, base));
    else {
      let sha = '';
      try { sha = sha256File(p); } catch { sha = 'UNREADABLE'; }
      out.push({
        rel: path.relative(base, p),
        size: s.size,
        mtimeMs: s.mtimeMs,
        sha,
      });
    }
  }
  return out;
}

/** Content+size+mtime fingerprint of a tree. Detects any write, even a rewrite of same bytes. */
export function treeFingerprint(root) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(walkFiles(root).map((f) => [f.rel, f.size, f.mtimeMs, f.sha])))
    .digest('hex');
}

/** Content-only fingerprint: ignores mtime, catches data changes but not touch-only writes. */
export function contentFingerprint(root) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(walkFiles(root).map((f) => [f.rel, f.size, f.sha])))
    .digest('hex');
}

export function diffTrees(before, after) {
  const b = new Map(before.map((f) => [f.rel, f]));
  const a = new Map(after.map((f) => [f.rel, f]));
  const added = [...a.keys()].filter((k) => !b.has(k));
  const removed = [...b.keys()].filter((k) => !a.has(k));
  const changed = [...a.keys()].filter(
    (k) => b.has(k) && (b.get(k).sha !== a.get(k).sha || b.get(k).size !== a.get(k).size),
  );
  const touched = [...a.keys()].filter(
    (k) => b.has(k) && b.get(k).sha === a.get(k).sha && b.get(k).mtimeMs !== a.get(k).mtimeMs,
  );
  return { added, removed, changed, touched };
}

// ---------------------------------------------------------------- writers
/** Write text with explicit EOL/BOM control. Returns the byte buffer actually written. */
export function writeUtf8(p, text, { eol = '\n', bom = false } = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const body = eol === '\n' ? text : text.split('\n').join(eol);
  const buf = Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(body, 'utf8')]);
  fs.writeFileSync(p, buf);
  return buf;
}

export function writeRaw(p, buf) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
  return buf;
}

/** Count UTF-8 encoded U+FFFD (EF BF BD) at the byte level -- display-independent. */
export function countFFFD(buf) {
  let n = 0;
  for (let i = 0; i + 2 < buf.length; i++) {
    if (buf[i] === 0xef && buf[i + 1] === 0xbf && buf[i + 2] === 0xbd) n++;
  }
  return n;
}

export function countFFFDInFile(p) {
  return countFFFD(fs.readFileSync(p));
}

/** Independent character count: codepoints, not UTF-16 units. */
export function codepointCount(s) {
  return [...s].length;
}

export function readUtf8Stripped(p) {
  let s = fs.readFileSync(p, 'utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (s.endsWith('\r\n')) s = s.slice(0, -2);
  else if (s.endsWith('\n')) s = s.slice(0, -1);
  let body = s.replace(/\r\n/g, '\n');
  // drop trailing whitespace-only tail so mtime/EOL churn does not skew conservation
  return body.replace(/\s+$/, '');
}

// ---------------------------------------------------------------- git
/** Run a git command with FILE-redirected stdio (pipes raise EPERM in this sandbox). */
export function runGit(args, cwd, opts = {}) {
  const id = `${process.pid}-git-${++runSeq}`;
  const outF = path.join(TMP, `g${id}.out`);
  const errF = path.join(TMP, `g${id}.err`);
  const oFd = fs.openSync(outF, 'w');
  const eFd = fs.openSync(errF, 'w');
  let r;
  try {
    r = spawnSync('git', args, {
      cwd,
      stdio: ['ignore', oFd, eFd],
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'adv',
        GIT_AUTHOR_EMAIL: 'adv@test',
        GIT_COMMITTER_NAME: 'adv',
        GIT_COMMITTER_EMAIL: 'adv@test',
        ...(opts.env || {}),
      },
    });
  } finally {
    fs.closeSync(oFd);
    fs.closeSync(eFd);
  }
  const res = {
    status: r.status,
    error: r.error ? String(r.error.code || r.error.message) : null,
    stdout: fs.existsSync(outF) ? fs.readFileSync(outF, 'utf8') : '',
    stderr: fs.existsSync(errF) ? fs.readFileSync(errF, 'utf8') : '',
  };
  try { fs.rmSync(outF, { force: true }); fs.rmSync(errF, { force: true }); } catch { /* ignore */ }
  return res;
}

export function gitAvailable() {
  return runGit(['--version'], TMP).status === 0;
}

export function gitInit(root, opts = {}) {
  const run = (a) => runGit(a, root);
  run(['init', '-q', '-b', 'main']);
  run(['add', '-A']);
  const c = run(['commit', '-q', '-m', opts.message || 'init', '--allow-empty']);
  const tracked = run(['ls-files']);
  return { root, commitStatus: c.status, tracked: tracked.stdout.split('\n').filter(Boolean) };
}

/** Is `root` inside a git work tree? (verifies gitInit actually worked) */
export function isGitRepo(root) {
  return runGit(['rev-parse', '--is-inside-work-tree'], root).stdout.trim() === 'true';
}

// ---------------------------------------------------------------- fixtures
export function fixtureRoot(label, { agents = '# AGENTS.md —— fixture\n\n## 1. x\n\n- placeholder\n' } = {}) {
  const d = mkSandbox(label);
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(d, 'memory', 'reference'), { recursive: true });
  fs.mkdirSync(path.join(d, 'memory', 'archive'), { recursive: true });
  // A real target workspace always has a constitution; lint's L1 treats its absence as
  // an error, so fixtures must include one or every case fails for the wrong reason.
  if (agents !== null) writeUtf8(path.join(d, 'AGENTS.md'), agents);
  return d;
}

/** Fingerprint the exact script revision under test, so results are attributable. */
export function revisionInfo() {
  const out = {};
  for (const n of SCRIPT_NAMES) {
    const p = DELIVERED[n];
    out[n] = p ? { bytes: fs.statSync(p).size, sha256: sha256File(p).slice(0, 16) } : null;
  }
  const lib = path.join(MEMSKILL, 'scripts', '_lib.mjs');
  out['_lib.mjs'] = fs.existsSync(lib) ? { bytes: fs.statSync(lib).size, sha256: sha256File(lib).slice(0, 16) } : null;
  return out;
}

export function adrBlock(n, title = 't', date = '2026-01-01') {
  const id = String(n).padStart(4, '0');
  return [
    `### ADR-${id}：${title}`,
    `- 日期：${date}`,
    `- 决策：fixture decision ${id}`,
    '',
  ].join('\n');
}

/**
 * ADR index table rows, matching what lint's collectIndexNums() recognises:
 * a line of the form `| 0001 | ...`. Emitting these keeps L2 exercised for the
 * right reason instead of failing every fixture on a missing index.
 */
export function indexRows(adrs = []) {
  const rows = ['| 编号 | 标题 | 日期 | 一句话约束 |', '|---|---|---|---|'];
  for (const a of adrs) {
    rows.push(`| ${String(a.n).padStart(4, '0')} | ${a.title ?? 't'} | ${a.date ?? '2026-01-01'} | 待人工 |`);
  }
  return rows.join('\n') + '\n';
}

export function memoryDoc({ adrs = [], sessions = [], extraHead = '', version = 'v1.0', index = true } = {}) {
  const parts = [
    '# MEMORY.md —— fixture',
    '',
    `> 版本：${version}　|　最近更新：2026-01-01`,
    '',
    '---',
    '',
    '## 0. 概览',
    extraHead,
    '',
    '## 4. 决策日志（ADR）',
    '',
  ];
  if (index && adrs.length) parts.push(indexRows(adrs), '');
  for (const a of adrs) parts.push(adrBlock(a.n, a.title ?? 't', a.date ?? '2026-01-01'));
  parts.push('---', '', '## 7. 当前状态与下一步', '');
  for (const s of sessions) {
    parts.push(`### 本次会话已完成（${s.date}）`, '', `- ${s.body ?? 'did things'}`, '');
  }
  return parts.join('\n');
}

export function decisionsDoc(adrs = []) {
  const parts = ['# 决策记录（ADR 全文）', ''];
  for (const a of adrs) parts.push(adrBlock(a.n, a.title ?? 't', a.date ?? '2026-01-01'));
  return parts.join('\n');
}
