// 检查 CTL_SCHEMA 里每一项在插件代码里是否真的被读取。
// "开关能用" = ① 面板能写 ② 插件读得到 ③ 读到后有行为。这里查 ②③ 的静态证据。
import fs from 'node:fs'

const schemaSrc = fs.readFileSync('permission-plugin/lib/status-server.mjs', 'utf8')
const m = schemaSrc.match(/const CTL_SCHEMA = \[([\s\S]*?)\n\];/)
if (!m) {
  console.error('找不到 CTL_SCHEMA')
  process.exit(1)
}
const paths = [...m[1].matchAll(/path:\s*'([^']+)'/g)].map((x) => x[1])

// 读插件的全部分支（index.js + 各模块）
const codeFiles = fs.readdirSync('permission-plugin/lib')
  .filter((f) => f.endsWith('.js') || f.endsWith('.mjs'))
  .filter((f) => f !== 'status-server.mjs') // 面板自身不算消费者
const code = codeFiles.map((f) => fs.readFileSync('permission-plugin/lib/' + f, 'utf8')).join('\n')

console.log('CTL_SCHEMA 项数:', paths.length)
const dead = []
const alive = []
for (const p of paths) {
  // 常见读取形态：isOn('a.b') / effective().a.b / c.a.b / control.a.b / eff.a.b
  const leaf = p.split('.').pop()
  const parent = p.split('.').slice(0, -1).join('.')
  const patterns = [
    `isOn('${p}')`,
    `isOn("${p}")`,
    new RegExp(`effective\\(\\)[\\s\\S]{0,40}${leaf}`),
    new RegExp(`\\b${parent ? parent.replace(/\./g, '\\.') : leaf}\\b[\\s\\S]{0,30}\\b${leaf}\\b`),
    new RegExp(`\\.${leaf}\\b`),
  ]
  const hit = patterns.some((pat) => (typeof pat === 'string' ? code.includes(pat) : pat.test(code)))
  if (hit) alive.push(p)
  else dead.push(p)
}

console.log('\n有消费点:', alive.length)
for (const p of alive) console.log('  ✓ ' + p)
console.log('\n**没有消费点（可能是死开关）**:', dead.length)
for (const p of dead) console.log('  ✗ ' + p)
