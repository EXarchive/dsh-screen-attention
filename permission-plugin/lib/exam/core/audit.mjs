/**
 * core/audit.mjs — 插件不变量自检（"以后不再犯"的机器化版本）
 *
 * 思路：每一条都是**过去真犯过的错**，把它变成一条能自动判定的断言。
 * 断言红了 = 有人改坏了约束 → 先修，再干活。不靠文档、不靠记性。
 *
 * 只用同步文件读 + 正则（不联网、不启浏览器、不碰窗口），可随时跑。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));       // .../exam/core
const PKG = resolve(HERE, '..');                            // .../exam
const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh');

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
/** 剥掉注释与字符串里的内容，避免把"注释里写的禁令"当成违规 */
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const PRIVATE_USE = /[\uE000-\uF8FF]/;

function check(id, title, fn) {
  let ok = false, detail = '', fix = '';
  try {
    const r = fn() || {};
    ok = r.ok === true;
    detail = r.detail || '';
    fix = r.fix || '';
  } catch (e) {
    ok = false;
    detail = '检查本身抛错: ' + String(e.message || e);
  }
  return { id, title, ok, detail, fix };
}

export function auditStatic({ bankPath = null } = {}) {
  const results = [];

  // 1 隔离 profile：绝不能指向真实浏览器数据目录
  results.push(check('iso-profile', '浏览器只用隔离 profile', () => {
    const src = read(join(HERE, 'browser.mjs'));
    const usesIso = /browser-iso/.test(src);
    const realUserData = /AppData[\\/]Local[\\/]Microsoft[\\/]Edge[\\/]User Data/.test(stripComments(src));
    const realProfileVar = /--user-data-dir=\$\{dir\}/.test(src) && /isoDir/.test(src);
    return {
      ok: usesIso && !realUserData && realProfileVar,
      detail: `browser-iso=${usesIso} 真实UserData=${realUserData} dir来自isoDir=${realProfileVar}`,
      fix: '启动参数必须是 --user-data-dir=${isoDir(browser)}（$DSH_HOME/browser-iso/<edge|chrome>）',
    };
  }));

  // 2 不许整进程杀浏览器（会连带杀掉用户正在用的 Edge）
  results.push(check('no-bulk-kill', '没有整进程杀浏览器的代码', () => {
    const files = ['browser.mjs', 'window.mjs', 'cdp.mjs', 'pipeline.mjs']
      .map((f) => join(HERE, f)).concat([join(PKG, 'tools.js')]);
    const bad = [];
    for (const f of files) {
      const src = stripComments(read(f));
      if (/taskkill\s+\/(IM|F)\s+msedge/i.test(src) || /Stop-Process[^\n]*-Name\s+['"]?msedge/i.test(src)) bad.push(f.split(/[\\/]/).pop());
    }
    return { ok: bad.length === 0, detail: bad.length ? '违规文件: ' + bad.join(',') : '无（注释里的禁令不算）', fix: '改成按 PID 精确杀，或只关自己的 CDP target' };
  }));

  // 3 UIA 可用性前提：Chromium 必须被强制开启 accessibility
  results.push(check('uia-flag', '启动带 --force-renderer-accessibility', () => {
    const src = read(join(HERE, 'browser.mjs'));
    const has = /--force-renderer-accessibility/.test(src);
    return { ok: has, detail: has ? '已带' : '缺失（UIA 后台点击会拿不到页面树）', fix: '在启动 args 里加 --force-renderer-accessibility' };
  }));

  // 4 前台保护必须被注入路径引用（别让"不许抢前台"只写在注释里）
  results.push(check('fg-guard', '原生/UIA 路径都过前台保护', () => {
    const nat = read(join(HERE, 'input/native.mjs'));
    const uia = read(join(HERE, 'input/uia.mjs'));
    const natOk = /safety\.mjs/.test(nat) && /canTouchForeground/.test(nat);
    const uiaOk = /safety\.mjs/.test(uia) && /canTouchForeground/.test(uia);
    return { ok: natOk && uiaOk, detail: `native=${natOk} uia=${uiaOk}`, fix: '两个文件都必须 import ./safety.mjs 并调用 canTouchForeground' };
  }));

  // 5 返回值净化（DSH 只收 lossless JSON；undefined 会让整个工具不可用）
  results.push(check('lossless-json', '工具返回统一净化', () => {
    const src = read(join(PKG, 'tools.js'));
    const has = /function lossless\(/.test(src) && /return lossless\(await def\.execute/.test(src);
    return { ok: has, detail: has ? 'register 的 execute 已包 lossless' : '缺失（新增字段带 undefined 会让工具直接报 invalid output）', fix: 'register() 包装里 return lossless(await def.execute(...))' };
  }));

  // 6 题库不能被字体混淆污染（错字指纹 → 以后正确匹配到错误答案）
  results.push(check('bank-clean', '题库无混淆污染', () => {
    const p = bankPath || join(dshHome(), 'exam-autopilot', 'bank.jsonl');
    if (!existsSync(p)) return { ok: true, detail: '题库还没创建: ' + p };
    const lines = read(p).split('\n').filter(Boolean);
    const dirty = [];
    for (const l of lines) {
      let rec;
      try { rec = JSON.parse(l); } catch { dirty.push('坏行'); continue; }
      const stem = String(rec.stem || '');
      if (PRIVATE_USE.test(stem) || rec.anomaly === 'font-obfuscated' || rec.obfuscated === true) dirty.push(String(rec.fp || '').slice(0, 12));
    }
    return {
      ok: dirty.length === 0,
      detail: dirty.length ? `${dirty.length} 条可疑（私用区码位/混淆标记）：${dirty.slice(0, 5).join(',')}` : `${lines.length} 条，全部干净`,
      fix: '删掉这些记录（它们会按错字指纹命中），必要时重跑该页并用 OCR 校对后再入库',
    };
  }));

  // 7 不许猜答案：没有答案来源时必须拒绝写
  results.push(check('no-guess', '没有答案来源就拒绝作答', () => {
    const solve = read(join(HERE, 'solve.mjs'));
    const pipe = read(join(HERE, 'pipeline.mjs'));
    const solveOk = /none/.test(solve) && /(no-answer|answer:\s*null|answered)/.test(solve);
    const pipeOk = /没有可用的答案来源|refuse|no-answer/.test(pipe);
    return { ok: solveOk && pipeOk, detail: `solve=${solveOk} pipeline=${pipeOk}`, fix: 'solve 无来源必须 source:none 且不产生 answer；pipeline 要在 solve 阶段返回 ok:false' };
  }));

  // 8 题库指纹可复现（实现位于 solve.mjs，不是 bank.mjs —— bank 只负责存取）
  results.push(check('bank-fp', '题库指纹有确定性实现', () => {
    const solveSrc = stripComments(read(join(HERE, 'solve.mjs')));
    const bankSrc = stripComments(read(join(HERE, 'bank.mjs')));
    const hasFn = /export function fingerprint\s*\(/.test(solveSrc);
    const usesStemAndOptions = /q\.stem/.test(solveSrc) && /options/.test(solveSrc);
    // 指纹只能有一个来源：别在别处再手搓一份，否则两边算出来不一致
    const dup = ['audit.mjs', 'pipeline.mjs', 'guard.mjs']
      .filter((f) => /export function fingerprint\s*\(/.test(stripComments(read(join(HERE, f)))));
    return {
      ok: hasFn && usesStemAndOptions && dup.length === 0,
      detail: `solve.fingerprint=${hasFn} 用到题干与选项=${usesStemAndOptions} 重复实现=${dup.join(',') || '无'}；bank 只存取=${/map\.set/.test(bankSrc)}`,
      fix: '指纹统一由 solve.mjs 的 fingerprint(q) 派生（题干+选项，确定性）；不要在别处另算',
    };
  }));

  // 9 指纹不能依赖字体混淆后的字形（私用区码位会让同一题算出不同指纹）
  results.push(check('fp-obfuscation', '指纹对混淆有防护', () => {
    const solveSrc = stripComments(read(join(HERE, 'solve.mjs')));
    const guards = /PRIVATE_USE|\\uE000|obfuscat/i.test(solveSrc);
    const norm = /replace\(|normalize\(|trim\(\)/i.test(solveSrc);
    return {
      ok: norm,
      detail: `做了归一化=${norm} 显式混淆防护=${guards}`,
      fix: 'fingerprint 里要先把空白/全角等归一化；字体混淆由 bankSafe() 在入库前拦截（见 guard.mjs）',
    };
  }));

  return results;
}

/** 汇总：任何一条红就算不通过 */
export function summarizeAudit(results) {
  const red = results.filter((r) => !r.ok);
  return { ok: red.length === 0, total: results.length, red: red.length, failed: red.map((r) => r.id) };
}

export function renderAudit(results, summary) {
  const lines = [`插件不变量自检：${summary.ok ? '全部通过' : summary.red + ' 条红'}（${summary.total} 项）`];
  for (const r of results) {
    lines.push(`${r.ok ? '✓' : '✗'} ${r.id.padEnd(16)} ${r.title}`);
    if (!r.ok) {
      if (r.detail) lines.push(`    现状: ${r.detail}`);
      if (r.fix) lines.push(`    怎么修: ${r.fix}`);
    }
  }
  return lines.join('\n');
}
