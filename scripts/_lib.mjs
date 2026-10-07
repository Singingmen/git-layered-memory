// git-layered-memory —— 四个脚本共享的零依赖工具层（仅 node: 内置模块）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2 });
export const DEFAULT_BUDGET = 15000;
export const DEFAULT_HARNESS = 'dsh';
export const SESSION_NAME_RE = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+-\d{4}\.md$/;
export const ADR_HEADING_RE = /^###\s*ADR-/;
export const SESSION_HEADING_RE = /^###\s*本次会话已完成/;
export const MARKER_BEGIN = '<!-- git-layered-memory:begin';
export const MARKER_END = '<!-- git-layered-memory:end';

export class UsageError extends Error {}

/** 统一入口：任何未捕获错误都只打印一行可读信息，绝不泄漏 node 调用栈。 */
export function runMain(main) {
  Promise.resolve()
    .then(main)
    .then(
      (code) => { process.exitCode = typeof code === 'number' ? code : EXIT.OK; },
      (err) => {
        if (err instanceof UsageError) {
          process.stderr.write(`用法错误：${err.message}\n`);
          process.exitCode = EXIT.USAGE;
          return;
        }
        const msg = err && err.message ? err.message : String(err);
        process.stderr.write(`错误：${msg}\n`);
        process.exitCode = EXIT.FAIL;
      },
    );
}

export function stripBom(text) {
  return text.length > 0 && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 显式 UTF-8 读取；BOM 不计入内容。 */
export function readTextUtf8(file) {
  return stripBom(fs.readFileSync(file, 'utf8'));
}

export function readTextUtf8OrNull(file) {
  try {
    return readTextUtf8(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

export function normalizeEol(text) {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * 逻辑字符数：去掉 BOM、统一换行后按【码点】计数。
 * 注意不能用 String.length（UTF-16 code unit）——BMP 外字符（如 📐/𠮷）会被算成 2 个，
 * 使体积闸门随字符集漂移。verifier 用 [...s].length 独立复算，口径必须一致。
 */
export function logicalLen(text) {
  return [...normalizeEol(stripBom(text))].length;
}

/** 原始长度（UTF-16 code unit），用于与「字符守恒」的外部独立测量对齐。 */
export function rawLen(text) {
  return text.length;
}

export function toLines(text) {
  return normalizeEol(text).split('\n');
}

// ---------------------------------------------------------------- 参数解析
/**
 * 极简 argv 解析：未知参数一律 UsageError（退出码 2）。
 * @param {string[]} argv
 * @param {{boolean?: string[], value?: string[], defaults?: Record<string, unknown>}} spec
 */
export function parseArgv(argv, spec = {}) {
  const boolFlags = new Set(spec.boolean || []);
  const valFlags = new Set(spec.value || []);
  const out = { ...(spec.defaults || {}), _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h') {
      out.help = true;
      continue;
    }
    if (a === '--help') {
      out.help = true;
      continue;
    }
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const inline = eq === -1 ? null : a.slice(eq + 1);
    if (boolFlags.has(name)) {
      if (inline !== null) throw new UsageError(`--${name} 不接受值`);
      out[name] = true;
      continue;
    }
    if (valFlags.has(name)) {
      let v = inline;
      if (v === null) {
        v = argv[++i];
        if (v === undefined) throw new UsageError(`--${name} 需要一个值`);
      }
      out[name] = v;
      continue;
    }
    throw new UsageError(`未知参数 ${a}（用 --help 查看用法）`);
  }
  return out;
}

/** 解析并校验 --root（默认 process.cwd()）。 */
export function resolveRoot(rawRoot) {
  const abs = path.resolve(rawRoot === undefined ? process.cwd() : String(rawRoot));
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`根目录不存在：${abs}`);
    throw new Error(`无法访问根目录 ${abs}：${e && e.code ? e.code : e.message}`);
  }
  if (!st.isDirectory()) throw new Error(`--root 必须指向目录，但 ${abs} 是文件`);
  return abs;
}

export function parseBudget(raw) {
  if (raw === undefined) return DEFAULT_BUDGET;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) throw new UsageError(`--budget 必须是非负整数，收到 ${JSON.stringify(raw)}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new UsageError(`--budget 超出可用范围：${s}`);
  return n;
}

export function parseLimit(raw) {
  if (raw === undefined) return 200;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) throw new UsageError(`--limit 必须是非负整数，收到 ${JSON.stringify(raw)}`);
  return Number(s);
}

// ---------------------------------------------------------------- 文件遍历
/** 递归收集普通文件；不跟随符号链接/junction（防环路），默认跳过 .git。 */
export function walkFiles(root, opts = {}) {
  const skip = new Set(opts.skip || ['.git']);
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(root);
  return out;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 写文件时的统一错误翻译（只读目录 / 权限被拒）。 */
export function writeTextUtf8(file, text) {
  try {
    fs.writeFileSync(file, text, 'utf8');
  } catch (e) {
    throw new Error(`写入失败 ${file}：${e && e.code ? e.code : e.message}`);
  }
}

/**
 * 原子写：先写同目录临时文件，再 rename 覆盖。
 * 避免「就地覆写」在中途失败时留下半个文件（记忆文件不可再生，见 README D9）。
 */
export function writeTextUtf8Atomic(file, text) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw new Error(`写入失败 ${file}：${e && e.code ? e.code : e.message}`);
  }
}

export function relativeTo(root, file) {
  const rel = path.relative(root, file);
  return rel === '' ? path.basename(file) : rel.split(path.sep).join('/');
}

/**
 * 判断脚本是否被「直接执行」（而非被 import）。
 *
 * ⚠️ **四个 CLI 脚本已全部不再使用本函数** —— 入口一律无条件执行，正是为了根除
 *    「路径比较判 false → main() 不跑 → exit 0 却什么都没做」这类静默失效。
 *    `memory-init.mjs` 原先有这个 guard，2026-09-26 因此出过事故。
 *
 * ⚠️ **不要删掉本导出**：它仍是「判别性断言 + 变异探针」的被测对象 ——
 *    `08-installed-shape.test.mjs`（结构断言：入口不得再被 guard 包裹）
 *    `08-junction-invocation.test.mjs`（路径别名下 guard 必须判 true）
 *    `probe-cdtest-discriminates.mjs` / `probe-which-assert-catches.mjs`（注入 BUGGY 版做变异验证）
 *    删掉会让上述测试 import 失败 —— 而那正是能守住这个 bug 类的测试。
 *    （曾有人只 grep `scripts/` 就判定它是死代码，属「证据范围 < 结论范围」。）
 *
 * 若将来确要删除：先把上述测试与探针一并迁移/删除，并跑一遍套件确认判别力未丢。
 */
export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const norm = (p) => {
    const abs = path.resolve(p);
    try { return fs.realpathSync.native(abs).toLowerCase(); }
    catch { return abs.toLowerCase(); }   // 解析失败则退回字符串比较，宁可执行也不静默
  };
  try {
    return norm(argv1) === norm(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 标题扫描
/** 返回 [{index, level, text}]；代码围栏内的 # 行不算标题。 */
export function scanHeadings(lines) {
  const out = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(\S.*)$/.exec(line);
    if (m) out.push({ index: i, level: m[1].length, text: m[2] });
  }
  return out;
}

// ---------------------------------------------------------------- git 调用
// 平台事实（实测）：本沙箱下 piped stdio 会被拒（EPERM），因此 git 调用先在
// execFileSync 上尝试，失败后回退到「文件描述符重定向」的 spawnSync。
function gitViaFileDescriptors(args, cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-git-'));
  const outF = path.join(dir, 'out');
  const errF = path.join(dir, 'err');
  let res;
  let ofd;
  let efd;
  try {
    ofd = fs.openSync(outF, 'w');
    efd = fs.openSync(errF, 'w');
    res = spawnSync('git', args, { cwd, stdio: ['ignore', ofd, efd], windowsHide: true });
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, status: null, stdout: '', stderr: '', spawnError: e && e.code ? e.code : 'EPERM' };
  } finally {
    if (ofd !== undefined) fs.closeSync(ofd);
    if (efd !== undefined) fs.closeSync(efd);
  }
  const stdout = fs.existsSync(outF) ? fs.readFileSync(outF, 'utf8') : '';
  const stderr = fs.existsSync(errF) ? fs.readFileSync(errF, 'utf8') : '';
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout,
    stderr,
    spawnError: res.error && res.error.code ? res.error.code : null,
  };
}

/** 运行 git；绝不拼接 shell 字符串。返回 {ok,status,stdout,stderr,spawnError}。 */
export function git(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, status: 0, stdout, stderr: '', spawnError: null };
  } catch (e) {
    if (e && typeof e.status === 'number') {
      return {
        ok: false,
        status: e.status,
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' ? e.stderr : '',
        spawnError: null,
      };
    }
    return gitViaFileDescriptors(args, cwd);
  }
}

export function gitUnavailableNote(res) {
  return res.spawnError
    ? `git 不可用（${res.spawnError}），该项已跳过`
    : 'git 不可用，该项已跳过';
}

export function isGitRepo(root) {
  const res = git(['rev-parse', '--git-dir'], root);
  return res.ok;
}

// ---------------------------------------------------------------- 输出
export function writeJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

export function writeHuman(text) {
  process.stdout.write(`${text}\n`);
}

export function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}