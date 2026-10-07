// Installed-shape contract: the scripts must behave correctly when the skill is reached through
// an install alias (junction / symlink), which is the REAL delivery shape
// (~/.dsh/skills/git-layered-memory ->(junction)-> ~/.agents/skills/git-layered-memory).
//
// Reported defect: `memory-init.mjs` wrapped its entry point in
//     if (isMainModule(import.meta.url)) runMain(...)
// and the reported symptom was: exit 0, ZERO bytes of output, and nothing created -- a silent
// no-op. That symptom is real and reproducible by forcing the guard to false (verified: exit 0,
// 0 bytes, no `memory/` directory), and tests 1, 4 and 5 below catch exactly that signature.
//
// MEASURED CAVEAT about the TRIGGER (this is where an earlier version of this file was wrong):
// on this host (Windows, Node v22.22.3) no real, loadable invocation makes argv[1] and
// `import.meta.url` differ in spelling. Observed by executing a probe through each shape
// (probe-observe-real.mjs, probe-drive-case.mjs):
//     direct / relative / mixed-case subdir / drive-letter case -> identical spelling
//     junction D: -> D:                                        -> identical (Node keeps the LINK path)
//     whole-path UPPERCASED                                    -> will not load (.MJS rejected)
// So the original string comparison was NOT demonstrably broken by path spelling, and no test
// here can claim to prove the realpath normalisation is what fixed it. An earlier assertion in
// this file tried to (using an uppercased alias) but was SELF-FULFILLING -- it synthesised the
// two strings and therefore decided its own answer. It has been replaced; the reasoning is kept
// in the comment of that test so the mistake is not repeated.
//
// What THIS file therefore guarantees: the scripts work from the installed/altered-path shapes
// that really occur, and any exit-0-with-no-effect is treated as failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DELIVERED, SKIP_REASON, runNode, mkSandbox, walkFiles, TMP,
} from './helpers/harness.mjs';

const SCRIPTS = ['memory-lint.mjs', 'memory-split.mjs', 'memory-init.mjs', 'memory-find.mjs'];
const delivered = SCRIPTS.filter((n) => DELIVERED[n]);
const MISSING = delivered.length ? false : SKIP_REASON;

/**
 * Build a junction pointing at the directory that holds `scripts/`.
 * Returns null when the platform refuses (so the test can skip honestly, never fake a pass).
 */
function makeSkillJunction() {
  const anyScript = delivered.length ? DELIVERED[delivered[0]] : null;
  if (!anyScript) return null;
  const skillDir = path.resolve(path.dirname(anyScript), '..'); // <skill>/scripts/x.mjs -> <skill>
  if (!fs.existsSync(path.join(skillDir, 'scripts'))) return null;

  const base = fs.mkdtempSync(path.join(TMP, 'junc-'));
  const link = path.join(base, 'installed-skill');
  try {
    fs.symlinkSync(skillDir, link, 'junction');
  } catch {
    return null;
  }
  // a junction is only a meaningful probe if it actually changes the resolved path
  try {
    if (fs.realpathSync.native(link) === path.resolve(link)) return null;
  } catch {
    return null;
  }
  return { skillDir, link, base };
}

const JUNC = MISSING ? null : makeSkillJunction();

/** Run a script path; returns exit code and captured stdout+stderr byte length. */
function runPath(scriptPath, args, cwd) {
  const r = runNode([scriptPath, ...args], { cwd, timeout: 120000 });
  return { status: r.status, bytes: Buffer.byteLength(r.combined, 'utf8'), combined: r.combined };
}

test('installed shape: --help produces output and exit 0 through a junction', { skip: MISSING || (JUNC ? false : 'cannot create a junction on this platform') }, () => {
  const problems = [];
  for (const name of delivered) {
    const viaLink = path.join(JUNC.link, 'scripts', name);
    if (!fs.existsSync(viaLink)) { problems.push(`${name}: not reachable through the junction`); continue; }
    const r = runPath(viaLink, ['--help'], JUNC.base);
    // The silent-failure signature: exit 0 together with ZERO bytes of output.
    if (r.status === 0 && r.bytes === 0) {
      problems.push(`${name} --help through a junction: exit 0 but 0 bytes of output (silent no-op)`);
    }
    if (r.status !== 0) problems.push(`${name} --help through a junction: exit ${r.status}`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('installed shape: behaviour through a junction matches the real path', { skip: MISSING || (JUNC ? false : 'cannot create a junction on this platform') }, () => {
  const mismatches = [];
  for (const name of delivered) {
    const realScript = DELIVERED[name];
    const linkScript = path.join(JUNC.link, 'scripts', name);

    const rootReal = mkSandbox(`shape-real-${name}`);
    const rootLink = mkSandbox(`shape-link-${name}`);
    for (const d of [rootReal, rootLink]) {
      fs.writeFileSync(path.join(d, 'AGENTS.md'), '# AGENTS.md\n\n## 1. x\n', 'utf8');
    }

    // --help: compare exit code and whether output was produced at all
    const helpReal = runPath(realScript, ['--help'], rootReal);
    const helpLink = runPath(linkScript, ['--help'], rootLink);
    if (helpReal.status !== helpLink.status) {
      mismatches.push(`${name} --help: real exit ${helpReal.status} vs junction exit ${helpLink.status}`);
    }
    if ((helpReal.bytes === 0) !== (helpLink.bytes === 0)) {
      mismatches.push(`${name} --help: real produced ${helpReal.bytes}B vs junction produced ${helpLink.bytes}B`);
    }

    // a real run: the observable result must match (files created + exit code)
    const applyReal = runPath(realScript, ['--root', rootReal, '--apply'], rootReal);
    const applyLink = runPath(linkScript, ['--root', rootLink, '--apply'], rootLink);
    const nReal = walkFiles(rootReal).length;
    const nLink = walkFiles(rootLink).length;
    if (nReal !== nLink) {
      mismatches.push(
        `${name} --apply: real path created ${nReal} file(s) but the junction created ${nLink} `
        + `(real exit ${applyReal.status}/${applyReal.bytes}B, junction exit ${applyLink.status}/${applyLink.bytes}B)`,
      );
    }
  }
  assert.deepEqual(mismatches, [], mismatches.join('\n'));
});

test('installed shape: every CLI script runs its entry point unconditionally (no guard)', { skip: MISSING }, () => {
  // The reported defect class is eliminated at the source: `memory-init.mjs` no longer wraps its
  // entry point in an `if (isMainModule(...))` conditional. This test pins that structural
  // property directly, so the guard cannot quietly come back.
  //
  // ⚠️ DO NOT DELETE `isMainModule` FROM _lib.mjs.
  // It is no longer used by any CLI, which makes it *look* like dead code -- it is not. This
  // suite (the test below) and 08-junction-invocation import it directly, and the mutation
  // probes use it to show those assertions really discriminate. Removing the export would break
  // the very assertions that guard this bug class. (A grep limited to scripts/ gives the wrong
  // answer here; include tests/ and the probes.)
  // It is also worth knowing: a guarded entry point is NOT observable on this host -- Node
  // reports import.meta.url with the same spelling as argv[1], so the guard evaluates true and
  // main() still runs. That is why the mutation probe mutates behaviour instead.
  //
  // Rationale recorded for future readers: a conditional entry point that depends on comparing
  // argv[1] with import.meta.url can silently skip main() under some invocation shape, and the
  // failure is invisible (exit 0, no output, no work). Unconditional invocation has no such
  // state space. lint / split / find always did it unconditionally.
  const problems = [];
  for (const name of delivered) {
    const src = fs.readFileSync(DELIVERED[name], 'utf8');
    // A top-level `if (isMainModule(...))` around the entry-point call is the fragile pattern.
    const guarded = /if\s*\(\s*isMainModule\s*\(/.test(src);
    // Two legitimate entry-point styles exist (measured): `main();` (lint, split) and
    // `runMain(() => main(...));` (init, find). Requiring only runMain() would be wrong.
    const invokesEntry = /^\s*main\s*\(\s*\)\s*;?\s*$/m.test(src) || /runMain\s*\(/.test(src);
    if (!invokesEntry) { problems.push(`${name}: no unconditional entry-point invocation found`); continue; }
    if (guarded) {
      problems.push(
        `${name}: the entry point is conditional on isMainModule(...). A path-comparison guard can `
        + `skip main() under some invocation shape and exit 0 having done nothing. Invoke the entry `
        + `point unconditionally, as the other scripts do.`,
      );
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('installed shape: no real, loadable invocation is blocked by the entry guard', { skip: MISSING }, () => {
  // RETRACTED PREMISE (kept visible deliberately).
  // An earlier version of this test asserted the guard survives "a path whose spelling differs
  // from its realpath", using an UPPERCASED alias of the script path. Measurement showed that
  // construction is SELF-FULFILLING: the pair (url=real path, argv1=uppercased path) was
  // synthesised by the test, so the test decided the answer rather than observing Node.
  // What actually happens when you invoke a script through each spelling (probe-observe-real.mjs,
  // probe-drive-case.mjs; script executed for real, nothing constructed):
  //     as written                  -> argv1 == import.meta.url (identical spelling)
  //     relative path from elsewhere -> identical after resolution
  //     junction D: -> D:            -> identical (Node keeps the LINK path)
  //     mixed-case subdirectory      -> identical (Node echoes the spelling used)
  //     WHOLE-PATH UPPERCASED        -> does not load at all: ERR_UNKNOWN_FILE_EXTENSION ".MJS"
  //     drive-letter case variant    -> identical
  // So no real, loadable invocation makes the two literals differ on this host. The old
  // string-comparison guard was therefore NOT demonstrably broken by path spelling, and this
  // test cannot prove the realpath normalisation fixes anything. It is replaced by the honest
  // invariant below -- and by tests 1/4/5, which DO catch the reported symptom.
  //
  // What this test now asserts: for every real invocation shape, the entry guard reports
  // "direct execution", i.e. it never silently swallows a legitimate call. No synthesised pairs.
  const base = mkSandbox('real-invocations');
  const probe = path.join(base, 'probe.mjs');
  fs.writeFileSync(probe, `import { isMainModule } from ${JSON.stringify(
    pathToFileURL(path.join(path.dirname(fs.realpathSync.native(DELIVERED[delivered[0]])), '_lib.mjs')).href,
  )};
process.stdout.write(String(isMainModule(import.meta.url)));`, 'utf8');

  const invocations = [
    ['absolute as written', probe],
    ['relative from another cwd', path.relative(TMP, probe)],
    ['mixed-case subdirectory', probe.replace(`${path.sep}real-invocations`, `${path.sep}REAL-INVOCATIONS`)],
  ];

  const problems = [];
  for (const [label, p] of invocations) {
    let exists = false;
    try { exists = fs.existsSync(path.resolve(TMP, p)); } catch { exists = false; }
    if (!exists) continue; // spelling not loadable on this filesystem; skipping is honest
    const r = runNode([p], { cwd: TMP, timeout: 60000 });
    if (r.status !== 0) { problems.push(`${label}: could not load (${r.combined.slice(0, 120)})`); continue; }
    if (r.stdout.trim() !== 'true') {
      problems.push(
        `${label}: the entry guard returned ${r.stdout.trim() || '(no output)'} for a real invocation `
        + `-- it would exit 0 without running main()`,
      );
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('installed shape: exit 0 must always be accompanied by an observable effect', { skip: MISSING }, () => {
  // Generalised invariant, independent of junctions: a run that reports success must either
  // print something or change something. This is the class of bug that hid behind "exit 0".
  const problems = [];
  for (const name of delivered) {
    const realScript = DELIVERED[name];
    const root = mkSandbox(`effect-${name}`);
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# AGENTS.md\n\n## 1. x\n', 'utf8');

    const before = walkFiles(root).map((f) => f.rel + ':' + f.size).join('|');
    const r = runPath(realScript, ['--root', root, '--apply'], root);
    const after = walkFiles(root).map((f) => f.rel + ':' + f.size).join('|');

    if (r.status === 0 && r.bytes === 0 && before === after) {
      problems.push(`${name}: exit 0, no output, and no filesystem change -- silent no-op`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('installed shape: works when invoked from an unrelated working directory', { skip: MISSING }, () => {
  // Guards against cwd-dependent entry logic (a sibling failure mode of the same guard).
  const problems = [];
  const elsewhere = fs.mkdtempSync(path.join(TMP, 'cwd-'));
  for (const name of delivered) {
    const r = runPath(DELIVERED[name], ['--help'], elsewhere);
    if (r.status !== 0) problems.push(`${name} --help from an unrelated cwd: exit ${r.status}`);
    if (r.bytes === 0) problems.push(`${name} --help from an unrelated cwd: 0 bytes of output`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('installed shape: the real installed skill (if present) is functional', { skip: MISSING }, () => {
  // Optional: exercise the actual install point when this machine has one. Absence is not a
  // failure -- but a PRESENT install that silently no-ops is exactly the reported defect.
  //
  // Portability: the install point is machine-specific, so never hard-code one user's home.
  // `GLM_INSTALL_DIR` overrides; otherwise the two documented install shapes are tried, and a
  // machine with no install simply skips this test (absence is not a failure).
  const candidates = [
    process.env.GLM_INSTALL_DIR,
    path.join(os.homedir(), '.dsh', 'skills', 'git-layered-memory'),
    path.join(os.homedir(), '.agents', 'skills', 'git-layered-memory'),
  ].filter(Boolean);
  const installed = candidates.find((p) => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  });
  if (installed === undefined) return;
  const st = fs.lstatSync(installed);
  if (!st.isSymbolicLink() && !st.isDirectory()) return;

  const problems = [];
  for (const name of delivered) {
    const p = path.join(installed, 'scripts', name);
    if (!fs.existsSync(p)) continue;
    const r = runPath(p, ['--help'], TMP);
    if (r.status !== 0) problems.push(`${name} via the real install: exit ${r.status}`);
    if (r.bytes === 0) problems.push(`${name} via the real install: exit ${r.status} with 0 bytes of output (silent no-op)`);
  }
  assert.deepEqual(problems, [], `the real installed skill is not functional:\n${problems.join('\n')}`);
});