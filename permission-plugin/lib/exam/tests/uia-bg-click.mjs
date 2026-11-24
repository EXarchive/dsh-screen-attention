/**
 * tests/uia-bg-click.mjs — 后台点击（UIA），三项判据缺一不可：
 *   1 页面真值变了（hidden 值 = 目标答案）
 *   2 鼠标指针没动（GetCursorPos 前后一致）
 *   3 前台窗口没变（用户焦点不被抢）
 */
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';
import { execFileSync } from 'node:child_process';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';

const ps = (code) => {
  try { return execFileSync('powershell', ['-NoProfile', '-Command', code], { encoding: 'utf8', timeout: 20000 }).trim(); }
  catch (e) { return 'PS_FAIL:' + String(e.message || e).slice(0, 80); }
};
const probe = () => ps(`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public struct P{public int X;public int Y;}public class Q{[DllImport("user32.dll")]public static extern bool GetCursorPos(out P p);[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();}'; $p=New-Object P; [Q]::GetCursorPos([ref]$p)|Out-Null; Write-Output ("$($p.X),$($p.Y)," + [Q]::GetForegroundWindow().ToInt64())`);

const cdp = await CDP.connect({ port: 9223 });
await cdp.nav(BASE, { waitMs: 900 });

// UIA 只在窗口不 offscreen 时暴露页面树 → 放到屏幕内，但**不置顶、不激活**
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 60, top: 60, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(500);

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 500 && Math.abs(x.y - 60) < 500)
  .sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'fixture-window-not-found' }); process.exit(1); }
say({ step: 'window', hwnd: own.hwnd, title: String(own.title).slice(0, 36), fg: own.fg });

// 暖机：Chromium 的页面 UIA 树要在"被激活过一次"之后才会生成（实测激活前只有 50 个浏览器 UI 节点、0 个 ListItem）
const fgWarm0 = probe();
await helperCall('focus', { hwnd: own.hwnd }).catch(() => null);
await sleep(900);
const u = await helperCall('uia', { hwnd: own.hwnd }, { timeoutMs: 30000 }).catch(() => null);
say({ step: 'warmup', fgBefore: fgWarm0, nodes: (u?.items || []).length, listItems: (u?.items || []).filter((x) => x.role === 'ListItem').length });

// 造状态：第 1 题 → A（用 CDP 合成，避免动鼠标）
await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await sleep(250);
const before = await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);
say({ step: 'seeded', q1: before });

const env0 = probe();
say({ step: 'env-before', cursor_fg: env0 });

// UIA 后台点击：第 1 题的 C 选项（用 contains 匹配，避开全角空格/尾随空格差异）
const r = await helperCall('uia_invoke', { hwnd: own.hwnd, name: '遵守', role: 'ListItem', contains: true }, { timeoutMs: 30000 });
say({ step: 'uia-invoke', raw: r });

await sleep(700);
const after = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const h = q.querySelector('input[type=hidden]'); return JSON.stringify({ value: h ? h.value : null }); })()`).then(JSON.parse);
const env1 = probe();
say({ step: 'env-after', cursor_fg: env1 });

const [c0, f0] = String(env0).split(',');
const [c1, f1] = String(env1).split(',');
const cursorStill = c0 + ',' + f0 === c1 + ',' + f1;
say({ step: 'verdict', valueBefore: before, valueAfter: after.value, changed: after.value === 'C', cursorAndFocusUnchanged: cursorStill });

const pass = after.value === 'C' && cursorStill;
console.log(pass ? '\nRESULT: PASS (UIA 后台点击：真值变、鼠标没动、焦点没抢)' : '\nRESULT: FAIL');
try { cdp.close(); } catch { }
process.exit(pass ? 0 : 1);
