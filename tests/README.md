# Adversarial test kit — `git-layered-memory`

Independent, hostile test suite for the four scripts in `spec.md`.
Written by the **verifier** role. Its purpose is to **falsify**, not to confirm.

## Why this exists

`spec.md` §4 asks for `node --test tests/`. That is necessary but not sufficient:
a suite written by the same author as the implementation tends to encode the
implementation's assumptions. This kit encodes **the real workspace's actual shape**
plus the failure modes Windows + CJK + git make likely.

## How to run

```powershell
cd "_build\memskill\tests-adversarial"
node run.mjs              # all suites
node run.mjs 02 03        # only suites 02 and 03
node run.mjs --json       # machine-readable summary
```

Point it at a different tree (e.g. a canary or a staged build):

```powershell
$env:MEMSKILL_REPO = "D:\path\to\tree"; node run.mjs
```

Output: a per-suite summary on stdout, full per-file logs in `.run-logs/`, and
`last-run.json`. Exit code 0 only when zero assertions failed.

### Why not `node --test`

Under the DSH `workspace-write` sandbox, **any child process spawned with piped stdio
fails with `EPERM`** — and the `node --test` file runner spawns its children with pipes:

```
$ node --test 01-contract.test.mjs
error: 'spawn EPERM'          # node:internal/test_runner/runner:377
```

Verified by probe:

```js
spawnSync(process.execPath, ["-e","..."]).error.code === "EPERM"   // piped  -> EPERM
spawnSync(process.execPath, ["-e","..."], { stdio:["ignore",fd,fd] }) // files -> works
```

So `run.mjs` executes each test file as a plain module. `node:test` still runs at the
process level and its reporter writes to stdout, which we capture **through a file**.
Child exit codes remain real. Nothing here is weakened — only the transport changed.

## Suites

| file | focus | tests |
|---|---|---|
| `01-contract.test.mjs` | CLI surface, exit codes 0/1/2, `--json` parseability, zero-dependency, no hardcoded paths, `node --check` | 10 |
| `02-lint-adversarial.test.mjs` | L1–L7, char-vs-byte budget, duplicate/gap/malformed ADR ids, dangling §N, **hyphenated sub-refs §7-76**, warn-vs-error exit semantics, lint is read-only | 27 |
| `03-split-adversarial.test.mjs` | `--dry-run` non-write (mtime **and** content attestation), conservation, date-format torture, duplicate ADR bodies, idempotence, **same-day-prepend data loss**, unmatched code fences | 26 |
| `04-init-adversarial.test.mjs` | idempotence, never-overwrite `MEMORY.md`, marker hygiene, path torture (`(x86)`, CJK, quotes, `&`/`#`) | 16 |
| `05-encoding.test.mjs` | byte-level U+FFFD detection, BOM, CRLF/LF/mixed, U+2028/29, lone surrogates, 4-byte chars at chunk boundaries, >1MB lines | 16 |
| `06-find-and-failure.test.mjs` | find (CJK/emoji/regex-metachar/`--limit`/`--history`/`--who`), failure injection, concurrency, hard-rule guard | 20 |
| `07-f1-budget.test.mjs` | **F1 acceptance**: the recommended recipe reaches ≤15,000 codepoints, zero warns, only the pre-existing ADR-0028 error remains, idempotent, and the totals declared in `README.md` match a live measurement | 5 |

## Companion probes (development-time, NOT shipped)

> **These scripts are not in this repository.** They were single-shot forensic instruments that
> ran against a **copy** of a real 341 KB `MEMORY.md` (the real file was only ever read). Each one
> hard-codes absolute paths inside the private scratch tree it was written in, so shipping them
> would only add files that cannot run on any other machine.
>
> They are listed here anyway because **several findings below were established *by* them**, and
> deleting the record would make those findings look unsourced. Treat the table as a provenance
> ledger, not as a file inventory — `run.mjs` never touches these.

| probe (private tree) | what it establishes |
|---|---|
| `rehearsal.mjs` | full migration rehearsal: `init` → `split --dry-run` → `split --apply` → idempotence → post-migration `lint`; reports conservation, ADR/session fidelity, U+FFFD count, and re-asserts the hard rule |
| `probe-fidelity.mjs` | line ledger (every non-trivial original line must survive) + prepend idempotence |
| `probe-numbering.mjs` | is the filename's `<NNNN>` a clock time or a document-order counter? (answer: counter) |
| `probe-overwrite.mjs` | **minimal repro of the same-day data-loss bug** |
| `probe-realdataloss.mjs` | **the same bug against a real 341 KB `MEMORY.md` copy** |
| `probe-l5-filename.mjs` | do the fix's disambiguated names still satisfy the spec's session-name pattern? |
| `probe-gate-inert.mjs` | **was the conservation gate capable of failing at all?** (inflation evidence) |
| `probe-gate-live.mjs` | is the gate live now? reported POST vs the real on-disk total, incl. `--sections` |
| `probe-f1-budget.mjs` | injection-budget matrix over `--sections` **with and without `--prune-header`** |
| `probe-f1-verify.mjs` | verifies the final recommended recipe end-to-end (budget, warns, idempotence) |
| `probe-f1-meta.mjs` | **do the F1 guards actually fail when perturbed?** (anti-vacuity check) |

## Findings this kit produced

0a. **F1 (injection budget) — resolved by `--prune-header`.** Without it the best achievable
   result is ~15,187 codepoints (still over the 15,000 budget); with it the injected layer drops
   to **8,781**. The team's recommended recipe `--sections 1,6,7 --prune-header --harness dsh`
   measures **8,781 ≤ 15,000**, zero warns, idempotent — verified end-to-end here and pinned by
   `07-f1-budget.test.mjs`. An earlier report from this kit concluded "遷無可遷仍超 54%"; that
   was correct only for the no-`--prune-header` column, which the original matrix omitted.
   **Correction recorded rather than quietly dropped.**
   ⚠️ **Doc contradiction found at the time:** the main `README.md` "known limitations" table
   said `--prune-header` emits `sessions/dsh-header-changelog.md` (a non-conforming name that
   makes lint warn) and therefore advised *against* the flag — while the recommended recipe
   depends on it and reports zero warns. Measured behaviour: with `--prune-header` the artifact
   lands in **`memory/reference/`** (`dsh-header-changelog.md`), **not** `sessions/`, and lint
   reports no L5 warn. The limitations-table entry was stale.

0. **The conservation gate was inert on Windows** (**fixed and re-verified**).
   `projectTotal()` excluded the files it was about to replace by comparing `walkMd()`'s
   platform-relative paths against keys normalised with `.split(path.sep).join('/')`. On
   Windows those are `memory\decisions.md` vs `memory/decisions.md` — they never matched, so
   the *old* `decisions.md` was counted in the existing-tree walk **and** `plan.decAfter` was
   added on top. The reported `post` was inflated by exactly the size of `decisions.md`.
   Because `lostRatioOf(pre, post) = max(0, pre - post) / pre`, an inflated post pinned the
   loss ratio at **0 forever**: the gate could not fail, however much content was destroyed.
   Measured on a settled tree: on-disk 7665, `decisions.md` 5142, reported `post` 12807
   (inflation == 5142 exactly), loss ratio `0.000% PASS`.
   Reproduce: `node probe-gate-inert.mjs`. Now verified live with
   `node probe-gate-live.mjs`: reported POST == on-disk total (931/931 and 11119/11119).
   Regression tests: `reported total must match the real on-disk total` (no-op run) and
   `reported POST matches the real on-disk total after a real --apply`.
   **This is also why the same-day data-loss bug reported `0.000% / PASS`** — the gate could
   not have reported anything else.

1. **Same-day prepend silently lost a session** (high severity; **fixed and re-verified**).
   `memory-split.mjs` derived the session filename's `<NNNN>` from a document-order counter
   (L249-255) and cut the block's lines out of `MEMORY.md` (L272-273), while its idempotence
   check keyed on the *filename* (L553). Prepending a session dated the same day as an
   existing one shifted the counter and regenerated an existing name: the write was skipped,
   but the source lines were still cut — the block existed in no file. The conservation gate
   reported `0.000% / PASS` because it measures whole-tree volume, and the cut text was
   offset by added scaffolding.
   Reproduce: `node probe-overwrite.mjs` (minimal) / `node probe-realdataloss.mjs` (real file).
   Regression tests: the two `same-day prepend` cases in `03-split-adversarial.test.mjs`.
2. **`<NNNN>` does not hold a clock time.** A block headed `2026-09-26 03:47` becomes
   `2026-09-26-unknown-0001.md`, so multi-session days cannot be self-identifying.
2b. **The data-loss fix's own filenames fail the spec pattern.** Collision disambiguation
   appends `-N`, producing `2026-09-26-unknown-0001-1.md`, which does not match
   `/^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}\.md$/` — so `lint` L5 warns on every such
   file. The splitter and the linter must agree on one session-name contract.
   Reproduce: `node probe-l5-filename.mjs`. Regression test: `same-day disambiguation`
   in `03-split-adversarial.test.mjs` (which asserts the collision path actually fired,
   so it cannot pass vacuously).
3. **Migration scope misses the budget.** Post-migration injection is 53,872 codepoints,
   still 3.59× the 15,000 budget, because `§6 常见操作与排障` (77,127 chars at the time) sits
   outside the migration scope. A spec/scope question, not a script bug.
4. **`scanHeadings()` never resets its fence toggle**, so an unmatched ```` ``` ```` hides
   every later heading. Verified against `_lib.mjs`: 6 headings present → 2 returned.
5. Since fixed by the team (all found here first): UTF-16 `.length` instead of codepoints
   (`logicalLen`); an ADR regex that swallowed the title after a full-width colon; CRLF
   causing every heading to be missed.

## Verified on the REAL `MEMORY.md` (341 KB, on a copy)

| property | result |
|---|---|
| line ledger (1449 non-trivial lines) | **0 lost** |
| ADR blocks / session blocks | 43 / 25, none missing |
| U+FFFD anywhere in the migrated tree | **0** |
| conservative delta after `--apply` | **+1.356 %** (scaffolding, within the 2 % gate) |
| `split --apply` re-run | tree byte-identical (idempotent) |
| `init --apply` re-run | tree unchanged |
| `split --dry-run` | **0** session files created |
| post-migration `lint` | exit 1 — `L1` 53872/15000 (3.59×), `L3` ADR-0028 duplicated |
| real `MEMORY.md` / `AGENTS.md` | unmodified (sha256 + mtime re-checked) |
| real `memory/` | still absent |

## Correction log (this kit's own mistakes, kept visible)

A verifier's errors are evidence too, so they are recorded rather than quietly dropped:

| mistake | how it was caught | resolution |
|---|---|---|
| `05-encoding` test 1 asserted 9 values while its fixture wrote 4 | reported by core-dev and lead with reproductions | fixture now writes **all** values, and asserts the fixture itself first, so the test cannot be vacuous |
| `gitInit()` used piped stdio (EPERM) and ignored the exit status, so L7 ran outside any repo | reported by lead | replaced with `runGit()` (file-redirected) + `isGitRepo()` preconditions |
| the L5 filename test never triggered disambiguation (two same-date blocks get 0001/0002) | self-check of the precondition | rewritten to use the prepend path, with an explicit "collision must have fired" precondition |
| claimed "content duplicated across MEMORY.md and decisions.md" | counting each source line across files: 1317 checked, **0 duplicated, 0 absent** | claim retracted; `decisions.md`'s 105,379 chars are §4 (22 ADRs) + 21 ADR blocks that genuinely live under §6 |
| claimed "1449 lines, 11 lost" | the probe normalised the needle but not the haystack | fixed; real result is **0 lost** |
| test demanded the gate FAIL when a session file was deleted externally | the gate measures *the migration's* pre/post, not external drift | test replaced with the honest invariant (reported POST == real on-disk total) |
| F1 matrix omitted `--prune-header`, so it read "遷無可遷仍超 54%" | lead's four-recipe comparison | matrix now carries a `--prune-header` column; with it the injected layer is **8,781 ≤ 15,000** |
| F1 suite early-returned (silent PASS) when the repo lacked `MEMORY.md` | noticed the staging run finished in 0.68 ms per test | early-returns are now **visible `t.skip()`**; `run.mjs` no longer forces a hardcoded upward path that shadowed self-location |
| the mutation test graded the REAL scripts instead of the planted ones (52 failures collapsed to 2) | the canary's own baseline check fired: "kit has lost detection power" | harness gained an explicit `MEMSKILL_SKILL_ROOT` override; detection restored to 56 failures |
| **claimed a "case-variant path" discriminates the entry-guard defect, and asserted on it** | core-dev could not reproduce it; I re-measured by *executing* a probe through each spelling instead of synthesising the pair | **claim retracted.** Node echoes `argv1` and `import.meta.url` with identical spelling for every real, loadable invocation (direct / relative / mixed-case subdir / drive-letter case / junction); an all-uppercase path does not load at all (`.MJS` rejected). My assertion had **synthesised its own input**, so it decided its own answer — the same self-fulfilling error I had criticised in core-dev's probe. Replaced with an honest invariant; the retraction is recorded in that test's comments. |
| attributed the junction defect to `import.meta.url` being resolved to the realpath | direct measurement of what Node actually reports | corrected: Node keeps the **link** path. Since the real trigger stayed unidentified, the failure class was **eliminated at the source** (the conditional entry point was removed) rather than "fixed" by a judgement call that could not be demonstrated. |
| the alias fixture copied `scripts/` without the sibling `templates/` | core-dev's report; confirmed with `probe-alias-fixture.mjs` (copy without templates → exit 1 "协议块模板缺失"; adding `templates/` → exit 0) | fixture now builds a **complete** skill skeleton; added a companion test asserting a missing template is a **hard error**, never a silent fallback |
| **`run.mjs` reported `tests=0 ... ok` for a whole suite** | spotted `08-installed-shape tests=0` in the staging run while the same file passed 7/7 standalone | root cause: the runner defined a writable `LOG_DIR` but then re-derived `path.join(HERE, '.run-logs')` — it **wrote logs to one place and read from another**, parsed an empty file, and reported success. Now uses `LOG_DIR`, and any suite without a `# tests N` tally is reported as **FAIL with a diagnostic** rather than `ok`. Verified by `probe-runner-hardening.mjs` (a crashing suite → `FAIL`, runner exit 1). |

| **a mutation probe used an INVALID mutation** | I checked whether "wrap the entry point back in `if (isMainModule(...))`" really reproduced the guard behaviour | it did **not**: `memory-init.mjs` no longer imports `isMainModule`, so the rewrite crashed with `ReferenceError` — the red came from the crash. Restoring the import did not help either: instrumenting the guard showed **`GUARD_VERDICT=true`** (Node spells `import.meta.url` exactly as `argv[1]`), so `main()` ran anyway. A guarded entry point is **not observable on this host**, so that mutation could only produce an artifact. The probe now mutates behaviour only, and its red genuinely reproduces the reported signature (exit 0 / 0 bytes / nothing created). |
| nearly deleted `isMainModule` as "dead code" | core-dev caught it; I confirmed the references span `tests-adversarial/` and the probes, not just `scripts/` | the export is **kept deliberately**: it is the object under test for the path-alias assertion and the premise of the mutation probes. A "DO NOT DELETE" note now sits beside the assertion that depends on it. **Lesson: a universal claim ("nobody uses it") needs a repository-wide search, not a `scripts/`-scoped one.** |

**Lesson that generalises:** every one of these is a *false green* — a suite that reports
success without doing the work. The canary and the anti-drift guard exist specifically to make
that failure mode visible, and both caught real instances during development. A second lesson,
learned the hard way: **a test that constructs its own inputs can prove anything.** Prefer
mutating the implementation, or observing a real invocation, over synthesising the pair.

## How the tests stay honest

### Snapshots vs the live workspace file

`REPO/MEMORY.md` is a **living document**: other sessions write it while this suite runs (observed
growing 341,024 → 351,707 bytes within one session). Any assertion that reads it directly is a
race, and a failure may say nothing about the implementation.

**Rule: every test that needs real content reads a per-process snapshot**, via
`liveMemoryPath()` / `liveAgentsPath()` in `helpers/harness.mjs`. One copy is taken on first use
and shared by the whole run, so the suite observes a single consistent document.

`01-contract` is the deliberate exception: it must reference the real path (its job is to prove
the scripts do not write outside `--root`), so it asserts only that the file is *unchanged*, and
only when it existed to begin with.

This matters beyond flakiness — two tests previously failed for reasons unrelated to the code:

* `02-lint` reported `false-positive § refs: §14,§14,§14`. **Measured cause:** lint renders a
  dangling reference as `ERROR [L4] 引用 §14 指向不存在的章节 §14（行 L7）`, so the error text
  itself contains `§14`; the old assertion scanned the whole output for `/§\d+/` and counted
  lint's own correct report as a false positive. (A "torn read" was proposed by core-dev and
  **retracted** — never reproduced, and not needed to explain the observation.) The assertion is
  now **relational**: lint's dangling set must equal an independently computed set, read from
  lint's structured `--json` output rather than from rendered text.
* Assertions hardcoded to a section range (`§0-7`) or to "the only error is ADR-0028" quietly
  encode a snapshot of the document. They now derive expectations from the snapshot itself, so a
  legitimately growing document cannot break them.

A third trap worth recording: the **first** version of the relational check extracted lint's
verdict with a regex over the JSON text, which never matched — it failed on the very cases it
should have passed. It now parses `issues[]`, and `probe-s14-mechanism.mjs` /
`probe-relational-validity` style mutations confirm it passes on correct lint and fails when lint
under-reports a dangling reference.

### Structured output can still mislead: pick the right field

"Use the JSON, it's structured" is not sufficient. Measured properties of lint's `issues[]`:

| question | finding |
|---|---|
| does an L4 entry carry the section number structurally? | **no** — `{ ref: "§14", line: 5 }` only; `section` is absent, the number lives in the prose `msg` |
| is `ref` reliable? | yes — prefer it; `msg` is a fallback for a lint that drops `ref` |
| is `(ref, line)` a safe membership key? | **no** — `参见 §14 与 §14。` yields two issues both keyed `§14@5`. As a *set* they collapse to one and a dropped duplicate goes unnoticed; as a **multiset** (with counts) it is exact |
| does `stats.unresolvedRefs` cover an under-reporting issues list? | **no** — lint assigns it from its internal dangling array (`memory-lint.mjs:371`), not from the emitted issues, so it is structurally blind to that case |

The assertion therefore does three complementary things: a **multiset** over `(section@line)` from
the structured fields, a section-level set for human-readable reporting, and a count cross-check
against `stats.unresolvedRefs`. `probe-multiset-validity.mjs` proves the multiset catches a dropped
duplicate that the set misses.

> **Lesson:** a change that makes the code under-report can pass every check reading the *same*
> field the code writes. Prefer checks that recompute from the source document, and state which
> cases each check is blind to.

### A de-duplicating key must be proven non-colliding first

This rule came from core-dev and it caught a real defect **in this suite**. `03-split`'s "loses no
ADR" assertion used `new Set(ids)`, then checked each id appeared somewhere. But the real document
contains **ADR-0028 twice**, so a Set keeps one entry — losing one of the two blocks would still
satisfy "ADR-0028 is present".

`probe-multiplicity-logic.mjs` demonstrates it without touching the splitter: remove one
ADR-0028 block from a synthetic output and the Set form reports **nothing missing**, while counting
headings per id names the loss. The assertion now compares **counts**
(`source has 2 heading(s), output has 1`).

Note the contrast with the two places where `new Set()` *is* correct in this suite: in `02-lint`
and `07-f1-budget`, a Set is used to *derive which ids are duplicated* — there, collapsing is the
intended semantics, not a loss of information. The rule is not "avoid Set"; it is **ask what the
key merges, and whether that merge is what you are trying to measure.**

> **Lesson:** before using a de-duplicating key, ask *what does it merge, and is the merged-away
> distinction something I am trying to count?* Multiplicity is data.

### A probe must not delete state the thing under test is using

Chasing a "suite produced no log, exit 0" anomaly, the cause turned out to be **my own probe**:
it called `fs.rmSync(STAGING/.run-logs)` at the top of each iteration to start fresh, which raced
with the previous run's still-open log handles. Different suites lost their log on different runs,
which made it look like a product defect.

Control experiment (`probe-anomaly-control.mjs`): run the same runner repeatedly **without** any
external `rmSync` — 0 anomalies in 5 runs. So the runner and the suites are fine; the probe was
perturbing its own measurement.

Two rules that follow:

* **A probe may read the delivery tree, never write into it.** Storing probe state under the thing
  being measured is how a measurement invalidates itself.
* When an anomaly is intermittent and lands on *different* targets each time, suspect the
  harness before the product — a real defect usually has a consistent signature.

> **Lesson:** if your instrument mutates what it measures, you are measuring the instrument.

### Delivery-tree hygiene (found by auditing against rule 4)

Applying "a probe may read the delivery tree, never write into it" to **this** kit found three real
violations, all now fixed:

| writer | what it did | fix |
|---|---|---|
| `canary/mk-canary.mjs` | built its scratch tree at `<kit>/.canary`, i.e. **inside the delivered skill** | scratch root now resolves to `MEMSKILL_CANARY_ROOT` or `os.tmpdir()`; the in-tree path is only a last resort and warns loudly |
| `helpers/harness.mjs` | temp fallback included `process.cwd()`, so running the suite **from** the delivery tree created temp dirs inside it — once nesting a whole `_build/memskill/staging/tests/…` copy under itself | cwd fallback **removed**; candidates are `MEMSKILL_TMP` and two `os.tmpdir()` locations |
| `06-find-and-failure.test.mjs` | the read-only-directory test set an ACL **deny** and only restored it on the happy path; a failure (or an interrupt) left an **undeletable directory** | restore moved into a `finally`, with `/remove:d` then an explicit grant; the fixture is deleted afterwards to prove the restore worked |

The third one is the one that hurt: undeletable `fail-ro-*` directories accumulated inside the
delivery tree and broke recursive operations (tree hashing, copying) with `Access denied`. The
visible symptom was a **nested `_build/…/.tmp/` tree that could not be removed**, which initially
looked like the harness's fault.

> **Lesson:** a test that changes permissions must restore them on **every** exit path, and should
> prove it by deleting its own fixture.

### Proving "nothing was written" — and checking all four directions

Saying "we don't write into the delivery tree" is a claim, not evidence. It needs a measurement,
and the measurement must be **symmetric**: a check that only looks for *added* files misses
deletions and in-place rewrites, which are the more damaging failure modes (the lost session file
and the overwritten `decisions.md` in this project were both *modifications*, not additions).

`probe-delivery-hygiene.mjs` fingerprints both delivered trees (relative path + size + mtime +
sha256), runs a suite, then diffs in four directions — **added / removed / modified / touched-only**
— excluding only the runner's own declared outputs (`.run-logs/`, `last-run.json`) by name.

Measured result for a full 138-test run: **added 0, removed 0, modified 0**.

`probe-hygiene-validity.mjs` proves that verdict is meaningful rather than vacuous by injecting each
failure mode into a throwaway tree: add → flagged, modify → flagged, remove → flagged, and the
runner's own outputs → correctly ignored.

> **Rule of thumb:** an absence claim needs a detector that has been shown to fire. And when you
> check for writes, check for **loss and alteration**, not just for new files.

### Don't assert "mtime unchanged" on a file other agents write

`01-contract` used to assert that `REPO/MEMORY.md`'s **mtime was unchanged** after running the
scripts with `--root` pointing elsewhere. That cannot distinguish "our script wrote" from
"another session wrote", so it went red intermittently (observed once in 8 full runs) with no
relation to the implementation. `probe-concurrent-safe.mjs` demonstrates the flaw on an isolated
fixture: the old assertion fails under a concurrent writer, while the replacement passes.

The replacement checks signals that are actually attributable: the file still exists, is
non-empty, still looks like a memory file, and — decisively — the temp `--root` the scripts were
given stayed **empty** under `--dry-run`. That last one proves they honoured `--root`, which is
what the test was ever about.

> **Rule of thumb:** an assertion may only depend on something the system under test controls.
> Anything a third party can change (mtime, size, content of a shared live file) is a race.

* **Independent counting.** Character totals are recomputed in the test with
  `[...s].length` (codepoints). A script cannot pass by reporting its own number.
* **Byte-level encoding checks.** `countFFFD()` scans for `EF BF BD` in a `Buffer`,
  so a console that renders `?` cannot hide corruption. No assertion compares rendered text.
* **Write detection is dual.** Every `--dry-run` test asserts a `mtime` fingerprint
  **and** a content fingerprint, so a same-bytes rewrite still fails.
* **Protected-file guard.** `assertProtected()` hashes the real `MEMORY.md`,
  `AGENTS.md` and `memory/` before and after any operation that could plausibly reach
  them. Note: those files **are** writable from this session, so the guard is load-bearing.
* **Deliberately failing fixtures.** Every "must fail" test uses an input that
  genuinely violates a named spec rule, so a broken script cannot pass by doing nothing.

## Proof the suite has teeth (mutation test)

A suite that never fails proves nothing. `canary/mk-canary.mjs` materialises four
deliberately broken scripts (lint that always exits 0, split that ignores `--dry-run`,
init that is not idempotent, find that is silent) and runs this kit against them:

```powershell
node canary/mk-canary.mjs         # writes .canary/ and runs the kit against it
```

Recorded result: **115 tests, 63 pass, 52 fail** — every planted defect was caught,
including all four headline rules (`--dry-run` non-write, char-vs-byte budget,
idempotence, and CJK round-trip).

## Hard rules honoured by this kit

* The real `MEMORY.md`, `AGENTS.md` and `memory/` are **read-only** here, copied to
  `os.tmpdir()` when a test needs the genuine 341 KB input.
* All mutation happens under `os.tmpdir()` (via `mkSandbox()`) or inside
  `_build/memskill/`.
* No test relaxes a case to make an implementation pass.