// 提取当前 workspace 所有会话的用户消息（.zstd 多帧解压）。
// 用途：核对历史里说过但没做的计划。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { decompressAll } from './zstd-multiframe.mjs'

const BASE = path.join(os.homedir(), '.dsh', 'sessions')
const hit = fs.readdirSync(BASE).find((n) => n.startsWith('--C-Users-Administrator-PycharmProjects'))
if (!hit) {
  console.error('找不到当前 workspace 的会话目录')
  process.exit(1)
}
const ROOT = path.join(BASE, hit)

const files = []
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (/\.zstd$/i.test(e.name)) files.push(p)
  }
}
walk(ROOT)
// 新的在前
files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)

const SKIP_RE = /^(<system-reminder|The following workspace instructions|Instructions from:)/i
const pick = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n')
}

let sessionNo = 0
let totalMsgs = 0
const out = []
for (const f of files) {
  let all
  try {
    all = decompressAll(fs.readFileSync(f))
  } catch (e) {
    out.push('!! 解压失败 ' + path.basename(path.dirname(f)) + ': ' + e.message)
    continue
  }
  const lines = all.toString('utf8').split('\n').filter(Boolean)
  const msgs = []
  let createdAt = null
  for (const ln of lines) {
    let ev
    try { ev = JSON.parse(ln) } catch { continue }
    if (ev.type === 'session' && ev.createdAt) createdAt = ev.createdAt
    if (ev.type !== 'user/message') continue
    const t = pick(ev.data && ev.data.content).trim()
    if (!t || t.length < 2 || SKIP_RE.test(t)) continue
    msgs.push(t)
  }
  if (!msgs.length) continue
  sessionNo++
  totalMsgs += msgs.length
  const sid = path.basename(path.dirname(f)).replace(/^session-/, '').slice(0, 8)
  const when = createdAt ? new Date(createdAt).toLocaleString('zh-CN', { hour12: false }) : '?'
  out.push('')
  out.push('━━━ #' + sessionNo + '  ' + sid + '  ' + when + '  (' + msgs.length + ' 条)')
  for (const m of msgs) {
    const one = m.replace(/\s+/g, ' ').trim()
    out.push('  · ' + (one.length > 180 ? one.slice(0, 180) + '…' : one))
  }
}
out.unshift('会话数: ' + sessionNo + '   用户消息: ' + totalMsgs + '   (目录 ' + hit + ')')
console.log(out.join('\n'))
process.exit(0)
