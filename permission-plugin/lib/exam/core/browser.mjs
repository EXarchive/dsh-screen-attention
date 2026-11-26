/**
 * core/browser.mjs — 隔离浏览器会话管理
 *
 * 铁律（来自事故记录）：
 * 1. 永不给真实 profile 传 --user-data-dir（会把 v20 cookie 行清空）。
 *    隔离目录固定 $DSH_HOME/browser-iso/<edge|chrome>。
 * 2. 只连/只关自己拉起的那个 target，绝不整进程 taskkill（会连带杀掉用户正在用的浏览器）。
 * 3. 窗口放到屏幕外，不抢焦点、不遮挡。
 */
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { CDP, sleep } from './cdp.mjs';

export const DEFAULT_PORTS = [9222, 9223, 9224];

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

const EXE_CANDIDATES = {
  edge: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  chrome: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
};

export function findExe(browser = 'edge') {
  const list = EXE_CANDIDATES[browser] || [];
  for (const p of list) if (existsSync(p)) return p;
  return null;
}

export function isoDir(browser = 'edge') {
  const d = join(dshHome(), 'browser-iso', browser);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
}

/**
 * 杀掉占用同一 --user-data-dir 的隔离浏览器残留进程。
 *
 * 为什么必须做：Edge/Chrome 是单实例的——同一 user-data-dir 已有进程时，
 * 新的启动参数会被**整体忽略**（不报错、不开调试端口），表现为
 * "明明拉起了浏览器，25 秒端口还不通"。
 * 只按命令行精确匹配我们的隔离目录，绝不碰用户自己的浏览器（铁律 2026-11-15）。
 */
async function killSameProfile(dir) {
  if (!dir) return 0;
  try {
    const ps = [
      "Get-CimInstance Win32_Process -Filter \x22Name='msedge.exe' or Name='chrome.exe'\x22 |",
      `Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${dir.replace(/'/g, "''")}') } |`,
      'Select-Object -ExpandProperty ProcessId',
    ].join(' ');
    const out = await new Promise((res) => {
      execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 8000 }, (e, stdout) => res(stdout || ''));
    });
    const pids = String(out).split(/\s+/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
    for (const pid of pids) {
      try { execFile('taskkill', ['/PID', pid, '/F'], () => { }); } catch { }
    }
    if (pids.length) await sleep(1500);
    return pids.length;
  } catch { return 0; }
}

async function portAlive(port, timeoutMs = 1500) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/** 扫描哪些端口活着，返回 [{port, version, browser}] */
export async function scanPorts(ports = DEFAULT_PORTS) {
  const out = [];
  for (const port of ports) {
    const v = await portAlive(port);
    if (v) out.push({ port, version: v.Browser || '', ws: v.webSocketDebuggerUrl || '' });
  }
  return out;
}

/**
 * 确保有一个可用的隔离浏览器并连上 CDP。
 * - port 已活：直接连（不判断它是不是隔离实例，但绝不因此杀它）
 * - 未活：用隔离目录拉起，等端口就绪再连
 */
export async function ensure({ browser = 'edge', port = 9223, url = 'about:blank', width = 1500, height = 1100, reuse = true, timeoutMs = 25000 } = {}) {
  const alive = await portAlive(port);
  let launched = false;
  if (!alive) {
    if (!reuse) throw new Error(`端口 ${port} 没有 CDP 实例，且 reuse=false`);
    const exe = findExe(browser);
    if (!exe) throw new Error(`没找到 ${browser} 可执行文件，请显式传 exe 或用 ensure({exe})`);
    const dir = isoDir(browser);
    // 关键：先清掉占着同一个 --user-data-dir 的旧实例。
    // Edge/Chrome 是单实例：同目录已有进程时，新参数会被**整体忽略**（不报错、不开端口），
    // 表现为"拉起了浏览器但 25 秒端口还不通"（2026-11-26 实测踩了两轮）。
    // 只杀命令行里带我们这个隔离目录的进程，绝不碰用户自己的浏览器。
    await killSameProfile(dir);
    const args = [
      `--user-data-dir=${dir}`,
      `--remote-debugging-port=${port}`,
      // 显式绑回环：不写这一条时，某些版本/环境下端口不开（实测 Edge 158）
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate',
      // 强制开启渲染进程的 accessibility：Chromium 的 UIA 是按需启用且会超时关闭的，
      // 关掉之后整棵页面 UIA 树就消失（实测只剩浏览器 UI 的 31 个节点），
      // 后台 UIA 点击（不移动鼠标）就没法定位元素。
      '--force-renderer-accessibility',
      `--window-position=-32000,-32000`,
      `--window-size=${width},${height}`,
      url,
    ];
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.unref();
    launched = true;
    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < timeoutMs) {
      await sleep(400);
      if (await portAlive(port)) { ok = true; break; }
    }
    if (!ok) throw new Error(`拉起 ${browser} 后 ${timeoutMs}ms 内端口 ${port} 仍未就绪`);
  }
  const cdp = await CDP.connect({ port, targetUrlIncludes: null });
  return { cdp, port, browser, launched, isoDir: isoDir(browser) };
}

/** 只关闭这一个 target（不杀进程），用于流程收尾 */
export async function closeTarget(cdp) {
  try { await cdp.send('Page.close'); } catch { }
  try { cdp.close(); } catch { }
}

/** 读浏览器/系统信息，用于报告 */
export async function info(cdp) {
  const v = await cdp.evaluate('navigator.userAgent').catch(() => null);
  const url = await cdp.url();
  return { url, userAgent: v, pid: null };
}

export function pidFile() {
  return join(dshHome(), 'exam-autopilot', 'browser.json');
}

export function readPidFile() {
  try { return JSON.parse(readFileSync(pidFile(), 'utf8')); } catch { return null; }
}

export { isAbsolute };
