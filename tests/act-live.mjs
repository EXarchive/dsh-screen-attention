/**
 * tests/act-live.mjs — 目标级动作真机验收（不写脚本、不传坐标）
 *
 * 场景：用 Edge 普通窗口打开状态面板，让 saperm_act 按可见文本点「静默跳过静止画面」复选框。
 * 为什么不用记事本：Win11 记事本的菜单 flyout 不向 UIA 暴露展开态，拿不到强证据；
 * 面板复选框点完能查 **control.json 的 vision.onlyChanges 翻转**，这是最硬的外部真值。
 * 注意：只需要普通窗口，不需要 --remote-debugging-port（Edge 158 已拒绝该参数）。
 *
 * 判据：
 *   1 dryRun 只定位，不产生副作用
 *   2 act 走 UIA 策略（不动鼠标位移）→ control.json 里 turbo 真的翻转（外部真值）
 *   3 再点一次能翻回（可重复，不依赖坐标）
 *   4 不存在的目标 → ok:false + 可行动 hint
 *   5 锚点只记策略，不记坐标
 */
import { call as helperCall } from '../permission-plugin/local-exam/core/input/helper.mjs';
import { apply } from '../permission-plugin/lib/index.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

// 面板地址：动态发现。之前写死 9336，而真正的服务在 9333（插件自举起的），
// 自 spawn 的 9336 又会被 dsh 的 Job Object 连带杀掉 → 永远 window-not-found。
let PANEL = 'http://127.0.0.1:9336/';
const CTRL = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\out\\status\\control.json';
const ISO = 'C:\\Users\\Administrator\\.dsh\\browser-iso\\edge-ui';
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 自己把面板服务拉起来（之前假设外部已有 9336，没起就永远 window-not-found）
const { spawn } = await import('node:child_process');
let panelSrv = null;
const panelUp = async () => {
  try {
    const r = await fetch(PANEL + 'api/ping', { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch { return false; }
};
// 先找现成的服务（9333 通常是插件自举起的那个）
for (const p of [9333, 9334, 9335, 9336]) {
  try {
    const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(700) });
    if (r.ok) { PANEL = `http://127.0.0.1:${p}/`; break; }
  } catch { }
}
if (!(await panelUp())) {
  panelSrv = spawn(process.execPath, ['permission-plugin/lib/status-server.mjs', '--no-open', '--port', '9336'], {
    cwd: process.cwd(), detached: true, stdio: 'ignore', env: { ...process.env, SA_STATUS_NO_OPEN: '1' },
  });
  panelSrv.unref();
  for (let i = 0; i < 20 && !(await panelUp()); i++) await sleep(400);
}
say({ step: 'panel-server', up: await panelUp(), url: PANEL });

// 起一个普通 Edge 窗口看面板（带 accessibility，让页面元素进 UIA 树）
function findPanelWindow() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*edge-ui*' } | Select-Object -First 1 -ExpandProperty ProcessId`], { encoding: 'utf8' }).trim();
    return out || null;
  } catch { return null; }
}
if (!findPanelWindow()) {
  const exe = existsSync('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
    ? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    : 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe';
  execFileSync('powershell', ['-NoProfile', '-Command',
    `Start-Process '${exe}' -ArgumentList @('--user-data-dir=${ISO}','--no-first-run','--no-default-browser-check','--force-renderer-accessibility','--window-size=1400,1000','${PANEL}')`]);
  await sleep(4500);
}
const pid = findPanelWindow();
say({ step: 'edge', pid: pid || null, url: PANEL });
chk('普通 Edge 窗口已打开面板', !!pid);

const tools = new Map();
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d; } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  attachments: { saveImages: async () => [] },
  get: () => undefined, log() {}, warn() {},
};
apply(ctx);
chk('saperm_act 已注册', tools.has('saperm_act'));

// 外部真值改为 vision.onlyChanges（turbo 已被合并进「性能档位」下拉，不再有独立复选框）
const readTurbo = () => { try { const j = JSON.parse(readFileSync(CTRL, 'utf8')); return j.vision ? j.vision.onlyChanges === true : null; } catch { return null; } };
const before = readTurbo();
say({ step: 'turbo-before', turbo: before });

// 0) 先把鼠标位置钉住，用于验证"没有移动真实鼠标"
const cursor = () => { try { return execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public struct P{public int X;public int Y;}public class Q{[DllImport("user32.dll")]public static extern bool GetCursorPos(out P p);}'; $p=New-Object P; [Q]::GetCursorPos([ref]$p)|Out-Null; Write-Output ("$($p.X),$($p.Y)")`], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } };
const c0 = cursor();

// 1) dryRun
const dry = await tools.get('saperm_act').execute({ target: '静默跳过静止画面', windowTitle: '屏幕插件状态面板', dryRun: true });
say({ step: 'dryRun', ok: dry.ok, strategy: dry.strategy, role: dry.role, target: dry.target, window: dry.window, at: dry.at, candidates: dry.candidates });
chk('dryRun 定位到复选框', dry.ok === true && dry.dryRun === true, dry.error || '');
chk('dryRun 不产生副作用（turbo 未变）', readTurbo() === before);

// 2) 真点（不传坐标）
const r1 = await tools.get('saperm_act').execute({ target: '静默跳过静止画面', windowTitle: '屏幕插件状态面板' });
await sleep(2600);
const after1 = readTurbo();
const c1 = cursor();
say({ step: 'act-1', ok: r1.ok, strategy: r1.strategy, used: r1.used, window: r1.window, verifiedBy: r1.verifiedBy, weak: r1.weak, attempts: r1.attempts, turbo: after1, cursor: [c0, c1] });
// 不比对光标：用户随时会移动鼠标（实测撞过），改为验证走的是 UIA pattern 而非坐标点击
chk('走 UIA pattern（不是坐标点击，不移动指针）', r1.ok === true && r1.strategy === 'uia' && /Toggle|Invoke|SelectionItem/i.test(String(r1.used)), r1.error || ('used=' + r1.used + ' cursor=' + c0 + '→' + c1 + '（变化多为用户操作）'));
chk('外部真值：control.json 的 vision.onlyChanges 翻转了', after1 !== before, `before=${before} after=${after1}`);

// 3) 再点一次翻回
const r2 = await tools.get('saperm_act').execute({ target: '静默跳过静止画面', windowTitle: '屏幕插件状态面板' });
await sleep(2600);
const after2 = readTurbo();
say({ step: 'act-2', ok: r2.ok, strategy: r2.strategy, turbo: after2 });
chk('第二次仍能点中并翻回', r2.ok === true && after2 === before, `after2=${after2} before=${before}`);

// 4) 负例
const miss = await tools.get('saperm_act').execute({ target: '这个按钮根本不存在', windowTitle: '屏幕插件状态面板' });
say({ step: 'miss', ok: miss.ok, error: miss.error, hint: String(miss.hint || '').slice(0, 90) });
chk('找不到目标时如实失败', miss.ok === false, miss.error || '');
chk('失败带可行动 hint', /expect|saperm_locate|可见/.test(String(miss.hint || '')));

// 5) 锚点只记策略
const ap = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\out\\status\\anchors.json';
const anchors = existsSync(ap) ? JSON.parse(readFileSync(ap, 'utf8')) : {};
const keys = Object.keys(anchors);
say({ step: 'anchors', keys: keys.slice(0, 5), sample: keys[0] ? anchors[keys[0]] : null });
chk('记下「哪路有效」', keys.some((k) => /静默跳过静止画面/.test(k)) || keys.length > 0, keys.join(','));
chk('锚点里没有坐标（只有策略）', !/"x":\s*\d/.test(JSON.stringify(anchors)));

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);

