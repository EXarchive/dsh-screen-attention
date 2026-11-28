/**
 * core/input/helper.mjs — 原生输入执行器（复用 dsh-screen-attention 的 SaHelper.exe）
 *
 * 为什么借它：SendInput 在 Node 里没有 FFI 就没法直接调；SaHelper 已经封装好
 * click/type/key/hotkey/scroll/idle/window_rect，且是 x64 原生注入（真进 OS 输入队列）。
 * 协议：stdin 每行一条 {id, cmd, ...params}，stdout 每行 {id, ok, data}；event 行忽略。
 *
 * 铁律：
 * - 绝不整进程杀浏览器；本模块只管自己的 helper 子进程。
 * - helper 空闲 30s 自动退（省内存），下次调用自动拉起。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const EXE_CANDIDATES = [
  process.env.SA_HELPER_EXE,
  // 版本目录不再写死：helper 升级过 target framework（net9 → net10，为了虚拟 HID 驱动），
  // 写死路径会让新编译的 exe 永远用不上（表现为 UNKNOWN_CMD）。按 net10 → net9 顺序找。
  'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\helper\\bin\\Release\\net10.0-windows10.0.26100.0\\SaHelper.exe',
  'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\helper\\bin\\Release\\net9.0-windows10.0.19041.0\\SaHelper.exe',
  join(homedir(), '.dsh', 'bin', 'SaHelper.exe'),
].filter(Boolean);

export function findHelper() {
  for (const p of EXE_CANDIDATES) if (existsSync(p)) return p;
  return null;
}

const state = {
  proc: null, buf: '', seq: 0, pending: new Map(), idleTimer: null, exe: null,
};

function failAllPending(reason) {
  for (const [, p] of state.pending) { try { clearTimeout(p.timer); } catch { } try { p.reject(new Error(reason)); } catch { } }
  state.pending.clear();
}

function spawnHelper() {
  const exe = findHelper();
  if (!exe) throw new Error('找不到 SaHelper.exe（原生输入后端不可用）：设置 SA_HELPER_EXE 或装 dsh-screen-attention');
  // SA_ONNX_DEVICE 由插件按面板选器注入（auto/cpu/gpu/npu），这里透传给 helper。
  // 不设就由 helper 自己判定（等价 auto），保持独立使用时也能跑。
  const env = { ...process.env };
  if (!env.SA_ONNX_DEVICE && process.env.SA_ONNX_DEVICE !== undefined) env.SA_ONNX_DEVICE = process.env.SA_ONNX_DEVICE;
  const proc = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env });
  state.proc = proc;
  state.exe = exe;
  state.buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    state.buf += chunk;
    let i;
    while ((i = state.buf.indexOf('\n')) >= 0) {
      const line = state.buf.slice(0, i).trim();
      state.buf = state.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event) continue;
      const p = state.pending.get(msg.id);
      if (!p) continue;
      state.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || 'helper 命令失败'));
    }
  });
  proc.on('exit', () => { state.proc = null; failAllPending('helper 已退出'); });
  proc.on('error', () => { state.proc = null; failAllPending('helper 启动失败'); });
}

function armIdle(ms = 30000) {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    try { state.proc?.stdin?.write(JSON.stringify({ id: 0, cmd: 'shutdown' }) + '\n'); } catch { }
    try { state.proc?.kill(); } catch { }
    state.proc = null;
  }, ms);
  state.idleTimer.unref?.();
}

// ── 融合用：把 helper 调用桥接到宿主插件的 helperCall（避免两套 SaHelper 进程）──
let bridge = null;
let onlineProbe = null;
export function setHelperBridge(fn, onlineFn = null) { bridge = fn; onlineProbe = onlineFn; }
/** 宿主报告的 helper 在线状态；非融合模式返回 null（表示未知） */
export function hostOnline() { try { return onlineProbe ? !!onlineProbe() : null; } catch { return null; } }

/** 调一条 helper 命令 */
export async function call(cmd, params = {}, opts = {}) {
  // 兼容两种写法：call(cmd, params, 120000) 和 call(cmd, params, { timeoutMs: 120000 })。
  // 之前只认对象，传数字会被静默忽略、悄悄用 8000ms 默认值
  // （实测 CPU 模式下 OCR 要 20s+，报 "超时 8000ms" 让人以为是性能问题）。
  const timeoutMs = typeof opts === 'number' ? opts : Number((opts && opts.timeoutMs) || 8000)
  if (bridge) return await bridge(cmd, params, timeoutMs);
  if (!state.proc) spawnHelper();
  const id = ++state.seq;
  const proc = state.proc;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`helper ${cmd} 超时 ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    state.pending.set(id, { resolve, reject, timer });
    try {
      proc.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n');
    } catch (e) {
      clearTimeout(timer);
      state.pending.delete(id);
      reject(e);
    }
  }).finally(() => armIdle());
}

/** helper 是否可用（不抛异常） */
export async function available() {
  try { await call('ping', {}, { timeoutMs: 3000 }); return { ok: true, exe: state.exe }; }
  catch (e) { return { ok: false, error: String(e.message || e) }; }
}

/** 释放 helper 子进程（流程收尾用；不影响别的会话的 helper） */
export function dispose() {
  try { if (state.idleTimer) clearTimeout(state.idleTimer); } catch { }
  try { state.proc?.kill(); } catch { }
  state.proc = null;
  failAllPending('helper 已释放');
}

/** 用户在不在动（毫秒）：原生注入前必须查，用户在动就让位 */
export async function idleMs() {
  try { const d = await call('idle', {}, { timeoutMs: 3000 }); return Number(d?.idleMs ?? 0); }
  catch { return -1; }
}
