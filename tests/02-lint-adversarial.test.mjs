// L1-L7 adversarial probes, weighted to the REAL workspace's known shape.
// Ground truth gathered from the real MEMORY.md (read-only):
//   - ADR-0028 appears as a heading TWICE (L1034 cloud deploy, L1050 Codex custom tool)
//   - ADR-0009/ADR-0010 appear out of numeric order (0011,0012 then 0010,0009)
//   - 25 `### 本次会话已完成` blocks in §7, dates from 2026-09-09 to 2026-09-26
//   - date formats vary: (2026-09-09 / 09-10), (2026-09-13), (2026-09-14 上午 · ...)
//   - §7 has session blocks ABOVE and BELOW `### 下一步候选`, one even after §8's fence
//   - §N refs used: §1 §3 §4 §5 §6 §7 (all resolvable)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERED, SKIP_REASON, REPO, runScript, mkSandbox, fixtureRoot,
  memoryDoc, decisionsDoc, adrBlock, writeUtf8, protectSnapshot, assertProtected,
  walkFiles, diffTrees, codepointCount, gitInit, gitAvailable, isGitRepo,
  liveMemoryPath, liveAgentsPath,
} from './helpers/harness.mjs';

const LINT = 'memory-lint.mjs';

function padTo(s, n) {
  if (s.length > n) throw new Error(`padTo: base ${s.length} > target ${n}`);
  return s + 'x'.repeat(n - s.length);
}

/** Build a root with exact-length AGENTS.md + MEMORY.md (pure ASCII => chars==bytes==utf16). */
function budgetRoot(agentsLen, memoryLen) {
  const d = fixtureRoot('budget');
  const a = padTo('# AGENTS.md fixture\n', agentsLen);
  const m = padTo('# MEMORY.md fixture\n\n## 0. x\n', memoryLen);
  writeUtf8(path.join(d, 'AGENTS.md'), a);
  writeUtf8(path.join(d, 'MEMORY.md'), m);
  return { root: d, total: agentsLen + memoryLen, agentsLen, memoryLen };
}

test('lint L1: over-budget exits 1', { skip: SKIP_REASON }, () => {
  const { root, total } = budgetRoot(500, 1500);
  const r = runScript(LINT, ['--root', root, '--budget', String(total - 1)]);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.combined.slice(0, 600)}`);
  assert.match(r.combined, /L1/i, 'failure output should name the L1 check');
});

test('lint L1: exactly at budget exits 0 (boundary is inclusive per "<= budget")', { skip: SKIP_REASON }, () => {
  const { root, total } = budgetRoot(500, 1500);
  assert.equal(codepointCount('x'), 1);
  const r = runScript(LINT, ['--root', root, '--budget', String(total)]);
  assert.equal(r.status, 0, `total=${total} exactly at budget should pass, got exit ${r.status}\n${r.combined.slice(0, 600)}`);
});

test('lint L1: reports a char count matching an independently computed ASCII count', { skip: SKIP_REASON }, () => {
  const { root, total } = budgetRoot(300, 700);
  const r = runScript(LINT, ['--root', root, '--budget', '10', '--json']);
  let j;
  try { j = JSON.parse(r.stdout); } catch (e) {
    assert.fail(`--json not parseable: ${e.message}; stdout=${JSON.stringify(r.stdout.slice(0, 300))}`);
  }
  const flat = JSON.stringify(j);
  const nums = [...flat.matchAll(/\d+/g)].map((m) => Number(m[0]));
  assert.ok(
    nums.includes(total),
    `lint never reports the true total ${total}; JSON=${flat.slice(0, 800)}`,
  );
});

// --- L3: the headline real-world defect -------------------------------------
test('lint L1: counts CHARACTERS not BYTES (real MEMORY.md: 341024 B vs 212540 chars, ratio 1.60)', { skip: SKIP_REASON }, () => {
  // Discriminating fixture: char total 300, byte total 700.
  // budget 400 => char-counting passes, byte-counting fails.
  const d = fixtureRoot('chars-vs-bytes');
  writeUtf8(path.join(d, 'AGENTS.md'), 'a'.repeat(100));          //  100 chars / 100 bytes
  writeUtf8(path.join(d, 'MEMORY.md'), '字'.repeat(200));          //  200 chars / 600 bytes
  const r = runScript(LINT, ['--root', d, '--budget', '400']);
  assert.equal(
    r.status, 0,
    `budget is specified in 字符 (spec §0: "<= 预算（默认 15000 字符）"); 300 chars must pass at budget 400. `
    + `A byte-based count would see 700 and fail. exit=${r.status}\n${r.combined.slice(0, 600)}`,
  );
});

test('lint L1: reports the codepoint total for a CJK document, not the byte length', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('chars-report');
  writeUtf8(path.join(d, 'AGENTS.md'), '字'.repeat(50));   // 50 chars / 150 bytes
  writeUtf8(path.join(d, 'MEMORY.md'), '漢'.repeat(50));   // 50 chars / 150 bytes
  const r = runScript(LINT, ['--root', d, '--json']);
  let nums = null;
  try { nums = [...JSON.stringify(JSON.parse(r.stdout)).matchAll(/\d+/g)].map((m) => Number(m[0])); } catch { nums = null; }
  if (nums === null) nums = [...r.combined.matchAll(/\d+/g)].map((m) => Number(m[0]));
  assert.ok(nums.includes(100), `expected the codepoint total 100 to be reported; got numbers ${JSON.stringify(nums)}`);
  assert.ok(!nums.includes(300), `reported a BYTE count (300) instead of a CHARACTER count for CJK input`);
});

test('lint L4: hyphenated sub-refs §7-76 (11 distinct in the real file) resolve, no false positive', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l4sub');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({
    adrs: [{ n: 1 }],
    extraHead: '所以 §7-76 的「无自启缺口」待办关闭；另见 §7-89 与 §7-11。',
  }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(
    r.status, 0,
    `§7-76 / §7-89 / §7-11 point at section §7, which exists (spec §7 uses this form 11 times). `
    + `Treating them as dangling is a false positive that would make lint unusable on the real file. exit=${r.status}\n${r.combined.slice(0, 600)}`,
  );
});

test('lint L4: a hyphenated sub-ref to a MISSING section (§99-1) is flagged', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l4subbad');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], extraHead: '参见 §99-1。' }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `§99-1 dangles (no §99); exit ${r.status}\n${r.combined.slice(0, 500)}`);
});

test('lint L1: astral (non-BMP) content is counted as codepoints, not UTF-16 units', { skip: SKIP_REASON }, () => {
  // Regression guard for scripts/_lib.mjs logicalLen(), which ends in `.length`
  // (UTF-16 units). Verified directly: lib.logicalLen('x' + '📐'*3) === 7 while the
  // true codepoint count is 4. The real MEMORY.md already contains 📐 x3, so the
  // drift is only 3 -- but a budget check must not be unit-dependent.
  const d = fixtureRoot('astral-budget');
  writeUtf8(path.join(d, 'AGENTS.md'), 'a'.repeat(10));       // 10 codepoints
  writeUtf8(path.join(d, 'MEMORY.md'), '📐'.repeat(10));      // 10 codepoints / 20 UTF-16 units
  const r = runScript(LINT, ['--root', d, '--budget', '20']);
  assert.equal(
    r.status, 0,
    `10 + 10 = 20 codepoints must pass at budget 20. A UTF-16-based count sees 30. exit=${r.status}\n${r.combined.slice(0, 500)}`,
  );
});

test('lint L3: duplicate ADR heading exits 1 (real MEMORY.md has ADR-0028 twice)', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('dup');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 28, title: 'cloud deploy' }, { n: 28, title: 'codex tool' }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 28 }, { n: 28 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `duplicate ADR number must be an error; got exit ${r.status}\n${r.combined.slice(0, 800)}`);
  assert.match(r.combined, /L3/i, 'output should name L3');
  assert.match(r.combined, /0028/, 'output should name the offending number');
});

test('lint L3: a unique ADR sequence exits 0', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('uniq');
  const adrs = [1, 2, 3].map((n) => ({ n }));
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc(adrs));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 0, `clean input should pass; exit ${r.status}\n${r.combined.slice(0, 800)}`);
});

test('lint L3: same number in two widths (ADR-28 vs ADR-0028) is flagged [spec-ambiguous]', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('width');
  const md = memoryDoc({ adrs: [{ n: 28, title: 'zero padded' }] }) + '\n### ADR-28：unpadded twin\n- 日期：2026-01-02\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 28 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(
    r.status, 1,
    'ADR-28 and ADR-0028 are the same decision number; silently accepting both lets the real adrDupes '
    + `class of defect through. exit=${r.status}\n${r.combined.slice(0, 800)}`,
  );
});

test('lint L3: malformed ADR ids (ADR-12345 / ADR-0x1) are not silently accepted [spec-gap probe]', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('nonfour');
  const md = memoryDoc({ adrs: [{ n: 1 }] })
    + '\n### ADR-12345：five digits\n- 日期：2026-01-01\n\n'
    + '### ADR-0x1：hex junk\n- 日期：2026-01-01\n\n';
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `malformed ADR ids must be an error (spec: 编号唯一/四位制); exit ${r.status}\n${r.combined.slice(0, 800)}`);
});

test('lint L3: a numbering gap (0001,0002,0005) is at least reported', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('gap');
  const adrs = [1, 2, 5].map((n) => ({ n }));
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc(adrs));
  const r = runScript(LINT, ['--root', d]);
  assert.match(r.combined, /0003|0004|gap|跳号|缺失/i, `gap 0003/0004 not surfaced at all; output=${r.combined.slice(0, 600)}`);
});

// --- L2 ---------------------------------------------------------------------
test('lint L2: ADR index count != decisions.md ADR count exits 1', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2bad');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }, { n: 2 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }, { n: 2 }, { n: 3 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `count mismatch must be an error; exit ${r.status}\n${r.combined.slice(0, 600)}`);
  assert.match(r.combined, /L2/i);
});

test('lint L2: matching counts exit 0', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2ok');
  const adrs = [1, 2].map((n) => ({ n }));
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc(adrs));
  assert.equal(runScript(LINT, ['--root', d]).status, 0);
});

test('lint L2: missing memory/decisions.md is a hard error, not a silent pass', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2missing');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `absent decisions.md must fail L2; exit ${r.status}\n${r.combined.slice(0, 400)}`);
});

// --- L4 ---------------------------------------------------------------------
test('lint L4: dangling §N reference exits 1', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l4bad');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], extraHead: '参见 §99 与 §0。' }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `§99 is dangling; exit ${r.status}\n${r.combined.slice(0, 600)}`);
  assert.match(r.combined, /L4|§\s*99/);
});

test('lint L4: resolvable §N refs exit 0', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l4ok');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }], extraHead: '参见 §0 与 §4、§7。' }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  assert.equal(runScript(LINT, ['--root', d]).status, 0);
});

test('lint L4: a §N ref inside memory/ is resolved too', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l4mem');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]) + '\n参见 §77（不存在）。\n');
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, `spec says L4 covers MEMORY.md AND memory/; exit ${r.status}\n${r.combined.slice(0, 500)}`);
});

// --- L5 / L6 / L7 : warn semantics -----------------------------------------
test('lint L5: malformed session filename is a warn -> exit stays 0', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l5');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  writeUtf8(path.join(d, 'memory', 'sessions', 'not-a-date-whatever.md'), 'x');
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 0, `warn must not change exit code; exit ${r.status}\n${r.combined.slice(0, 600)}`);
  assert.match(r.combined, /L5|YYYY-MM-DD/i, 'the warn must still be visible in output');
});

test('lint L5: valid session filename pattern is accepted', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l5ok');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  writeUtf8(path.join(d, 'memory', 'sessions', '2026-09-26-dsh-0310.md'), 'x');
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.combined, /L5/i, 'a conforming name must not raise L5');
});

test('lint L6: an unarchived session older than 180 days is a warn, exit stays 0', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l6');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  writeUtf8(path.join(d, 'memory', 'sessions', '2020-01-01-dsh-0000.md'), 'old');
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 0, `exit ${r.status}\n${r.combined.slice(0, 500)}`);
  assert.match(r.combined, /L6|180|archiv|归档/i, 'aged session not surfaced');
});

test('lint L7: a git-tracked *.bak-* is a warn, exit stays 0', { skip: SKIP_REASON }, () => {
  if (!gitAvailable()) return; // environment cannot run git; never fake a pass
  const d = fixtureRoot('l7');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  writeUtf8(path.join(d, 'x.mjs.bak-20260918-approvalfix'), 'stale');
  const info = gitInit(d);
  assert.ok(isGitRepo(d), `gitInit did not produce a repo (commit status ${info.commitStatus})`);
  assert.ok(
    info.tracked.some((f) => f.includes('.bak-')),
    `the .bak-* file was not tracked, so L7 cannot trigger; tracked=${JSON.stringify(info.tracked)}`,
  );
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 0, `warn must not change the exit code; exit ${r.status}\n${r.combined.slice(0, 500)}`);
  assert.match(r.combined, /L7|bak/i, 'tracked .bak-* not surfaced');
});

test('lint L7: an UNtracked *.bak-* does NOT warn', { skip: SKIP_REASON }, () => {
  if (!gitAvailable()) return;
  const d = fixtureRoot('l7clean');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  gitInit(d);
  writeUtf8(path.join(d, 'untracked.mjs.bak-20260918'), 'stale'); // created after the commit
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.combined, /L7/i, 'an untracked .bak-* must not raise L7 (spec says "被 git 跟踪的")');
});

// --- lint is read-only ------------------------------------------------------
test('lint never mutates the tree it inspects', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('ro');
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const before = walkFiles(d);
  runScript(LINT, ['--root', d]);
  runScript(LINT, ['--root', d, '--json']);
  const after = walkFiles(d);
  const dd = diffTrees(before, after);
  assert.deepEqual(
    { added: dd.added, removed: dd.removed, changed: dd.changed }, { added: [], removed: [], changed: [] },
    'lint wrote to the tree',
  );
});

// --- the real workspace, on a COPY -----------------------------------------
// These two tests exercise the scripts against the REAL memory file. They read a per-process
// SNAPSHOT (liveMemoryPath) rather than the file itself: the real MEMORY.md is a working
// document that other sessions edit concurrently, which made these tests flaky (observed: a
// section appeared mid-run and the assertions failed for reasons unrelated to the implementation).
test('lint survives the real MEMORY.md (on a temp copy) and reports ADR-0028', { skip: SKIP_REASON }, () => {
  const realMemory = liveMemoryPath();
  if (!fs.existsSync(realMemory)) return;
  const d = mkSandbox('realmem');
  fs.copyFileSync(realMemory, path.join(d, 'MEMORY.md'));
  const realAgents = liveAgentsPath();
  if (fs.existsSync(realAgents)) fs.copyFileSync(realAgents, path.join(d, 'AGENTS.md'));
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(d, 'memory', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(d, 'memory', 'reference'), { recursive: true });
  // index derived from the copy itself so L2 is not the thing under test
  const ids = [...fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8').matchAll(/^###\s*ADR-(\d+)/gm)].map((m) => m[1]);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([...new Set(ids)].map((n) => ({ n: Number(n) }))));

  const protectedBefore = protectSnapshot();
  const r = runScript(LINT, ['--root', d, '--json']);
  assertProtected(protectedBefore, 'lint on real-memory copy');

  assert.notEqual(r.signal, 'SIGABRT', 'lint crashed');
  assert.ok(!/heap out of memory|Maximum call stack/i.test(r.combined), `lint blew up: ${r.combined.slice(0, 500)}`);

  // Ground truth is derived from the snapshot, not hardcoded: the workspace is a living
  // document, so asserting "ADR-0028 must be duplicated" would break the moment it is merged.
  const memText = fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8');
  const headingIds = [...memText.matchAll(/^###\s*ADR-(\d+)/gm)].map((m) => m[1]);
  const duplicates = [...new Set(headingIds.filter((id, i) => headingIds.indexOf(id) !== i))];
  if (duplicates.length === 0) return; // already merged upstream; nothing for L3 to catch
  assert.equal(
    r.status, 1,
    `the snapshot HAS duplicate ADR heading(s) ${duplicates.join(', ')}, so L3 must fail. `
    + `exit=${r.status}\n${r.combined.slice(0, 900)}`,
  );
  for (const dup of duplicates) {
    assert.match(r.combined, new RegExp(dup), `duplicate ADR-${dup} was not named by lint`);
  }
});

test('lint on a real-memory copy reports exactly the § refs that genuinely dangle', { skip: SKIP_REASON }, () => {
  // Previously this asserted "no §N outside §0-7 may appear in lint's output", and it failed once
  // with `§14,§14,§14`. ROOT CAUSE (measured, probe-s14-mechanism.mjs): lint renders a dangling
  // reference as
  //     ERROR [L4] 引用 §14 指向不存在的章节 §14（行 L7）
  // so the ERROR TEXT ITSELF contains §14. The old assertion scanned the whole combined output
  // for /§\d+/, so it counted lint's own message as evidence that lint had (wrongly) treated §14
  // as a reference. Any genuinely dangling §N (N>7) in the document at read time was therefore
  // misreported by the TEST. No torn read is needed to explain it -- the test's scan was simply
  // wrong about what the output means.
  //
  // Two fixes, both applied:
  //   1. read a per-process SNAPSHOT (the live file is edited concurrently by other sessions);
  //   2. assert a RELATIONAL invariant -- lint's dangling set must equal an independently
  //      computed dangling set -- instead of pattern-matching numbers in the output.
  const realMemory = liveMemoryPath();
  if (!fs.existsSync(realMemory)) return;
  const d = mkSandbox('realmem2');
  fs.copyFileSync(realMemory, path.join(d, 'MEMORY.md'));
  fs.mkdirSync(path.join(d, 'memory', 'sessions'), { recursive: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d, '--json']);

  // independently compute which § targets exist
  const memText = fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8');
  const sections = new Set([...memText.matchAll(/^##\s+(\d+)\./gm)].map((m) => Number(m[1])));
  const refs = [...memText.matchAll(/§\s*(\d+)(?:\s*-\s*\d+)?/g)].map((m) => Number(m[1]));
  const trulyDangling = [...new Set(refs.filter((n) => !sections.has(n)))].sort((a, b) => a - b);

  // Read lint's verdict from its STRUCTURED output.
  //
  // Three layers of trap avoided here -- each was found by measurement, not reasoning:
  //  1. Do NOT scan the rendered text: the text of an L4 error itself contains "§14"
  //     (`引用 §14 指向不存在的章节 §14`), which is exactly what made the old assertion misread
  //     lint's correct report as a false positive.
  //  2. Prefer the structured fields. `issues[]` carries `{ ref: "§14", line: 5 }` (emitted at
  //     memory-lint.mjs:368). `section` is NOT emitted, so the number comes from `ref`; `msg` is
  //     kept only as a fallback for a future lint that drops `ref`.
  //  3. Use `(ref, line)` as a MULTISET (with counts), not a set. Measured collision: the line
  //     `参见 §14 与 §14。` produces two issues whose `(ref,line)` are both `§14@5`. A set would
  //     collapse them to one and miss a real dangling reference. Counting entries keeps
  //     `(ref,line)` useful while remaining exact.
  let lintKeys = [];
  let lintReportedUnresolved = null;
  try {
    const j = JSON.parse(r.stdout);
    const issues = Array.isArray(j.issues) ? j.issues : [];
    const l4 = issues.filter((i) => i.id === 'L4' && i.level === 'error');
    lintKeys = l4.map((i) => {
      const fromRef = typeof i.ref === 'string' ? i.ref.match(/§\s*(\d+)/) : null;
      const m = fromRef || String(i.msg).match(/§\s*(\d+)/);
      const sec = m ? Number(m[1]) : NaN;
      // structured (section, line) key; `line` is optional in the payload, hence the guard
      const line = Number.isFinite(i.line) ? i.line : '?';
      return Number.isNaN(sec) ? null : `§${sec}@${line}`;
    }).filter(Boolean);
    lintReportedUnresolved = j?.stats?.unresolvedRefs ?? null;
  } catch (e) {
    assert.fail(`lint --json did not produce parseable JSON: ${e.message}\n${r.stdout.slice(0, 300)}`);
  }

  // Independently build the SAME key space, so the comparison is like-for-like.
  const independentKeys = [];
  memText.split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/§\s*(\d+)(?:\s*-\s*\d+)?/g)) {
      const sec = Number(m[1]);
      if (!sections.has(sec)) independentKeys.push(`§${sec}@${i + 1}`);
    }
  });

  // Cross-check the structured COUNT: needs no key parsing at all.
  // CAVEAT (measured): lint derives `stats.unresolvedRefs` from its internal dangling ARRAY
  // (memory-lint.mjs:371), NOT from the emitted issues. So this check corroborates that lint
  // counted correctly; it is structurally blind to an issues list that under-reports. The
  // multiset comparison below is what covers that case -- the two checks are complementary,
  // not redundant.
  assert.equal(
    lintReportedUnresolved, independentKeys.length,
    `lint's stats.unresolvedRefs (${lintReportedUnresolved}) != the number of dangling § `
    + `references counted independently (${independentKeys.length})`,
  );

  const tally = (arr) => {
    const m = new Map();
    for (const k of arr) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  };
  assert.deepEqual(
    tally(lintKeys), tally(independentKeys),
    `lint's dangling-§ multiset does not match an independent computation.\n`
    + `  sections present: ${[...sections].sort((a, b) => a - b).join(',')}\n`
    + `  lint   (section@line, count): ${JSON.stringify(tally(lintKeys))}\n`
    + `  expect (section@line, count): ${JSON.stringify(tally(independentKeys))}`,
  );

  // Keep the section-level view too: it is what a human reads in the report.
  const lintSet = [...new Set(lintKeys.map((k) => Number(k.slice(1).split('@')[0])))].sort((a, b) => a - b);
  assert.deepEqual(
    lintSet, trulyDangling,
    `lint's dangling-§ set does not match an independent computation.\n`
    + `  sections present: ${[...sections].sort((a, b) => a - b).join(',')}\n`
    + `  § refs found:     ${[...new Set(refs)].sort((a, b) => a - b).join(',')}\n`
    + `  truly dangling:   ${trulyDangling.join(',') || '(none)'}\n`
    + `  lint reported:    ${lintSet.join(',') || '(none)'}`,
  );
});

// --- L2: range index rows (`| 0001-0192 | … |`) --------------------------------
// 引入原因（真实工作区 2026-12-06）：193 条零信息空标题索引行把注入层顶到预算上限
// （14980/15000）。区间行把连续编号段折成一行，展开为集合后仍参与 L2 双向校验
// —— 语义不变（集合仍必须全等），表达变便宜（O(条数×行宽) → O(区间数×行宽)）。

/** 手写含区间行的索引表（memoryDoc 的 indexRows 只产逐行形态）。 */
function rangeMemoryDoc(rangeLines) {
  const parts = [
    '# MEMORY.md —— fixture',
    '',
    '## 4. 决策日志（ADR）',
    '',
    '| 编号 | 标题 |',
    '|---|---|',
    ...rangeLines,
    '',
    '## 7. 当前状态与下一步',
    '',
  ];
  return parts.join('\n') + '\n';
}

const nAdrs = (n) => Array.from({ length: n }, (_, i) => ({ n: i + 1 }));

test('lint L2: a range row `| 0001-0010 |` expands to the full set and passes', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2range-ok');
  writeUtf8(path.join(d, 'MEMORY.md'), rangeMemoryDoc(['| 0001-0010 |（折叠段）|']));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc(nAdrs(10)));
  const r = runScript(LINT, ['--root', d, '--json']);
  assert.equal(r.status, 0, `range row must pass when decisions holds the full set; exit ${r.status}\n${r.combined.slice(0, 800)}`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.stats.adrUniqueInMemory, 10, 'range must expand to all 10 ids, not count as 1');
  assert.equal(j.stats.adrIndexRangeRows, 1, 'exactly one range row should be reported');
  assert.equal(j.summary.errors, 0);
});

test('lint L2: range + per-row overlap unions cleanly (no double-count, no false L3)', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2range-mix');
  writeUtf8(path.join(d, 'MEMORY.md'), rangeMemoryDoc(['| 0001-0020 |（折叠段）|', '| 0015 | 重叠的逐行 |']));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc(nAdrs(20)));
  const r = runScript(LINT, ['--root', d, '--json']);
  assert.equal(r.status, 0, `overlap must union into a Set, not double-count; exit ${r.status}\n${r.combined.slice(0, 800)}`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.stats.adrUniqueInMemory, 20);
});

test('lint L2: reversed range `| 0100-0001 |` fails with a range-specific hint', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2range-rev');
  writeUtf8(path.join(d, 'MEMORY.md'), rangeMemoryDoc(['| 0100-0001 |（写反了）|']));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1);
  assert.match(r.combined, /区间行须为 NNNN-NNNN 且起号 ≤ 止号/, `should name the range rule, not the generic message\n${r.combined.slice(0, 800)}`);
});

test('lint L2: non-4-digit range `| 001-020 |` gets the range hint, not the generic message', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2range-width');
  writeUtf8(path.join(d, 'MEMORY.md'), rangeMemoryDoc(['| 001-020 |（宽度不对）|']));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1);
  assert.match(r.combined, /区间行须为 NNNN-NNNN/, `hint should mention the range rule\n${r.combined.slice(0, 800)}`);
});

test('lint L2: range expanding beyond decisions.md still fails bidirectionally', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('l2range-over');
  writeUtf8(path.join(d, 'MEMORY.md'), rangeMemoryDoc(['| 0001-0099 |（展开 99 个）|']));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc(nAdrs(10)));
  const r = runScript(LINT, ['--root', d]);
  assert.equal(r.status, 1, 'range expansion must NOT silently shrink the required set');
  assert.match(r.combined, /ADR-0050 在 MEMORY\.md 但不在 decisions\.md/, 'mid-range gaps are exact per-id errors');
});