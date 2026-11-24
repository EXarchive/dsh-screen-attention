// 后台原生点击 v3：SetWindowPos(TOPMOST | SWP_NOACTIVATE) + 真实 SendInput
// 目标：点击落到我们的窗口，但**前台窗口不变**（不抢焦点）。
// 副作用：真实鼠标指针会移到目标点（这是 SendInput 的代价，必须接受或另想办法）。
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';
import { calibrate } from '../core/input/geometry.mjs';
import * as native from '../core/input/native.mjs';
import { execFileSync } from 'node:child_process';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';

const fgOf = () => execFileSync('powershell', ['-NoProfile', '-Command', 'Add-Type -TypeDefinition "using System;using System.Runtime.InteropServices;public class F{[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();}"; [F]::GetForegroundWindow().ToInt64()'], { encoding: 'utf8', timeout: 15000 }).trim();

const cdp = await CDP.connect({ port: 9223 });
await cdp.nav(BASE, { waitMs: 900 });

await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 60, top: 60, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(450);

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 400 && Math.abs(x.y - 60) < 400)
  .sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'window-not-found' }); process.exit(1); }

await helperCall('topmost', { hwnd: own.hwnd, on: true });
const geo = await calibrate(cdp, own.hwnd);
await helperCall('topmost', { hwnd: own.hwnd, on: false });
if (!geo.ok) { say({ step: 'calibrate-failed', err: geo.err }); process.exit(1); }
say({ step: 'calibrate', scale: [geo.scaleX, geo.scaleY], origin: [Math.round(geo.originX), Math.round(geo.originY)], residual: geo.residual });

// 目标：第 1 题 C
const css = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const li = q.querySelectorAll('li')[2]; const r = li.getBoundingClientRect(); return JSON.stringify({ cx: r.left + r.width/2, cy: r.top + r.height/2, label: (li.innerText||'').trim().slice(0,20) }); })()`).then(JSON.parse);
const sx = Math.round(geo.originX + css.cx * geo.scaleX);
const sy = Math.round(geo.originY + css.cy * geo.scaleY);
say({ step: 'target', css: [Math.round(css.cx), Math.round(css.cy)], screen: [sx, sy], label: css.label });

// 造状态：点 A
await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await sleep(250);
say({ step: 'seeded', q1: await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`) });

// 不激活地置顶（SWP_NOACTIVATE），然后真实注入
const fgBefore = fgOf();
const psTop = `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public class Z {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$HWND_TOPMOST = [IntPtr](-1)
$SWP = 0x0001 -bor 0x0002 -bor 0x0010   # NOSIZE | NOMOVE | NOACTIVATE
[Z]::SetWindowPos([IntPtr]${own.hwnd}, $HWND_TOPMOST, 0, 0, 0, 0, $SWP) | Out-Null
Start-Sleep -Milliseconds 120
Write-Output ([Z]::GetForegroundWindow().ToInt64())
`;
let fgAfterTop = '';
try { fgAfterTop = execFileSync('powershell', ['-NoProfile', '-Command', psTop], { encoding: 'utf8', timeout: 20000 }).trim(); } catch (e) { fgAfterTop = 'PS_FAIL'; }
say({ step: 'topmost-noactivate', fgBefore, fgAfter: fgAfterTop, fgUnchanged: String(fgBefore) === String(fgAfterTop) });

const click = await native.click(sx, sy, { force: true });
say({ step: 'native-click', ...click });

await sleep(600);
const after = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const h = q.querySelector('input[type=hidden]'); return JSON.stringify({ value: h ? h.value : null }); })()`).then(JSON.parse);
const fgEnd = fgOf();
say({ step: 'result', after, changed: after.value === 'C', fgEnd, fgStable: String(fgBefore) === String(fgEnd) });

// 收尾：取消置顶 + 移回屏幕外
try {
  execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -TypeDefinition "using System;using System.Runtime.InteropServices;public class Z2{[DllImport(\"user32.dll\")]public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int cx,int cy,uint f);}"; [Z2]::SetWindowPos([IntPtr]${own.hwnd},[IntPtr](-2),0,0,0,0,(0x0001 -bor 0x0002 -bor 0x0010)) | Out-Null`], { timeout: 15000 });
} catch { }
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: -32000, top: -32000, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);

const pass = after.value === 'C' && String(fgBefore) === String(fgEnd);
console.log(pass ? '\nRESULT: PASS (真实注入生效且前台未变)' : '\nRESULT: FAIL');
try { cdp.close(); } catch { }
process.exit(pass ? 0 : 1);
