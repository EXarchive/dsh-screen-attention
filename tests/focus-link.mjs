/**
 * tests/focus-link.mjs — 焦点流真的"有用"的验收（这是它唯一的价值证明）
 *
 * 判据（四条，缺一条它就还是装饰）：
 *   1 人指定焦点（source:user）后，观察类工具**不传坐标**就自动看那块（from === 'focus:user'）
 *   2 人指定超过 60s 失效，不再劫持观察
 *   3 AI 自己看过的区域（30s 内）会被复用（from === 'focus:ai'），避免反复全屏
 *   4 saperm_focus get/history/clear 可读可清；set 带 source
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { apply } from '../permission-plugin/lib/index.js';
import { createControl } from '../permission-plugin/lib/control.mjs';

// ⚠️ 这两个**必须问插件要**，不能硬编码。
// 插件的 STATUS_DIR 是 RUNTIME_DIR/state（RUNTIME_DIR 又可能是用户数据目录或源码目录），
// 硬编码成 out/status 的结果是：测试改了"没人读的那份 focus.json"，
// 于是"ts 调老 61 秒应该失效"看起来像功能坏了，其实改错了文件。踩过一次。
let REAL = null;
let FOCUS = null;
let backup = null;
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
chk('saperm_focus（焦点流）已注册', tools.has('saperm_focus'));
chk('旧工具已改名 saperm_activate', tools.has('saperm_activate') && !tools.has('saperm_focus_old'));

// 解析真实落盘位置（插件 get 返回 file 字段）
{
  const probe = await tools.get('saperm_focus').execute({ action: 'get' });
  FOCUS = probe && probe.file ? probe.file : null;
  REAL = FOCUS ? dirname(FOCUS) : join('C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention', 'permission-plugin', 'runtime', 'state');
  FOCUS = FOCUS || join(REAL, 'focus.json');
  mkdirSync(REAL, { recursive: true });
  backup = existsSync(FOCUS) ? readFileSync(FOCUS, 'utf8') : null;
  console.log('焦点文件: ' + FOCUS);
}

// 关掉浮窗，避免测试期间弹窗干扰
const ctl = createControl({ dir: REAL });
const ctlBackup = existsSync(join(REAL, 'control.json')) ? readFileSync(join(REAL, 'control.json'), 'utf8') : null;
ctl.write({ overlay: { enabled: false } });
await new Promise((r) => setTimeout(r, 400));

// 清空焦点，从干净状态开始
await tools.get('saperm_focus').execute({ action: 'clear' });

// 1) 人指定焦点 → 观察类工具自动用它
const USER_RECT = { x: 120, y: 340, w: 520, h: 300 };
const set = await tools.get('saperm_focus').execute({ action: 'set', ...USER_RECT, label: '用户关注区', source: 'user' });
say({ step: 'set-user', ok: set.ok, rect: set.current && set.current.rect, source: set.current && set.current.source });
chk('set(user) 写入成功', set.ok === true && set.current.source === 'user');

const g1 = await tools.get('saperm_look').execute({ mode: 'peek', maxW: 420 });
say({ step: 'glance-after-user', rect: g1.rect, from: g1.from });
chk('观察类工具自动看「人指定的区域」', g1.from === 'focus:user', `from=${g1.from} rect=${JSON.stringify(g1.rect)}`);
// maxW 会等比缩小图片，位置必须一致、宽高按同一比例缩放
chk('区域起点的与指定的一致', g1.rect && g1.rect.x === USER_RECT.x && g1.rect.y === USER_RECT.y, JSON.stringify(g1.rect));
{
  const k = g1.rect.w / USER_RECT.w;
  chk('区域宽高等比一致', Math.abs(k - g1.rect.h / USER_RECT.h) < 0.05, `k=${k.toFixed(3)} rect=${JSON.stringify(g1.rect)}`);
}

// 显式坐标必须压过焦点
const g2 = await tools.get('saperm_look').execute({ mode: 'peek', x: 10, y: 20, w: 200, h: 100, maxW: 300 });
say({ step: 'explicit-wins', rect: g2.rect, from: g2.from });
chk('显式坐标优先级更高', g2.from === 'explicit' && g2.rect.w === 200, `from=${g2.from}`);

// 2) 人指定超过 60s 失效（直接改文件把 ts 往前拨）
{
  const j = JSON.parse(readFileSync(FOCUS, 'utf8'));
  j.current.ts = Date.now() - 61_000;
  if (j.history && j.history[0]) j.history[0].ts = Date.now() - 61_000;
  writeFileSync(FOCUS, JSON.stringify(j), 'utf8');
  await new Promise((r) => setTimeout(r, 350));   // 让 control/focus 缓存过期
  const g3 = await tools.get('saperm_look').execute({ mode: 'peek', maxW: 300 });
  say({ step: 'stale-user', rect: g3.rect, from: g3.from });
  chk('人指定超过 60s 不再劫持观察', g3.from !== 'focus:user', 'from=' + g3.from);
}

// 3) AI 自己看过的区域会被复用
await tools.get('saperm_focus').execute({ action: 'clear' });
const aiSet = await tools.get('saperm_focus').execute({ action: 'set', x: 200, y: 200, w: 400, h: 240, label: 'AI 上次看的', source: 'ai' });
chk('set(ai) 写入成功', aiSet.ok === true && aiSet.current.source === 'ai');
const g4 = await tools.get('saperm_look').execute({ mode: 'peek', maxW: 300 });
say({ step: 'reuse-ai-focus', rect: g4.rect, from: g4.from });
chk('AI 上次的区域被复用（省 token）', g4.from === 'focus:ai', 'from=' + g4.from);

// 4) get / history / clear
const got = await tools.get('saperm_focus').execute({ action: 'get' });
say({ step: 'get', current: got.current && { source: got.current.source, label: got.current.label }, hint: got.autoUsedByObservers });
chk('get 返回当前焦点', !!got.current && got.current.source === 'ai');
chk('get 说明它会不会被观察类工具自动用', typeof got.autoUsedByObservers === 'string' && got.autoUsedByObservers.length > 4);

const hist = await tools.get('saperm_focus').execute({ action: 'history', limit: 5 });
chk('history 有记录且带 source', hist.count >= 1 && hist.items.every((x) => x.source === 'ai' || x.source === 'user'), 'count=' + hist.count);

const clr = await tools.get('saperm_focus').execute({ action: 'clear' });
const after = await tools.get('saperm_focus').execute({ action: 'get' });
chk('clear 之后没有焦点', clr.ok === true && !after.current);

// 还原
if (backup == null) rmSync(FOCUS, { force: true }); else writeFileSync(FOCUS, backup, 'utf8');
if (ctlBackup == null) rmSync(join(REAL, 'control.json'), { force: true }); else writeFileSync(join(REAL, 'control.json'), ctlBackup, 'utf8');

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
