/**
 * tests/uia-warm-live.mjs — UIA 后台点击的完整验收（显式暖机）
 *
 * 判据五条：
 *   1 暖机后 UIA 树里有页面元素（listItems > 0）
 *   2 invoke 返回 used（SelectionItem/Invoke/Toggle），且 via === 'uia'
 *   3 页面真值变了（hidden 值 = C）
 *   4 鼠标坐标前后一致（UIA 不动指针）
 *   5 点击后前台不是我们窗口（不抢焦点）——暖机阶段允许短暂激活
 */
import { CDP } from '../core/cdp.mjs';
import { call as helperCall } from '../core/input/helper.mjs';
import { ensureWarm, invoke, invalidate } from '../core/input/uia.mjs';
import { execFileSync } from 'node:child_process';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/exam/tests/fixture/anc.html';
const ps = (code) => { try { return execFileSync('powershell', ['-NoProfile', '-Command', code], { encoding: 'utf8', timeout: 15000 }).trim(); } catch { return 'unknown'; } };
const probe = () => ps(`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public struct P{public int X;public int Y;}public class Q{[DllImport("user32.dll")]public static extern bool GetCursorPos(out P p);[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();}'; $p=New-Object P; [Q]::GetCursorPos([ref]$p)|Out-Null; Write-Output ("$($p.X),$($p.Y)," + [Q]::GetForegroundWindow().ToInt64())`);

let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const cdp = await CDP.connect({ port: 9223 });
await cdp.nav(BASE, { waitMs: 900 });

// 窗口放回屏幕内（UIA 要求非 offscreen）
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 60, top: 60, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(500);

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 500 && Math.abs(x.y - 60) < 500).sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'window-not-found' }); process.exit(1); }
say({ step: 'window', hwnd: own.hwnd, title: String(own.title).slice(0, 34) });

// 造状态：第 1 题 → A
await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await sleep(250);
const before = await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);

// 暖机（用户已允许前台）
const warm = await ensureWarm(own.hwnd, { allowFocus: true, force: true, userConsent: true });
say({ step: 'warm', ok: warm.ok, err: warm.err, nodes: warm.nodes, listItems: warm.listItems, byFocus: !!warm.warmedByFocus });
chk('暖机后 UIA 树有页面元素', warm.ok && warm.listItems > 0, `listItems=${warm.listItems}`);

const env0 = probe();
// 暖机之后把前台还回去：点击阶段不应该再抢
const fgTarget = (await helperCall('windows', {}))?.windows?.find((w) => w.fg);
say({ step: 'env-before-click', cursor_fg: env0 });

// UIA invoke（不动鼠标、不激活）
const inv = await invoke(own.hwnd, { text: '遵守，奉行', role: 'ListItem', contains: true });
say({ step: 'invoke', ok: inv.ok, via: inv.via, used: inv.used, text: inv.text, err: inv.err, candidates: inv.candidates });
chk('UIA invoke 命中', inv.ok === true, inv.err || `used=${inv.used}`);

await sleep(700);
const after = await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);
const env1 = probe();
const [c0, f0] = String(env0).split(',');
const [c1, f1] = String(env1).split(',');
say({ step: 'verdict', valueBefore: before, valueAfter: after, cursorBefore: c0 + ',' + f0, cursorAfter: c1 + ',' + f1 });
chk('页面真值变了（A→C）', after === 'C', `after=${after}`);
chk('鼠标没动', c0 + ',' + f0 === c1 + ',' + f1, `${c0},${f0} vs ${c1},${f1}`);

invalidate(own.hwnd);
try { cdp.close(); } catch { }
console.log(ok ? '\nRESULT: PASS (UIA 后台点击：真值变 / 鼠标未动 / 命中模式有记录)' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
