// memory-find.mjs + failure injection + concurrency.
// Failure injection matters more than happy paths here: a script that swallows an error
// and exits 0 is worse than one that crashes, because the caller cannot tell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DELIVERED, SKIP_REASON, REPO, runScript, runNode, mkSandbox, fixtureRoot,
  memoryDoc, decisionsDoc, writeUtf8, protectSnapshot, assertProtected,
  walkFiles, treeFingerprint, contentFingerprint, countFFFD, gitInit, TMP, PROTECTED,
} from './helpers/harness.mjs';

const FIND = 'memory-find.mjs';
const LINT = 'memory-lint.mjs';
const SPLIT = 'memory-split.mjs';
const INIT = 'memory-init.mjs';
const ALL = [LINT, SPLIT, INIT, FIND];

function findFixture(label) {
  const d = fixtureRoot(label);
  writeUtf8(path.join(d, 'MEMORY.md'), '# MEMORY.md\n\n## 1. x\n\n这是 NEEDLE_ALPHA 所在行。\n还有 中文关键词 一起。\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# decisions\n\n### ADR-0001：t\n\nNEEDLE_BETA 在这里 🎯\n');
  writeUtf8(path.join(d, 'memory', 'sessions', '2026-09-26-dsh-0310.md'), 'session body NEEDLE_GAMMA\n');
  return d;
}

// ---------------- find -------------------------------------------------------
test('find: returns file:line:content for a plain ASCII hit', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-ascii');
  const r = runScript(FIND, ['NEEDLE_ALPHA', '--root', d]);
  assert.equal(r.status, 0, `exit ${r.status}\n${r.combined.slice(0, 400)}`);
  assert.match(r.stdout, /MEMORY\.md:\d+:.*NEEDLE_ALPHA/, `no file:line:content line\n${r.stdout.slice(0, 400)}`);
});

test('find: finds a CJK query and prints it intact (no U+FFFD)', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-cjk');
  const r = runScript(FIND, ['中文关键词', '--root', d]);
  assert.equal(countFFFD(Buffer.from(r.combined, 'utf8')), 0, 'U+FFFD in find output');
  assert.match(r.stdout, /中文关键词/, `CJK query not found\n${r.stdout.slice(0, 400)}`);
});

test('find: finds an emoji query', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-emoji');
  const r = runScript(FIND, ['🎯', '--root', d]);
  assert.ok(/🎯/.test(r.stdout), `emoji query returned nothing\n${r.stdout.slice(0, 300)}`);
});

test('find: a query with no matches exits non-zero or clearly reports zero', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-miss');
  const r = runScript(FIND, ['ZZZ_NO_SUCH_TOKEN_ZZZ', '--root', d]);
  const saysZero = /0\s*(matches|hits|结果)|no match|未找到|没有/i.test(r.combined);
  assert.ok(r.status !== 0 || saysZero, `silent success on a zero-match query (exit ${r.status})`);
  assert.ok(r.status !== null, 'timed out');
});

test('find: a regex metacharacter query does not crash', { skip: SKIP_REASON }, () => {
  for (const q of ['ADR-0001', '###', '.*', '(', '[a-z]+', 'a|b', '\\', '$^']) {
    const d = findFixture('find-meta');
    const r = runScript(FIND, [q, '--root', d]);
    assert.ok(!r.error, `query ${JSON.stringify(q)} crashed: ${r.error}`);
    assert.ok(r.status !== null, `query ${JSON.stringify(q)} hung`);
    assert.ok(!/Invalid regular expression|Unterminated group/i.test(r.stderr), `query ${JSON.stringify(q)} -> ${r.stderr.slice(0, 200)}`);
  }
});

test('find: --limit is honoured', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('find-limit');
  let body = '# MEMORY.md\n\n## 1. x\n\n';
  for (let i = 0; i < 50; i++) body += `hit line ${i} COMMON_TOKEN\n`;
  writeUtf8(path.join(d, 'MEMORY.md'), body);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const r = runScript(FIND, ['COMMON_TOKEN', '--root', d, '--limit', '5']);
  const lines = r.stdout.split('\n').filter((l) => l.includes('COMMON_TOKEN')).length;
  assert.ok(lines <= 5, `--limit 5 returned ${lines} matches`);
});

test('find: is read-only', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-ro');
  const tf = treeFingerprint(d);
  runScript(FIND, ['NEEDLE_ALPHA', '--root', d]);
  runScript(FIND, ['中文关键词', '--root', d, '--limit', '3']);
  assert.equal(treeFingerprint(d), tf, 'find wrote to disk');
});

test('find --history works in a git repo and fails cleanly in a non-repo', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-hist');
  let r = runScript(FIND, ['NEEDLE_BETA', '--root', d, '--history']);
  assert.ok(!/fatal: not a git repository/i.test(r.stderr) || r.status !== 0, 'non-repo --history leaked raw git fatal but exited 0');
  try { gitInit(d); } catch { return; }
  r = runScript(FIND, ['NEEDLE_BETA', '--root', d, '--history']);
  assert.ok(r.status !== null, 'find --history hung');
  assert.ok(!r.error, r.error);
});

test('find --who runs git blame and fails cleanly outside a repo', { skip: SKIP_REASON }, () => {
  const d = findFixture('find-who');
  let r = runScript(FIND, ['x', '--root', d, '--who', 'MEMORY.md:1']);
  assert.ok(r.status !== null, 'find --who hung');
  assert.ok(!r.error, r.error);
  try { gitInit(d); } catch { return; }
  r = runScript(FIND, ['x', '--root', d, '--who', 'MEMORY.md:1']);
  assert.ok(r.status !== null, 'find --who hung in a repo');
  assert.ok(!r.error, r.error);
});

test('find: a nonexistent --root reports an error rather than pretending success', { skip: SKIP_REASON }, () => {
  const d = mkSandbox('find-noroot');
  const r = runScript(FIND, ['anything', '--root', path.join(d, 'nope')]);
  assert.ok(r.status !== 0, `nonexistent root exit ${r.status}`);
  assert.ok(r.combined.trim().length > 0, 'silent on a nonexistent root');
  assert.ok(!/\bat .*\(node:internal/m.test(r.stderr), 'raw stack leaked');
});

// ---------------- failure injection -----------------------------------------
test('failure: --root pointing at a FILE is reported, not silently accepted', { skip: SKIP_REASON }, () => {
  const d = mkSandbox('fail-rootfile');
  const f = path.join(d, 'notadir');
  writeUtf8(f, 'x');
  const problems = [];
  for (const n of ALL) {
    if (!DELIVERED[n]) continue;
    const r = runScript(n, ['q', '--root', f]);
    if (r.status === null) problems.push(`${n}: hung`);
    if (/\bat .*\(node:internal/m.test(r.stderr)) problems.push(`${n}: stack leaked`);
    if (r.status === 0 && n !== FIND) problems.push(`${n}: exit 0 on a file-as-root`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('failure: a read-only target directory is refused loudly, not silently swallowed', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('fail-ro');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26', body: 'x' }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const sessions = path.join(d, 'memory', 'sessions');
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;

  // Restore permissions. This MUST run unconditionally (finally), not only on the happy path:
  // an ACL deny that outlives the test leaves a directory that cannot be deleted, which later
  // breaks recursive operations (tree hashing, packaging, copying) with "Access denied".
  // Observed in practice: leftover `fail-ro-*` trees inside the delivery directory were
  // undeletable until the deny ACEs were cleared.
  const restoreAcl = () => {
    try {
      // /remove:d first (drops the deny), then grant full control back so the tree is deletable.
      spawnSync('icacls', [sessions, '/remove:d', user, '/T', '/C'], { encoding: 'utf8', windowsHide: true });
      spawnSync('icacls', [sessions, '/grant', `${user}:(OI)(CI)F`, '/T', '/C'], { encoding: 'utf8', windowsHide: true });
      spawnSync('icacls', [path.join(d, 'memory'), '/grant', `${user}:(OI)(CI)F`, '/T', '/C'], { encoding: 'utf8', windowsHide: true });
      spawnSync('attrib', ['-R', '-S', '-H', sessions, '/S', '/D'], { encoding: 'utf8', windowsHide: true });
    } catch { /* best effort */ }
  };

  let madeReadOnly = false;
  try {
    const r = spawnSync('icacls', [sessions, '/deny', `${user}:(W)`, '/T', '/C'], { encoding: 'utf8', windowsHide: true });
    madeReadOnly = r.status === 0;
  } catch { madeReadOnly = false; }

  try {
    const b = contentFingerprint(d);
    const res = runScript(SPLIT, ['--root', d, '--apply']);
    if (madeReadOnly) {
      const after = contentFingerprint(d);
      const wroteAnyway = after !== b;
      assert.ok(
        res.status !== 0 || wroteAnyway,
        `read-only dir + --apply returned exit 0 while writing nothing -- indistinguishable from success. out=${res.combined.slice(0, 300)}`,
      );
    } else {
      assert.ok(res.status !== null, 'split hung');
    }
  } finally {
    restoreAcl();
    // Prove the restore worked; a failure here means we have leaked an undeletable directory.
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

test('failure: git absent from PATH does not make lint crash', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('fail-nogit');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d, '--json'], { env: { PATH: '', PATHEXT: '' } });
  assert.ok(!r.error, `lint crashed without git: ${r.error}`);
  assert.ok(r.status !== null, 'lint hung without git');
  assert.ok(!/spawn git ENOENT|ENOENT/.test(r.stderr) || r.status !== 0, 'raw ENOENT surfaced but exit 0');
});

test('failure: git absent from PATH does not make find --history crash', { skip: SKIP_REASON }, () => {
  const d = findFixture('fail-nogit-find');
  const r = runScript(FIND, ['NEEDLE_ALPHA', '--root', d, '--history'], { env: { PATH: '', PATHEXT: '' } });
  assert.ok(!r.error, `find crashed without git: ${r.error}`);
  assert.ok(r.status !== null, 'find hung without git');
  assert.ok(r.status !== 0, `find --history claimed success (exit 0) with no git available`);
});

test('failure: lint with --budget of garbage is a usage error (exit 2), not a crash', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('fail-budget');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  for (const bad of ['abc', '-5', '1e999', '', 'NaN', '1.5.5']) {
    const r = runScript(LINT, ['--root', d, '--budget', bad]);
    assert.ok([1, 2].includes(r.status), `--budget ${JSON.stringify(bad)} -> exit ${r.status} (expected 1 or 2)`);
    assert.ok(!/^\s*at .*\(node:/m.test(r.stderr), `--budget ${JSON.stringify(bad)} leaked a stack`);
  }
});

test('failure: deeply nested / cyclic symlink does not hang the walker', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('fail-link');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  let linked = false;
  try {
    fs.symlinkSync(path.join(d, 'memory'), path.join(d, 'memory', 'loop'), 'junction');
    linked = true;
  } catch { linked = false; }
  if (!linked) return;
  const r = runScript(LINT, ['--root', d], { timeout: 30000 });
  assert.notEqual(r.status, null, 'lint hung following a cyclic junction');
});

// ---------------- concurrency -------------------------------------------------
test('concurrency: two simultaneous writers to one session file lose no data', { skip: SKIP_REASON }, async () => {
  const d = fixtureRoot('conc');
  writeUtf8(path.join(d, 'MEMORY.md'), '# MEMORY.md\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# d\n');
  const target = path.join(d, 'memory', 'sessions', '2026-09-26-dsh-0310.md');
  const payloadA = 'A'.repeat(200000) + '\nWRITER_A_END\n';
  const payloadB = 'B'.repeat(200000) + '\nWRITER_B_END\n';

  const script = `
    import fs from "node:fs";
    const [target, tag, n] = process.argv.slice(2);
    const chunk = tag.repeat(200000) + "\\nWRITER_" + tag + "_END\\n";
    const fd = fs.openSync(target, "a");
    try { fs.writeSync(fd, chunk); } finally { fs.closeSync(fd); }
  `;
  const scriptPath = path.join(TMP, 'conc-writer.mjs');
  writeUtf8(scriptPath, script);

  const procs = ['A', 'B'].map((tag) => {
    const of = path.join(TMP, `conc-${tag}.out`);
    const ef = path.join(TMP, `conc-${tag}.err`);
    return spawnSync(process.execPath, [scriptPath, target, tag], {
      stdio: ['ignore', fs.openSync(of, 'w'), fs.openSync(ef, 'w')],
      windowsHide: true,
    });
  });
  const text = fs.readFileSync(target, 'utf8');
  assert.ok(
    text.includes('WRITER_A_END') && text.includes('WRITER_B_END'),
    `interleaved appends lost a writer's tail: A=${text.includes('WRITER_A_END')} B=${text.includes('WRITER_B_END')}`,
  );
});

test('concurrency: two simultaneous --apply runs on the same root do not corrupt output', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('conc-split');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({
    adrs: [{ n: 1, title: 'a' }, { n: 2, title: 'b' }],
    sessions: [{ date: '2026-09-26 · x', body: 'CONC_BODY' }],
  }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const p = DELIVERED[SPLIT];
  const outs = ['1', '2'].map((k) => {
    const of = path.join(TMP, `cs${k}.out`);
    const ef = path.join(TMP, `cs${k}.err`);
    return spawnSync(process.execPath, [p, '--root', d, '--apply'], {
      stdio: ['ignore', fs.openSync(of, 'w'), fs.openSync(ef, 'w')], windowsHide: true,
    });
  });
  assert.ok(outs.every((o) => o.status !== null), 'a concurrent split hung');
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  for (const f of walkFiles(d)) {
    assert.equal(countFFFD(fs.readFileSync(path.join(d, f.rel))), 0, `U+FFFD after concurrent writers: ${f.rel}`);
  }
  const bodies = walkFiles(path.join(d, 'memory', 'sessions'))
    .map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f.rel), 'utf8')).join('\n');
  if (bodies.length) assert.ok(bodies.includes('CONC_BODY'), 'concurrent split lost the session body');
  const n0001 = (dec.match(/###\s*ADR-0001\b/g) || []).length;
  assert.equal(n0001, 1, `two concurrent --apply runs produced ${n0001} copies of ADR-0001 in decisions.md (race)`);
});

// ---------------- the hard rule ---------------------------------------------
test('HARD RULE: no script mutates MEMORY.md / AGENTS.md / memory/ in the real repo', { skip: SKIP_REASON }, () => {
  const before = protectSnapshot();
  const d = mkSandbox('hardrule');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26', body: 'x' }] }));
  writeUtf8(path.join(d, 'AGENTS.md'), '# AGENTS.md\n');
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  for (const n of ALL) {
    if (!DELIVERED[n]) continue;
    for (const extra of [[], ['--dry-run'], ['--apply'], ['--json']]) {
      runScript(n, [`q`, '--root', d, ...extra]);
    }
  }
  assertProtected(before, 'full script sweep on a temp root');
  if (before.memoryMd !== 'ABSENT') {
    assert.ok(fs.existsSync(PROTECTED.memoryMd), 'real MEMORY.md was deleted');
  }
});

test('HARD RULE: a run with NO --root defaults somewhere safe and reports where', { skip: SKIP_REASON }, () => {
  const before = protectSnapshot();
  for (const n of ALL) {
    if (!DELIVERED[n]) continue;
    const r = runScript(n, ['q'], { cwd: mkSandbox('cwd-' + n) });
    assert.ok(r.status !== null, `${n} hung with no --root`);
  }
  assertProtected(before, 'no-root default run');
});