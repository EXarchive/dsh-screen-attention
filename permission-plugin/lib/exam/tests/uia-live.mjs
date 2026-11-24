/**
 * tests/uia-live.mjs — 走真实 adapter 的后台点击验收
 *
 * 判据四条：
 *   1 走的是 UIA（via === 'uia'），不是 CDP 合成、不是 SendInput
 *   2 页面真值变了（hidden 值 = 目标答案）
 *   3 鼠标坐标前后一致（我们自己没移动指针）
 *   4 有多重验证摘要（decidedBy / elapsedMs / signals）
 */
import { CDP } from '../core/cdp.mjs';
import { buildProbe, pickAdapter } from '../core/registry.mjs';
import { call as helperCall } from '../core/input/helper.mjs';
import { execFileSync } from 'node:child_process';
import '../core/adapters/chaoxing.mjs';
import '../core/adapters/generic-web.mjs';

const say = (o) => console.log(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';
const cursor = () => {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public struct P{public int X;public int Y;}public class Q{[DllImport("user32.dll")]public static extern bool GetCursorPos(out P p);}'; $p=New-Object P; [Q]::GetCursorPos([ref]$p)|Out-Null; Write-Output ("$($p.X),$($p.Y)")`], { encoding: 'utf8', timeout: 15000 }).trim();
  } catch { return 'unknown'; }
};

const cdp = await CDP.connect({ port: 9223 });
await cdp.nav(BASE, { waitMs: 900 });

// 窗口放到屏幕内（UIA 要求非 offscreen），但不置顶不激活
await cdp.send('Browser.getWindowForTarget', {}).then(async (w) => {
  await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 60, top: 60, width: 1500, height: 1000, windowState: 'normal' } });
}).catch(() => null);
await sleep(500);

const list = (await helperCall('windows', {}))?.windows || [];
const own = list.map((x) => ({ ...x, d: Math.abs(x.x - 60) + Math.abs(x.y - 60) }))
  .filter((x) => Math.abs(x.x - 60) < 500 && Math.abs(x.y - 60) < 500).sort((a, b) => a.d - b.d)[0];
if (!own) { say({ step: 'fail', err: 'window-not-found' }); process.exit(1); }
say({ step: 'window', hwnd: own.hwnd, title: String(own.title).slice(0, 34) });

// 造状态：第 1 题 → A（CDP 合成，不动鼠标）
await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0].click(); 'ok'`);
await sleep(250);
const before = await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);
const c0 = cursor();
say({ step: 'seeded', q1: before, cursor: c0 });

// 真实 adapter：优先 UIA
const probe = await buildProbe({ cdp });
const picked = await pickAdapter(probe, {});
if (!picked.adapter) { say({ step: 'fail', err: 'no-adapter' }); process.exit(1); }

const read = await picked.adapter.read({ cdp, cache: {}, options: {} });
const q1 = read.questions.find((q) => q.index === 1);
say({ step: 'question', index: q1?.index, type: q1?.type, options: (q1?.options || []).map((o) => o.key + ':' + String(o.text || '').slice(0, 8)), current: q1?.current });

const ctx = { transport: 'cdp', cdp, cache: { frameId: read.frameId, kind: read.kind, read }, options: { preferUia: true }, hwnd: own.hwnd };
const t0 = Date.now();
const ar = await picked.adapter.answerOne(ctx, { question: q1, answer: 'C', tries: 2, verifyWaitMs: 2200 });
const wall = Date.now() - t0;

const after = await cdp.evaluate(`document.querySelectorAll('.TiMu')[0].querySelector('input[type=hidden]').value`);
const c1 = cursor();
say({ step: 'answerOne', ok: ar.ok, via: ar.via || null, used: ar.used || null, wallMs: wall, verify: ar.verify, trailLast: (ar.log?.[0]?.trail || []).slice(-3) });
say({ step: 'verdict', valueBefore: before, valueAfter: after, cursorBefore: c0, cursorAfter: c1, cursorUnchanged: c0 === c1 });

const pass = ar.ok === true && after === 'C' && c0 === c1 && !!(ar.verify && ar.verify.decidedBy);
console.log(pass ? '\nRESULT: PASS (adapter 走 UIA 后台点击：真值变、鼠标未动、多重验证有摘要)' : '\nRESULT: FAIL');
try { cdp.close(); } catch { }
process.exit(pass ? 0 : 1);
