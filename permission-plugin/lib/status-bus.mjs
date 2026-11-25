/**
 * lib/status-bus.mjs — 插件运行状态事件总线（给状态面板用）
 *
 * 为什么是文件而不是进程内对象：插件跑在 DSH 进程里，面板是独立小服务（另一个进程）。
 * 跨进程最省事、最可靠的通道就是"原子写一个 JSON 快照 + 追加 JSONL 事件"。
 * 不联网、不开端口、不改 DSH 核心。
 *
 * 用法（插件侧）：
 *   const bus = createBus({ dir })
 *   const t = bus.begin({ kind:'tool', name:'saperm_click', args })
 *   bus.end(t, { ok:true, via:'uia', ms })
 */
import { appendFileSync, writeFileSync, renameSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const MAX_RECENT = 60;

export function createBus({ dir, maxRecent = MAX_RECENT, flushMs = 150 } = {}) {
  const stateDir = dir || join(process.cwd(), 'out', 'status');
  const stateFile = join(stateDir, 'state.json');
  const eventsFile = join(stateDir, 'events.jsonl');

  const state = {
    updatedAt: new Date().toISOString(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    inFlight: [],          // 正在执行的动作
    recent: [],            // 最近完成（新的在前）
    stats: { total: 0, ok: 0, fail: 0, byName: {}, byKind: {}, byVia: {}, msBuckets: {} },
    helper: { online: null, lastCmd: null, lastMs: null, lastAt: null },
    guard: {},             // 权限/急停等由调用方填
    seq: 0,
  };

  let flushTimer = null;
  function flushNow() {
    try {
      mkdirSync(stateDir, { recursive: true });
      const tmp = stateFile + '.tmp';
      writeFileSync(tmp, JSON.stringify(state), 'utf8');
      renameSync(tmp, stateFile);
    } catch { }
  }
  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => { flushTimer = null; flushNow(); }, flushMs);
    if (flushTimer.unref) flushTimer.unref();
  }

  function pushEvent(ev) {
    try {
      mkdirSync(stateDir, { recursive: true });
      appendFileSync(eventsFile, JSON.stringify(ev) + '\n', 'utf8');
    } catch { }
  }

  function begin({ kind = 'tool', name = '?', args = null, extra = null } = {}) {
    const item = {
      id: ++state.seq,
      kind, name,
      startedAt: new Date().toISOString(),
      t0: Date.now(),
      args: args ? summarizeArgs(args) : null,
      extra,
    };
    state.inFlight.push({ id: item.id, kind, name, startedAt: item.startedAt, args: item.args });
    if (state.inFlight.length > 12) state.inFlight.shift();
    state.updatedAt = new Date().toISOString();
    scheduleFlush();
    return item;
  }

  function end(item, { ok = true, via = null, ms = null, err = null, note = null } = {}) {
    const dur = ms != null ? ms : (item && item.t0 ? Date.now() - item.t0 : null);
    state.inFlight = state.inFlight.filter((x) => !item || x.id !== item.id);
    const rec = {
      id: item ? item.id : ++state.seq,
      kind: item ? item.kind : 'tool',
      name: item ? item.name : '?',
      at: new Date().toISOString(),
      ms: dur,
      ok: !!ok,
      via,
      err: err ? String(err).slice(0, 200) : null,
      note: note ? String(note).slice(0, 160) : null,
      args: item ? item.args : null,
    };
    state.recent.unshift(rec);
    if (state.recent.length > maxRecent) state.recent.length = maxRecent;

    // 统计
    const s = state.stats;
    s.total++;
    if (rec.ok) s.ok++; else s.fail++;
    s.byName[rec.name] = (s.byName[rec.name] || 0) + 1;
    s.byKind[rec.kind] = (s.byKind[rec.kind] || 0) + 1;
    if (via) s.byVia[via] = (s.byVia[via] || 0) + 1;
    if (dur != null) {
      const bucket = dur < 50 ? '<50ms' : dur < 200 ? '50-200ms' : dur < 1000 ? '0.2-1s' : dur < 3000 ? '1-3s' : '>3s';
      s.msBuckets[bucket] = (s.msBuckets[bucket] || 0) + 1;
    }
    state.updatedAt = new Date().toISOString();
    pushEvent(rec);
    scheduleFlush();
    if (state.inFlight.length === 0) flushNow();
    return rec;
  }

  /** 包一个异步函数：自动 begin/end，异常也记账 */
  function wrap(name, fn, { kind = 'tool', argsOf = null } = {}) {
    return async (...a) => {
      const item = begin({ kind, name, args: argsOf ? argsOf(...a) : null });
      const t0 = Date.now();
      try {
        const v = await fn(...a);
        end(item, {
          ok: !(v && v.ok === false),
          via: v && (v.via || (v.data && v.data.via)) || null,
          ms: Date.now() - t0,
          err: v && v.error ? v.error : null,
        });
        return v;
      } catch (e) {
        end(item, { ok: false, ms: Date.now() - t0, err: e && e.message ? e.message : String(e) });
        throw e;
      }
    };
  }

  function setHelper(patch) {
    state.helper = { ...state.helper, ...patch, lastAt: new Date().toISOString() };
    scheduleFlush();
  }
  function setGuard(patch) {
    state.guard = { ...state.guard, ...patch };
    scheduleFlush();
  }

  // 首次启动立刻落一份，面板一开就有东西看
  flushNow();

  return { begin, end, wrap, setHelper, setGuard, flushNow, stateFile, eventsFile, stateDir, _state: state };
}

/** 只留"看得出在干什么"的参数摘要，不存大图/长文本 */
export function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return null;
  const out = {};
  const keys = Object.keys(args).slice(0, 8);
  for (const k of keys) {
    const v = args[k];
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') out[k] = v.length > 60 ? v.slice(0, 60) + '…' : v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = '[' + v.length + ']';
    else out[k] = '{…}';
  }
  return out;
}

/** 读快照（面板/CLI 用） */
export function readState(dir) {
  const file = join(dir, 'state.json');
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function defaultStatusDir(baseDir) {
  return join(baseDir || process.cwd(), 'out', 'status');
}
