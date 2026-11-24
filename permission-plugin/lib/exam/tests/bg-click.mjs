// 后台原生点击验证：PostMessage 给窗口发鼠标消息（不抢焦点、窗口可在屏幕外）
// 坐标换算复用闭环校准结论：客户区坐标 = (origin - client) + css*scale
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';
import { calibrate } from '../core/input/geometry.mjs';
import { execFileSync } from 'node:child_process';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9223;
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';

const cdp = await CDP.connect({ port: PORT });
await cdp.nav(BASE, { waitMs: 900 });

// 1 找到自己的窗口
const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 400 && Math.abs(x.y - 60) < 400)
  .sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'window-not-found' }); process.exit(1); }
const rect = await helperCall('window_rect', { hwnd: own.hwnd });
say({ step: 'window', hwnd: own.hwnd, client: rect.client, window: rect.window });

// 2 闭环校准（需要窗口在前台，只此一次）
await helperCall('topmost', { hwnd: own.hwnd, on: true });
const geo = await calibrate(cdp, own.hwnd);
await helperCall('topmost', { hwnd: own.hwnd, on: false });
say({ step: 'calibrate', ok: geo.ok, err: geo.err, scale: [geo.scaleX, geo.scaleY], origin: [Math.round(geo.originX), Math.round(geo.originY)], residual: geo.residual });

// 3 页面视口左上角在客户区里的偏移（= origin - client）
const offX = geo.originX - geo.client.x;
const offY = geo.originY - geo.client.y;
say({ step: 'viewport-offset-in-client', off: [Math.round(offX), Math.round(offY)] });

// 4 把窗口移回屏幕外（真正的"后台"）
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: -32000, top: -32000, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(400);
const after = await helperCall('window_rect', { hwnd: own.hwnd });
say({ step: 'moved-offscreen', client: after.client });

// 5 目标：第 1 题选项 C（CSS 中心），换算成客户区坐标
const css = await cdp.evaluate(`(() => {
  const q = document.querySelectorAll('.TiMu')[0];
  const li = q.querySelectorAll('li')[2];
  const r = li.getBoundingClientRect();
  return JSON.stringify({ cx: r.left + r.width / 2, cy: r.top + r.height / 2, label: (li.innerText || '').trim().slice(0, 20), cur: q.querySelector('input[type=hidden]') ? q.querySelector('input[type=hidden]').value : null });
})()`).then(JSON.parse);
const clientX = Math.round(offX + css.cx * geo.scaleX);
const clientY = Math.round(offY + css.cy * geo.scaleY);
say({ step: 'target', css: [Math.round(css.cx), Math.round(css.cy)], client: [clientX, clientY], label: css.label, before: css.cur });

// 6 先把它点成 A，制造"需要改"的状态
await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await sleep(250);
const seeded = await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);
say({ step: 'seeded', q1: seeded });

// 7 PostMessage 后台点击（不激活、不移动真实鼠标）
const ps = `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public class BgMouse {
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
$hwnd = [IntPtr]${own.hwnd}
$x = ${clientX}; $y = ${clientY}
$lp = [IntPtr](($y -shl 16) -bor ($x -band 0xFFFF))
$fg1 = [BgMouse]::GetForegroundWindow()
[BgMouse]::PostMessage($hwnd, 0x0200, [IntPtr]::Zero, $lp) | Out-Null
Start-Sleep -Milliseconds 40
[BgMouse]::PostMessage($hwnd, 0x0201, [IntPtr]1, $lp) | Out-Null
Start-Sleep -Milliseconds 60
[BgMouse]::PostMessage($hwnd, 0x0202, [IntPtr]0, $lp) | Out-Null
$fg2 = [BgMouse]::GetForegroundWindow()
Write-Output ("fg_same=" + ($fg1 -eq $fg2))
`;
let psOut = '';
try { psOut = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000 }).trim(); }
catch (e) { psOut = 'PS_FAIL ' + String(e.message || e); }
say({ step: 'postmessage', out: psOut });

await sleep(600);
const afterVal = await cdp.evaluate(`(() => { const q = document.querySelectorAll('.TiMu')[0]; const h = q.querySelector('input[type=hidden]'); const cur = q.querySelector('li.cur'); return JSON.stringify({ value: h ? h.value : null, cur: cur ? (cur.innerText || '').trim().charAt(0) : null }); })()`).then(JSON.parse);
say({ step: 'result', after: afterVal, changed: afterVal.value === 'C' });

// 8 还原窗口位置（放到屏幕外，保持不打扰）
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: -32000, top: -32000, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);

const pass = afterVal.value === 'C';
console.log(pass ? '\nRESULT: PASS (PostMessage 后台点击生效)' : '\nRESULT: FAIL (PostMessage 对该页面无效，需改走 UIA 或置顶不激活)');
try { cdp.close(); } catch { }
process.exit(pass ? 0 : 1);
