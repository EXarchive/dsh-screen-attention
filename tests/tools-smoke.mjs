/**
 * tests/tools-smoke.mjs — 覆盖"从没被测过"的 15 个工具（安全冒烟）
 *
 * 两条原则：
 *   · 只做"不注入"的调用：读类工具真调（只读），注入类工具**故意缺参**让它报错，
 *     这样既覆盖到执行路径，又不会真的按鼠标/敲键盘。
 *   · 同时验证「统一失败形状」：以前 press/hotkey/excel 缺参会抛异常，
 *     现在必须返回 { ok:false, reason, error, tool, hint }。
 */
import { apply } from '../permission-plugin/lib/index.js';

const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const tools = new Map();
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d; } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  attachments: { saveImages: async () => [] },
  get: () => undefined, log() {}, warn() {},
};
apply(ctx);

const call = async (name, args) => {
  const t = tools.get(name);
  if (!t) return { missing: true };
  try { return await t.execute(args); } catch (e) { return { threw: String((e && e.message) || e) }; }
};

// ── 只读类：真调，只要不炸且有结构就算过 ─────────────────────────────
const readOnly = [
  ['saperm_window', { action: 'list' }],
  ['saperm_speech_voices', {}],
  ['saperm_target', { action: 'info' }],
  ['saperm_region', { action: 'get' }],
  ['saperm_clipboard', { action: 'get' }],
  ['saperm_profile', {}],
  ['saperm_audio', { ms: 150 }],
  ['saperm_sheet', { frames: 1, maxW: 480 }],
  ['saperm_calibrate', { frames: 1, force: true }],   // 只采 1 帧，几秒内返回
  ['saperm_hid', { action: 'status' }],                // 只读状态，不建/不销毁设备
  ['saperm_canvas', { action: 'info', hwnd: 0 }],       // 无 hwnd → 应返回 bad-args，不炸
  ['saperm_preflight', { hwnd: 0 }],                    // hwnd=0 → 仍应返回结构（window 为 null）
];

for (const [name, args] of readOnly) {
  const r = await call(name, args);
  const good = r && !r.missing && !r.threw && typeof r === 'object';
  say({ kind: 'readonly', name, ok: good, keys: good ? Object.keys(r).slice(0, 6) : r });
  chk(`${name} 可调用且返回对象`, good, r && (r.threw || (r.missing ? 'missing' : '')));
}

// ── 注入类：故意缺参，必须走"统一失败形状"（不真的注入）────────────────
const shouldFail = [
  ['saperm_press', {}],          // 缺 x/y
  ['saperm_hotkey', {}],         // 缺 keys
  ['saperm_topmost', {}],        // 缺 hwnd
  ['saperm_excel', {}],          // 缺 action
  ['saperm_fill', {}],           // 缺 action
  ['saperm_stroke', {}],         // 既没 points 也没 paths → bad-args，不真的画
  ['saperm_invoke', {}],         // 缺 hwnd/name → bad-args，不触发任何 UI
];

for (const [name, args] of shouldFail) {
  const r = await call(name, args);
  const shaped = r && typeof r === 'object' && r.ok === false && typeof r.reason === 'string' && typeof r.tool === 'string' && typeof r.hint === 'string';
  say({ kind: 'should-fail', name, ok: r && r.ok, reason: r && r.reason, error: String((r && r.error) || '').slice(0, 60) });
  chk(`${name} 缺参时返回统一失败形状（不再抛异常）`, shaped, JSON.stringify(r).slice(0, 140));
  chk(`${name} 失败带可行动 hint`, !!(r && String(r.hint || '').trim().length >= 6), String(r && r.hint || '').slice(0, 50));
}

// ── exam_goto：缺 view 或 dryRun 时不该动作 ──────────────────────────
{
  const r = await call('exam_goto', { view: '', dryRun: true });
  say({ kind: 'exam', name: 'exam_goto', ok: r && r.ok, reason: r && r.reason, note: String((r && (r.error || r.hint)) || '').slice(0, 60) });
  // exam_* 默认不加载；没这个工具时这条无从验证，按跳过处理而不是失败
  if (!tools.get('exam_goto')) { console.log('  - exam_goto 跳过（exam 模块未加载）'); } else
  chk('exam_goto 空 view 不会乱点', !!(r && (r.ok === false || r.dryRun === true || r.found === false)), JSON.stringify(r).slice(0, 120));
}

// ── 统一失败形状总检：所有工具的异常路径都必须是同一形状 ──────────────
{
  const probe = await call('saperm_press', {});
  const keys = ['ok', 'reason', 'error', 'tool', 'hint'];
  const hasAll = keys.every((k) => k in (probe || {}));
  say({ step: 'error-shape', shape: probe && Object.keys(probe) });
  chk('失败形状统一（ok/reason/error/tool/hint 齐全）', hasAll, JSON.stringify(probe).slice(0, 160));
  chk('reason 分类可判断（bad-args/timeout/helper-offline/threw）', /^(bad-args|timeout|helper-offline|threw)$/.test(String(probe && probe.reason)), String(probe && probe.reason));
}

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
