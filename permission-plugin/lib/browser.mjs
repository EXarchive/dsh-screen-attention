// 后台静默浏览器：常驻 headless Chromium，CDP 走 stdio pipe（不占端口、不建窗口、不抢焦点）。
//
// 为什么不用 CLI `--screenshot`：
//   - 每次都冷启一个浏览器（~1s 起），且拿不到 DOM 文本、不能注入 cookie、不能续用登录态；
//   - `--screenshot` 只能抓视口，长页面被截断；
//   - 无法处理"页面在等 XHR"这类 SPA。
// 为什么走 pipe 而不是 --remote-debugging-port：
//   - 不监听任何 TCP，本机其他进程摸不到这个浏览器；
//   - 端口会撞（控制口占用 / 策略拦截），pipe 不会。
//
// 铁律：user-data-dir 永远是插件自己的隔离目录，绝不指向用户真实 profile。
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { userInfo } from 'node:os'

const CANDIDATES = [
  process.env.SA_BROWSER_EXE,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean)

export function findBrowserExe() {
  for (const p of CANDIDATES) { try { if (existsSync(p)) return p } catch {} }
  return null
}

// 跨模块实例共享：热加载会造新实例，但子进程和它的管道 reader 属于旧实例。
const S = globalThis.__saPermBrowser || (globalThis.__saPermBrowser = {
  child: null, toChild: null, fromChild: null, seq: 0, pending: new Map(), buf: '',
  // SYSTEM 环境下走 "降权启动 + CDP over port"，这时没有 stdio pipe，改用 WebSocket
  ws: null,
  wsUrl: null,
  cdpPort: 0,
  // 由 index.js 注入：以登录用户身份启动进程（helper 的 launch_as_user）
  userLauncher: null,
  bootMs: 0, product: '', ua: '', isoDir: '', exe: '', lastError: '', booting: null,
  tabs: new Map(), tabSeq: 0,
})

const REAL_PROFILE_HINTS = ['\\user data', '/user data', '\\appdata\\local\\microsoft\\edge', '\\appdata\\local\\google\\chrome']

/**
 * 隔离 profile 目录护栏：这个目录会被 --headless 打开，指到用户真实 profile 上等于
 * 用无头实例去动真实 cookie 库 —— 实测那样会把解不开的 v20 行直接删光（1073→0）。
 */
function assertSafeIsoDir(dir) {
  const lower = String(dir || '').toLowerCase().replace(/\//g, '\\')
  for (const hint of REAL_PROFILE_HINTS) {
    if (lower.includes(hint.replace(/\//g, '\\'))) {
      throw new Error('拒绝把后台浏览器指向真实浏览器 profile：' + dir + '（SA_WEB_ISO 请指到插件自己的目录）')
    }
  }
  return dir
}

function pickIsoDir(isoDir) {
  if (isoDir) return isoDir
  if (process.env.SA_WEB_ISO) return process.env.SA_WEB_ISO
  if (S.isoDir) return S.isoDir
  return join(process.env.TEMP || '.', 'sa-web-iso')
}

/** 把所有在飞请求落地：只 clear 不 settle 会让调用方永久挂住（实测 HUNG>12s）。 */
function failAllPending(reason) {
  for (const [, p] of S.pending) {
    try { clearTimeout(p.timer) } catch {}
    try { p.res({ error: { message: reason } }) } catch {}
  }
  S.pending.clear()
}

// CDP 消息投递：pipe 和 ws 两条路都走这里，pending 表只有一份
function deliverRaw(raw) {
  var msg
  try { msg = JSON.parse(raw) } catch { return }
  if (msg.id && S.pending.has(msg.id)) {
    var p = S.pending.get(msg.id)
    S.pending.delete(msg.id)
    clearTimeout(p.timer)
    p.res(msg)
  }
}

// 注入「以用户身份启动」的能力。index.js 在启动时调用，传入 helper 的 launch_as_user。
export function setUserLauncher(fn) { S.userLauncher = fn }

/**
 * 兜底 launcher：没人注入时自己起一个短命 helper 进程调 launch_as_user。
 *
 * 为什么需要：browser.mjs 会被直接 import（测试、其它插件），
 * 那些场景拿不到 index.js 注入的 userLauncher。没有兜底的话，
 * SYSTEM 环境下会直接报「没注入 userLauncher」然后什么都干不了。
 */
async function defaultUserLauncher({ exe, args, cwd }) {
  const helperExe = process.env.SA_HELPER_EXE || findHelperExe()
  if (!helperExe) throw new Error('找不到 SaHelper.exe，无法降权启动浏览器。设 SA_HELPER_EXE 指定路径。')

  const child = spawn(helperExe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  return await new Promise((resolve, reject) => {
    let buf = ''
    let done = false
    const finish = (err, val) => {
      if (done) return
      done = true
      try { child.stdin.end() } catch {}
      try { setTimeout(() => { try { child.kill() } catch {} }, 300) } catch {}
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => finish(new Error('降权启动超时（helper 30s 无响应）')), 30000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        // ⚠️ helper 的响应是**信封结构**：{ id, ok, data } 或 { id, ok, error }
        // 真正的结果在 data 里。直接拿 msg 当结果会丢掉 pid 等字段，
        // 而且 msg.ok 恒为 true（信封层的"消息收到了"），会把失败当成功。
        if (msg && typeof msg.id !== 'undefined') {
          clearTimeout(timer)
          if (msg.ok === true && msg.data) { finish(null, msg.data); return }
          if (msg.ok === false) { finish(null, { ok: false, error: msg.error || 'helper 返回失败' }); return }
          finish(null, msg); return
        }
      }
    })
    child.on('error', (e) => { clearTimeout(timer); finish(e) })
    child.on('exit', () => { if (!done) { clearTimeout(timer); finish(new Error('helper 进程退出，没拿到结果')) } else { try { child.kill() } catch {} } })
    try {
      const payload = JSON.stringify({ id: 1, cmd: 'launch_as_user', exe, args: args || [], cwd: cwd || null })
      child.stdin.write(payload + '\n')
    } catch (e) { clearTimeout(timer); finish(e) }
  })
}

function findHelperExe() {
  // 与 index.js 的 HELPER_EXE 推导保持一致：优先 net10 目录，回落 net9
  const here = new URL('.', import.meta.url).pathname.replace(/^\//, '').replace(/\//g, '\\')
  const root = join(here, '..', '..')
  const candidates = [
    join(root, 'helper', 'bin', 'Release', 'net10.0-windows10.0.26100.0', 'SaHelper.exe'),
    join(root, 'helper', 'bin', 'Release', 'net9.0-windows10.0.19041.0', 'SaHelper.exe'),
  ]
  for (const p of candidates) { try { if (existsSync(p)) return p } catch {} }
  return null
}

// 当前是不是 SYSTEM？Chromium 拒绝在 SYSTEM 下启动（实测 Edge exit=1002、stderr 空、端口不开）。
export function isSystemUser() {
  // 别用 process.env.USERNAME —— 那是环境变量，SYSTEM 进程里它经常还留着启动者的名字
  // （实测：env.USERNAME=Administrator 而 os.userInfo().username=SYSTEM）。
  // os.userInfo() 走真实 token，才可信。
  try {
    const u = String(userInfo().username || '').toUpperCase()
    if (u === 'SYSTEM') return true
    if (u.endsWith('\\SYSTEM')) return true
  } catch {}
  return false
}

function attachReader(fromChild) {
  S.fromChild = fromChild
  fromChild.setEncoding('utf8')
  fromChild.on('data', (chunk) => {
    S.buf += chunk
    let nul
    while ((nul = S.buf.indexOf('\u0000')) >= 0) {
      const raw = S.buf.slice(0, nul)
      S.buf = S.buf.slice(nul + 1)
      deliverRaw(raw)
    }
  })
  fromChild.on('error', () => {})
}

function send(method, params = {}, sessionId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    // 两条传输路径：ws（降权模式）或 pipe（普通模式）
    const useWs = !!(S.ws && S.ws.readyState === 1)
    if (useWs) {
      // ok
    } else if (!S.child || !S.toChild || S.child.killed) {
      return reject(new Error('浏览器未启动'))
    }
    const id = ++S.seq
    const timer = setTimeout(() => {
      if (S.pending.has(id)) { S.pending.delete(id); reject(new Error('CDP 超时: ' + method)) }
    }, timeoutMs)
    S.pending.set(id, { res: resolve, timer })
    try {
      const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })
      if (useWs) S.ws.send(payload)
      else S.toChild.write(payload + '\u0000')
    } catch (e) {
      clearTimeout(timer); S.pending.delete(id); reject(e)
    }
  })
}

/**
 * 起（或复用）常驻后台浏览器。返回 { ok, product, bootMs, reused, isoDir }
 * 冷启动必须串行：两个调用同时进来会各自 spawn，后者覆盖 S.child 并清掉前者的握手请求，
 * 实测结果两边全失败且拖到 21.9s。用单个在飞 promise 收口。
 */
export async function ensureBrowser(opts = {}) {
  // 两条路径的"活着"判据不同：pipe 模式看 child，ws 模式看 ws.readyState
  const alive = (S.child && !S.child.killed && S.fromChild) || (S.ws && S.ws.readyState === 1)
  if (alive) {
    return {
      ok: true, product: S.product, ua: S.ua, bootMs: S.bootMs, reused: true, isoDir: S.isoDir,
      mode: S.ws ? 'user-token' : 'pipe', cdpPort: S.cdpPort || 0,
    }
  }
  if (S.booting) return S.booting
  S.booting = doBoot(opts).finally(() => { S.booting = null })
  return S.booting
}

/**
 * SYSTEM 环境下的启动路径：用登录用户的令牌降权拉起浏览器，CDP 走 port。
 *
 * 为什么不能用 pipe：CreateProcessAsUser 没法给子进程挂自定义 stdio，
 * 而 --remote-debugging-pipe 必须靠 fd 3/4 通信。所以降权模式只能用 --remote-debugging-port。
 *
 * 为什么要降权：Chromium 系浏览器拒绝在 SYSTEM 下启动（实测 Edge exit=1002、stderr 全空、
 * 端口不开），因为这个会话没有交互桌面、没有用户 profile、GPU 也不可用。
 */
async function bootAsUser(iso, bin, extraArgs) {
  const t0 = Date.now()
  failAllPending('浏览器重启中，先前请求已失效')

  // 选一个空闲端口。从 9300 起试，避开常用的 9222。
  let port = 0
  for (let p = 9300; p < 9400; p++) {
    if (!(await portInUse(p))) { port = p; break }
  }
  if (!port) return { ok: false, error: '找不到空闲端口给 CDP' }

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--mute-audio',
    ...extraArgs,
    '--user-data-dir=' + iso,
    '--remote-debugging-port=' + port,
    '--remote-allow-origins=*',
    'about:blank',
  ]

  let launched
  try {
    const launcher = S.userLauncher || defaultUserLauncher
    // ⚠️ cwd 必须是**已存在的目录**，否则 CreateProcessAsUser 报 err=267 (ERROR_DIRECTORY)。
    // iso profile 目录此时可能还没被浏览器创建（它由 --user-data-dir 参数指定，浏览器自己去建），
    // 所以这里显式确保它存在。
    try { mkdirSync(iso, { recursive: true }) } catch {}
    launched = await launcher({ exe: bin, args, cwd: iso })
  } catch (e) {
    return { ok: false, error: '降权启动失败: ' + String((e && e.message) || e) }
  }
  if (!launched || launched.ok !== true) {
    return { ok: false, error: '降权启动失败: ' + ((launched && launched.error) || 'unknown') }
  }
  S.childPid = launched.pid || 0
  S.cdpPort = port

  // 等端口就绪（浏览器从起到监听要 1-3 秒）
  let wsUrl = null
  for (let i = 0; i < 60; i++) {
    if (Date.now() - t0 > 25000) break
    try {
      const ver = await fetchJson('http://127.0.0.1:' + port + '/json/version', 1500)
      if (ver && ver.webSocketDebuggerUrl) { wsUrl = ver.webSocketDebuggerUrl; break }
    } catch {}
    await sleep(250)
  }
  if (!wsUrl) {
    return { ok: false, error: '降权启动后 CDP 端口 ' + port + ' 一直没就绪（浏览器可能立刻退出了）' }
  }

  // 连 WS
  try {
    const ws = new WebSocket(wsUrl)
    S.ws = ws
    S.wsUrl = wsUrl
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 连接超时')), 8000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('WS 连接失败')) }, { once: true })
    })
    ws.addEventListener('message', (ev) => deliverRaw(typeof ev.data === 'string' ? ev.data : ''))
    ws.addEventListener('close', () => {
      S.ws = null
      failAllPending('浏览器已退出')
    })
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }

  // 握手
  for (let i = 0; i < 20; i++) {
    try {
      const r = await send('Browser.getVersion', {}, undefined, 4000)
      if (r && r.result) {
        S.product = r.result.product || ''
        S.ua = (r.result.userAgent || '').replace('/Headless', '')
        S.bootMs = Date.now() - t0
        S.fromChild = true // 标记"已就绪"，ensureBrowser 用它判断复用
        S.wasWsMode = true
        return {
          ok: true, product: S.product, ua: S.ua, bootMs: S.bootMs, reused: false,
          isoDir: iso, mode: 'user-token', cdpPort: port, pid: S.childPid,
        }
      }
    } catch {}
    await sleep(250)
  }
  return { ok: false, error: '降权模式握手失败' }
}

async function portInUse(p) {
  try {
    const r = await fetchJson('http://127.0.0.1:' + p + '/json/version', 400)
    return !!(r && r.webSocketDebuggerUrl)
  } catch { return false }
}

async function fetchJson(url, timeoutMs) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetch(url, { signal: ctl.signal })
    if (!r.ok) return null
    return await r.json()
  } finally { clearTimeout(t) }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function doBoot({ isoDir, exe, bootRetried = false } = {}) {
  const bin = exe || findBrowserExe()
  if (!bin) return { ok: false, error: '没找到 Edge/Chrome（可用 SA_BROWSER_EXE 指定路径）' }
  let iso
  try { iso = assertSafeIsoDir(pickIsoDir(isoDir)) } catch (e) { return { ok: false, error: String(e.message || e) } }
  try { mkdirSync(iso, { recursive: true }) } catch {}
  S.isoDir = iso
  S.exe = bin
  S.buf = ''
  failAllPending('浏览器重启中，先前请求已失效')

  // 可选代理（内置 mihomo 7891）：境外站点直连会 ERR_HTTP2_PROTOCOL_ERROR / 超时
  // 逃生口：某些站经代理会 ERR_HTTP2_PROTOCOL_ERROR，可用 SA_WEB_ARGS="--disable-http2" 绕
  // 注意：必须定义在 SYSTEM 分支之前 —— 两条启动路径都要用它
  const extraArgs = []
  if (process.env.SA_WEB_PROXY) extraArgs.push('--proxy-server=' + process.env.SA_WEB_PROXY)
  if (process.env.SA_WEB_ARGS) extraArgs.push(...String(process.env.SA_WEB_ARGS).split(/\s+/).filter(Boolean))

  // ── SYSTEM 分支 ──
  // Chromium 拒绝在 SYSTEM 会话启动。这条路径用 helper 的 launch_as_user
  // 取登录用户的令牌降权拉起，CDP 改走 port（CreateProcessAsUser 挂不了自定义 stdio）。
  if (isSystemUser()) {
    // 有注入就用注入的（走长驻 helper），没有就用内置兜底（自己起短命 helper）。
    // 兜底是必须的：browser.mjs 会被测试和其它插件直接 import，那些场景拿不到 index.js 注入。
    return bootAsUser(iso, bin, extraArgs)
  }

  const t0 = Date.now()
  let child
  try {
    child = spawn(bin, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--mute-audio',
      ...extraArgs,
      '--user-data-dir=' + iso,   // 隔离 profile（铁律：绝不指向真实浏览器 profile）
      '--remote-debugging-pipe',  // CDP over stdio，不监听端口
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true })
  } catch (e) {
    return { ok: false, error: '启动失败: ' + String(e.message || e) }
  }

  S.child = child
  S.childPid = child.pid || 0
  S.toChild = child.stdio[3]
  attachReader(child.stdio[4])
  child.on('exit', () => {
    S.child = null; S.toChild = null; S.fromChild = null; S.product = ''
    failAllPending('浏览器已退出')
  })
  child.on('error', (e) => { S.lastError = String(e.message || e) })

  // 等握手：不停重试 Browser.getVersion，直到管道就绪
  let lastErr = null
  for (let i = 0; i < 40; i++) {
    // 子进程一退出就立刻收手：不检查这一条会白等满 10s 才进重试（实测冷启并发 12.1s 就是这么来的）
    if (S.child !== child) { lastErr = '浏览器启动后立刻退出'; break }
    try {
      const r = await send('Browser.getVersion', {}, undefined, 4000)
      if (r && r.result) {
        S.product = r.result.product || ''
        S.ua = (r.result.userAgent || '').replace('/Headless', '')
        S.bootMs = Date.now() - t0
        return { ok: true, product: S.product, ua: S.ua, bootMs: S.bootMs, reused: false, isoDir: iso }
      }
      lastErr = (r && r.error && r.error.message) || '握手失败'
    } catch (e) { lastErr = String(e.message || e) }
    await new Promise((r) => setTimeout(r, 250))
  }
  // 握手失败十有八九是上一代的子进程还攥着 profile 锁：杀掉整棵树再试一次
  try {
    if (child.pid) execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'ignore' })
  } catch {}
  S.child = null; S.toChild = null; S.fromChild = null
  if (!bootRetried) {
    clearStaleProfileLock(iso)
    await new Promise((r) => setTimeout(r, 700))
    // 直接走 doBoot：再进 ensureBrowser 会撞上自己这个在飞 promise 而自锁
    return doBoot({ isoDir: iso, exe: bin, bootRetried: true })
  }
  return { ok: false, error: '后台浏览器起不来：' + (lastErr || '超时') }
}

export function browserStatus() {
  // 两条路径的"活着"判据不同：
  //   pipe 模式看 child 进程
  //   ws 模式（SYSTEM 降权）没有 child，看 WebSocket readyState === 1(OPEN)
  const pipeAlive = !!(S.child && !S.child.killed)
  const wsAlive = !!(S.ws && S.ws.readyState === 1)
  const running = pipeAlive || wsAlive
  return {
    running, product: S.product, bootMs: S.bootMs, isoDir: S.isoDir, exe: S.exe, lastError: S.lastError,
    mode: wsAlive ? 'user-token' : (pipeAlive ? 'pipe' : null),
    cdpPort: S.cdpPort || 0,
    pid: S.childPid || 0,
  }
}

/**
 * 关掉常驻浏览器。必须 /T 杀进程树：Edge 根进程下面还有 renderer/GPU/utility 一堆子进程，
 * 只 kill 根进程会把 profile 的 SingletonLock 留给下一次启动 —— 实测重启握手直接超时。
 */
export function closeBrowser() {
  // ws 模式（SYSTEM 降权）：先关 WS，再用 execFileSync 杀降权进程树。
  // 注意这里是 ESM，没有 require —— 用顶部已 import 的 execFileSync。
  try { if (S.ws) { S.ws.close(); S.ws = null } } catch {}
  try {
    if (S.childPid) {
      execFileSync('taskkill', ['/PID', String(S.childPid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
    }
  } catch {}
  S.childPid = 0
  S.cdpPort = 0
  S.wsUrl = null

  const hadWs = !!S.wasWsMode   // 关闭前记下这次是不是 ws 模式
  S.wasWsMode = false
  const c = S.child
  S.child = null; S.toChild = null; S.fromChild = null; S.product = ''
  // 在飞请求必须落地（resolve 带 error），否则调用方永远等下去
  failAllPending('浏览器已关闭')
  // ws 模式没有 child 进程句柄（进程是降权拉起的，只能 taskkill），但确实关掉了
  if (!c) return { closed: hadWs }
  try {
    if (c.pid) execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, stdio: 'ignore' })
  } catch {}
  try { if (!c.killed) c.kill() } catch {}
  // 根进程要真死透：否则下一次 spawn 会被 profile 锁挡回来（实测表现为握手成功后立刻退出）。
  // closeBrowser 必须保持同步（dispose / killAllRuntime 路径都是同步调用），所以用 Atomics.wait 睡。
  if (c.pid) {
    const deadline = Date.now() + 2500
    while (Date.now() < deadline) {
      let alive = false
      try { process.kill(c.pid, 0); alive = true } catch {}
      if (!alive) break
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60)
    }
  }
  clearStaleProfileLock(S.isoDir)
  return { closed: true }
}

/**
 * 清掉上一代留下的 profile 锁。Chromium 的 SingletonLock 在进程被杀后不会自己消失，
 * 下一个实例看到它就以为"已有实例在跑"，自己退出 —— 实测表现为新建标签页时报"浏览器已退出"。
 * 只在确认根进程确实不存在时才删，避免误伤真在跑的实例。
 */
function clearStaleProfileLock(iso) {
  if (!iso) return false
  const pid = S.childPid
  S.childPid = 0
  if (pid) {
    try { process.kill(pid, 0); return false } catch {}
  }
  let removed = false
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { if (existsSync(join(iso, f))) { unlinkSync(join(iso, f)); removed = true } } catch {}
  }
  return removed
}

async function withPageOnce(fn, { w = 1400, h = 900, url = 'about:blank', timeoutMs = 30000 } = {}) {
  const boot = await ensureBrowser({})
  if (!boot.ok) return { ok: false, error: boot.error }
  let targetId = null
  try {
    const t = await send('Target.createTarget', { url: 'about:blank' }, undefined, 10000)
    if (!t.result) return { ok: false, error: '建标签页失败: ' + JSON.stringify(t.error || {}), browserGone: !S.child }
    targetId = t.result.targetId
    const at = await send('Target.attachToTarget', { targetId, flatten: true }, undefined, 10000)
    if (!at.result) return { ok: false, error: '挂载标签页失败: ' + JSON.stringify(at.error || {}), browserGone: !S.child }
    const ss = at.result.sessionId
    await send('Page.enable', {}, ss)
    await send('Runtime.enable', {}, ss)
    try { await send('Network.enable', {}, ss) } catch {}
    if (boot.ua) { try { await send('Emulation.setUserAgentOverride', { userAgent: boot.ua }, ss) } catch {} }
    try { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, ss) } catch {}
    if (url && url !== 'about:blank') {
      const nav = await send('Page.navigate', { url }, ss, timeoutMs)
      if (nav.error) return { ok: false, error: '导航失败: ' + (nav.error.message || ''), browserGone: !S.child }
      // 连不上/被拦截时 CDP 不报协议错，而是把 errorText 放进 result（页面变成错误页）。
      // 不取这个字段，调用方会把"DNS 挂了"当成"页面看完了"（实测 127.0.0.1:9 返回 ok=true）。
      if (nav.result && nav.result.errorText) return { ok: false, error: '导航失败: ' + nav.result.errorText, navError: true, url }
    }
    const out = await fn(ss, boot)
    return { ...out, bootMs: boot.bootMs, reused: boot.reused }
  } catch (e) {
    return { ok: false, error: String(e.message || e), browserGone: !S.child }
  } finally {
    if (targetId) { try { await send('Target.closeTarget', { targetId }, undefined, 5000) } catch {} }
  }
}

/**
 * 带一次自愈重试：上一代浏览器刚被杀、新实例又被 profile 锁挡下时，
 * 会出现"握手成功但立刻退出"，此时 createTarget 拿到「浏览器已退出」。
 * 这不是页面问题，重起一次就好，不该把错误抛给调用方。
 */
async function withPage(fn, opts = {}) {
  const first = await withPageOnce(fn, opts)
  if (first.ok || !first.browserGone) return first
  closeBrowser()
  await new Promise((r) => setTimeout(r, 500))
  const second = await withPageOnce(fn, opts)
  return second.ok ? { ...second, retried: true } : second
}

async function evalJs(sessionId, expression, timeoutMs = 15000) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId, timeoutMs)
  if (r.error) return { error: r.error.message }
  const res = r.result && r.result.result
  if (r.result && r.result.exceptionDetails) return { error: (r.result.exceptionDetails.text || 'evaluate 异常') }
  return { value: res ? res.value : undefined }
}

/**
 * 打开网页：后台渲染 → 取标题/文本 → 截图（视口或整页）。
 * waitMs 是给 SPA 的额外等待；readyState 先到 complete 再等网络静默，能省下大半等待时间。
 */
export async function openPage({ url, w = 1400, h = 900, waitMs = 2000, fullPage = false, text = true, screenshot = true, outDir, maxText = 4000, js = null }) {
  return withPage(async (ss, boot) => {
    // 等 readyState：轮询比"死等固定毫秒"快，长页面也不用盲猜
    const deadline = Date.now() + Math.max(1000, waitMs)
    let ready = false
    while (Date.now() < deadline) {
      const r = await evalJs(ss, 'document.readyState', 5000)
      if (r.value === 'complete') { ready = true; break }
      await new Promise((res) => setTimeout(res, 120))
    }
    if (ready && waitMs > 0) await new Promise((res) => setTimeout(res, Math.min(waitMs, 2500)))

    const info = await evalJs(ss, 'JSON.stringify({url:location.href,title:document.title,vw:innerWidth,vh:innerHeight,ready:document.readyState})')
    let meta = {}
    try { meta = JSON.parse(info.value || '{}') } catch {}

    let bodyText = null
    let textError = null
    if (text) {
      const t = await evalJs(ss, `(() => { const b = document.body; if (!b) return ''; return b.innerText.replace(/\\n{3,}/g, '\\n\\n').slice(0, ${Math.max(200, Math.min(20000, maxText))}) })()`)
      if (t.error) textError = t.error
      else bodyText = (t.value || '').toString()
    }

    const out = {
      ok: true, url: meta.url || url, title: meta.title || '',
      readyState: meta.ready || '', ready,
      viewport: { w, h }, product: boot.product, text: bodyText,
    }
    if (textError) { out.text = null; out.textError = textError }
    if (screenshot) {
      const params = { format: 'png' }
      if (fullPage) {
        const lm = await send('Page.getLayoutMetrics', {}, ss)
        const cs = lm.result && (lm.result.cssContentSize || lm.result.contentSize)
        if (cs) {
          params.captureBeyondViewport = true
          params.clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.min(Math.ceil(cs.height), 12000), scale: 1 }
        }
      }
      const shot = await send('Page.captureScreenshot', params, ss, 30000)
      if (shot.result && shot.result.data) {
        const dir = outDir || join(process.env.TEMP || '.', 'sa-web-shot')
        try { mkdirSync(dir, { recursive: true }) } catch {}
        const p = join(dir, 'web-' + Date.now() + '.png')
        writeFileSync(p, Buffer.from(shot.result.data, 'base64'))
        out.path = p
        out.bytes = Math.round(shot.result.data.length * 0.75)
      } else {
        out.screenshotError = JSON.stringify(shot.error || {})
      }
    }
    // js 必须在**同一个页面会话**里跑：另起一页等于重新导航一次，返回值与截图不同源
    if (js) {
      const j = await evalJs(ss, String(js), 20000)
      out.js = j.error ? { error: j.error } : j.value
    }
    return out
  }, { w, h, url, timeoutMs: Math.max(15000, waitMs + 12000) })
}

/** 打开一个后台页面执行一段 JS（同源内），用于需要点击/取数据的场景 */
export async function runInPage({ url, expression, w = 1400, h = 900, waitMs = 1500 }) {
  return withPage(async (ss) => {
    await new Promise((res) => setTimeout(res, Math.max(200, waitMs)))
    const r = await evalJs(ss, expression, 20000)
    if (r.error) return { ok: false, error: r.error }
    return { ok: true, value: r.value }
  }, { w, h, url, timeoutMs: Math.max(15000, waitMs + 10000) })
}

/**
 * 注入 cookie 到后台浏览器（隔离 profile，只写我们自己的实例）。
 * 逐条发送：批量里只要有一条不合 CDP 规则（如 __Host- 前缀要求 secure+无 domain），
 * 整批会被 "Invalid cookie fields" 拒掉，单条发送能把坏的和好的一起保住。
 */
export async function setCookies(cookies) {
  const boot = await ensureBrowser({})
  if (!boot.ok) return { ok: false, error: boot.error }
  let set = 0
  const rejected = []
  for (const c of cookies) {
    const r = await send('Storage.setCookies', { cookies: [c] }, undefined, 10000)
    if (r.error) rejected.push({ name: c.name, domain: c.domain, error: r.error.message })
    else set++
  }
  const g = await send('Storage.getCookies', {}, undefined, 15000)
  if (g.error) return { ok: false, error: '读取 cookie 失败: ' + g.error.message, set, rejected: rejected.slice(0, 8), rejectedCount: rejected.length }
  return { ok: set > 0 || cookies.length === 0, set, rejected: rejected.slice(0, 8), rejectedCount: rejected.length, total: ((g.result && g.result.cookies) || []).length }
}

export async function listCookies(filterHost) {
  const boot = await ensureBrowser({})
  if (!boot.ok) return { ok: false, error: boot.error }
  const g = await send('Storage.getCookies', {}, undefined, 15000)
  // 浏览器已死时 send 会以 {error} 回来；不判这个字段就会把"故障"报成"0 条 cookie"
  if (g.error) return { ok: false, error: '读取 cookie 失败: ' + g.error.message }
  let list = (g.result && g.result.cookies) || []
  if (filterHost) list = list.filter((c) => String(c.domain || '').includes(filterHost))
  return {
    ok: true, count: list.length,
    cookies: list.map((c) => ({ domain: c.domain, name: c.name, path: c.path, secure: c.secure, httpOnly: c.httpOnly, session: c.session, expires: c.expires, valueLen: String(c.value || '').length })),
  }
}

/** 取后台浏览器里 cookie 的**完整值**（保存 jar 用；listCookies 只给长度，避免误把值打进对话） */
export async function getCookiesFull(filterHost) {
  const boot = await ensureBrowser({})
  if (!boot.ok) return { ok: false, error: boot.error }
  const g = await send('Storage.getCookies', {}, undefined, 15000)
  if (g.error) return { ok: false, error: '读取 cookie 失败: ' + g.error.message }
  let list = (g.result && g.result.cookies) || []
  if (filterHost) list = list.filter((c) => String(c.domain || '').includes(filterHost))
  const cookies = list.map((c) => {
    const o = {
      name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
      secure: !!c.secure, httpOnly: !!c.httpOnly, sameSite: c.sameSite || undefined,
    }
    if (c.expires && c.expires > 0) o.expires = Math.floor(c.expires)
    if (c.partitionKey && c.partitionKey.topLevelSite) o.partitionKey = c.partitionKey
    return o
  })
  return { ok: true, count: cookies.length, cookies }
}

export async function clearCookies() {
  const boot = await ensureBrowser({})
  if (!boot.ok) return { ok: false, error: boot.error }
  const r = await send('Storage.clearCookies', {}, undefined, 15000)
  return { ok: !r.error, error: r.error && r.error.message }
}

// ============ 常驻标签页：跨调用保持同一个页面 ============
// 为什么需要：扫码登录这类流程，页面一关链路就断（二维码 key 由页面持有、轮询也由页面发起）。
// openPage 每次都会关标签页，所以另开一套「开着不放」的 API，由 tabKey 引用。

async function prepareSession(ss, boot, w, h) {
  await send('Page.enable', {}, ss)
  await send('Runtime.enable', {}, ss)
  try { await send('Network.enable', {}, ss) } catch {}
  if (boot.ua) { try { await send('Emulation.setUserAgentOverride', { userAgent: boot.ua }, ss) } catch {} }
  try { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, ss) } catch {}
}

async function waitReady(ss, waitMs) {
  const deadline = Date.now() + Math.max(600, waitMs)
  let ready = false
  while (Date.now() < deadline) {
    const r = await evalJs(ss, 'document.readyState', 5000)
    if (r.value === 'complete') { ready = true; break }
    await new Promise((res) => setTimeout(res, 120))
  }
  return ready
}

async function snapshot(ss, { text = true, maxText = 4000, screenshot = true, fullPage = false, outDir, w, h } = {}) {
  const info = await evalJs(ss, 'JSON.stringify({url:location.href,title:document.title,ready:document.readyState})')
  let meta = {}
  try { meta = JSON.parse(info.value || '{}') } catch {}
  const out = { url: meta.url || '', title: meta.title || '', readyState: meta.ready || '', viewport: { w, h } }
  if (text) {
    const t = await evalJs(ss, `(() => { const b = document.body; if (!b) return ''; return b.innerText.replace(/\\n{3,}/g, '\\n\\n').slice(0, ${Math.max(200, Math.min(20000, maxText))}) })()`)
    if (t.error) { out.text = null; out.textError = t.error } else out.text = (t.value || '').toString()
  }
  if (screenshot) {
    const params = { format: 'png' }
    if (fullPage) {
      const lm = await send('Page.getLayoutMetrics', {}, ss)
      const cs = lm.result && (lm.result.cssContentSize || lm.result.contentSize)
      if (cs) {
        params.captureBeyondViewport = true
        params.clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.min(Math.ceil(cs.height), 12000), scale: 1 }
      }
    }
    const shot = await send('Page.captureScreenshot', params, ss, 30000)
    if (shot.result && shot.result.data) {
      const dir = outDir || join(process.env.TEMP || '.', 'sa-web-shot')
      try { mkdirSync(dir, { recursive: true }) } catch {}
      const p = join(dir, 'web-' + Date.now() + '.png')
      writeFileSync(p, Buffer.from(shot.result.data, 'base64'))
      out.path = p
      out.bytes = Math.round(shot.result.data.length * 0.75)
    } else {
      out.screenshotError = JSON.stringify(shot.error || {})
    }
  }
  return out
}

/** 开一个**不关闭**的标签页，返回 tabKey；后续用 readTab 反复看同一页 */
export async function openTab({ url, w = 1400, h = 900, waitMs = 2000, fullPage = false, text = true, screenshot = true, outDir, maxText = 4000, js = null }) {
  const boot = await ensureBrowser({})
  if (!boot.ok) return { ok: false, error: boot.error }
  let targetId = null
  try {
    const t = await send('Target.createTarget', { url: 'about:blank' }, undefined, 10000)
    if (!t.result) return { ok: false, error: '建标签页失败: ' + JSON.stringify(t.error || {}) }
    targetId = t.result.targetId
    const at = await send('Target.attachToTarget', { targetId, flatten: true }, undefined, 10000)
    if (!at.result) { try { await send('Target.closeTarget', { targetId }) } catch {} ; return { ok: false, error: '挂载标签页失败: ' + JSON.stringify(at.error || {}) } }
    const ss = at.result.sessionId
    await prepareSession(ss, boot, w, h)
    if (url && url !== 'about:blank') {
      const nav = await send('Page.navigate', { url }, ss, Math.max(15000, waitMs + 12000))
      if (nav.error) { try { await send('Target.closeTarget', { targetId }) } catch {} ; return { ok: false, error: '导航失败: ' + (nav.error.message || '') } }
      if (nav.result && nav.result.errorText) { try { await send('Target.closeTarget', { targetId }) } catch {} ; return { ok: false, error: '导航失败: ' + nav.result.errorText, navError: true } }
    }
    const ready = await waitReady(ss, waitMs)
    if (ready && waitMs > 0) await new Promise((res) => setTimeout(res, Math.min(waitMs, 2500)))
    const snap = await snapshot(ss, { text, maxText, screenshot, fullPage, outDir, w, h })
    const key = 't' + (S.tabSeq = (S.tabSeq || 0) + 1)
    S.tabs = S.tabs || new Map()
    S.tabs.set(key, { targetId, ss, url: snap.url || url, w, h, outDir, openedAt: Date.now() })
    const out = { ok: true, tabKey: key, kept: true, product: boot.product, ...snap }
    if (js) { const j = await evalJs(ss, String(js), 20000); out.js = j.error ? { error: j.error } : j.value }
    return out
  } catch (e) {
    if (targetId) { try { await send('Target.closeTarget', { targetId }) } catch {} }
    return { ok: false, error: String(e.message || e) }
  }
}

/** 读同一个标签页：可带 waitFor 表达式轮询（如等登录完成），超时也返回当时画面 */
export async function readTab(tabKey, { screenshot = true, fullPage = false, text = true, maxText = 4000, waitFor = null, waitForMs = 60000, js = null } = {}) {
  const t = S.tabs && S.tabs.get(tabKey)
  if (!t) return { ok: false, error: '没有这个标签页（可能已关闭）: ' + tabKey, tabs: [...((S.tabs && S.tabs.keys()) || [])] }
  if (waitFor) {
    const deadline = Date.now() + Math.max(1000, waitForMs)
    let hit = null
    while (Date.now() < deadline) {
      const r = await evalJs(t.ss, String(waitFor), 8000)
      if (r.error) return { ok: false, error: 'waitFor 表达式出错: ' + r.error, tabKey }
      if (r.value) { hit = r.value; break }
      await new Promise((res) => setTimeout(res, 1200))
    }
    if (!hit) {
      const snap = await snapshot(t.ss, { text, maxText, screenshot, fullPage, outDir: t.outDir, w: t.w, h: t.h })
      return { ok: false, error: '等待超时（waitFor 一直是假）', tabKey, ...snap }
    }
  }
  const snap = await snapshot(t.ss, { text, maxText, screenshot, fullPage, outDir: t.outDir, w: t.w, h: t.h })
  const out = { ok: true, tabKey, ...snap }
  if (js) { const j = await evalJs(t.ss, String(js), 20000); out.js = j.error ? { error: j.error } : j.value }
  return out
}

export function listTabs() {
  const tabs = []
  for (const [k, v] of (S.tabs || new Map())) tabs.push({ tabKey: k, url: v.url, w: v.w, h: v.h, ageMs: Date.now() - v.openedAt })
  return { ok: true, count: tabs.length, tabs }
}

export async function closeTab(tabKey) {
  const t = S.tabs && S.tabs.get(tabKey)
  if (!t) return { ok: false, error: '没有这个标签页: ' + tabKey }
  try { await send('Target.closeTarget', { targetId: t.targetId }, undefined, 5000) } catch {}
  S.tabs.delete(tabKey)
  return { ok: true, closed: tabKey, remain: S.tabs.size }
}

/**
 * 在保持的标签页里"真敲字"：先 focus，再用 CDP Input.insertText。
 * 为什么不用 DOM setter：微软登录页这类 React/Polymer 页面会忽略合成 value 赋值（实测填了不生效）。
 */
export async function tabType(tabKey, selector, text) {
  const t = S.tabs && S.tabs.get(tabKey)
  if (!t) return { ok: false, error: '没有这个标签页: ' + tabKey }
  const sel = JSON.stringify(String(selector))
  const f = await evalJs(t.ss, `(() => {
    const el = document.querySelector(${sel});
    if (!el) return 'no-el';
    el.focus();
    if (el.select) { try { el.select() } catch {} }
    return 'focused';
  })()`)
  if (f.error) return { ok: false, error: f.error }
  if (f.value === 'no-el') return { ok: false, error: '找不到输入框: ' + selector }
  await send('Input.insertText', { text: String(text) }, t.ss, 10000)
  const v = await evalJs(t.ss, `(() => { const a = document.activeElement; return { len: a && typeof a.value === 'string' ? a.value.length : -1, tag: a ? a.tagName : '' } })()`)
  return { ok: true, valueLen: (v.value && v.value.len) ?? -1, activeTag: (v.value && v.value.tag) }
}

/** 点一个元素：先试 JS click（多数表单可用），点不到再报错。 */
export async function tabClick(tabKey, selector) {
  const t = S.tabs && S.tabs.get(tabKey)
  if (!t) return { ok: false, error: '没有这个标签页: ' + tabKey }
  const sel = JSON.stringify(String(selector))
  const r = await evalJs(t.ss, `(() => {
    const el = document.querySelector(${sel});
    if (!el) return 'no-el';
    el.click();
    return 'clicked';
  })()`)
  if (r.error) return { ok: false, error: r.error }
  if (r.value === 'no-el') return { ok: false, error: '找不到元素: ' + selector }
  return { ok: true }
}

/** 页面里有哪些可填/可点的东西（诊断用，避免又拿老选择器猜） */
export async function tabFormInfo(tabKey) {
  const t = S.tabs && S.tabs.get(tabKey)
  if (!t) return { ok: false, error: '没有这个标签页: ' + tabKey }
  const r = await evalJs(t.ss, `(() => {
    const inputs = [...document.querySelectorAll('input')].map((e, i) => ({
      i, type: e.type, name: e.name || '', id: e.id || '', placeholder: e.placeholder || '', autocomplete: e.autocomplete || '', visible: !!(e.offsetWidth || e.offsetHeight),
    }));
    const buttons = [...document.querySelectorAll('button, input[type=submit]')].map((e) => ({
      text: (e.innerText || e.value || '').trim().slice(0, 20), id: e.id || '', type: e.type || '', visible: !!(e.offsetWidth || e.offsetHeight),
    }));
    return JSON.stringify({ url: location.href, title: document.title, inputs, buttons, text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 240) });
  })()`)
  if (r.error) return { ok: false, error: r.error }
  try { return { ok: true, ...JSON.parse(r.value || '{}') } } catch { return { ok: false, error: '解析失败' } }
}
