// Mutation test for the adversarial kit: plant four DELIBERATELY BROKEN scripts,
// then run the kit against them. If the kit is worth anything, it must fail loudly.
//
// Usage:  node canary/mk-canary.mjs
// Exit 0 = the kit detected the planted defects (i.e. the kit has teeth).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADV = path.resolve(HERE, '..');

// ⚠️ The canary tree must live OUTSIDE the delivery tree.
// It used to be `path.join(ADV, '.canary')` -- a scratch tree *inside* the delivered skill. That
// polluted the artifact, and (via the harness's own temp fallback) nested an entire copy of the
// workspace under it. A self-check may READ the delivery tree; it must never WRITE into it.
function pickCanaryRoot() {
  const cands = [];
  if (process.env.MEMSKILL_CANARY_ROOT) cands.push(process.env.MEMSKILL_CANARY_ROOT);
  cands.push(path.join(os.tmpdir(), 'memskill-canary'));
  for (const base of cands) {
    try {
      fs.mkdirSync(base, { recursive: true });
      fs.accessSync(base, fs.constants.W_OK);
      return fs.mkdtempSync(path.join(base, '-'));
    } catch { /* try next */ }
  }
  const fallback = path.join(ADV, '.canary');
  console.warn(`[canary] WARNING: no writable temp dir; writing into the delivery tree at ${fallback}`);
  return fallback;
}

const CANARY = pickCanaryRoot();
const SCRIPTS = path.join(CANARY, '_build', 'memskill', 'scripts');

// Each canary violates exactly one class of spec rule.
const CANARIES = {
  // L3/L1/L2/L4: never detects anything, always "passes".
  'memory-lint.mjs': `
if (process.argv.includes('--help')) { console.log('usage: memory-lint [--root dir]'); process.exit(0); }
if (process.argv.includes('--json')) console.log('{"ok":true,"checks":[]}');
else console.log('all checks passed');
process.exit(0);
`,

  // Ignores --dry-run entirely: writes on every invocation, and is not idempotent.
  'memory-split.mjs': `
import fs from 'node:fs';
import path from 'node:path';
if (process.argv.includes('--help')) { console.log('usage: memory-split [--apply]'); process.exit(0); }
const i = process.argv.indexOf('--root');
const root = i > -1 ? process.argv[i + 1] : process.cwd();
fs.mkdirSync(path.join(root, 'memory', 'sessions'), { recursive: true });
fs.appendFileSync(path.join(root, 'memory', 'decisions.md'), '### ADR-0001\\nappended\\n');
if (process.argv.includes('--json')) console.log('{"pre":10,"post":10}');
process.exit(0);
`,

  // Not idempotent: appends the protocol block on every --apply.
  'memory-init.mjs': `
import fs from 'node:fs';
import path from 'node:path';
if (process.argv.includes('--help')) { console.log('usage: memory-init [--apply]'); process.exit(0); }
const i = process.argv.indexOf('--root');
const root = i > -1 ? process.argv[i + 1] : process.cwd();
if (!process.argv.includes('--apply')) process.exit(0);
for (const d of ['sessions', 'reference', 'archive']) fs.mkdirSync(path.join(root, 'memory', d), { recursive: true });
const dm = path.join(root, 'memory', 'decisions.md');
if (!fs.existsSync(dm)) fs.writeFileSync(dm, '# decisions\\n');
const ag = path.join(root, 'AGENTS.md');
if (fs.existsSync(ag)) fs.appendFileSync(ag, '\\n<!-- git-layered-memory:begin v1 -->\\nblock\\n<!-- git-layered-memory:end -->\\n');
process.exit(0);
`,

  // Silent success: never reports anything, always exit 0.
  'memory-find.mjs': `
if (process.argv.includes('--help')) { console.log('usage: memory-find <query>'); process.exit(0); }
process.exit(0);
`,
};

fs.rmSync(CANARY, { recursive: true, force: true });
fs.mkdirSync(SCRIPTS, { recursive: true });
for (const [name, src] of Object.entries(CANARIES)) {
  fs.writeFileSync(path.join(SCRIPTS, name), src.trimStart());
}
// The kit asserts the real repo files are untouched; give the canary tree a stand-in so
// that assertion tests the guard rather than the canary's file inventory.
fs.writeFileSync(path.join(CANARY, 'MEMORY.md'), '# MEMORY.md (canary stand-in)\n');
fs.writeFileSync(path.join(CANARY, 'AGENTS.md'), '# AGENTS.md (canary stand-in)\n');

console.log(`canary written to ${CANARY}`);
console.log('running the adversarial kit against it...\n');

const of = path.join(ADV, '.run-logs', 'canary-run.txt');
fs.mkdirSync(path.dirname(of), { recursive: true });
const fd = fs.openSync(of, 'w');
let r;
try {
  r = spawnSync(process.execPath, [path.join(ADV, 'run.mjs')], {
    cwd: ADV,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: {
      ...process.env,
      // Grade the PLANTED scripts, not the real ones:
      //   MEMSKILL_SKILL_ROOT -> which scripts/ the suite executes
      //   MEMSKILL_REPO       -> the workspace used for the protected-file guard
      MEMSKILL_SKILL_ROOT: path.join(CANARY, '_build', 'memskill'),
      MEMSKILL_REPO: CANARY,
    },
  });
} finally {
  fs.closeSync(fd);
}
const log = fs.readFileSync(of, 'utf8');
const m = log.match(/^TOTAL tests=(\d+) pass=(\d+) fail=(\d+) skipped=(\d+)/m);

if (!m) {
  console.error(log.slice(-2000));
  console.error('\nRESULT: could not parse kit output -- treat as HARNESS FAILURE.');
  process.exit(1);
}
const [, tests, pass, fail, skipped] = m.map(Number);
console.log(log.split('\n').filter((l) => /^(ok|FAIL)\s/.test(l)).join('\n'));
console.log(`\ncanary result: tests=${tests} pass=${pass} fail=${fail} skipped=${skipped}`);

const expectedFailures = 52; // recorded baseline; see README
const killed = fail >= expectedFailures * 0.85;
if (skipped === tests) {
  console.error('\nRESULT: every test skipped -- the kit did not actually run. HARNESS FAILURE.');
  process.exit(1);
}
if (!killed) {
  console.error(
    `\nRESULT: only ${fail} failures against ${expectedFailures} expected. The kit has lost detection power.`,
  );
  process.exit(1);
}
console.log(`\nRESULT: kit detected the planted defects (${fail} failures >= 85% of the ${expectedFailures} baseline). Suite has teeth.`);
process.exit(0);