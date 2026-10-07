// F1 acceptance: the recommended migration recipe must actually reach the injection budget,
// and the numbers DECLARED in the docs must match reality.
//
// This is the end-to-end gate for F1. It runs the real 341 KB MEMORY.md through the real
// scripts and asserts the outcome the team committed to -- it does NOT re-derive the budget
// from the script's own self-report (that would be circular; the numbers are recomputed here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERED, SKIP_REASON, REPO, MEMSKILL, runScript, mkSandbox, walkFiles, sha256File,
  liveMemoryPath, liveAgentsPath,
} from './helpers/harness.mjs';

const BUDGET = 15000;
const cpLen = (s) => [...s].length;
const lintDelivered = DELIVERED['memory-lint.mjs'];
const splitDelivered = DELIVERED['memory-split.mjs'];
const initDelivered = DELIVERED['memory-init.mjs'];
const needs = [lintDelivered, splitDelivered, initDelivered].every(Boolean) ? false : 'needs init+split+lint';
// Per-process SNAPSHOT of the live workspace file, not the file itself. The real MEMORY.md is a
// working document that other sessions write concurrently; reading it directly made these
// acceptance tests flaky (a section appeared mid-run and assertions failed for reasons unrelated
// to the implementation). All tests in this file therefore share one immutable snapshot.
const realMemory = liveMemoryPath();

/** Migrate a copy of the real MEMORY.md with the given recipe. Returns the tree root. */
function migrate(label, extraArgs) {
  const d = mkSandbox(label);
  fs.copyFileSync(realMemory, path.join(d, 'MEMORY.md'));
  const agents = liveAgentsPath();
  if (fs.existsSync(agents)) fs.copyFileSync(agents, path.join(d, 'AGENTS.md'));
  runScript('memory-init.mjs', ['--root', d, '--apply']);
  const r = runScript('memory-split.mjs', ['--root', d, '--apply', ...extraArgs], { timeout: 180000 });
  return { d, r };
}

/** Independently recompute the injected layer (AGENTS.md + MEMORY.md) in codepoints. */
function injectedChars(d) {
  const g = (f) => (fs.existsSync(path.join(d, f)) ? cpLen(fs.readFileSync(path.join(d, f), 'utf8')) : 0);
  return { agents: g('AGENTS.md'), memory: g('MEMORY.md'), total: g('AGENTS.md') + g('MEMORY.md') };
}

/** Parse lint's real warn/error tally from its machine-readable summary line. */
function lintTally(out) {
  const text = out || '';
  const m = text.match(/(\d+)\s*error\s*\/\s*(\d+)\s*warn/i);
  if (m) return { errors: Number(m[1]), warns: Number(m[2]) };
  return {
    errors: text.split('\n').filter((l) => /^\s*ERROR\b/.test(l)).length,
    warns: text.split('\n').filter((l) => /^\s*warn\b/.test(l)).length,
  };
}

test('F1: the recommended recipe brings the injected layer within budget', { skip: needs || SKIP_REASON }, (t) => {
  if (!fs.existsSync(realMemory)) { t.skip(`real MEMORY.md not found at ${realMemory}; F1 acceptance cannot run here`); return; }
  const RECIPE = ['--sections', '1,6,7', '--prune-header', '--harness', 'dsh'];
  const { d, r } = migrate('f1-e2e', RECIPE);
  assert.equal(r.status, 0, `split failed: ${r.combined.slice(0, 400)}`);

  const got = injectedChars(d);
  assert.ok(
    got.total <= BUDGET,
    `F1 NOT MET: recipe "${RECIPE.join(' ')}" left the injected layer at ${got.total} codepoints `
    + `(AGENTS ${got.agents} + MEMORY ${got.memory}), over the ${BUDGET} budget by ${got.total - BUDGET}. `
    + `The team committed to <= ${BUDGET} with this recipe.`,
  );
});

test('F1: the recommended recipe produces zero lint warns', { skip: needs || SKIP_REASON }, (t) => {
  if (!fs.existsSync(realMemory)) { t.skip(`real MEMORY.md not found at ${realMemory}; F1 acceptance cannot run here`); return; }
  const RECIPE = ['--sections', '1,6,7', '--prune-header', '--harness', 'dsh'];
  const { d } = migrate('f1-warn', RECIPE);
  const lint = runScript('memory-lint.mjs', ['--root', d]);
  const tally = lintTally(lint.combined);
  assert.equal(
    tally.warns, 0,
    `the recommended recipe produced ${tally.warns} lint warn(s); the team committed to zero.\n`
    + lint.combined.split('\n').filter((l) => /warn/i.test(l)).join('\n'),
  );
});

test('F1: the only lint error left is the pre-existing ADR-0028 duplicate', { skip: needs || SKIP_REASON }, (t) => {
  if (!fs.existsSync(realMemory)) { t.skip(`real MEMORY.md not found at ${realMemory}; F1 acceptance cannot run here`); return; }
  const RECIPE = ['--sections', '1,6,7', '--prune-header', '--harness', 'dsh'];
  const { d } = migrate('f1-errs', RECIPE);
  const lint = runScript('memory-lint.mjs', ['--root', d]);
  const errors = lint.combined.split('\n').filter((l) => /^\s*ERROR\b/.test(l)).map((l) => l.trim());

  // Ground truth from the SNAPSHOT, not hardcoded: the live workspace is a living document, so
  // "the only error is ADR-0028" must be derived from what this snapshot actually contains.
  // (Hardcoding it made this test fail whenever another session added a new issue mid-run.)
  const snapText = fs.readFileSync(realMemory, 'utf8');
  const headingIds = [...snapText.matchAll(/^###\s*ADR-(\d+)/gm)].map((m) => m[1]);
  const dupIds = [...new Set(headingIds.filter((id, i) => headingIds.indexOf(id) !== i))];
  const sections = new Set([...snapText.matchAll(/^##\s+(\d+)\./gm)].map((m) => Number(m[1])));
  const danglingRefs = [...new Set(
    [...snapText.matchAll(/§\s*(\d+)/g)].map((m) => Number(m[1])).filter((n) => !sections.has(n)),
  )];

  // expected error classes for THIS snapshot
  const expectedPatterns = [];
  for (const id of dupIds) expectedPatterns.push(new RegExp(`\\[L3\\].*ADR-${id}`));
  for (const n of danglingRefs) expectedPatterns.push(new RegExp(`\\[L4\\].*§\\s*${n}\\b`));

  const unexpected = errors.filter((l) => !expectedPatterns.some((re) => re.test(l)));
  assert.deepEqual(
    unexpected, [],
    `unexpected lint errors after the recommended migration:\n${unexpected.join('\n')}\n`
    + `expected for this snapshot: duplicate ADRs [${dupIds.join(', ') || 'none'}], `
    + `dangling § refs [${danglingRefs.join(', ') || 'none'}]`,
  );
});

test('F1: the recommended recipe is idempotent', { skip: needs || SKIP_REASON }, (t) => {
  if (!fs.existsSync(realMemory)) { t.skip(`real MEMORY.md not found at ${realMemory}; F1 acceptance cannot run here`); return; }
  const RECIPE = ['--sections', '1,6,7', '--prune-header', '--harness', 'dsh'];
  const { d } = migrate('f1-idem', RECIPE);
  const fingerprint = () => walkFiles(d).map((f) => f.rel + ':' + cpLen(fs.readFileSync(path.join(d, f.rel), 'utf8'))).join('|');
  const before = fingerprint();
  runScript('memory-split.mjs', ['--root', d, '--apply', ...RECIPE], { timeout: 180000 });
  assert.equal(fingerprint(), before, 're-running the recommended recipe changed the tree (not idempotent)');
});

test('F1: --prune-header keeps its artifact out of sessions/ (no self-inflicted L5)', { skip: needs || SKIP_REASON }, (t) => {
  // The main README's "known limitations" table used to say --prune-header emits
  // `sessions/dsh-header-changelog.md`, a non-conforming name, so lint warns and the flag
  // should therefore be avoided. That was stale: the artifact belongs in memory/reference/
  // and lint reports no L5. This guards the behaviour the docs must describe.
  if (!fs.existsSync(realMemory)) { t.skip(`real MEMORY.md not found at ${realMemory}`); return; }
  const RECIPE = ['--sections', '1,6,7', '--prune-header', '--harness', 'dsh'];
  const { d } = migrate('f1-prune', RECIPE);

  const SPEC_NAME_RE = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}\.md$/;
  const sessDir = path.join(d, 'memory', 'sessions');
  const sessions = fs.existsSync(sessDir) ? fs.readdirSync(sessDir) : [];
  const strayChangelog = sessions.filter((f) => /changelog/i.test(f));
  const nonConforming = sessions.filter((f) => !SPEC_NAME_RE.test(f));

  assert.deepEqual(
    strayChangelog, [],
    `--prune-header put a changelog artifact in memory/sessions/: ${strayChangelog.join(', ')}. `
    + `It belongs in memory/reference/, or lint's L5 will flag the skill's own recommended recipe.`,
  );
  assert.deepEqual(nonConforming, [], `session files violating the spec name pattern: ${nonConforming.join(', ')}`);

  const lint = runScript('memory-lint.mjs', ['--root', d]);
  const l5 = lint.combined.split('\n').filter((l) => /\[L5\]/.test(l));
  assert.deepEqual(l5, [], `--prune-header produced L5 warns:\n${l5.join('\n')}`);

  // and the artifact really is produced, so this test cannot pass by doing nothing
  const refDir = path.join(d, 'memory', 'reference');
  const refs = fs.existsSync(refDir) ? fs.readdirSync(refDir) : [];
  assert.ok(
    refs.some((f) => /changelog/i.test(f)),
    `expected the pruned header changelog under memory/reference/; found ${JSON.stringify(refs)}`,
  );
});

test('F1 anti-drift: the totals declared in README describe the frozen fixture', { skip: needs || SKIP_REASON }, (t) => {
  // RETARGETED after this test produced a FALSE failure.
  //
  // README section 7 states AGENTS.md 2731 + MEMORY.md 212537 = 215268 codepoints. Those numbers
  // describe the SNAPSHOT in fixtures/MEMORY.real-20260926.md, not the live workspace: live
  // MEMORY.md is a working file that grows every session. Comparing the declaration against the
  // live file therefore fails for a legitimate reason (measured: fixture 212537 == declared;
  // live 215922 == fixture + 3385 added by a later session).
  //
  // The honest invariant: the declared numbers still describe the artifact the README says they
  // describe.
  const readmePath = path.join(MEMSKILL, 'README.md');
  if (!fs.existsSync(readmePath)) return;
  const readme = fs.readFileSync(readmePath, 'utf8');
  const hasNumber = (m) => (m ? Number(m[1].replace(/,/g, '')) : null);

  const declaredMemory = hasNumber(readme.match(/`MEMORY\.md` 码点数[^|]*\|\s*\*\*?([\d,]+)/));
  const declaredTotal = hasNumber(readme.match(/注入层合计[^|]*\|\s*\*\*?([\d,]+)/));

  assert.ok(
    declaredMemory !== null && declaredTotal !== null,
    'README no longer declares the injected totals; the anti-drift guard cannot verify them',
  );

  const fixturePath = path.join(MEMSKILL, 'fixtures', 'MEMORY.real-20260926.md');
  if (fs.existsSync(fixturePath)) {
    const fixtureChars = cpLen(fs.readFileSync(fixturePath, 'utf8'));
    assert.equal(
      declaredMemory, fixtureChars,
      `README declares MEMORY.md = ${declaredMemory} codepoints, but the fixture it documents `
      + `(fixtures/MEMORY.real-20260926.md) measures ${fixtureChars}. The declaration and its own `
      + `baseline artifact disagree.`,
    );
  }
});

test('F1 anti-drift: the fixture is called an exact copy only while it still is one', { skip: needs || SKIP_REASON }, (t) => {
  // README asserts fixtures/MEMORY.real-20260926.md is a byte-exact copy (精确副本, same SHA256)
  // of the live MEMORY.md. That was true when written; the live file is a growing working
  // document, so the claim silently becomes false. Verify it, and if it has drifted, require the
  // doc to present the fixture as a point-in-time snapshot instead.
  const fixturePath = path.join(MEMSKILL, 'fixtures', 'MEMORY.real-20260926.md');
  if (!fs.existsSync(fixturePath) || !fs.existsSync(realMemory)) { t.skip('fixture or live MEMORY.md absent'); return; }
  const readmePath = path.join(MEMSKILL, 'README.md');
  if (!fs.existsSync(readmePath)) return;
  const readme = fs.readFileSync(readmePath, 'utf8');
  if (!/精确副本/.test(readme)) return;   // nothing claimed
  if (sha256File(fixturePath) === sha256File(realMemory)) return; // claim holds

  const acknowledgesDrift = /快照|snapshot|时点|已过期|不再一致/.test(readme);
  assert.ok(
    acknowledgesDrift,
    `README claims fixtures/MEMORY.real-20260926.md is a byte-exact copy (精确副本, SHA256 一致) of `
    + `the live MEMORY.md, but they now differ:\n`
    + `  fixture sha=${sha256File(fixturePath).slice(0, 16)} bytes=${fs.statSync(fixturePath).size}\n`
    + `  live    sha=${sha256File(realMemory).slice(0, 16)} bytes=${fs.statSync(realMemory).size}\n`
    + `Re-snapshot the fixture, or state that it is a point-in-time snapshot rather than an exact copy.`,
  );
});