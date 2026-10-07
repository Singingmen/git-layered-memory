// Adversarial runner.
//
// WHY NOT `node --test`: under this sandbox every child process spawned with piped
// stdio fails with EPERM, and the `node --test` file-runner spawns its children with
// pipes. We therefore execute each test file as a normal module (`node <file>`), which
// runs node:test's process-level reporter with inherited stdio, and we capture that
// through a FILE (never a pipe).
//
// Usage:
//   node run.mjs                 # all suites
//   node run.mjs 02 03           # only suites whose filename contains "02" or "03"
//   node run.mjs --json          # machine-readable summary to stdout
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { revisionInfo } from './helpers/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 运行产物（.run-logs / last-run.json）写到**可写位置**。
 * 技能若装在 ~/.agents/skills 等只读位置，写 HERE 会 EPERM 让整套崩掉（实测）。
 * 优先 HERE；不可写则退到 os.tmpdir()。日志路径会随输出打印，不丢可追溯性。
 */
function pickWritableDir(...candidates) {
  for (const d of candidates) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch { /* try next */ }
  }
  return os.tmpdir();
}
const LOG_DIR = pickWritableDir(path.join(HERE, '.run-logs'), path.join(os.tmpdir(), 'git-layered-memory-runs'));
const OUT_ROOT = pickWritableDir(HERE, path.join(os.tmpdir(), 'git-layered-memory-runs'));
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const picks = args.filter((a) => !a.startsWith('--'));

const all = fs
  .readdirSync(HERE)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort();
const files = picks.length ? all.filter((f) => picks.some((p) => f.includes(p))) : all;

const suites = [];
let grand = { tests: 0, pass: 0, fail: 0, skipped: 0 };
// Use the writable LOG_DIR chosen above. (An earlier revision defined LOG_DIR but then
// re-derived `path.join(HERE, '.run-logs')` here, so in an unwritable install the logs were
// written to the fallback dir while this runner READ from HERE -- it then parsed an empty log
// and reported `tests=0 ... ok`, i.e. a silent false green.)
const logDir = LOG_DIR;
fs.mkdirSync(logDir, { recursive: true });

for (const f of files) {
  const outFile = path.join(logDir, f + '.log');
  // Re-create the log dir each iteration: a child process may clean up temp state, and the
  // runner must not die just because a log file disappeared (that would hide a test failure
  // behind a harness crash).
  fs.mkdirSync(logDir, { recursive: true });
  let log = '';
  let r = null;
  const t0 = Date.now();
  try {
    const fd = fs.openSync(outFile, 'w');
    try {
      r = spawnSync(process.execPath, [path.join(HERE, f)], {
        cwd: HERE,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        // Do NOT hardcode an upward path here. The harness self-locates the repo by walking up
        // to the directory that actually contains MEMORY.md. A fixed `../../..` resolved to
        // `_build` in the staging layout, which has no MEMORY.md, so repo-dependent suites
        // (e.g. 07-f1-budget) silently early-returned and reported PASS. Only forward an
        // explicit override when the caller provided one.
        env: process.env.MEMSKILL_REPO
          ? { ...process.env }
          : (() => { const e = { ...process.env }; delete e.MEMSKILL_REPO; return e; })(),
      });
    } finally {
      fs.closeSync(fd);
    }
    log = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  } catch (e) {
    log = `# harness error running ${f}: ${e && e.message ? e.message : String(e)}\n`;
  }
  const num = (re) => {
    const m = log.match(re);
    return m ? Number(m[1]) : null;
  };
  const tests = num(/^# tests (\d+)$/m);
  const pass = num(/^# pass (\d+)$/m);
  const fail = num(/^# fail (\d+)$/m);
  const skipped = num(/^# skipped (\d+)$/m);

  // A suite that produced no tallies did NOT run successfully -- it must be counted as a
  // failure. Reporting `tests=0 ... ok` is how a log-path bug once masked a whole suite here.
  const producedTally = tests !== null;
  const suite = {
    file: f,
    exit: r ? r.status : null,
    ms: Date.now() - t0,
    tests: tests ?? 0,
    pass: pass ?? 0,
    fail: producedTally ? (fail ?? 0) : 1,
    skipped: skipped ?? 0,
    producedTally,
    log: outFile,
  };
  if (!producedTally) {
    suite.diagnostic = log
      ? `no "# tests N" line in the suite output; head: ${log.slice(0, 200)}`
      : `no output captured at all (runner read ${outFile}). The child's exit code was `
        + `${r ? r.status : 'null'}${r && r.error ? `, spawn error ${r.error}` : ''}.`;
  }
  suites.push(suite);
  grand.tests += suite.tests;
  grand.pass += suite.pass;
  grand.fail += suite.fail;
  grand.skipped += suite.skipped;

  if (!asJson) {
    const badge = suite.fail > 0 || !suite.producedTally ? 'FAIL' : 'ok';
    console.log(
      `${badge.padEnd(5)} ${f.padEnd(34)} tests=${suite.tests} pass=${suite.pass} fail=${suite.fail} skip=${suite.skipped} (${suite.ms}ms)`,
    );
    if (badge === 'FAIL') {
      if (suite.diagnostic) console.log('        ' + suite.diagnostic);
      const failures = log.split('\n').filter((l) => /^not ok /.test(l));
      for (const line of failures) console.log('        ' + line.trim());
      console.log(`        full log: ${outFile}`);
    }
  }
}

const summary = { generated: new Date().toISOString(), suites, grand };
if (asJson) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  const rev = revisionInfo();
  const revLine = Object.entries(rev)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}@${v.sha256}`)
    .join(' ');
  console.log(`\nrevision under test: ${revLine || '(no scripts delivered)'}`);
  console.log(
    `TOTAL tests=${grand.tests} pass=${grand.pass} fail=${grand.fail} skipped=${grand.skipped}` +
      (grand.skipped === grand.tests && grand.tests > 0 ? '  [ALL SKIPPED - scripts not delivered yet]' : ''),
  );
}

// 运行产物（last-run.json / .run-logs）写到**可写位置**：
//   技能装在 ~/.agents/skills 等只读位置时，写 HERE 会 EPERM 让整套崩掉（实测）。
//   优先 HERE，失败则退到 os.tmpdir()。
function writableDir() {
  const cands = [HERE, path.join(os.tmpdir(), 'git-layered-memory-runs')];
  for (const d of cands) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch { /* next */ }
  }
  return os.tmpdir();
}
try {
  fs.writeFileSync(path.join(writableDir(), 'last-run.json'), JSON.stringify(summary, null, 2));
} catch (e) {
  console.log(`(note: could not persist last-run.json: ${e.code || e.message})`);
}
process.exitCode = grand.fail > 0 ? 1 : 0;
