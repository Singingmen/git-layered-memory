#!/usr/bin/env node
// memory-find.mjs —— 检索助手（spec §2.4）。
// 默认搜工作树；--history 搜全部 git 历史；--who <file>:<line> 走 git blame。
// 输出格式：文件:行:内容
//
// 无 git 时的行为（实测约束）：git 不可用必须**明确失败**（exit 1），
// 不能静默退化成"零结果 + exit 0"——调用者无法区分"没搜到"和"没搜成"。
import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT, UsageError, runMain, toLines,
  parseArgv, resolveRoot, parseLimit, git, writeHuman, relativeTo, walkFiles,
} from './_lib.mjs';

const HELP = `memory-find.mjs —— 记忆检索助手（git-layered-memory）

用法：
  node memory-find.mjs <query> --root <dir> [--history] [--who <file>:<line>] [--limit N]

参数：
  <query>              关键词（按字面匹配，非正则；正则元字符会被转义）
  --root <dir>         工作区根目录（必填。本工具不猜测根目录）
  --history            搜全部 git 历史（能捞到已删除/已改写的内容）
  --who <file>:<line>  走 git blame，回答「这一行是谁、哪次提交引入的」
  --limit N            最多输出 N 条匹配，默认 200
  --help               显示本帮助

输出：文件:行:内容（默认工作树检索）；--who 输出 blame 摘要。

退出码：
  0 有匹配   1 无匹配或出错（含 git 不可用）   2 用法错误

示例：
  node memory-find.mjs "沙箱" --root .
  node memory-find.mjs "ADR-0040" --root . --history
  node memory-find.mjs --root . --who MEMORY.md:120
`;

/** 字面匹配（不把 query 当正则，避免 "(" / "[a-z]+" 这类输入炸掉） */
function literalHits(text, query) {
  const lines = toLines(text);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(query)) out.push({ line: i + 1, text: lines[i] });
  }
  return out;
}

function skippedDirs(root) {
  return new Set(['.git', 'node_modules']);
}

export async function main(argv) {
  const args = parseArgv(argv, {
    boolean: ['history', 'help'],
    value: ['root', 'who', 'limit'],
    defaults: {},
  });
  if (args.help) {
    writeHuman(HELP);
    return EXIT.OK;
  }
  if (args.root === undefined) {
    throw new UsageError('缺少必填参数 --root <dir>（本工具不猜测根目录，见 --help）');
  }
  const limit = parseLimit(args.limit);
  const root = resolveRoot(args.root);
  const query = args._.join(' ');
  const who = args.who;
  if (!query && !who) {
    throw new UsageError('缺少 <query>（或用 --who <file>:<line> 查询某行来源；见 --help）');
  }

  // ---------- --who：git blame ----------
  if (who) {
    const m = /^(.*):(\d+)$/.exec(who);
    if (!m) throw new UsageError(`--who 需要 <file>:<line> 形式，收到 ${JSON.stringify(who)}`);
    const relFile = m[1];
    const lineNo = Number(m[2]);
    if (!Number.isSafeInteger(lineNo) || lineNo <= 0) {
      throw new UsageError(`--who 行号必须是正整数，收到 ${m[2]}`);
    }
    const abs = path.resolve(root, relFile);
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${relFile}`);
    const res = git(['blame', '-L', `${lineNo},${lineNo}`, '--date=short', '--', relFile], root);
    if (!res.ok) {
      const detail = (res.stderr || '').trim().split('\n')[0] || `退出码 ${res.status}`;
      throw new Error(`git blame 失败（${relFile}:${lineNo}）：${detail}`);
    }
    const out = res.stdout.trimEnd();
    if (!out) throw new Error(`git blame 无输出（${relFile}:${lineNo}）`);
    writeHuman(out);
    return EXIT.OK;
  }

  // ---------- --history：git grep 全历史 ----------
  if (args.history) {
    const revs = git(['rev-list', '--all'], root);
    if (!revs.ok) {
      const detail = (revs.stderr || '').trim().split('\n')[0] || `退出码 ${revs.status}`;
      throw new Error(`需要 git 仓库才能用 --history（git rev-list 失败：${detail}）`);
    }
    // 分批：长历史下一次性把 rev 列表怼进命令行会超 Windows 命令行长度上限。
    const all = revs.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (all.length === 0) throw new Error('git 历史为空（仓库尚无提交）');
    const BATCH = 200;
    const seen = new Set();
    const results = [];
    let grepOk = false;
    let firstErr = null;
    for (let i = 0; i < all.length && results.length < limit; i += BATCH) {
      const batch = all.slice(i, i + BATCH);
      const res = git(['grep', '-n', '-I', '-e', query, ...batch], root);
      if (res.status === 0) grepOk = true;
      else if (res.status === 1) grepOk = true; // 无匹配：合法
      else if (firstErr === null) firstErr = (res.stderr || '').trim().split('\n')[0] || `退出码 ${res.status}`;
      if (!res.stdout) continue;
      for (const row of res.stdout.split('\n')) {
        if (!row.trim()) continue;
        if (seen.has(row)) continue;
        seen.add(row);
        results.push(row);
        if (results.length >= limit) break;
      }
    }
    if (!grepOk && firstErr !== null) throw new Error(`git grep 失败：${firstErr}`);
    if (results.length === 0) {
      writeHuman(`0 匹配：${query}（已搜全部 git 历史 ${all.length} 个提交）`);
      return EXIT.FAIL;
    }
    for (const r of results.slice(0, limit)) writeHuman(r);
    process.stderr.write(`memory-find --history：${results.length} 个匹配（git 历史 ${all.length} 个提交，上限 ${limit}）\n`);
    return EXIT.OK;
  }

  // ---------- 默认：工作树逐文件检索 ----------
  const files = walkFiles(root, { skip: [...skippedDirs(root)] });
  const hits = [];
  for (const f of files) {
    if (hits.length >= limit) break;
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\u0000')) continue; // 二进制
    const found = literalHits(text, query);
    for (const h of found) {
      hits.push(`${relativeTo(root, f)}:${h.line}:${h.text}`);
      if (hits.length >= limit) break;
    }
  }

  if (hits.length === 0) {
    writeHuman(`0 匹配：${query}（在 ${files.length} 个文件中检索，工作树）`);
    return EXIT.FAIL;
  }
  for (const h of hits) writeHuman(h);
  process.stderr.write(`memory-find：${hits.length} 个匹配（上限 ${limit}）\n`);
  return EXIT.OK;
}

runMain(() => main(process.argv.slice(2)));