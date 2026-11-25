/**
 * tests/vision-ladder.mjs — 成本梯度决策的单元验收（纯函数，无需屏幕）
 *
 * 判据：每条规则都要能命中，且互不串味。
 * 重点是两条最容易错的：
 *   · turbo 下永远不升 understand（用户开了"最大速度不计 token"就是不要慢）
 *   · 明确问文字时不要升（问"标题写了什么"却花 10 秒理解画面 = 浪费）
 */
import { decideTier, readHasContent, TIER_COST } from '../permission-plugin/lib/vision-ladder.mjs';

let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };
const say = (o) => console.log(JSON.stringify(o));

const cases = [
  { name: '显式 peek 优先于一切', args: { mode: 'peek', prompt: '描述一下画面', turbo: true }, expect: 'peek', why: 'explicit-mode' },
  { name: '显式 understand 即使 turbo 也照办（听调用方）', args: { mode: 'understand', prompt: '', turbo: true }, expect: 'understand', why: 'explicit-mode' },
  { name: 'turbo 下 auto 不升 VLM', args: { mode: 'auto', prompt: '这个界面在干什么', turbo: true }, expect: 'read', why: 'turbo-skips-vlm' },
  { name: '关掉 localModel.vision 不升 VLM', args: { mode: 'auto', prompt: '描述画面', visionEnabled: false }, expect: 'read', why: 'vision-disabled' },
  { name: '语义意图 → understand', args: { mode: 'auto', prompt: '这个界面在做什么？' }, expect: 'understand', why: 'semantic-intent' },
  { name: '问布局 → understand', args: { mode: 'auto', prompt: '左边栏的排版怎么样' }, expect: 'understand', why: 'semantic-intent' },
  { name: '明确问文字 → 不升（省 10 秒）', args: { mode: 'auto', prompt: '标题栏写的什么文字' }, expect: 'read', why: 'textual-intent' },
  { name: '什么都不说 → 先便宜地读', args: { mode: 'auto', prompt: '' }, expect: 'read', why: 'default-cheap-first' },
  { name: '读过且读空 → 升 VLM 兜底', args: { mode: 'auto', prompt: '', readResult: { texts: [], elements: [], text: '' } }, expect: 'understand', why: 'read-empty-escalate' },
  { name: '读过且有内容 → 不升', args: { mode: 'auto', prompt: '', readResult: { texts: [{ t: '登录' }] } }, expect: 'read', why: 'default-cheap-first' },
];

for (const c of cases) {
  const r = decideTier(c.args);
  say({ case: c.name, tier: r.tier, why: r.why });
  chk(c.name, r.tier === c.expect, `期望 ${c.expect}/${c.why}，实际 ${r.tier}/${r.why}`);
}

// readHasContent 边界
chk('readHasContent：有 OCR 文字就算有货', readHasContent({ texts: [{ t: 'x' }] }) === true);
chk('readHasContent：有 UIA 元素也算有货', readHasContent({ elements: [{ n: 'btn' }] }) === true);
chk('readHasContent：纯空白/空对象算没货', readHasContent({ texts: [], elements: [], text: '  ' }) === false);
chk('readHasContent：null 算没货', readHasContent(null) === false);

// 成本表存在且合理
chk('成本表三档齐全', !!(TIER_COST.peek && TIER_COST.read && TIER_COST.understand));
chk('成本递增（peek < read < understand）', TIER_COST.peek.ms < TIER_COST.read.ms && TIER_COST.read.ms < TIER_COST.understand.ms,
  `${TIER_COST.peek.ms}/${TIER_COST.read.ms}/${TIER_COST.understand.ms}`);

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
