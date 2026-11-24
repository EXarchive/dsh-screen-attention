/**
 * tests/native-probe.mjs — 原生输入链路的真机自检
 *
 * 默认 dry-run：只算坐标、不注入（安全）。
 * 加 --live 才真点一次，并在点完回读页面真值。
 *
 * 判据（四段都在才算通过）：
 *   1 helper 可用          2 窗口移入屏幕并拿到 hwnd
 *   3 换算比例自洽         4 坐标落在客户区内且往返误差 < 2px
 *   live 时再加：             5 回读值 = 期望答案
 */
import { CDP } from '../core/cdp.mjs';
import * as input from '../core/input/index.mjs';

const LIVE = process.argv.includes('--live');
const PORT = Number((process.argv.find((a) => a.startsWith('--port=')) || '').split('=')[1] || 9223);
const FIXTURE = 'file:///C:/Users/Administrator/PycharmProjects/dsh-exam-autopilot/tests/fixture/anc.html';
const say = (o) => console.log(JSON.stringify(o));
const pass = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); return !!c; };

let okAll = true;
const chk = (n, c, e) => { const r = pass(n, c, e); if (!r) okAll = false; return r; };

// 1 helper
const avail = await input.native.__helperAvailable ? await input.native.__helperAvailable() : null;
const { available } = await import('../core/input/helper.mjs');
const av = await available();
chk('helper 可用', av.ok, av.ok ? av.exe.split('\\').pop() : av.error);

const { cdp } = await CDP.connect({ port: PORT }).then((c) => ({ cdp: c }));
say({ step: 'connected', port: PORT, url: await cdp.url().catch(() => null) });

// 2 目标是夹具页
const cur = await cdp.url().catch(() => '');
if (!cur || !cur.includes('anc.html')) {
  await cdp.nav(FIXTURE, { waitMs: 900 });
  await new Promise((r) => setTimeout(r, 800));
}
say({ step: 'page', url: await cdp.url().catch(() => null) });

// 3 准备坐标系
const prep = await input.prepare(cdp);
say({ step: 'prepare', ok: prep.ok, err: prep.err, hwnd: prep.hwnd, title: prep.title,
  geo: prep.geo ? { scaleX: +prep.geo.scaleX.toFixed(4), scaleY: +prep.geo.scaleY.toFixed(4), origin: [Math.round(prep.geo.originX), Math.round(prep.geo.originY)], residual: prep.geo.residual, samples: prep.geo.samples } : null });
chk('窗口移入屏幕 + 拿到 hwnd', prep.ok === true, prep.err || '');
chk('闭环校准通过（含第三点残差）', !!(prep.geo && prep.geo.ok), prep.geo && prep.geo.err ? prep.geo.err : JSON.stringify(prep.geo && prep.geo.residual));

// 4 目标：第 1 题选项 C（index 2）
const targetExpr = `document.querySelectorAll('.TiMu')[0] && document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[2]`;
const verify = async () => await cdp.evaluate(`(() => {
  const q = document.querySelectorAll('.TiMu')[0]; if (!q) return 'no-question';
  const h = q.querySelector('input[type=hidden]');
  if (h && h.value) return h.value;
  const cur = q.querySelector('li.cur');
  return cur ? (cur.getAttribute('data') || cur.innerText || '').trim().slice(0, 4) : '';
})()`).then((v) => String(v || '').trim().toUpperCase() === 'C').catch(() => false);

// dry-run 先看坐标
const dry = await input.clickElementNative(cdp, { target: targetExpr, verify, dryRun: true });
say({ step: 'dry-run', ok: dry.ok, err: dry.err, wouldClick: dry.wouldClick, css: dry.css, scale: dry.geo ? [dry.geo.scaleX, dry.geo.scaleY] : null, client: dry.geo ? dry.geo.client : null });
chk('坐标算出来了', dry.ok === true, dry.err || `screen=(${dry.wouldClick})`);

const before = await verify();
say({ step: 'before', selectedC: before });

if (LIVE) {
  // 先复位到非 C（点 A），再原生点 C，证明"变化"是这次注入造成的
  const reset = await input.clickElementNative(cdp, { target: `document.querySelectorAll('.TiMu')[0].querySelectorAll('li')[0]`, verify: async () => await verify() === false, tries: 1 });
  say({ step: 'reset-to-A', ok: reset.ok, err: reset.err || null });

  const live = await input.clickElementNative(cdp, { target: targetExpr, verify, tries: 2, force: true });
  say({ step: 'live-click', ok: live.ok, via: live.via, at: live.at, css: live.css, reason: live.reason, trail: (live.trail || []).slice(-3) });
  chk('原生点击生效（回读=C）', live.ok === true, live.reason || `at=${live.at}`);
} else {
  say({ step: 'hint', msg: '只算了坐标；加 --live 才真点（会抢焦点约 1 秒）' });
}

// 5 收尾：窗口还原
const td = await input.teardown(cdp);
say({ step: 'teardown', restored: td.restored?.length || 0 });
try { cdp.close(); } catch { }

console.log(okAll ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(okAll ? 0 : 1);
