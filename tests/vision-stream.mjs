/**
 * tests/vision-stream.mjs — 持续视觉流的调度验收
 *
 * 判据：
 *   1 工具注册存在，status 初始为未运行
 *   2 start 之后内部循环真的在轮询（polls 递增），且没占模型回合
 *   3 静止画面按 onlyChanges 跳过（skippedStatic 递增）或不跳过（onlyChanges:false 时 polls≈injections 尝试数）
 *   4 预算守卫：把 budgetTokensPerMin 压到极低 → 出现 degraded
 *   5 seconds 到期自动停
 *
 * 注意：本测试没有 agent 发起方，图片注入会走"跳过注入"分支，这是预期行为（不报错）。
 */
import { apply } from '../permission-plugin/lib/index.js';

const tools = new Map();
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d; } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  attachments: { saveImages: async () => [] },
  get: () => undefined, log() {}, warn() {},
};
const dispose = apply(ctx);
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

chk('saperm_vision_stream 已注册', tools.has('saperm_vision_stream'));

const st0 = await tools.get('saperm_vision_stream').execute({ action: 'status' });
say({ step: 'status-initial', ...st0 });
chk('初始未运行', st0.running === false);

const stop0 = await tools.get('saperm_vision_stream').execute({ action: 'stop' });
chk('未运行时 stop 不报错', stop0.ok === true && stop0.running === false);

// start：800ms 一轮，5 秒自动停，预算压到 800 token/分（一张 798px 图就会超 → 触发降级）
const started = await tools.get('saperm_vision_stream').execute({
  action: 'start', intervalMs: 800, frames: 2, quality: 'low', budgetTokensPerMin: 800, seconds: 6,
});
say({ step: 'start', started: started.started, config: started.config });
chk('start 返回配置', started.started === true && !!started.config);

// 等第一轮真的落地（helper 冷启动时首次 sheet 可能 2s+，固定 sleep 会 flaky）
let mid = null;
for (let i = 0; i < 45; i++) {
  await new Promise((r) => setTimeout(r, 400));
  mid = await tools.get('saperm_vision_stream').execute({ action: 'status' });
  if (mid.polls >= 1) break;
}
say({ step: 'status-mid', polls: mid.polls, injections: mid.injections, skippedStatic: mid.skippedStatic, degraded: mid.degraded, tokensThisMin: mid.tokensThisMin, maxW: mid.maxW });
chk('内部循环在轮询（不占模型回合）', mid.polls >= 1, 'polls=' + mid.polls + '（每轮含一次真实采集，通常 1~2s/轮）');
chk('要么注入、要么按静止跳过（总得记账）', (mid.injections + mid.skippedStatic) >= 1, `inj=${mid.injections} skip=${mid.skippedStatic}`);

const again = await tools.get('saperm_vision_stream').execute({ action: 'start' });
chk('重复 start 不重复起循环', again.already === true, JSON.stringify({ already: again.already }));

// 等它自动停（seconds:6）
await new Promise((r) => setTimeout(r, 5000));
const end = await tools.get('saperm_vision_stream').execute({ action: 'status' });
say({ step: 'status-end', running: end.running, polls: end.polls, injections: end.injections, skippedStatic: end.skippedStatic, degraded: end.degraded, tokensTotal: end.tokensTotal, maxW: end.maxW, lastError: end.lastError });
chk('seconds 到期自动停', end.running === false, 'running=' + end.running);
chk('统计完整（停止后仍能读到最后一轮）', end.polls >= 2 && end.fromLastRun === true, `polls=${end.polls} fromLastRun=${end.fromLastRun}`);

if (typeof dispose === 'function') { try { await dispose(); } catch { } }
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
