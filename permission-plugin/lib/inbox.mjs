/**
 * lib/inbox.mjs — 插件 → AI 的持久收件箱
 *
 * 为什么需要它（这是"AI 联动"的真正卡点）：
 *   DSH 的 Agent.inject(msg) 语义是"不唤醒，排队到下一个 pre-step"。
 *   也就是说 **AI 没在跑回合时，插件推的消息它永远看不到**（要等用户发下一条）。
 *   插件观察到用户操作、视觉流抓到变化、答题失败 —— 这些恰恰都发生在"AI 不在场"的时候。
 *
 * 所以：任何要告诉 AI 的事，先落盘（本文件），再顺手试一次 inject。
 *   · inject 送达 → AI 当场看到，收件箱里那条可以不管（AI 下次 take 会拿到，无害）
 *   · inject 落空（无发起方 / AI 空闲 / 宿主拒收）→ 消息不丢，AI 上线一条命令全取
 *
 * 存储：out/status/inbox.jsonl（追加写），take 时原子重写（消费即删除）。
 * 约束：上限 200 条（超了丢最老）、默认 TTL 24h、只监听本机文件系统。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_ITEMS = 200;
const DEFAULT_TTL_MS = 24 * 3600 * 1000;

export function createInbox({ dir, maxItems = MAX_ITEMS } = {}) {
  const file = join(dir, 'inbox.jsonl');

  function readAll() {
    try {
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }

  function writeAll(items) {
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = file + '.tmp';
      writeFileSync(tmp, items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : ''), 'utf8');
      renameSync(tmp, file);
    } catch { }
  }

  const notExpired = (it, now = Date.now()) => {
    const ttl = Number(it.ttlMs) > 0 ? Number(it.ttlMs) : DEFAULT_TTL_MS;
    return !it.ts || (now - it.ts) < ttl;
  };

  /** 投一条。kind 建议用短标签：vision-change / observe-done / exam-fail / control-changed … */
  function push({ kind = 'notice', text = '', data = null, ttlMs = null, dedupeKey = null } = {}) {
    const item = {
      id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      ts: Date.now(),
      at: new Date().toISOString(),
      kind, text: String(text).slice(0, 600),
      data: data && typeof data === 'object' ? data : null,
      ttlMs: Number(ttlMs) > 0 ? Number(ttlMs) : null,
      dedupeKey: dedupeKey || null,
    };
    let items = readAll().filter((x) => notExpired(x));
    // 同 dedupeKey 的旧条目被顶掉（避免同一条变化反复堆）
    if (dedupeKey) items = items.filter((x) => x.dedupeKey !== dedupeKey);
    items.push(item);
    if (items.length > maxItems) items = items.slice(items.length - maxItems);
    writeAll(items);
    return item;
  }

  /** 取走（消费即删除）。返回 {items, unread} */
  function take({ limit = 50 } = {}) {
    const now = Date.now();
    const all = readAll();
    const live = all.filter((x) => notExpired(x, now));
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    const items = live.slice(0, n);
    const takenIds = new Set(items.map((x) => x.id));
    writeAll(live.filter((x) => !takenIds.has(x.id)));
    return { items, unread: live.length - items.length, droppedExpired: all.length - live.length };
  }

  /** 看一眼但不消费 */
  function peek({ limit = 20 } = {}) {
    const live = readAll().filter((x) => notExpired(x));
    return { items: live.slice(0, Math.max(1, Math.min(200, limit))), unread: live.length };
  }

  function unread() {
    return readAll().filter((x) => notExpired(x)).length;
  }

  function clear() { writeAll([]); }

  return { file, push, take, peek, unread, clear, _readAll: readAll };
}
