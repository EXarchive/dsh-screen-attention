// 第一批改动：
//  1) status-server 增加 SSE 端点 /api/stream（状态变化即时推送，不再靠轮询）
//  2) client 接入 SSE，失败自动回退轮询
import fs from 'node:fs'

// ───────── 1) status-server：SSE ─────────
const sp = 'permission-plugin/lib/status-server.mjs'
let s = fs.readFileSync(sp, 'utf8')
const s0 = s

if (!s.includes('/api/stream')) {
  const anchor = "      if (url.pathname === '/api/control') {"
  const sse = `      // SSE：状态变化即时推送。面板之前靠 4 秒轮询，动作做完要等最多 4 秒才看到。
      // 这里用 1.5s 心跳（状态文件本身更新频率不高，不必更密），客户端断线会自动重连。
      if (url.pathname === '/api/stream') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'access-control-allow-origin': req.headers.origin && /^http:\\/\\/(127\\.0\\.0\\.1|localhost):\\d+$/.test(req.headers.origin) ? req.headers.origin : 'http://127.0.0.1:3080',
          vary: 'origin',
        })
        const push = () => {
          try {
            const st = readJson(stateFile, null) || {}
            const ctl = readControl()
            res.write('data: ' + JSON.stringify({ state: st, values: ctl }) + '\\n\\n')
          } catch (e) {
            try { res.write('event: error\\ndata: ' + JSON.stringify({ error: String(e.message || e) }) + '\\n\\n') } catch {}
          }
        }
        push()
        const iv = setInterval(push, 1500)
        const stop = () => { clearInterval(iv); try { res.end() } catch {} }
        req.on('close', stop)
        req.on('error', stop)
        return
      }
      if (url.pathname === '/api/control') {`
  if (!s.includes(anchor)) {
    console.error('status-server: 找不到插入点')
    process.exit(1)
  }
  s = s.replace(anchor, sse)
}
fs.writeFileSync(sp, s)
console.log('status-server SSE:', s0 !== s)

// ───────── 2) client：接 SSE ─────────
const cp = 'permission-plugin/lib/client.js'
let c = fs.readFileSync(cp, 'utf8')
const c0 = c

// 2a) 轮询改成一个可开关的函数 + SSE 优先
c = c.replace(
  `      React.useEffect(() => {
        load()
        const t = setInterval(load, 4000)
        return () => clearInterval(t)
      }, [load])`,
  `      // 状态来源：优先 SSE（即时），EventSource 不可用/断线时自动回退 4 秒轮询。
      // 两条路都只更新 state/schema，ui 逻辑不分叉。
      React.useEffect(() => {
        load()
        let es = null
        let timer = null
        let stopped = false
        const startPolling = () => {
          if (timer || stopped) return
          timer = setInterval(load, 4000)
        }
        ;(async () => {
          const base = await discover()
          if (!base || stopped) return startPolling()
          try {
            es = new EventSource(base + "/api/stream")
            es.onmessage = (ev) => {
              try {
                const d = JSON.parse(ev.data)
                if (d && d.state) setState(d.state)
                if (d && d.values) setSchema((prev) => (prev ? { ...prev, values: d.values } : prev))
                if (timer) { clearInterval(timer); timer = null } // SSE 活了就停轮询
                setErr(null)
              } catch {}
            }
            es.onerror = () => { if (es) { try { es.close() } catch {} ; es = null } ; startPolling() }
          } catch {
            startPolling()
          }
        })()
        return () => {
          stopped = true
          if (es) { try { es.close() } catch {} }
          if (timer) clearInterval(timer)
        }
      }, [load])`,
)

fs.writeFileSync(cp, c)
console.log('client SSE:', c0 !== c)
