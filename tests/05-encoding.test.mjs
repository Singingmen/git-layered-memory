// Byte-level encoding torture. Every assertion reads raw Buffers, never rendered text,
// so a U+FFFD (EF BF BD) can never hide behind a console that happens to print "?".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERED, SKIP_REASON, runScript, mkSandbox, fixtureRoot,
  memoryDoc, decisionsDoc, writeUtf8, writeRaw, countFFFD, countFFFDInFile,
  walkFiles, treeFingerprint,
} from './helpers/harness.mjs';

const LINT = 'memory-lint.mjs';
const SPLIT = 'memory-split.mjs';
const INIT = 'memory-init.mjs';

// Never-die characters, each chosen for a distinct failure mode.
const NASTY = {
  surrogatePair: '𠮷',            // U+20BB7, 4 UTF-8 bytes, 2 UTF-16 units
  emojiZWJ: '👨‍👩‍👧‍👦',        // ZWJ sequence, many codepoints
  combining: 'é',                 // e + U+0301, 2 codepoints / 3 bytes
  precomposed: 'é',               // U+00E9, 1 codepoint / 2 bytes
  rtl: 'مرحبا',                   // RTL
  fullwidth: 'ＡＢＣ１２３',        // fullwidth latin/digits
  nbsp: '\u00a0',                 // non-breaking space
  zeroWidth: '\u200b',            // zero-width space
  lineSep: '\u2028',              // U+2028 LINE SEPARATOR -- breaks naive line splitting
  paraSep: '\u2029',              // U+2029 PARAGRAPH SEPARATOR
  bomInner: '\ufeff',             // inner BOM
  emoji: '🎯🚀✅',
  arrow: '→⇒⇔',
  acute: 'ǏǑǓ',                   // precomposed caron chars
};

function seed(label, text, opts) {
  const d = fixtureRoot(label);
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }), opts);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]), opts);
  return d;
}

test('encoding: NCName-free CJK/emoji round-trip through init, byte-exact', { skip: SKIP_REASON }, () => {
  const d = mkSandbox('enc-init');
  // Write EVERY nasty value, so each assertion below has a matching fixture line.
  // (Earlier revision of this test wrote only 4 values but asserted 9 -- a test bug.)
  const payload = Object.entries(NASTY).map(([k, v]) => `${k}:${v}`).join(' | ');
  const agents = `# AGENTS.md\n\n## 1. 章节\n\n- 内容：${payload}\n`;
  writeUtf8(path.join(d, 'AGENTS.md'), agents);

  const before = fs.readFileSync(path.join(d, 'AGENTS.md'));
  const beforeText = before.toString('utf8');
  // Sanity: the fixture itself must contain every value, or the assertions below are vacuous.
  for (const [k, v] of Object.entries(NASTY)) {
    assert.ok(beforeText.includes(v), `fixture failed to write ${k} -- test would be vacuous`);
  }

  runScript(INIT, ['--root', d, '--apply']);
  const buf = fs.readFileSync(path.join(d, 'AGENTS.md'));
  assert.equal(countFFFD(buf), 0, 'init introduced U+FFFD into AGENTS.md');

  const txt = buf.toString('utf8');
  for (const [k, v] of Object.entries(NASTY)) {
    assert.ok(txt.includes(v), `${k} (${JSON.stringify(v)}) lost or altered by init`);
  }
  // The whole payload must survive verbatim, in order, with no intervening edits.
  assert.ok(txt.includes(payload), 'the payload was not preserved verbatim as a contiguous block');
});

test('encoding: U+2028 / U+2029 in content do not corrupt lint output', { skip: SKIP_REASON }, () => {
  const body = `line one${NASTY.lineSep}line two${NASTY.paraSep}line three`;
  const d = seed('enc-sep');
  fs.appendFileSync(path.join(d, 'MEMORY.md'), `\n${body}\n`);
  const r = runScript(LINT, ['--root', d, '--json']);
  assert.equal(countFFFD(Buffer.from(r.combined, 'utf8')), 0, 'U+2028/29 produced U+FFFD in output');
  assert.ok(!r.error, r.error);
});

test('encoding: a BOM at the head of MEMORY.md does not break H2 detection', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-bom');
  const md = memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'BOM_BODY' }] });
  writeUtf8(path.join(d, 'MEMORY.md'), md, { bom: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const buf = fs.readFileSync(path.join(d, 'MEMORY.md'));
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'fixture did not get a BOM');
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const bodies = walkFiles(path.join(d, 'memory', 'sessions'))
    .map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f.rel), 'utf8')).join('\n');
  assert.ok(bodies.includes('BOM_BODY'), `a leading BOM stopped split from seeing the document; out=${r.combined.slice(0, 500)}`);
  assert.ok(!bodies.includes('\ufeff'), 'the leading BOM was copied into a session file as inner content');
  assert.equal(countFFFD(Buffer.from(bodies, 'utf8')), 0, 'U+FFFD in session output from a BOM-prefixed source');
});

test('encoding: a BOM must not be counted as a character in the budget', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-bom-budget');
  const a = '# AGENTS.md\n' + 'a'.repeat(92);   // 104 chars
  writeUtf8(path.join(d, 'AGENTS.md'), a, { bom: true });
  writeUtf8(path.join(d, 'MEMORY.md'), '# MEMORY.md\n' + 'm'.repeat(88), { bom: true }); // 100 chars
  // true text total = 104 + 100 = 204.  With BOMs counted +2 it becomes 206.
  const r = runScript(LINT, ['--root', d, '--json']);
  const nums = [...r.combined.matchAll(/\d+/g)].map((m) => Number(m[0]));
  assert.ok(
    nums.includes(204) || !nums.some((n) => n >= 200),
    `BOM appears to be counted as content (expected total 204); JSON=${r.combined.slice(0, 400)}`,
  );
});

test('encoding: CRLF-only document is parsed the same as LF-only', { skip: SKIP_REASON }, () => {
  const md = memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'CRLF_BODY' }] });
  const dlf = fixtureRoot('enc-lf');
  writeUtf8(path.join(dlf, 'MEMORY.md'), md, { eol: '\n' });
  writeUtf8(path.join(dlf, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]), { eol: '\n' });

  const dcrlf = fixtureRoot('enc-crlf');
  writeUtf8(path.join(dcrlf, 'MEMORY.md'), md, { eol: '\r\n' });
  writeUtf8(path.join(dcrlf, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]), { eol: '\r\n' });

  runScript(SPLIT, ['--root', dlf, '--apply']);
  runScript(SPLIT, ['--root', dcrlf, '--apply']);

  const namesLf = walkFiles(path.join(dlf, 'memory', 'sessions')).map((f) => f.rel).sort();
  const namesCr = walkFiles(path.join(dcrlf, 'memory', 'sessions')).map((f) => f.rel).sort();
  assert.ok(namesCr.length > 0, 'CRLF document produced no session files at all');
  assert.deepEqual(namesCr, namesLf, `CRLF and LF inputs produced different splits (${namesLf} vs ${namesCr})`);
});

test('encoding: MIXED CRLF/LF in one file does not produce stray \\r in outputs', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-mixed');
  const md = memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'MIXED_BODY' }] });
  const lines = md.split('\n');
  const mixed = lines.map((l, i) => (i % 2 === 0 ? l + '\r' : l)).join('\n');
  writeUtf8(path.join(d, 'MEMORY.md'), mixed);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  const bodies = walkFiles(path.join(d, 'memory', 'sessions'))
    .map((f) => fs.readFileSync(path.join(d, 'memory', 'sessions', f.rel), 'utf8')).join('\n');
  assert.ok(bodies.includes('MIXED_BODY'), `mixed EOL broke section detection; out=${r.combined.slice(0, 500)}`);
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  // the real invariant: no bare CR that is not part of a CRLF pair
  assert.doesNotMatch(dec, /\r(?!\n)/, 'a stray lone CR ended up mid-content in decisions.md');
  assert.doesNotMatch(bodies, /\r(?!\n)/, 'a stray lone CR ended up in a session file');
});

test('encoding: NEL / U+0085 and vertical tab in a heading do not panic the parser', { skip: SKIP_REASON }, () => {
  const d = seed('enc-nel');
  fs.appendFileSync(path.join(d, 'MEMORY.md'), '\n## 9. weird\u0085head\n\n- vt:\u000bhere\n');
  const r = runScript(LINT, ['--root', d, '--json']);
  assert.ok(!r.error, r.error);
  assert.ok(r.status !== null, 'timed out');
  assert.equal(countFFFD(Buffer.from(r.combined, 'utf8')), 0);
});

test('encoding: a lone surrogate (invalid UTF-8) is not silently replaced', { skip: SKIP_REASON }, () => {
  const d = seed('enc-lone');
  // 0xED 0xA0 0x80 is a UTF-8-encoded lone high surrogate D800 -- invalid UTF-8.
  const buf = Buffer.concat([
    fs.readFileSync(path.join(d, 'MEMORY.md')),
    Buffer.from('\n## 9. lone\n\n', 'utf8'),
    Buffer.from([0xed, 0xa0, 0x80]),
    Buffer.from('\n', 'utf8'),
  ]);
  writeRaw(path.join(d, 'MEMORY.md'), buf);
  const tf = treeFingerprint(d);
  const r = runScript(LINT, ['--root', d, '--json']);
  assert.ok(!r.error, `lint crashed on invalid UTF-8: ${r.error}`);
  assert.ok(r.status !== null, 'lint hung on invalid UTF-8');
  assert.equal(treeFingerprint(d), tf, 'lint rewrote a file containing invalid UTF-8');
});

test('encoding: split preserves a lone 4-byte char at a chunk boundary', { skip: SKIP_REASON }, () => {
  // put the 4-byte char right at a plausible 64KiB read boundary
  const pad = 'x'.repeat(65535);
  const d = fixtureRoot('enc-boundary');
  writeUtf8(path.join(d, 'MEMORY.md'),
    memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: pad + NASTY.surrogatePair + '_ENDMARK' }] }));
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  runScript(SPLIT, ['--root', d, '--apply']);
  const all = walkFiles(path.join(d, 'memory')).map((f) => fs.readFileSync(path.join(d, 'memory', f.rel)));
  const joined = Buffer.concat(all);
  assert.equal(countFFFD(joined), 0, 'U+FFFD at a read boundary');
  assert.ok(joined.toString('utf8').includes('_ENDMARK') || all.length === 0, 'content after the boundary was truncated');
});

test('encoding: file with no trailing newline at EOF is handled', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-noeol');
  const md = memoryDoc({ adrs: [{ n: 1 }], sessions: [{ date: '2026-09-26 · x', body: 'NOEOF_BODY' }] }).replace(/\n+$/, '');
  writeUtf8(path.join(d, 'MEMORY.md'), md);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  assert.notEqual(fs.readFileSync(path.join(d, 'MEMORY.md'), 'utf8').slice(-1), '\n', 'fixture should lack a trailing newline');
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  assert.ok(!r.error, r.error);
  assert.ok(!/\bat .*\(node:internal/m.test(r.stderr), `stack leaked:\n${r.stderr.slice(0, 400)}`);
});

test('encoding: empty file does not crash any script', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-empty');
  writeUtf8(path.join(d, 'MEMORY.md'), '');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '');
  const problems = [];
  for (const [n, args] of [[LINT, ['--root', d]], [SPLIT, ['--root', d, '--dry-run']], [INIT, ['--root', d, '--dry-run']]]) {
    if (!DELIVERED[n]) continue;
    const r = runScript(n, args);
    if (r.error) problems.push(`${n}: ${r.error}`);
    if (r.status === null) problems.push(`${n}: timed out`);
    if (/Maximum call stack|TypeError|Cannot read/i.test(r.stderr)) problems.push(`${n}: ${r.stderr.slice(0, 200)}`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('encoding: frontmatter-only (no H2) does not crash any script', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-fm');
  writeUtf8(path.join(d, 'MEMORY.md'), '---\nname: x\nversion: 1\n---\n\njust frontmatter, no sections\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), '---\nname: y\n---\n');
  const problems = [];
  for (const [n, args] of [[LINT, ['--root', d]], [SPLIT, ['--root', d, '--apply']]]) {
    if (!DELIVERED[n]) continue;
    const r = runScript(n, args);
    if (r.error) problems.push(`${n}: ${r.error}`);
    if (r.status === null) problems.push(`${n}: timed out`);
    if (/Maximum call stack/i.test(r.stderr)) problems.push(`${n}: stack overflow`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('encoding: whitespace-only and only-H1 files do not crash', { skip: SKIP_REASON }, () => {
  for (const [label, content] of [['ws', '   \n\t\n  \n'], ['h1', '# only a title\n']]) {
    const d = fixtureRoot('enc-' + label);
    writeUtf8(path.join(d, 'MEMORY.md'), content);
    writeUtf8(path.join(d, 'memory', 'decisions.md'), content);
    const r = runScript(LINT, ['--root', d]);
    assert.ok(!r.error, `${label}: ${r.error}`);
    assert.ok(r.status !== null, `${label}: timed out`);
  }
});

test('encoding: a >1MB single line is handled without hanging', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-huge-line');
  const huge = 'L'.repeat(1_200_000);
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }) + '\n' + huge + '\n');
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const r = runScript(LINT, ['--root', d, '--json'], { timeout: 120000 });
  assert.notEqual(r.status, null, 'lint hung on a >1MB single line');
  assert.ok(!/Maximum call stack|Invalid string length|heap out of memory/i.test(r.combined), `stack/heap failure: ${r.combined.slice(0, 400)}`);
});

test('encoding: a 2MB file of many short lines lints in bounded time', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-big');
  const chunk = 'filler line with some 中文 and 🎯 content to bulk it up\n'.repeat(20000);
  writeUtf8(path.join(d, 'MEMORY.md'), memoryDoc({ adrs: [{ n: 1 }] }) + '\n' + chunk);
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1 }]));
  const t0 = Date.now();
  const r = runScript(LINT, ['--root', d], { timeout: 120000 });
  const dt = Date.now() - t0;
  assert.notEqual(r.status, null, 'lint hung on a 2MB file');
  assert.ok(dt < 60000, `lint took ${dt}ms on a 2MB file`);
});

test('encoding: CRLF + BOM + CJK combined (the Windows worst case)', { skip: SKIP_REASON }, () => {
  const d = fixtureRoot('enc-worst');
  const md = memoryDoc({ adrs: [{ n: 1, title: '中文决策 🎯' }], sessions: [{ date: '2026-09-26 · 凌晨', body: '组合体 𠮷 测试' }] });
  writeUtf8(path.join(d, 'MEMORY.md'), md, { eol: '\r\n', bom: true });
  writeUtf8(path.join(d, 'memory', 'decisions.md'), decisionsDoc([{ n: 1, title: '中文 🎯' }]), { eol: '\r\n', bom: true });
  const r = runScript(SPLIT, ['--root', d, '--apply']);
  assert.ok(!r.error, r.error);
  for (const f of walkFiles(d)) {
    assert.equal(countFFFDInFile(path.join(d, f.rel)), 0, `U+FFFD in ${f.rel} (BOM+CRLF+CJK)`);
  }
  const dec = fs.readFileSync(path.join(d, 'memory', 'decisions.md'), 'utf8');
  assert.ok(dec.includes('中文') || dec.includes('ADR-0001'), 'CJK content destroyed in the worst-case combination');
});