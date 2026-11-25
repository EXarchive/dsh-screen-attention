/**
 * scripts/find-hidden-problems.mjs — 机械排查"隐藏问题"（只读）
 *
 * 不看风格，只看会不会**害人**的：
 *  H1 helper 命令对不上：index.js 调的命令在 Program.cs 里没有对应 case（真机必炸）
 *  H2 配置定义重复：同一份默认值在多个文件里各写一遍（漂移风险，已经漂过一次）
 *  H3 审批门名单漏项：L2/L3 硬编码工具名，新增输入工具忘了加 → 免审批就注入
 *  H4 返回值净化语义不一致：两套 sanitize 对 NaN/undefined 处理不同
 *  H5 目录常量分叉：同一逻辑目录在不同文件里算出不同路径（踩过：面板读空目录）
 *  H6 死导出：导出了但全仓没人 import
 *  H7 测试覆盖：49 个工具里有多少从未出现在任何测试文件
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention';
const LIB = join(ROOT, 'permission-plugin', 'lib');
const HELP = join(ROOT, 'helper', 'Program.cs');
const TESTS = join(ROOT, 'tests');

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const idx = read(join(LIB, 'index.js'));
const prog = read(HELP);
const walk = (d, ext = '.mjs') => {
  const out = [];
  const go = (p) => {
    for (const f of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, f.name);
      if (f.isDirectory()) { if (!/node_modules|\.git|out/.test(f.name)) go(q); }
      else if (f.name.endsWith(ext) || f.name.endsWith('.js')) out.push(q);
    }
  };
  try { go(d); } catch { }
  return out;
};

const problems = [];
const note = (id, sev, title, detail, fix) => problems.push({ id, sev, title, detail, fix });

// ── H1 helper 命令对不上 ─────────────────────────────────────────────
{
  const called = new Set();
  for (const m of idx.matchAll(/helperCall\(\s*'([a-z_0-9]+)'/g)) called.add(m[1]);
  for (const m of idx.matchAll(/helperCall\(\s*"([a-z_0-9]+)"/g)) called.add(m[1]);
  const defined = new Set();
  for (const m of prog.matchAll(/case\s+"([a-z_0-9]+)"/g)) defined.add(m[1]);
  // 动态命令（变量）无法静态判定，只报字面量
  const missing = [...called].filter((c) => !defined.has(c));
  note('H1', missing.length ? 'high' : 'ok', 'helper 命令对不上',
    missing.length ? `调用了但 Program.cs 没有 case：${missing.join(', ')}` : `已比对 ${called.size} 个字面量命令，全部存在`,
    '补 Program.cs 的 case，或改调用名');
}

// ── H2 配置默认值重复定义 ────────────────────────────────────────────
{
  const files = walk(LIB).filter((f) => /\bDEFAULT_CONTROLS\b/.test(read(f)));
  const drift = [];
  if (files.length > 1) {
    const keysOf = (t) => {
      const seg = t.slice(t.indexOf('DEFAULT_CONTROLS'));
      return [...seg.matchAll(/^\s{2}([a-zA-Z]+):/gm)].map((m) => m[1]);
    };
    const flat = (t) => {
      const seg = t.slice(t.indexOf('DEFAULT_CONTROLS'), t.indexOf('};', t.indexOf('DEFAULT_CONTROLS')));
      return [...seg.matchAll(/^\s*(?:{ )?([a-zA-Z.]+):/gm)].map((m) => m[1]).sort().join(',');
    };
    const shapes = new Set(files.map((f) => flat(read(f))));
    if (shapes.size > 1) drift.push([...shapes]);
    note('H2', drift.length ? 'high' : 'warn', '配置默认值重复定义',
      `DEFAULT_CONTROLS 出现在 ${files.length} 个文件：${files.map((f) => f.split('\\').slice(-1)[0]).join(', ')}${drift.length ? '｜字段已不一致' : '｜字段一致（但仍是两份，随时会漂）'}`,
      '面板应通过 import 复用 control.mjs 的默认值，不要各写一份');
  } else {
    note('H2', 'ok', '配置默认值重复定义', `只出现在 ${files.length} 个文件`);
  }
}

// ── H3 审批门名单 vs 实际输入类工具 ─────────────────────────────────
{
  const l2 = (idx.match(/const L2_TOOLS = \[([^\]]+)\]/) || [])[1] || '';
  const l3 = (idx.match(/const L3_TOOLS = \[([^\]]+)\]/) || [])[1] || '';
  const list = (s) => [...s.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  const gated = new Set([...list(l2), ...list(l3)]);
  const all = [...idx.matchAll(/name: '([a-z_]+)'/g)].map((m) => m[1]).filter((n) => n.startsWith('saperm_'));
  // 输入类：描述或实现里出现注入动词
  const injective = all.filter((n) => /click|type|press|drag|scroll|hotkey|clipboard|move|focus|fill|excel|topmost|say|overlay/.test(n));
  const ungated = injective.filter((n) => !gated.has(n));
  note('H3', ungated.length ? 'warn' : 'ok', '审批门名单可能漏项',
    ungated.length ? `输入类工具里未进 L2/L3：${ungated.join(', ')}` : '所有输入类工具都在名单内',
    '确认这些是否真的不需要审批；若需要，加进 L2_TOOLS/L3_TOOLS');
}

// ── H4 两套净化语义 ─────────────────────────────────────────────────
{
  const screenSan = /if \(typeof v === 'number'\) return Number\.isFinite\(v\) \? v : 0/.test(idx);
  const examLossless = /if \(t === 'number'\) return Number\.isFinite\(v\) \? v : null/.test(read(join(LIB, 'exam', 'tools.js')));
  note('H4', screenSan && examLossless ? 'warn' : 'ok', '返回值净化语义不一致',
    `screen: NaN→${screenSan ? 0 : '?'} ｜ exam: NaN→${examLossless ? 'null' : '?'}`,
    '统一成 null（NaN 变成 0 是"造数据"；null 表示"没有值"）');
}

// ── H5 目录常量分叉 ─────────────────────────────────────────────────
{
  const m = [...idx.matchAll(/const (VIEW_DIR|LOGS_DIR|STATUS_DIR) = join\(([^)]+)\)/g)].map((x) => ({ name: x[1], expr: x[2].trim() }));
  const roots = new Set(m.map((x) => x.expr.replace(/,\s*'[^']*'$/, '')));
  const srv = read(join(LIB, 'status-server.mjs'));
  const srvDir = (srv.match(/const DIR = argOf\('--dir', join\(([^)]+)\)\)/) || [])[1] || '';
  note('H5', roots.size > 1 ? 'warn' : 'ok', '目录根不一致',
    `index.js: ${m.map((x) => x.name + '=' + x.expr).join(' | ')}\n     面板默认: join(${srvDir})`,
    '三处必须同一个根（插件用 PACKAGE_ROOT/..，面板用 HERE/../..）');
}

// ── H6 死导出 ───────────────────────────────────────────────────────
{
  const libFiles = walk(LIB);
  const allSrc = libFiles.map(read).join('\n') + walk(TESTS).map(read).join('\n') + walk(join(ROOT, 'scripts')).map(read).join('\n');
  const dead = [];
  for (const f of libFiles) {
    const t = read(f);
    for (const mm of t.matchAll(/export function ([A-Za-z0-9_]+)|export const ([A-Za-z0-9_]+)\s*=/g)) {
      const name = mm[1] || mm[2];
      if (!name || name.length < 4) continue;
      const uses = (allSrc.match(new RegExp('\\b' + name + '\\b', 'g')) || []).length;
      if (uses <= 1) dead.push(f.split('\\').slice(-1)[0] + ':' + name);
    }
  }
  note('H6', dead.length ? 'warn' : 'ok', '死导出（导出但全仓无人用）', dead.length ? dead.slice(0, 12).join(', ') : '无', '删掉或补测试；死代码会误导后来者以为它在生效');
}

// ── H7 测试覆盖 ─────────────────────────────────────────────────────
{
  const testText = walk(TESTS).map(read).join('\n');
  const all = [...idx.matchAll(/name: '(saperm_[a-z_]+)'/g)].map((m) => m[1]);
  const examTools = ['exam_open', 'exam_probe', 'exam_read', 'exam_fill', 'exam_submit', 'exam_verify', 'exam_sweep', 'exam_bank', 'exam_audit', 'exam_goto', 'exam_status', 'exam_desktop', 'exam_smoke'];
  const untested = [...all, ...examTools].filter((n) => !new RegExp('\\b' + n + '\\b').test(testText));
  note('H7', untested.length ? 'warn' : 'ok', '从未出现在任何测试里的工具',
    `${untested.length}/${all.length + examTools.length} 个：${untested.slice(0, 16).join(', ')}${untested.length > 16 ? ' …' : ''}`,
    '至少给每个工具一条"不炸"的冒烟（mock ctx），比事后 debug 便宜');
}

// ── 汇总 ────────────────────────────────────────────────────────────
const order = { high: 0, warn: 1, ok: 2 };
problems.sort((a, b) => order[a.sev] - order[b.sev]);
console.log('=== 隐藏问题排查 ===\n');
for (const p of problems) {
  const mark = p.sev === 'high' ? '✗' : p.sev === 'warn' ? '!' : '✓';
  console.log(`${mark} ${p.id} ${p.title}`);
  console.log(`   ${p.detail}`);
  if (p.sev !== 'ok') console.log(`   → ${p.fix}`);
  console.log('');
}
const bad = problems.filter((p) => p.sev !== 'ok').length;
console.log(`合计：${bad} 项需关注 / ${problems.length} 项检查`);
process.exit(bad ? 1 : 0);
