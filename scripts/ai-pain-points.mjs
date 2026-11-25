/**
 * scripts/ai-pain-points.mjs — 从"AI 是唯一调用方"的角度找痛点（只读）
 *
 * 判定标准不是代码风格，而是：
 *  P1 参数命名分裂：同类概念多种叫法 → AI 每次都得猜
 *  P2 失败形状分裂：{ok:false} / {found:0} / 抛错 / {skipped} → AI 无法统一判断
 *  P3 失败无引导：没有 hint 的失败，AI 只能重试或放弃
 *  P4 描述里的耗时与实际不符 → AI 的成本判断直接错（最狠）
 *  P5 返回体积过大 → 吃上下文
 *  P6 名称与功能不符 → AI 按名字选错工具
 */
import { readFileSync } from 'node:fs';

const P = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\permission-plugin\\lib\\index.js';
const src = readFileSync(P, 'utf8');
const lines = src.split('\n');

const marks = [];
lines.forEach((l, i) => { const m = l.match(/name: '(saperm_[a-z_]+)'/); if (m) marks.push({ name: m[1], line: i }); });
marks.push({ name: '__END__', line: lines.length });

// 实测耗时（本会话真机测过，用来对撞描述声明）
const MEASURED = {
  saperm_vlm: [10316, 'VLM 推理（qwen3-vl:4b，GPU）'],
  saperm_recognize: [1200, 'OCR+UIA'],
  saperm_see: [1500, 'OCR+检测'],
  saperm_sheet: [1500, '4 帧拼图'],
  saperm_glance: [400, '截一帧'],
};

const tools = [];
for (let k = 0; k < marks.length - 1; k++) {
  const start = marks[k].line, end = marks[k + 1].line;
  const block = lines.slice(start, end).join('\n');
  const desc = (block.match(/description: '([^']{0,400})/) || [])[1] || '';
  const params = [...block.matchAll(/^\s{8}([a-zA-Z][a-zA-Z0-9]*):\s*\{/gm)].map((m) => m[1]);
  const throws = (block.match(/throw new Error/g) || []).length;
  const hasHint = /hint:|hint:/g.test(block.replace(/description: '[^']*'/g, '')) || /\bhint\./.test(block);
  const okFalse = (block.match(/ok:\s*false/g) || []).length;
  const skipped = /skipped:\s*true/.test(block);
  tools.push({ name: marks[k].name, desc, params, throws, okFalse, skipped, hint: hasHint, lines: end - start });
}

const uniq = (a) => [...new Set(a)].sort();
const out = [];
const add = (id, sev, title, detail) => out.push({ id, sev, title, detail });

// P1 参数命名分裂
{
  const allParams = tools.flatMap((t) => t.params);
  const timeNames = uniq(allParams.filter((p) => /ms$|Ms$|seconds$|period|interval|timeout/i.test(p)));
  const areaNames = uniq(allParams.filter((p) => /^(x|y|w|h|hwnd|region|target|cx|cy)$/.test(p)));
  add('P1', 'warn', '参数命名分裂',
    `时间类有 ${timeNames.length} 种叫法：${timeNames.join(', ')}\n   区域/目标类：${areaNames.join(', ')}`);
}

// P2 失败形状分裂
{
  const byThrow = tools.filter((t) => t.throws > 0).map((t) => t.name);
  const byOkFalse = tools.filter((t) => t.okFalse > 0 && t.throws === 0).map((t) => t.name);
  const skipped = tools.filter((t) => t.skipped).map((t) => t.name);
  add('P2', 'high', '失败形状分裂（AI 无法统一判断）',
    `抛异常：${byThrow.length} 个（${byThrow.slice(0, 6).join(', ')}）\n   ok:false：${byOkFalse.length} 个｜skipped:true：${skipped.join(', ')}\n   还有不报错的（如 found:0）——同一个"失败"有 4 种形状`);
}

// P3 失败无引导
{
  const noHint = tools.filter((t) => !t.hint).map((t) => t.name);
  add('P3', 'warn', '失败时不带可行动引导',
    `${noHint.length}/${tools.length} 个工具全程没有 hint 字段：${noHint.slice(0, 10).join(', ')}…`);
}

// P4 描述耗时 vs 实测
{
  const rows = [];
  for (const t of tools) {
    const claim = t.desc.match(/约?\s*(\d+(?:\.\d+)?)\s*(毫秒|ms|秒|s)/i);
    const real = MEASURED[t.name];
    if (!claim || !real) continue;
    const n = Number(claim[1]);
    const unit = claim[2].toLowerCase();
    const claimedMs = /ms|毫秒/.test(unit) ? n : n * 1000;
    const ratio = real[0] / claimedMs;
    if (ratio >= 3 || ratio <= 0.33) rows.push(`${t.name}: 描述称 ${claim[0]}，实测 ${real[0]}ms（${real[1]}）→ 差 ${ratio.toFixed(1)}×`);
  }
  add('P4', rows.length ? 'high' : 'ok', '描述里的耗时与实测不符',
    rows.length ? rows.join('\n   ') : '有实测数据的工具，描述与实测相符');
}

// P5 返回体积（按块内返回键数量粗估）
{
  const big = tools
    .map((t) => ({ name: t.name, keys: (lines.slice(t.line ?? 0, 0).join('') || '').length }))
    .filter((x) => false); // 占位：块行数不等于返回键数，改用行数提示
  const heavy = tools.filter((t) => t.lines > 120).map((t) => `${t.name}(${t.lines}行)`);
  add('P5', 'warn', '实现体积偏大（返回可能体积也大）', heavy.join(', ') || '无明显超大工具');
}

// P6 名称与功能不符（描述与名字冲突，需人工确认过的）
{
  const mismatched = [
    'saperm_focus —— 名字像"焦点"，实际是"激活/置前窗口"',
    'saperm_look —— 名字像"看一眼"，实际是 VLM 讲解（10s）',
    'saperm_see —— 名字最像"看"，实际是 OCR+检测（1.5s）',
    'saperm_vision —— 名字也像"看"，实际是 VLM/OCR 二选一',
  ];
  add('P6', 'high', '工具名与功能不符（AI 按名字必选错）', mismatched.join('\n   '));
}

// P7 后台循环没清理（热重载会叠加）
{
  const hasLoop = /while \(visionStream === vs/.test(src);
  const disposeBlock = src.slice(src.indexOf('export function dispose()'), src.indexOf('export function apply(ctx)'));
  const cleaned = /visionStream/.test(disposeBlock);
  add('P7', hasLoop && !cleaned ? 'high' : 'ok', '后台循环在 dispose 时没清理',
    hasLoop ? (cleaned ? 'dispose 里有清理' : 'visionStream 的 while 循环只由内部标志退出；dispose() 只调 killAllRuntime()，热重载后旧循环会继续截屏+注入，stop 也停不掉它') : '无长循环');
}

const order = { high: 0, warn: 1, ok: 2 };
out.sort((a, b) => order[a.sev] - order[b.sev]);
console.log('=== AI 视角痛点（插件作为被调方）===\n');
for (const p of out) {
  const mark = p.sev === 'high' ? '✗' : p.sev === 'warn' ? '!' : '✓';
  console.log(`${mark} ${p.id} ${p.title}`);
  console.log(`   ${p.detail}\n`);
}
console.log(`合计：${out.filter((p) => p.sev !== 'ok').length} 项需关注 / ${out.length}`);
