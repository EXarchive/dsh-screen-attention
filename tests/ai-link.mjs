/**
 * tests/ai-link.mjs — "插件 → AI" 通路验收（AI 联动的第一半）
 *
 * 三条必须成立（缺一条就等于"AI 不在场时消息丢失"）：
 *   1 AI 有活跃回合：inject 送达（delivered=true），同时收件箱也留了一份
 *   2 AI 不在场（无发起方 agent）：inject 落空，但**收件箱有记录**（不丢）
 *   3 take 消费后 unread 归零，内容可读；peek 不消费
 *   4 关掉注入（control.inject.enabled=false）：不打扰 AI，但消息仍进收件箱
 *   5 去重键：同 dedupeKey 的旧条目被顶掉，不会堆一屏
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ── 完全隔离：插件和测试都用同一个临时运行目录 ────────────────────────────
// 为什么不用 out/status：STATUS_DIR 现在是 RUNTIME_DIR/state，RUNTIME_DIR 可能是
// 用户数据目录也可能是源码目录。硬编码任何一个都会"测到没人读的那份文件"，
// 表现为"消息丢了 / 写入不生效"，其实是路径不一致（focus-link 和 controls-roundtrip
// 都被这个坑住过）。
// 设了 SA_RUNTIME_DIR 之后，插件写 <tmp>/state/*，测试读同一处，且完全不碰真实配置。
const TMP_RUNTIME = mkdtempSync(join(tmpdir(), 'sa-ai-link-'));
process.env.SA_RUNTIME_DIR = TMP_RUNTIME;
const REAL = join(TMP_RUNTIME, 'state');
mkdirSync(REAL, { recursive: true });

// 必须在设完环境变量之后再加载插件：RUNTIME_DIR / STATUS_DIR 是模块级常量，import 时就求值了
const { createControl } = await import('../permission-plugin/lib/control.mjs');
const { createInbox } = await import('../permission-plugin/lib/inbox.mjs');
const { apply } = await import('../permission-plugin/lib/index.js');

const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

// 用独立的 inbox 实例验证语义（不污染插件真正的收件箱）
const TEST_DIR = join(REAL, 'inbox-test');
mkdirSync(TEST_DIR, { recursive: true });

// ── 1) inbox 本体语义 ────────────────────────────────────────────────
{
  const ib = createInbox({ dir: TEST_DIR, maxItems: 5 });
  ib.push({ kind: 'vision-change', text: '画面变化 3 帧', data: { path: 'x.jpg' } });
  ib.push({ kind: 'observe-done', text: '观察任务结束' });
  chk('push 后可读未读', ib.unread() === 2, 'unread=' + ib.unread());

  const tk = ib.take({ limit: 10 });
  chk('take 取走并清空', tk.items.length === 2 && ib.unread() === 0, JSON.stringify({ took: tk.items.length, unread: ib.unread() }));
  chk('内容与结构完整', tk.items[0].kind === 'vision-change' && typeof tk.items[0].ts === 'number' && !!tk.items[0].data, JSON.stringify(tk.items[0]).slice(0, 100));

  ib.push({ kind: 'a', text: '1' });
  const pk = ib.peek({ limit: 10 });
  chk('peek 不消费', pk.items.length === 1 && ib.unread() === 1, JSON.stringify({ peeked: pk.items.length, unread: ib.unread() }));
  ib.clear();

  // 去重键
  ib.push({ kind: 'vision-change', text: '旧', dedupeKey: 'region-1' });
  ib.push({ kind: 'vision-change', text: '新', dedupeKey: 'region-1' });
  const dedup = ib._readAll();
  chk('同 dedupeKey 只留最新一条', dedup.length === 1 && dedup[0].text === '新', JSON.stringify(dedup.map((x) => x.text)));

  // 容量上限
  rmSync(join(TEST_DIR, 'inbox.jsonl'), { force: true });
  const ib2 = createInbox({ dir: TEST_DIR, maxItems: 3 });
  for (let i = 0; i < 6; i++) ib2.push({ kind: 'k', text: 'm' + i });
  const cap = ib2._readAll();
  chk('超上限丢最老（保留 3 条最新的）', cap.length === 3 && cap[2].text === 'm5', JSON.stringify(cap.map((x) => x.text)));
}

// ── 2) 插件侧：无 agent 时 inject 落空，但收件箱有记录 ────────────────
const tools = new Map();
let injectCalls = 0;
let agentsMode = 'none';   // none | active
const mkAgent = () => ({ id: 'agent-x', inject: () => { injectCalls++; }, steer: () => { injectCalls++; } });
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d; } },
  on() {}, effect(f) { f() },
  agents: {
    currentInitiator: () => (agentsMode === 'active' ? mkAgent() : undefined),
    get: () => (agentsMode === 'active' ? mkAgent() : undefined),
  },
  attachments: { saveImages: async () => [{ id: 'att-1' }] },
  get: () => undefined, log() {}, warn() {},
};
apply(ctx);

// 清空真实收件箱，保证断言干净
const realInbox = createInbox({ dir: REAL });
realInbox.clear();
const ctl = createControl({ dir: REAL });
ctl.write({ turbo: false, inject: { enabled: true, wake: false } });
await new Promise((r) => setTimeout(r, 400));

const health0 = await tools.get('saperm_health').execute({});
chk('health 报未读数（初始 0）', health0.inboxUnread === 0, 'unread=' + health0.inboxUnread);
chk('saperm_inbox 已注册', tools.has('saperm_inbox'));

// 无 agent：走 observe_task 的注入路径（它会调 injectToSession）
agentsMode = 'none';
const t0 = await tools.get('saperm_observe_task').execute({ seconds: 1, reportEveryMs: 60000, maxReports: 0 });
await new Promise((r) => setTimeout(r, 600));
await tools.get('saperm_observe_task').execute({ action: 'stop' }).catch(() => { });
const afterNoAgent = realInbox.peek({ limit: 20 });
say({ step: 'no-agent', started: !!(t0 && t0.ok !== false), unread: afterNoAgent.unread, kinds: afterNoAgent.items.map((x) => x.kind) });
chk('无 agent 时消息仍进收件箱（不丢）', afterNoAgent.unread >= 1, 'unread=' + afterNoAgent.unread);

// 有 agent：inject 送达，收件箱也留一份
agentsMode = 'active';
const before = injectCalls;
await tools.get('saperm_observe_task').execute({ seconds: 1, reportEveryMs: 60000, maxReports: 0 });
await new Promise((r) => setTimeout(r, 600));
await tools.get('saperm_observe_task').execute({ action: 'stop' }).catch(() => { });
const afterAgent = realInbox.peek({ limit: 50 });
say({ step: 'with-agent', injectCalls: injectCalls - before, unread: afterAgent.unread });
chk('有 agent 时 inject 真的发出去了', injectCalls - before >= 1, 'calls=' + (injectCalls - before));
chk('送达的同时也留了收件箱副本', afterAgent.unread >= 2, 'unread=' + afterAgent.unread);

// 关掉注入：不打扰，但仍进收件箱
ctl.write({ inject: { enabled: false } });
await new Promise((r) => setTimeout(r, 400));
const before2 = injectCalls;
await tools.get('saperm_observe_task').execute({ seconds: 1, reportEveryMs: 60000, maxReports: 0 });
await new Promise((r) => setTimeout(r, 500));
await tools.get('saperm_observe_task').execute({ action: 'stop' }).catch(() => { });
const afterOff = realInbox.peek({ limit: 80 });
say({ step: 'inject-off', injectCalls: injectCalls - before2, unread: afterOff.unread });
chk('关掉注入后不再打扰 AI', injectCalls - before2 === 0, 'calls=' + (injectCalls - before2));
chk('关掉注入后消息仍进收件箱', afterOff.unread >= 3, 'unread=' + afterOff.unread);

// take 消费
const took = await tools.get('saperm_inbox').execute({ action: 'take', limit: 100 });
say({ step: 'take', count: took.count, unreadAfter: took.unread, firstKind: took.items && took.items[0] && took.items[0].kind });
chk('take 取到消息并清空', took.count >= 3 && took.unread === 0, JSON.stringify({ count: took.count, unread: took.unread }));
chk('take 返回带 hint 与结构', typeof took.hint === 'string' && Array.isArray(took.items));

const cnt = await tools.get('saperm_inbox').execute({ action: 'count' });
chk('count 报 0（已清空）', cnt.unread === 0, 'unread=' + cnt.unread);

// 收尾：整个运行目录都是本次测试自己建的临时目录，直接删掉即可（不涉及真实配置）
realInbox.clear();
try { rmSync(TMP_RUNTIME, { recursive: true, force: true }); } catch {}

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
