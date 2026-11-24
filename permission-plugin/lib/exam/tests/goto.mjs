/**
 * tests/goto.mjs — 「按文本点导航 → 取 iframe 真实 src → 直接 nav」的验收
 *
 * 夹具 nav.html 复刻超星的三个特征：href=javascript:void(0)、onclick 空、事件绑在 JS 里；
 * 点导航后才插入 iframe，src 带一次性签名 t=/enc=。
 *
 * 判据：
 *   1 能按文本找到导航项并点中（mouse 或 js-click 有一条生效）
 *   2 能取到内容 iframe 的 src（含当次生成的 t=/enc=）
 *   3 直接 nav 到那个 src 后页面是题干页（能读到 5 题）
 *   4 找不到的文本要如实报 nav-not-found，不能假装点了
 */
import { CDP } from '../core/cdp.mjs';
import { gotoView, clickNavByText, readFrames } from '../core/navigate.mjs';

const D = 'C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/exam/tests/fixture';
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const cdp = await CDP.connect({ port: 9223 });
await cdp.nav(`file:///${D}/nav.html`, { waitMs: 700 });

// 0 初始：主文档只有导航文字，没有 iframe
const f0 = await readFrames(cdp);
say({ step: 'initial', iframes: f0.length, text: (await cdp.evaluate('document.body.innerText.slice(0,60)')).replace(/\s+/g, ' ') });
chk('初始无 iframe（复刻"内容不在主文档"）', f0.length === 0);

// 1 点「考试」并直接 nav 到 iframe src
const g = await gotoView(cdp, '考试', { waitMs: 900 });
say({ step: 'goto', ok: g.ok, view: g.view, src: (g.src || '').slice(-60), trail: g.trail });
chk('点中导航并拿到 iframe src', g.ok === true && !!g.src, g.reason || '');
chk('src 带一次性签名（t= 与 enc=）', /t=/.test(g.src || '') && /enc=/.test(g.src || ''), g.src || '');
chk('已 nav 到该 src', /anc\.html/.test(String(g.url || '')), String(g.url || '').slice(-50));

// 2 在那个 src 页面上能读到题（证明进对了视图）
const count = await cdp.evaluate(`document.querySelectorAll('.TiMu').length`);
say({ step: 'questions-after-goto', count });
chk('进入后是题干页', count === 5, 'count=' + count);

// 3 负例：不存在的导航文本必须如实报没找到
const miss = await clickNavByText(cdp, '这个导航不存在', { waitMs: 300 });
say({ step: 'miss', ok: miss.ok, reason: miss.reason });
chk('找不到导航时报 nav-not-found', miss.ok === false && miss.reason === 'nav-not-found', miss.reason || '');

try { cdp.close(); } catch { }
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
