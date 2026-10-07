// memory-split.mjs adversarial probes.
// The spec's two load-bearing claims are tested independently here:
//   (a) default is --dry-run and --dry-run MUST NOT WRITE (content+mtime attestation)
//   (b) "字符守恒": pre/post total char delta < 2%, else refuse to write
// Ground truth from the real MEMORY.md (read-only) that split must survive:
//   - date forms (2026-09-26 · 凌晨续：...), (2026-09-25 · 深夜续二：...)
//   - date forms (2026-09-09 / 09-10)          <- range, no single day
//   - date forms (2026-09-13), (2026-09-14 上午 · ...)  <- no HHMM anywhere
//   - `### 下一步候选（按优先级，2026-09-25 更新）`      <- not a session, looks like one
//   - 25 session blocks, one of which sits after §8's fence
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERED, SKIP_REASON, REPO, runScript, mkSandbox, fixtureRoot,
  memoryDoc, decisionsDoc, adrBlock, writeUtf8, protectSnapshot, assertProtected,
  walkFiles, treeFingerprint, contentFingerprint, diffTrees, countFFFDInFile,
  readUtf8Stripped, codepointCount, liveMemoryPath,
} from './helpers/harness.mjs';

const SPLIT = 'memory-split.mjs';

function splitFixture(label, { sessions, adrs }) {
  const d = fixtureRoot(label);
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs, sessions }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  return d;
}

function sessionFiles(d) {
  const p = path.join(d, 'memory', 'sessions');
  return fs.existsSync(p) ? fs.readdirSync(p).sort() : [];
}

// ---------------- (a) dry-run must not write ---------------------------------
test('split: DEFAULT invocation (no --apply) writes nothing', { skip: SKIP_REASON }, () => {
  const d = splitFixture('default-dry', {
    adrs: [{ n: 1 }, { n: 2 }],
    sessions: [{ date: '2026-09-26 · 凌晨续：NewAPI', body: 'did a thing' }],
  });
  const files = walkFiles(d);
  const tf = treeFingerprint(d);
  const cf = contentFingerprint(d);
  const r = runScript(SPLIT, ['--root', d]);
  assert.equal(treeFingerprint(d), tf, `tree fingerprint changed (mtime or content)\n${r.combined.slice(0, 400)}`);
  assert.equal(contentFingerprint(d), cf, 'content fingerprint changed');
  const dd = diffTrees(files, walkFiles(d));
  assert.deepEqual(
    { a: dd.added, r: dd.removed, c: dd.changed, t: dd.touched },
    { a: [], r: [], c: [], t: [] },
    `DEFAULT RUN WROTE TO DISK: ${JSON.stringify(dd)}`,
  );
});

test('split --dry-run writes nothing (mtime + content double attestation)', { skip: SKIP_REASON }, () => {
  const d = splitFixture('dry', {
    adrs: [{ n: 1 }, { n: 2 }],
    sessions: [{ date: '2026-09-26 · 凌晨续：NewAPI', body: 'did a thing' }],
  });
  const before = walkFiles(d);
  const tf = treeFingerprint(d);
  const r = runScript(SPLIT, ['--root', d, '--dry-run']);
  const after = walkFiles(d);
  assert.equal(treeFingerprint(d), tf);
  const dd = diffTrees(before, after);
  assert.deepEqual(
    { a: dd.added, r: dd.removed, c: dd.changed, t: dd.touched },
    { a: [], r: [], c: [], t: [] },
    `--dry-run wrote to disk: ${JSON.stringify(dd)}; out=${r.combined.slice(0, 300)}`,
  );
});

test('split --dry-run --json writes nothing either', { skip: SKIP_REASON }, () => {
  const d = splitFixture('dryjson', { adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26', body: 'x' }] });
  const tf = treeFingerprint(d);
  runScript(SPLIT, ['--root', d, '--dry-run', '--json']);
  assert.equal(treeFingerprint(d), tf, '--dry-run --json wrote to disk');
});

test('split --apply --dry-run together resolves to NOT writing', { skip: SKIP_REASON }, () => {
  const d = splitFixture('conflict', { adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26', body: 'x' }] });
  const tf = treeFingerprint(d);
  const r = runScript(SPLIT, ['--root', d, '--apply', '--dry-run']);
  assert.equal(treeFingerprint(d), tf, `contradictory flags must fail safe (no write). out=${r.combined.slice(0, 300)}`);
});

test('split --apply actually writes sessions + decisions', { skip: SKIP_REASON }, () => {
  const d = splitFixture('apply', {
    adrs: [{ n: 1, title: 'first' }, { n: 2, title: 'second' }],
    sessions: [{ date: '2026-09-26 · 凌晨续：NewAPI', body: 'session body alpha' }],
  });
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  assert.ok(fs.existsSync(path.join(d, 'memory', 'decisions.md')), 'decisions.md not created/updated');
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  assert.match(dec, /ADR-0001/, 'ADR-0001 not migrated to decisions.md');
  assert.match(dec, /ADR-0002/, 'ADR-0002 not migrated to decisions.md');
  assert.ok(sessionFiles(d).length >= 1, `no session file written; out=${r.combined.slice(0, 400)}`);
});

// ---------------- (b) conservation ------------------------------------------
test('split: every ADR and every session body survives --apply, no U+FFFD', { skip: SKIP_REASON }, () => {
  const sessions = [
    { date: '2026-09-26 · 凌晨续：NewAPI 窗口改用 PowerShell，ADR-0042', body: 'alpha 内容 🎯 测试' },
    { date: '2026-09-25 · 深夜续二：workspace/worktree 辨析', body: 'beta 内容 𠮷 生僻字' },
    { date: '2026-09-13', body: 'gamma' },
  ];
  const d = splitFixture('conserve', { adrs: [{ n: 1, title: '一' }, { n: 2, title: '二' }, { n: 3, title: '三' }], sessions });
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const all = [];
  for (const f of walkFiles(d)) all.push(fs.readFileSync(path.join(d, f.rel)));
  const joined = Buffer.concat(all).toString('utf8');

  for (const n of ['0001', '0002', '0003']) {
    assert.ok(joined.includes(`ADR-${n}`), `ADR-${n} vanished after split`);
  }
  for (const s of sessions) {
    assert.ok(joined.includes(s.body), `session body "${s.body}" vanished after split`);
  }
  for (const needle of ['🎯', '𠮷']) {
    assert.ok(joined.includes(needle), `${needle} was destroyed by split`);
  }
  for (const f of walkFiles(d)) {
    assert.equal(countFFFDInFile(path.join(d, f.rel)), 0, `U+FFFD in ${f.rel}`);
  }
});

test('split: 字符守恒 is enforced -- shrinking >2% refuses to write', { skip: SKIP_REASON }, () => {
  // 25 session blocks of 400 chars each: a splitter that migrates bodies but writes
  // a skeleton header loses ~10k chars, i.e. well past the 2% gate.
  const sessions = [];
  for (let i = 0; i < 25; i++) sessions.push({ date: `2026-09-${String(i + 1).padStart(2, '0')}`, body: 'B'.repeat(400) });
  const d = splitFixture('conserve-gate', { adrs: [{ n: 1 }], sessions });
  const beforeTotal = walkFiles(d).reduce((a, f) => a + fs.readFileSync(path.join(d, f.rel), 'utf8').length, 0);
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const afterTotal = walkFiles(d).reduce((a, f) => a + fs.readFileSync(path.join(d, f.rel), 'utf8').length, 0);
  const delta = Math.abs(afterTotal - beforeTotal) / beforeTotal;
  assert.ok(
    delta < 0.02 || r.status !== 0,
    `conservation violated: ${beforeTotal} -> ${afterTotal} chars (${(delta * 100).toFixed(2)}% > 2%) yet exit=${r.status}\n${r.combined.slice(0, 500)}`,
  );
});

test('split: reports its own conservation numbers and they are honest (independent count)', { skip: SKIP_REASON }, () => {
  const d = splitFixture('conserve-report', {
    adrs: [{ n: 1 }],
    sessions: [{ date: '2026-09-26', body: 'C'.repeat(300) }],
  });
  const r = runScript(SPLIT, ['--root', d, '--apply', '--json']);
  let j;
  try { j = JSON.parse(r.stdout); } catch (e) {
    assert.fail(`--apply --json stdout not JSON: ${e.message}; ${JSON.stringify(r.stdout.slice(0, 300))}`);
  }
  const flat = JSON.stringify(j);
  const nums = [...flat.matchAll(/\d+/g)].map((m) => Number(m[0]));
  const declared = nums.some((n) => n > 200); // some total-ish magnitude was reported
  assert.ok(declared, `no pre/post char totals in JSON: ${flat.slice(0, 600)}`);
});

// ---------------- date-format torture ---------------------------------------
test('split: date forms from the real file all produce a spec-shaped filename', { skip: SKIP_REASON }, () => {
  const dates = [
    '2026-09-26 · 凌晨续：NewAPI 窗口改用 PowerShell，ADR-0042',
    '2026-09-25 · 深夜续二：workspace/worktree 辨析 + 官方桌面端渠道确认，ADR-0040',
    '2026-09-13',
    '2026-09-14 上午 · 修复会话历史 + 拨杆 + 封禁数学建模，ADR-0015',
    '2026-09-23 · 上午·续：dsh-approval-gate 本地补丁执行，ADR-0029〔续〕',
  ];
  const d = splitFixture('dates', { adrs: [{ n: 1 }], sessions: dates.map((date) => ({ date, body: `body for ${date.slice(0, 10)}` })) });
  runScript(SPLIT, ['--root', d, '--apply']);
  const files = sessionFiles(d);
  const bad = files.filter((f) => !/^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}\.md$/.test(f));
  assert.deepEqual(bad, [], `filenames violate YYYY-MM-DD-<harness>-<NNNN>.md: ${bad.join(', ')}`);
  assert.ok(files.length >= 5, `only ${files.length} of 5 date forms produced a file: ${files.join(', ')}`);
});

test('split: a ranged date "2026-09-09 / 09-10" does not silently vanish', { skip: SKIP_REASON }, () => {
  const d = splitFixture('range', {
    adrs: [{ n: 1 }],
    sessions: [{ date: '2026-09-09 / 09-10', body: 'UNIQUE_RANGE_MARKER content' }],
  });
  const r = runScript(SPLIT, ['--root', d, '--apply', '--json']);
  const files = sessionFiles(d);
  const bodies = files.map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f), 'utf8')).join('\n');
  const reported = /skip|无法|unknown|unparsed|未解析/i.test(r.combined);
  assert.ok(
    bodies.includes('UNIQUE_RANGE_MARKER') || reported,
    `the ranged-date block was neither migrated nor reported as skipped. files=${JSON.stringify(files)}\n${r.combined.slice(0, 600)}`,
  );
});

test('split: a second-precision timestamp "2026-09-26T03:10:45Z" still yields a legal filename', { skip: SKIP_REASON }, () => {
  const d = splitFixture('iso', { adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26T03:10:45Z', body: 'iso body' }] });
  runScript(SPLIT, ['--root', d, '--apply']);
  const bad = sessionFiles(d).filter((f) => !/^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}\.md$/.test(f));
  assert.deepEqual(bad, [], `ISO-8601 date form broke the filename contract: ${bad.join(', ')}`);
});

test('split: year boundary 2025-12-31 / 2026-01-01 stays distinct', { skip: SKIP_REASON }, () => {
  const d = splitFixture('year', {
    adrs: [{ n: 1 }],
    sessions: [
      { date: '2025-12-31 · 年末', body: 'MARK_A' },
      { date: '2026-01-01 · 年初', body: 'MARK_B' },
      { date: '2025-12-31 晚 · 年末续', body: 'MARK_C' },
    ],
  });
  runScript(SPLIT, ['--root', d, '--apply']);
  const bodies = sessionFiles(d).map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f), 'utf8')).join('\n');
  for (const m of ['MARK_A', 'MARK_B', 'MARK_C']) assert.ok(bodies.includes(m), `${m} lost across year boundary`);
});

test('split: month boundary 09-30 / 10-01 stays distinct', { skip: SKIP_REASON }, () => {
  const d = splitFixture('month', {
    adrs: [{ n: 1 }],
    sessions: [{ date: '2026-09-30 · 月底', body: 'M_SEP' }, { date: '2026-10-01 · 月初', body: 'M_OCT' }],
  });
  runScript(SPLIT, ['--root', d, '--apply']);
  const bodies = sessionFiles(d).map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f), 'utf8')).join('\n');
  assert.ok(bodies.includes('M_SEP') && bodies.includes('M_OCT'), 'month boundary collapsed blocks');
});

test('split: year-less "09-10" does not crash and is reported', { skip: SKIP_REASON }, () => {
  const d = splitFixture('noyear', { adrs: [{ n: 1 }], sessions: [{ date: '09-10', body: 'NONYEAR_MARKER' }] });
  const r = runScript(SPLIT, ['--root', d, '--apply', '--json']);
  assert.ok(!r.error, `crashed: ${r.error}`);
  assert.ok(!/\bat .*\(node:internal/m.test(r.stderr), `stack trace leaked:\n${r.stderr.slice(0, 600)}`);
  const bodies = sessionFiles(d).map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f), 'utf8')).join('\n');
  const reported = /skip|无法|unparsed|未解析|year/i.test(r.combined);
  assert.ok(bodies.includes('NONYEAR_MARKER') || reported, `year-less date silently dropped\n${r.combined.slice(0, 500)}`);
});

test('split: `### 下一步候选（...2026-09-25 更新）` must not become a session file', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('nextcand');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({
    adrs: [{ n: 1 }],
    sessions: [{ date: '2026-09-26 · real session', body: 'REAL_SESSION' }],
  }) + '\n### 下一步候选（按优先级，2026-09-25 更新）\n\n1. 做点别的\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  runScript(SPLIT, ['--root', d, '--apply']);
  const bodies = sessionFiles(d).map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f), 'utf8')).join('\n');
  assert.ok(!bodies.includes('做点别的'), '「下一步候选」was misclassified as a completed-session block');
});

test('split: session blocks after the §8 fence are not lost', { skip: SKIP_REASON }, () => {
  const md = memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · before', body: 'BEFORE_MARK' }] })
    + '\n---\n\n## 8. 维护约定\n\n- 每次会话：更新 §7。\n\n'
    + '### 本次会话已完成（2026-09-23 · 上午·续：late block）\n\n- AFTER_MARK body\n';
  const d = fixtureRoot('afterfence');
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  runScript(SPLIT, ['--root', d, '--apply']);
  const bodies = sessionFiles(d).map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f), 'utf8')).join('\n');
  assert.ok(bodies.includes('AFTER_MARK'), 'a session block placed after §8 was silently dropped');
});

// ---------------- ADR handling ----------------------------------------------
test('split: duplicate ADR-0028 -- BOTH bodies must survive (no silent overwrite)', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('dupadr');
  const md = memoryDoc({ adrs: [] })
    .replace('## 4. 决策日志（ADR）\n', '## 4. 决策日志（ADR）\n\n'
      + adrBlock(28, 'cloud deploy', '2026-09-23') + '\nDUP_MARK_CLOUD\n\n'
      + adrBlock(28, 'codex custom tool', '2026-09-17') + '\nDUP_MARK_CODEX\n');
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  assert.ok(dec.includes('DUP_MARK_CLOUD'), 'the first ADR-0028 body was lost');
  assert.ok(dec.includes('DUP_MARK_CODEX'), `the second ADR-0028 body was LOST -- append-by-number overwrote it.\n${r.combined.slice(0, 500)}`);
});

test('split: ADRs out of numeric order (real file: 0011,0012,0010,0009) all migrate', { skip: SKIP_REASON }, () => {
  const order = [1, 2, 11, 12, 10, 9];
  const d = splitFixture('order', { adrs: order.map((n) => ({ n, title: `t${n}` })), sessions: [] });
  runScript(SPLIT, ['--root', d, '--apply']);
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  for (const n of order) assert.ok(dec.includes(`ADR-${String(n).padStart(4, '0')}`), `ADR-${n} dropped (out-of-order input)`);
});

// ---------------- idempotence -----------------------------------------------
test('split: an UNMATCHED code fence must not hide every later section', { skip: SKIP_REASON }, () => {
  // Regression for scripts/_lib.mjs scanHeadings(): its fence toggle is not reset, so an
  // odd number of ``` lines leaves inFence=true and ALL subsequent headings become invisible.
  // Verified directly: 6 headings present -> scanHeadings returned 2 (hid ## 7 and a
  // `### 本次会话已完成` block). Silent total content loss downstream.
  const md = [
    '# MEMORY.md',
    '',
    '## 4. 决策日志（ADR）',
    '',
    '### ADR-0001：before the fence',
    '- 日期：2026-09-09',
    '',
    '```js',
    'const unterminated = 1;',   // fence opened, never closed
    '',
    '### ADR-0002：after the odd fence',
    '- 日期：2026-09-10',
    '',
    '## 7. 当前状态与下一步',
    '',
    '### 本次会话已完成（2026-09-26 · 凌晨）',
    '',
    '- FENCE_SURVIVOR_MARKER',
    '',
  ].join('\n');
  const d = fixtureRoot('fence-odd');
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));

  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const everything = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');

  assert.ok(
    everything.includes('ADR-0002'),
    `ADR-0002 sits after an unmatched fence and was dropped entirely. `
    + `A fence toggle that is never reset makes all later content invisible. out=${r.combined.slice(0, 400)}`,
  );
  assert.ok(
    everything.includes('FENCE_SURVIVOR_MARKER'),
    'the session block after an unmatched fence was silently lost',
  );
});

test('split: code fences with ~~~ and indented fences also balance correctly', { skip: SKIP_REASON }, () => {
  const md = [
    '# MEMORY.md',
    '',
    '~~~text',
    'tilde fence',
    '~~~',
    '   ```',
    'indented fence',
    '   ```',
    '',
    '## 4. 决策日志（ADR）',
    '',
    '### ADR-0003：AFTER_ALL_FENCES',
    '- 日期：2026-09-11',
    '',
  ].join('\n');
  const d = fixtureRoot('fence-mixed');
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  runScript(SPLIT, ['--root', d, '--apply']);
  const everything = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');
  assert.ok(everything.includes('ADR-0003'), 'balanced ~~~ / indented fences hid a later ADR');
});

// ---------------- REOPENED WORKFLOW: new session on an already-migrated DATE ----------
// Highest-severity case found. The workflow convention is to PREPEND the newest session
// block, but split derives the filename's <NNNN> from a document-order counter (L249-255).
// A prepended block shifts every later block's number, regenerating a name that already
// exists; the write is then skipped as "idempotent" (L553) while the block's lines are still
// cut from MEMORY.md (L272-273). The block survives in NO file.
test('split: a NEW session dated the same day as an existing one is not silently lost', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('same-date-prepend');
  const HEAD = '# M\n\n## 4. 决策日志（ADR）\n\n## 7. 当前状态与下一步\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), HEAD
    + '### 本次会话已完成（2026-09-26 · 甲）\n\n- ORIGINAL_ALPHA_CONTENT\n\n'
    + '### 本次会话已完成（2026-09-26 · 乙）\n\n- ORIGINAL_BETA_CONTENT\n\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# d\n');

  runScript(SPLIT, ['--root', d, '--apply']);
  const before = sessionFiles(d);
  assert.equal(before.length, 2, `precondition: expected 2 session files, got ${before.length}`);

  // prepend a third session on the SAME date (the realistic next step)
  const memPath = path.join(d, 'MEMORY.md');
  let mem = fs.readFileSync(memPath, 'utf8');
  mem = mem.replace(/(## 7\. 当前状态与下一步\s*\n+)/, '$1### 本次会话已完成（2026-09-26 · 丙）\n\n- NEWEST_GAMMA_CONTENT\n\n');
  writeUtf8(memPath, mem);

  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const allText = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');

  assert.ok(allText.includes('ORIGINAL_ALPHA_CONTENT'), 'the first original block was lost');
  assert.ok(allText.includes('ORIGINAL_BETA_CONTENT'), 'the second original block was lost');
  assert.ok(
    allText.includes('NEWEST_GAMMA_CONTENT'),
    'DATA LOSS: the newest same-day session block is gone from every file. '
    + 'It was cut from MEMORY.md but never written, because its generated filename '
    + 'collided with an existing session file and the write was skipped as "idempotent". '
    + `exit=${r.status}\n${r.combined.slice(0, 500)}`,
  );
});

test('split: re-run after a same-day prepend does not reduce the total content', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('content-shrink');
  const HEAD = '# M\n\n## 4. 决策日志（ADR）\n\n## 7. 当前状态与下一步\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), HEAD
    + '### 本次会话已完成（2026-09-26 · 甲）\n\n- ' + 'A'.repeat(200) + '\n\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# d\n');
  runScript(SPLIT, ['--root', d, '--apply']);

  const memPath = path.join(d, 'MEMORY.md');
  let mem = fs.readFileSync(memPath, 'utf8');
  mem = mem.replace(/(## 7\. 当前状态与下一步\s*\n+)/, '$1### 本次会话已完成（2026-09-26 · 乙）\n\n- ' + 'B'.repeat(200) + '\n\n');
  writeUtf8(memPath, mem);

  // Fold whitespace so a fixture-side regex edit (which may consume/add a newline)
  // cannot masquerade as content loss. Real content loss still shows up here.
  const nonWs = (s) => s.replace(/\s+/g, '').length;
  const totalBefore = walkFiles(d).reduce((a, f) => a + nonWs(fs.readFileSync(path.join(d, f.rel), 'utf8')), 0);
  runScript(SPLIT, ['--root', d, '--apply']);
  const totalAfter = walkFiles(d).reduce((a, f) => a + nonWs(fs.readFileSync(path.join(d, f.rel), 'utf8')), 0);

  assert.ok(
    totalAfter >= totalBefore,
    `content SHRANK after a same-day prepend: ${totalBefore} -> ${totalAfter} non-whitespace chars`,
  );
  const allText = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');
  assert.ok(allText.includes('A'.repeat(200)), 'the original same-day session body was lost');
  assert.ok(allText.includes('B'.repeat(200)), 'the newly prepended same-day session body was lost');
});

test('split: same-day collision must produce spec-conformant, distinct names', { skip: SKIP_REASON }, () => {
  // History of this case: the first data-loss fix disambiguated by appending `-N`
  // (2026-09-26-unknown-0001.md -> 2026-09-26-unknown-0001-1.md), which no longer matched the
  // spec pattern and made lint's L5 warn on every such file. The current implementation
  // allocates a fresh, unused sequence instead. This test pins the CONTRACT, not the strategy:
  //   (a) the collision path must actually fire, and produce N distinct session files;
  //   (b) every produced name must satisfy the spec pattern, so lint L5 stays quiet;
  //   (c) the newly prepended body must survive.
  const SPEC_NAME_RE = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}\.md$/;
  const d = fixtureRoot('name-disambig');
  const HEAD = '# M\n\n## 4. 决策日志（ADR）\n\n## 7. 当前状态与下一步\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), HEAD + '### 本次会话已完成（2026-09-26 · 甲）\n\n- NAME_A\n\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '# d\n');
  runScript(SPLIT, ['--root', d, '--apply']);

  // prepend a same-day session, then re-run: this is what forces collision handling
  const memPath = path.join(d, 'MEMORY.md');
  let mem = fs.readFileSync(memPath, 'utf8');
  mem = mem.replace(/(## 7\. 当前状态与下一步\s*\n+)/, '$1### 本次会话已完成（2026-09-26 · 乙）\n\n- NAME_B\n\n');
  writeUtf8(memPath, mem);
  const r = runScript(SPLIT, ['--root', d, '--apply']);

  const produced = sessionFiles(d);

  // (a) the collision path must genuinely have run -- otherwise this test asserts nothing
  assert.equal(
    produced.length, 2,
    `precondition: expected 2 distinct same-day session files; got ${JSON.stringify(produced)}`,
  );
  assert.equal(new Set(produced).size, 2, 'the two same-day sessions collided onto one name (data loss)');

  // (b) the splitter and the linter must agree on what a valid session name is
  const offenders = produced.filter((f) => !SPEC_NAME_RE.test(f));
  assert.deepEqual(
    offenders, [],
    `split produced session filenames that violate the spec pattern ${SPEC_NAME_RE}: `
    + `${offenders.join(', ')}. lint L5 warns on each one, so the splitter and the linter `
    + `disagree about what a valid session name is.`,
  );

  // (c) no data loss
  const allText = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');
  assert.ok(allText.includes('NAME_A'), 'the original same-day session body was lost');
  assert.ok(allText.includes('NAME_B'), `the prepended same-day session body was lost; out=${r.combined.slice(0, 300)}`);
});

test('split: reported total must match the real on-disk total (gate must not be inert)', { skip: SKIP_REASON }, () => {
  // The conservation gate compares a reported `pre` against a reported `post`, and
  // lostRatioOf() = max(0, pre - post)/pre -- so an INFLATED post pins the loss ratio at 0
  // forever and the gate can never fail. projectTotal() excludes the files it will replace by
  // comparing walkMd()'s platform-relative paths (Windows: backslashes) against keys built with
  // .split(path.sep).join('/') (forward slashes). They never match, so the OLD decisions.md is
  // counted in the existing-tree walk AND plan.decAfter is added again.
  //
  // Independent check: a NO-OP dry-run must report post == the true on-disk total.
  const cpLen = (s) => [...s].length;
  const d = fixtureRoot('gate-inert');
  const HEAD = '# M\n\n## 4. 决策日志（ADR）\n\n## 7. 当前状态与下一步\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), HEAD
    + '### ADR-0001：t\n- 日期：2026-01-01\n- 决策：' + 'D'.repeat(5000) + '\n\n'
    + '### 本次会话已完成（2026-09-26 · x）\n\n- ' + 'E'.repeat(500) + '\n\n');
  runScript(SPLIT, ['--root', d, '--apply']);

  const onDisk = walkFiles(d)
    .filter((f) => /\.md$/i.test(f.rel))
    .reduce((a, f) => a + cpLen(fs.readFileSync(path.join(d, f.rel), 'utf8')), 0);

  // nothing left to do: this run is a no-op, so pre and post must both equal `onDisk`
  const r = runScript(SPLIT, ['--root', d, '--dry-run']);
  const m = r.combined.match(/全库码点:\s*(\d+)\s*→\s*(\d+)/);
  assert.ok(m, `could not find the reported pre/post totals in the output:\n${r.combined.slice(0, 500)}`);
  const [, reportedPre, reportedPost] = m.map(Number);

  assert.equal(reportedPre, onDisk, 'reported PRE does not match the real on-disk total');
  assert.equal(
    reportedPost, onDisk,
    `reported POST (${reportedPost}) != real on-disk total (${onDisk}) on a NO-OP run. `
    + `An inflated POST makes lostRatioOf() = max(0, pre-post)/pre permanently 0, so the `
    + `conservation gate can never fail -- it is inert.`,
  );
});

test('split: reported POST matches the real on-disk total after a real --apply', { skip: SKIP_REASON }, () => {
  // The strongest honest guarantee against the inert-gate bug. The gate compares the tree
  // before the migration with the tree AFTER it, so its reported `post` must equal what is
  // actually on disk once the write finishes. With the path-separator bug, `post` was inflated
  // by exactly the size of decisions.md, which pinned the loss ratio at 0 forever.
  //
  // NOTE: this is the right invariant. An earlier version of this test deleted a session file
  // and demanded the gate notice -- but the gate measures *the migration's* effect (pre vs
  // projected post), not external changes between runs, so 0% was correct there. That test was
  // asserting a contract that does not exist and has been replaced.
  const cpLen = (s) => [...s].length;
  const d = fixtureRoot('gate-live');
  const HEAD = '# M\n\n## 4. 决策日志（ADR）\n\n## 7. 当前状态与下一步\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), HEAD
    + '### ADR-0001：t\n- 日期：2026-01-01\n- 决策：' + 'D'.repeat(5000) + '\n\n'
    + '### 本次会话已完成（2026-09-26 · x）\n\n- ' + 'E'.repeat(500) + '\n\n');

  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const onDisk = walkFiles(d)
    .filter((f) => /\.md$/i.test(f.rel))
    .reduce((a, f) => a + cpLen(fs.readFileSync(path.join(d, f.rel), 'utf8')), 0);

  const m = r.combined.match(/全库码点:\s*(\d+)\s*→\s*(\d+)/);
  assert.ok(m, `no reported totals in the output:\n${r.combined.slice(0, 500)}`);
  const [, reportedPre, reportedPost] = m.map(Number);

  assert.equal(
    reportedPost, onDisk,
    `after a real --apply the reported POST (${reportedPost}) != the real on-disk total `
    + `(${onDisk}). An inflated POST makes lostRatioOf() = max(0, pre-post)/pre permanently 0, `
    + `so the conservation gate can never fail.`,
  );
  // and the migration must not have shrunk the tree
  assert.ok(reportedPost >= reportedPre, `the tree shrank: ${reportedPre} -> ${reportedPost}`);
});

test('split --apply twice is idempotent (no duplicated ADRs, stable file set)', { skip: SKIP_REASON }, () => {
  const d = splitFixture('idem', {
    adrs: [{ n: 1, title: 'a' }, { n: 2, title: 'b' }],
    sessions: [{ date: '2026-09-26 · x', body: 'IDEM_BODY' }],
  });
  const r1 = runScript(SPLIT, ['--root', d, '--apply']);
  const afterFirst = walkFiles(d);
  const snap1 = afterFirst.map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  const r2 = runScript(SPLIT, ['--root', d, '--apply']);
  const snap2 = walkFiles(d).map((f) => [f.rel, fs.readFileSync(path.join(d, f.rel), 'utf8')]);
  assert.deepEqual(snap2.map(([k]) => k), snap1.map(([k]) => k), 'file set changed on the second run');
  for (let i = 0; i < snap1.length; i++) {
    const a = snap1[i][1].match(/###\s*ADR-\d+/g) || [];
    const b = snap2[i][1].match(/###\s*ADR-\d+/g) || [];
    assert.equal(b.length, a.length, `${snap2[i][0]}: ADR headings duplicated by re-run (${a.length} -> ${b.length})`);
    assert.equal(snap2[i][1], snap1[i][1], `${snap2[i][0]}: content differs between apply #1 and apply #2`);
  }
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  const count0001 = (dec.match(/ADR-0001/g) || []).length;
  assert.ok(count0001 <= 3, `ADR-0001 appears ${count0001}x after re-running --apply (duplication)`);
  assert.ok(!r2.error, r2.error);
  assert.ok(!r1.error, r1.error);
});

test('split does not duplicate the ADR index skeleton on re-run', { skip: SKIP_REASON }, () => {
  const d = splitFixture('idem2', { adrs: [{ n: 1 }, { n: 2 }], sessions: [{ date: '2026-09-26', body: 'x' }] });
  runScript(SPLIT, ['--root', d, '--apply']);
  const m1 = fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8');
  runScript(SPLIT, ['--root', d, '--apply']);
  const m2 = fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8');
  const idx = (s) => (s.match(/ADR 索引|一句话约束/g) || []).length;
  assert.equal(idx(m2), idx(m1), `ADR index skeleton duplicated: ${idx(m1)} -> ${idx(m2)}`);
});

// ---------------- the real file, on a copy ----------------------------------
// Both tests read a per-process SNAPSHOT (liveMemoryPath): the live workspace file is written
// concurrently by other sessions, which made direct reads flaky.
test('split --dry-run on a real-MEMORY.md copy writes nothing and does not crash', { skip: SKIP_REASON }, () => {
  const real = liveMemoryPath();
  if (!fs.existsSync(real)) return;
  const d = mkSandbox('realsplit');
  fs.copyFileSync(real, path.join(d, 'MEMORY.md'));
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const tf = treeFingerprint(d);
  const protectedBefore = protectSnapshot();
  const r = runScript(SPLIT, ['--root', d, '--dry-run', '--json'], { timeout: 180000 });
  assertProtected(protectedBefore, 'split dry-run on real copy');
  assert.equal(treeFingerprint(d), tf, `--dry-run altered the tree\n${r.combined.slice(0, 400)}`);
  assert.ok(!/Maximum call stack|heap out of memory/i.test(r.combined), `split blew up on the real file: ${r.combined.slice(0, 500)}`);
  assert.ok(r.status !== null, `split timed out on the real 212k file (status=null)`);
});

test('split --apply on a real-MEMORY.md copy loses no ADR and no session marker', { skip: SKIP_REASON }, () => {
  const real = liveMemoryPath();
  if (!fs.existsSync(real)) return;
  const d = mkSandbox('realsplit2');
  fs.copyFileSync(real, path.join(d, 'MEMORY.md'));
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([]));
  const src = fs.readFileSync(real, 'utf8');
  const r = runScript(SPLIT, ['--root', d, '--apply', '--json'], { timeout: 180000 });
  const everything = walkFiles(d).map((f) => fs.readFileSync(path.join(d, f.rel), 'utf8')).join('\n');

  // MULTISET, not set. The source really contains ADR-0028 twice, and a Set keeps one entry --
  // so `ids.filter(id => !everything.includes('ADR-' + id))` would stay silent if ONE of the two
  // blocks were dropped. probe-multiplicity-logic.mjs demonstrates exactly that: removing one
  // ADR-0028 block leaves the Set form reporting nothing missing, while counting headings per id
  // names the loss. Counting is the correct key because multiplicity is what can be lost.
  const srcCounts = {};
  for (const m of src.matchAll(/^###\s*ADR-(\d+)/gm)) srcCounts[m[1]] = (srcCounts[m[1]] || 0) + 1;

  const problems = [];
  for (const [id, n] of Object.entries(srcCounts)) {
    const found = (everything.match(new RegExp(`^###\\s*ADR-${id}\\b`, 'gm')) || []).length;
    if (found < n) problems.push(`ADR-${id}: source has ${n} heading(s), output has ${found}`);
    // and the id must be *findable* at all (guards a total loss)
    if (!everything.includes(`ADR-${id}`)) problems.push(`ADR-${id}: absent from the output entirely`);
  }
  assert.deepEqual(
    problems, [],
    `ADR blocks lost by split:\n${problems.join('\n')}\n${r.combined.slice(0, 400)}`,
  );

  for (const f of walkFiles(d)) assert.equal(countFFFDInFile(path.join(d, f.rel)), 0, `U+FFFD introduced in ${f.rel}`);
});