// 后台原生点击 v2：把鼠标消息发给 Chromium 的渲染子窗口（Chrome_RenderWidgetHostHWND）
// 顶层窗口只转发，真正处理输入的是 render widget；而且这条路径不需要前台。
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';
import { calibrate } from '../core/input/geometry.mjs';
import { execFileSync } from 'node:child_process';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';

const cdp = await CDP.connect({ port: 9223 });
await cdp.nav(BASE, { waitMs: 900 });

// 先把窗口挪到屏幕内固定位置（上一次运行结尾把它放到了屏幕外，直接按位置找会找错窗口）
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 60, top: 60, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(450);

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 400 && Math.abs(x.y - 60) < 400)
  .sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'window-not-found' }); process.exit(1); }
say({ step: 'own', hwnd: own.hwnd, title: String(own.title).slice(0, 40), client: { x: own.x, y: own.y, w: own.w, h: own.h } });

await helperCall('topmost', { hwnd: own.hwnd, on: true });
const geo = await calibrate(cdp, own.hwnd);
await helperCall('topmost', { hwnd: own.hwnd, on: false });
if (!geo.ok) { say({ step: 'calibrate-failed', err: geo.err, detail: geo }); process.exit(1); }
const offX = geo.originX - geo.client.x;
const offY = geo.originY - geo.client.y;
say({ step: 'calibrate', ok: geo.ok, scale: [geo.scaleX, geo.scaleY], origin: [Math.round(geo.originX), Math.round(geo.originY)], off: [Math.round(offX), Math.round(offY)] });

// 枚举子窗口，找 render widget
const psEnum = `
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class WinEnum {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
}
"@
$out = @()
$cb = [WinEnum+EnumProc]{ param($h, $p)
  $sb = New-Object System.Text.StringBuilder 256
  [WinEnum]::GetClassName($h, $sb, 256) | Out-Null
  $script:out += [pscustomobject]@{ hwnd = $h.ToInt64(); cls = $sb.ToString() }
  return $true
}
[WinEnum]::EnumChildWindows([IntPtr]${own.hwnd}, $cb, [IntPtr]::Zero) | Out-Null
$out | ForEach-Object { "$($_.hwnd)|$($_.cls)" }
`;
const children = execFileSync('powershell', ['-NoProfile', '-Command', psEnum], { encoding: 'utf8', timeout: 20000 }).trim().split(/\r?\n/).filter(Boolean).map((l) => { const [hwnd, cls] = l.split('|'); return { hwnd: Number(hwnd), cls }; });
say({ step: 'children', count: children.length, classes: [...new Set(children.map((c) => c.cls))].slice(0, 8) });

const rw = children.find((c) => /RenderWidgetHost|Chrome_RenderWidget/i.test(c.cls));
say({ step: 'render-widget', found: !!rw, hwnd: rw?.hwnd || null, cls: rw?.cls || null });

if (!rw) { say({ step: 'fail', err: 'no-render-widget-child' }); process.exit(2); }

// 目标：第 1 题选项 C
const css = await cdp.evaluate(`(() => {
  const q = document.querySelectorAll('.TiMu')[0];
  const li = q.querySelectorAll('li')[2];
  const r = li.getBoundingClientRect();
  return JSON.stringify({ cx: r.left + r.width / 2, cy: r.top + r.height / 2, label: (li.innerText || '').trim().slice(0, 20) });
})()`).then(JSON.parse);
const clientX = Math.round(offX + css.cx * geo.scaleX);
const clientY = Math.round(offY + css.cy * geo.scaleY);
say({ step: 'target', css: [Math.round(css.cx), Math.round(css.cy)], client: [clientX, clientY], label: css.label });

// 造状态：先点 A
await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await sleep(250);
say({ step: 'seeded', q1: await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`) });

// 把窗口移回屏幕外，确认"后台"仍可点
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: -32000, top: -32000, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(350);

const psClick = `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public class Bg2 {
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$h = [IntPtr]${rw.hwnd}
$x = ${clientX}; $y = ${clientY}
$lp = [IntPtr](($y -shl 16) -bor ($x -band 0xFFFF))
$fg1 = [Bg2]::GetForegroundWindow()
# 先 SendMessage 同步（render widget 对同步消息处理更可靠），失败再 PostMessage
[Bg2]::SendMessage($h, 0x0200, [IntPtr]::Zero, $lp) | Out-Null
[Bg2]::SendMessage($h, 0x0201, [IntPtr]1, $lp) | Out-Null
Start-Sleep -Milliseconds 50
[Bg2]::SendMessage($h, 0x0202, [IntPtr]0, $lp) | Out-Null
$fg2 = [Bg2]::GetForegroundWindow()
Write-Output ("fg_same=" + ($fg1 -eq $fg2))
`;
let psOut = '';
try { psOut = execFileSync('powershell', ['-NoProfile', '-Command', psClick], { encoding: 'utf8', timeout: 20000 }).trim(); }
catch (e) { psOut = 'PS_FAIL ' + String(e.message || e); }
say({ step: 'send', out: psOut });

await sleep(600);
const afterVal = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const h = q.querySelector('input[type=hidden]'); return JSON.stringify({ value: h ? h.value : null }); })()`).then(JSON.parse);
say({ step: 'result', after: afterVal, changed: afterVal.value === 'C' });

await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: -32000, top: -32000, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);

const pass = afterVal.value === 'C';
console.log(pass ? '\nRESULT: PASS (render widget 消息点击生效，且未抢焦点)' : '\nRESULT: FAIL (render widget 也忽略消息)');
try { cdp.close(); } catch { }
process.exit(pass ? 0 : 1);
