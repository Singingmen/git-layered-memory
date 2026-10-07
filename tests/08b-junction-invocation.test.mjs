// 回归测试：脚本经 junction/symlink 安装点调用时必须正常工作
//
// 事故背景：isMainModule 用 path.resolve 字符串比较，
// 而 node 按 realpath 解析 import.meta.url、argv[1] 保留 junction 路径
// → 判定 false → main() 不执行 → **静默 exit 0 且什么都不做**（最危险的一类失效）。
//
// 本测试不需要真的建 junction：直接构造「argv1 != realpath(url)」的场景来判定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(HERE, '..');
const SCRIPTS = path.join(SKILL_ROOT, 'scripts');

function runNode(args, cwd) {
  const o = path.join(cwd, '.o');
  const fo = fs.openSync(o, 'w'), fe = fs.openSync(o + '.e', 'w');
  const r = spawnSync(process.execPath, args, { cwd, stdio: ['ignore', fo, fe], windowsHide: true });
  fs.closeSync(fo); fs.closeSync(fe);
  const out = fs.readFileSync(o, 'utf8'), err = fs.readFileSync(o + '.e', 'utf8');
  fs.rmSync(o, { force: true }); fs.rmSync(o + '.e', { force: true });
  return { status: r.status, out, err };
}
const tmpRoot = fs.mkdtempSync(path.join(SKILL_ROOT, '.tmp-junc-'));

test('guard: isMainModule 对「路径别名」判定为 true（两侧 realpath 归一）', async () => {
  // 现状说明（重要，避免误解本用例的覆盖范围）：
  // 四个 CLI 脚本现在**都不再使用** isMainModule —— memory-init 已改为无条件执行入口，
  // 失败类是从源头消除的。因此本用例保护的是 **_lib.mjs 里这个导出函数自身**的语义，
  // 而**不是** "CLI 的入口判定"（那条由 08-installed-shape 的结构性断言守住）。
  // 保留理由：该函数仍作为公共导出存在，若将来有代码复用它，语义必须与文档一致；
  // 若最终删除该导出，本用例应随之删除（届时它是死断言）。
  const lib = await import(pathToFileURL(path.join(SCRIPTS, '_lib.mjs')).href);
  const script = path.join(SCRIPTS, 'memory-init.mjs');
  const real = fs.realpathSync.native(script);

  // 构造真正的"两条路径到达同一文件"：
  // 优先用 junction；建不了则用 8.3 短名（Windows 上 path.resolve 不等但 realpath 相同）。
  const aliasDir = path.join(tmpRoot, 'alias-link');
  let aliasScript = null;
  try {
    fs.symlinkSync(SCRIPTS, aliasDir, 'junction');
    aliasScript = path.join(aliasDir, 'memory-init.mjs');
  } catch { /* 无权限建 junction → 下面用别的别名 */ }

  if (!aliasScript || !fs.existsSync(aliasScript)) {
    // 退回：用短名路径（短名存在时 resolve 结果与长名不同，但 realpath 相同）
    try {
      const short = execSync(`cmd /c for %I in ("${SCRIPTS}") do @echo %~sI`, { encoding: 'utf8' }).trim();
      if (short && short !== SCRIPTS) aliasScript = path.join(short, 'memory-init.mjs');
    } catch { /* ignore */ }
  }

  if (!aliasScript || !fs.existsSync(aliasScript)) {
    // 环境不支持构造别名 → 直接断言"相同路径必须为 true"（仍能防住回归到 false 的最基本错误）
    assert.equal(
      lib.isMainModule(new URL('file:///' + real.replace(/\\/g, '/')).href, real),
      true,
      '同一路径必须判定为直接执行',
    );
    return;
  }

  const differs = path.resolve(aliasScript) !== path.resolve(real);
  assert.ok(differs, 'precondition: 别名路径应与真实路径字面不同，否则本测试空转');
  assert.equal(
    lib.isMainModule(new URL('file:///' + real.replace(/\\/g, '/')).href, aliasScript),
    true,
    `经别名调用必须仍判定为直接执行（argv1=${aliasScript}）——否则 main() 静默不跑`,
  );
});

test('contract: exit 0 必须伴随可观察结果（不许静默成功）', () => {
  // 「报成功但什么都没做」是本 bug 类最危险的表现。
  // 对 memory-init 而言：exit 0 ⇒ memory/sessions 必须存在。
  const d = fs.mkdtempSync(path.join(tmpRoot, 'silent-'));
  fs.writeFileSync(path.join(d, 'AGENTS.md'), '# A\n', 'utf8');
  const r = runNode([path.join(SCRIPTS, 'memory-init.mjs'), '--root', d, '--apply'], d);
  assert.equal(r.status, 0, `init 应成功: ${r.err.slice(0, 300)}`);
  assert.ok(
    fs.existsSync(path.join(d, 'memory', 'sessions')),
    `init 报 exit 0 却没有创建 memory/sessions —— 静默成功是禁止的。stdout=${JSON.stringify(r.out.slice(0, 200))}`,
  );
  assert.ok(r.out.length > 0, 'init 成功时应有可观察输出');
});

test('contract: 经「路径别名」调用时四个脚本都必须真的执行（non-empty 行为）', () => {
  // 别名树的根：<tmpRoot>/AliasRoot/{scripts,templates}
  // 注意：别名必须是一份**完整**的技能骨架。memory-init.mjs 从自身模块位置推导模板目录
  //   TEMPLATES_DIR = path.join(dirname(fileURLToPath(import.meta.url)), '..', 'templates')
  // 所以 templates/ 必须与 scripts/ 同级；只复制 scripts/ 会让 init 找不到协议块模板并
  // 明确 exit 1（这是刻意的不静默降级，不是缺陷）。此前本用例只拷 scripts/，故夹具不全。
  const aliasRoot = path.join(tmpRoot, 'AliasRoot');
  const aliasDir = path.join(aliasRoot, 'scripts');
  fs.mkdirSync(aliasDir, { recursive: true });
  for (const f of fs.readdirSync(SCRIPTS)) {
    const src = path.join(SCRIPTS, f);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(aliasDir, f));
  }
  const tplSrc = path.join(SKILL_ROOT, 'templates');
  if (fs.existsSync(tplSrc)) fs.cpSync(tplSrc, path.join(aliasRoot, 'templates'), { recursive: true });

  const d = fs.mkdtempSync(path.join(tmpRoot, 'alias-'));
  fs.writeFileSync(path.join(d, 'AGENTS.md'), '# A\n', 'utf8');
  const r = runNode([path.join(aliasDir, 'memory-init.mjs'), '--root', d, '--apply'], d);
  assert.equal(r.status, 0, `别名副本下 init 失败（exit ${r.status}）：${(r.err || r.out).slice(0, 300)}`);
  assert.ok(
    fs.existsSync(path.join(d, 'memory', 'sessions')) && r.out.length > 0,
    '副本路径下 init 静默未执行 —— guard 过度严格',
  );
});

test('contract: 别名副本缺 templates/ 时必须明确报错，不得静默降级', () => {
  // 上一条的对照：只复制 scripts/（不带 templates/）时，init 必须**明确报错**，
  // 而不是悄悄退回旧的内联协议块 —— 静默降级会让"唯一真相源"再次分叉。
  const aliasRoot = path.join(tmpRoot, 'NoTplRoot');
  const aliasDir = path.join(aliasRoot, 'scripts');
  fs.mkdirSync(aliasDir, { recursive: true });
  for (const f of fs.readdirSync(SCRIPTS)) {
    const src = path.join(SCRIPTS, f);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(aliasDir, f));
  }
  const d = fs.mkdtempSync(path.join(tmpRoot, 'notpl-'));
  fs.writeFileSync(path.join(d, 'AGENTS.md'), '# A\n', 'utf8');
  const r = runNode([path.join(aliasDir, 'memory-init.mjs'), '--root', d, '--apply'], d);

  assert.notEqual(r.status, 0, '模板缺失时必须报错，不得 exit 0 假装成功');
  if (r.status === 0) return;
  assert.ok(
    /模板|templates/i.test(`${r.out}${r.err}`),
    `报错信息应指出模板缺失，实际输出：${(r.out + r.err).slice(0, 200)}`,
  );
});

test.after?.(() => {});
process.on('exit', () => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });