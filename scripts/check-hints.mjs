// 盘点：哪些工具的 description 缺"下一步"引导（C5 成功路径提示）
import fs from 'node:fs'

const mod = await import('file:///C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/index.js')
const tools = new Map()
mod.apply({
  tools: { register(d) { tools.set(d.name, d); return d } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  attachments: { saveImages: async () => [] },
  get() { return undefined },
  log() {}, warn() {},
})

const HINT_RE = /下一步|之后|接着|再用|然后|随后|可以再|若.*失败|失败.*用|配合/
const names = [...tools.keys()]
const missing = []
const ok = []
for (const n of names) {
  const d = String((tools.get(n) || {}).description || '')
  if (HINT_RE.test(d)) ok.push(n)
  else missing.push({ name: n, len: d.length, head: d.slice(0, 60) })
}

console.log('总工具:', names.length)
console.log('有下一步引导:', ok.length)
console.log('缺失:', missing.length)
console.log('')
for (const m of missing) console.log('  ' + m.name + '  (' + m.len + '字)  ' + m.head)
process.exit(0)
