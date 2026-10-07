// memory-init.mjs adversarial probes: idempotence, non-destructive guarantees,
// protocol-block marker hygiene, and path torture (the real workspace lives under
// "Program Files (x86)" -- spaces AND parentheses).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERED, SKIP_REASON, REPO, SKILL_ROOT, runScript, runNode, mkSandbox, TMP,
  writeUtf8, protectSnapshot, assertProtected, walkFiles, treeFingerprint,
  countFFFDInFile,
} from './helpers/harness.mjs';

const INIT = 'memory-init.mjs';
const BEGIN = '<!-- git-layered-memory:begin';
const END = '<!-- git-layered-memory:end';

function bare(label) {
  return mkSandbox(label);
}

function initRoot(label, { memory = null, agents = null } = {}) {
  const d = bare(label);
  if (memory !== null) writeUtf8(path.join(d, 'MEMORY.md'), memory);
  if (agents !== null) writeUtf8(path.join(d, 'AGENTS.md'), agents);
  return d;
}

test('init --dry-run writes nothing on an empty root', { skip: SKIP_REASON }, () => {
  const d = bare('init-dry');
  const tf = treeFingerprint(d);
  const r = runScript(INIT, ['--root', d, '--dry-run']);
  assert.equal(treeFingerprint(d), tf, `--dry-run created files: ${JSON.stringify(walkFiles(d).map((f) => f.rel))}\n${r.combined.slice(0, 400)}`);
  assert.deepEqual(walkFiles(d).map((f) => f.rel), [], 'dry-run left artifacts');
});

test('init DEFAULT (no --apply) writes nothing', { skip: SKIP_REASON }, () => {
  const d = bare('init-default');
  const tf = treeFingerprint(d);
  runScript(INIT, ['--root', d]);
  assert.equal(treeFingerprint(d), tf, 'init wrote to disk without --apply');
});

test('init --apply creates memory/{sessions,reference,archive} + decisions.md', { skip: SKIP_REASON }, () => {
  const d = bare('init-apply');
  const r = runScript(INIT, ['--root', d, '--apply']);
  for (const sub of ['sessions', 'reference', 'archive']) {
    assert.ok(fs.existsSync(path.join(d, 'memory', sub)), `memory/${sub} missing; out=${r.combined.slice(0, 400)}`);
  }
  assert.ok(fs.existsSync(path.join(d, 'memory', 'decisions.md')), 'decisions.md missing');
});

test('init is idempotent: two --apply runs leave identical bytes', { skip: SKIP_REASON }, () => {
  const d = initRoot('init-idem', { agents: '# AGENTS.md\n\n## 1. 接手检查清单\n\n- 读宪法\n' });
  runScript(INIT, ['--root', d, '--apply']);
  const snap1 = walkFiles(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  runScript(INIT, ['--root', d, '--apply']);
  const snap2 = walkFiles(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  assert.deepEqual(snap2.map(([k]) => k), snap1.map(([k]) => k), 'file set changed on re-run');
  for (let i = 0; i < snap1.length; i++) {
    assert.equal(snap2[i][1], snap1[i][1], `${snap2[i][0]} changed between run 1 and run 2`);
  }
});

test('init does not duplicate the protocol block on re-run', { skip: SKIP_REASON }, () => {
  const d = initRoot('init-marker', { agents: '# AGENTS.md\n\n## 1. 接手检查清单\n\n- 读宪法\n' });
  runScript(INIT, ['--root', d, '--apply']);
  const a1 = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  runScript(INIT, ['--root', d, '--apply']);
  const a2 = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  const n1 = (a2.match(new RegExp(BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  const n2 = (a2.match(new RegExp(END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  assert.equal(n1, 1, `begin marker appears ${n1}x (expected 1)`);
  assert.equal(n2, 1, `end marker appears ${n2}x (expected 1)`);
  assert.equal(a2, a1, 'AGENTS.md changed on the second init');
});

test('init NEVER overwrites an existing MEMORY.md', { skip: SKIP_REASON }, () => {
  const original = '# MEMORY.md\n\n> 版本：v9.9\n\n## 0. PRECIOUS\n\nDO NOT LOSE ME\n';
  const d = initRoot('init-nodestroy', { memory: original, agents: '# AGENTS.md\n' });
  runScript(INIT, ['--root', d, '--apply']);
  const after = fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8');
  assert.equal(after, original, 'init clobbered an existing MEMORY.md');
  assert.ok(after.includes('DO NOT LOSE ME'));
});

test('init preserves surrounding AGENTS.md content when inserting the protocol block', { skip: SKIP_REASON }, () => {
  const head = '# AGENTS.md —— 宪法\n\n## 0. 一句话使命\n\n> 保留我\n';
  const tail = '\n## 6. 审查与演进\n\n- 每月检查一次\n\n*宪法正文结束。*\n';
  const d = initRoot('init-preserve', { agents: head + tail });
  runScript(INIT, ['--root', d, '--apply']);
  const a = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  assert.ok(a.includes('保存我') || a.includes('保留我'), 'leading content lost');
  assert.ok(a.includes('宪法正文结束。'), 'trailing content lost');
  assert.ok(a.includes(BEGIN) && a.includes(END), 'protocol block not inserted');
});

test('init: the injected protocol block IS the template (single source of truth)', { skip: SKIP_REASON }, () => {
  // Pins the A-solution's core property: the protocol block has exactly one source of truth
  // (templates/AGENTS.protocol.md), with <harness> as the only substitution. Without this the
  // template can silently become a "shadow deliverable" nobody reads -- exactly the defect this
  // replaced (the block was an inline string while the template shipped as a separate artifact).
  const d = initRoot('tmpl-sot', { agents: '# AGENTS.md\n\n## 1. x\n' });
  const r = runScript(INIT, ['--root', d, '--apply', '--harness', 'dsh']);

  const tmplPath = path.join(SKILL_ROOT, 'templates', 'AGENTS.protocol.md');
  assert.ok(fs.existsSync(tmplPath), `template missing at ${tmplPath}`);

  const agents = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  const m = agents.match(/<!-- git-layered-memory:begin[^>]*-->([\s\S]*?)<!-- git-layered-memory:end[^>]*-->/);
  assert.ok(m, `no protocol block between markers; init exit=${r.status}\n${r.combined.slice(0, 300)}`);

  const norm = (s) => s
    .replace(/<!-- git-layered-memory:(begin|end)[^>]*-->/g, '') // markers are not part of the body
    .replace(/\r\n/g, '\n')
    .split('\n').map((l) => l.trimEnd());
  const trim = (arr) => {
    const a = arr.slice();
    while (a.length && a[0].trim() === '') a.shift();
    while (a.length && a[a.length - 1].trim() === '') a.pop();
    return a;
  };

  const injected = trim(norm(m[1]));
  const expected = trim(norm(fs.readFileSync(tmplPath, 'utf8').replace(/<harness>/g, 'dsh')));

  const diffs = [];
  for (let i = 0; i < Math.max(injected.length, expected.length); i++) {
    if (injected[i] !== expected[i]) {
      diffs.push(`line ${i + 1}: injected=${JSON.stringify((injected[i] ?? '<none>').slice(0, 70))} template=${JSON.stringify((expected[i] ?? '<none>').slice(0, 70))}`);
    }
    if (diffs.length >= 5) break;
  }
  assert.deepEqual(
    diffs, [],
    `the injected block is not exactly the template with <harness> substituted -- the template is `
    + `not the single source of truth:\n${diffs.join('\n')}`,
  );
});

test('init: a missing protocol template is a hard error, never a silent fallback', { skip: SKIP_REASON }, () => {
  // If the template cannot be read, init must fail loudly. Silently falling back to a built-in
  // copy would re-create the very divergence the template was introduced to remove.
  const skill = mkSandbox('no-template-skill');
  fs.cpSync(path.join(SKILL_ROOT, 'scripts'), path.join(skill, 'scripts'), { recursive: true });
  // deliberately: no templates/ directory

  const d = mkSandbox('no-template-root');
  writeUtf8(path.join(d, 'AGENTS.md'), '# AGENTS.md\n\n## 1. x\n');
  const r = runNode([path.join(skill, 'scripts', 'memory-init.mjs'), '--root', d, '--apply'], { cwd: d });

  assert.notEqual(r.status, 0, 'a missing template must not exit 0');
  assert.match(
    r.combined, /模板|templates|protocol/i,
    `the error should name the missing template; got: ${r.combined.slice(0, 200)}`,
  );
});

test('init: a malformed protocol block (begin without end) does not multiply on re-run', { skip: SKIP_REASON }, () => {
  const broken = `# AGENTS.md\n\n${BEGIN} v1 -->\n## 记忆系统\n\n孤儿块，没有 end。\n\n## 6. 尾部\n`;
  const d = initRoot('init-broken-marker', { agents: broken });
  runScript(INIT, ['--root', d, '--apply']);
  runScript(INIT, ['--root', d, '--apply']);
  const a = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  const n = (a.match(/git-layered-memory:begin/g) || []).length;
  assert.ok(n <= 2, `orphan marker caused multiplication: ${n} begin markers`);
  assert.ok(a.includes('## 6. 尾部'), 'tail content lost while repairing a broken marker');
});

test('init does not silently swallow a missing --root parent', { skip: SKIP_REASON }, () => {
  const d = bare('init-noparent');
  const missingRoot = path.join(d, 'does', 'not', 'exist');
  const r = runScript(INIT, ['--root', missingRoot, '--apply']);
  assert.ok([0, 1].includes(r.status), `unexpected exit ${r.status}`);
  if (r.status === 0) assert.ok(fs.existsSync(path.join(missingRoot, 'memory')), 'reported success but created nothing');
  assert.ok(!/\bat Object\./.test(r.stderr), `raw stack leaked:\n${r.stderr.slice(0, 500)}`);
});

// ---------------- path torture: real workspace shape ------------------------
test('init handles a root with spaces AND parentheses (Program Files (x86) shape)', { skip: SKIP_REASON }, () => {
  const d = path.join(TMP, 'Program Files (x86)', 'adv space (paren)', 'deepseek-harness');
  fs.mkdirSync(d, { recursive: true });
  writeUtf8(path.join(d, 'AGENTS.md'), '# AGENTS.md\n\n## 1. x\n');
  const r = runScript(INIT, ['--root', d, '--apply']);
  assert.ok(fs.existsSync(path.join(d, 'memory', 'sessions')), `spaces/parens broke init; exit=${r.status}\n${r.combined.slice(0, 500)}`);
  assert.ok(fs.existsSync(path.join(d, 'memory', 'decisions.md')));
});

test('init handles a CJK + space + unicode root path', { skip: SKIP_REASON }, () => {
  const d = path.join(TMP, '中文 目录 (测试)', '记忆系统');
  fs.mkdirSync(d, { recursive: true });
  writeUtf8(path.join(d, 'AGENTS.md'), '# AGENTS.md\n\n## 1. x\n');
  const r = runScript(INIT, ['--root', d, '--apply']);
  assert.ok(fs.existsSync(path.join(d, 'memory', 'sessions')), `CJK path broke init; exit=${r.status}\n${r.combined.slice(0, 500)}`);
  for (const f of walkFiles(d)) assert.equal(countFFFDInFile(path.join(d, f.rel)), 0, `U+FFFD in ${f.rel}`);
});

test('init handles a path containing a single quote', { skip: SKIP_REASON }, () => {
  const d = path.join(TMP, "quote's dir (x)", 'root');
  fs.mkdirSync(d, { recursive: true });
  writeUtf8(path.join(d, 'AGENTS.md'), '# AGENTS.md\n');
  const r = runScript(INIT, ['--root', d, '--apply']);
  assert.ok(fs.existsSync(path.join(d, 'memory', 'decisions.md')), `quote path broke init; exit=${r.status}\n${r.combined.slice(0, 400)}`);
});

test('init handles a path containing an ampersand and hash', { skip: SKIP_REASON }, () => {
  const d = path.join(TMP, 'a&b #c', 'root');
  fs.mkdirSync(d, { recursive: true });
  writeUtf8(path.join(d, 'AGENTS.md'), '# AGENTS.md\n');
  const r = runScript(INIT, ['--root', d, '--apply']);
  assert.ok(fs.existsSync(path.join(d, 'memory', 'decisions.md')), `& / # path broke init; exit=${r.status}\n${r.combined.slice(0, 400)}`);
});

test('init accepts --harness and uses it in the session-name template', { skip: SKIP_REASON }, () => {
  const d = initRoot('init-harness', { agents: '# AGENTS.md\n' });
  const r = runScript(INIT, ['--root', d, '--apply', '--harness', 'claude-code']);
  const all = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');
  assert.match(all, /claude-code/, `--harness value not reflected anywhere; out=${r.combined.slice(0, 400)}`);
});

test('init never touches the real repo when pointed at a temp root', { skip: SKIP_REASON }, () => {
  const d = initRoot('init-isolated', { agents: '# AGENTS.md\n' });
  const protectedBefore = protectSnapshot();
  runScript(INIT, ['--root', d, '--apply']);
  assertProtected(protectedBefore, 'init with temp root');
});

test('init on a root that already has a memory/ dir does not clobber it', { skip: SKIP_REASON }, () => {
  const d = bare('init-existing-memory');
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# existing decisions\n\n### ADR-0001：keep me\n');
  writeUtf8(path.join(d, 'memory', 'sessions', '2026-01-01-dsh-0000.md'), 'KEEP_SESSION');
  runScript(INIT, ['--root', d, '--apply']);
  assert.ok(fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8').includes('keep me'), 'init clobbered decisions.md');
  assert.ok(fs.existsSync(path.join(d, 'memory', 'sessions', '2026-01-01-dsh-0000.md')), 'init deleted an existing session file');
  assert.equal(fs.readFileSync(path.join(d, 'memory', 'sessions', '2026-01-01-dsh-0000.md'), 'utf8'), 'KEEP_SESSION');
});
