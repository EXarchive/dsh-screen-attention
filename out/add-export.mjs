import { readFileSync, writeFileSync } from 'node:fs'

// ---------- 1) status-server：加 /api/control/export 与 /api/control/import ----------
const srv = 'permission-plugin/lib/status-server.mjs'
let s = readFileSync(srv, 'utf8')

const anchor = "    if (url.pathname === '/api/ping') return json(200, { ok: true, dir: DIR, at: new Date"
const newRoutes = [
  "    // 导出/导入整份控制配置。用途：换机器、备份、把一套调好的参数带给别人。",
  "    // 导出只吐有效值（不含 version 之外的内部字段），导入做 DEEP_MERGE 后 replace 写盘。",
  "    if (url.pathname === '/api/control/export') {",
  "      try {",
  "        const eff = readControlFile()",
  "        return json(200, { ok: true, at: new Date().toISOString(), control: eff })",
  "      } catch (e) {",
  "        return json(500, { ok: false, error: String((e && e.message) || e) })",
  "      }",
  "    }",
  "    if (url.pathname === '/api/control/import' && req.method === 'POST') {",
  "      try {",
  "        const body = JSON.parse(await readBody(req) || '{}')",
  "        const patch = body && body.control ? body.control : body",
  "        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {",
  "          return json(400, { ok: false, error: '需要 { control: {...} } 或直接一个对象' })",
  "        }",
  "        const r = writeControl(patch, { replace: !body.merge })",
  "        return json(200, { ok: true, written: r && r.written ? Object.keys(r.written).length : null, mode: body.merge ? 'merge' : 'replace' })",
  "      } catch (e) {",
  "        return json(500, { ok: false, error: String((e && e.message) || e) })",
  "      }",
  "    }",
  '',
].join('\n')

if (!s.includes('/api/control/export')) {
  s = s.replace(anchor, newRoutes + anchor)
  console.log('status-server: 已加 export / import 端点')
} else console.log('status-server: 已有端点')

writeFileSync(srv, s, 'utf8')

// ---------- 2) 检查 readControlFile / readBody / writeControl 是否都在作用域里 ----------
const hasRead = /function readControlFile|const readControlFile/.test(s)
const hasBody = /function readBody|const readBody/.test(s)
const hasWrite = /writeControl\s*[=(]/.test(s) || s.includes('writeControl(')
console.log('  依赖: readControlFile=' + hasRead + ' readBody=' + hasBody + ' writeControl=' + hasWrite)
