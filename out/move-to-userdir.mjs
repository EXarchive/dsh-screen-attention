import { readFileSync, writeFileSync } from 'node:fs'

// ---------- 1) index.js: RUNTIME_DIR 默认改到 ~/.dsh/screen-attention ----------
const idx = 'permission-plugin/lib/index.js'
let s = readFileSync(idx, 'utf8')
const before = s

const oldRuntime = `const RUNTIME_DIR = process.env.SA_RUNTIME_DIR || join(PACKAGE_ROOT, 'runtime')`
const newRuntime = `// 运行时产物落在**真实用户**的数据目录，不是插件源码目录。
// 为什么：源码目录是 git 工作区（不该混入截图/日志/登录态）；
// 而且删源码 / 换目录 / 多 profile 场景下，用户数据应该独立、可迁移。
// 位置：~/.dsh/screen-attention/（跟其它 DSH 插件一致）
// 覆盖：SA_RUNTIME_DIR
const RUNTIME_DIR = process.env.SA_RUNTIME_DIR || join(homedir(), '.dsh', 'screen-attention')`

if (s.includes(oldRuntime)) {
  s = s.replace(oldRuntime, newRuntime)
  console.log('  ok  RUNTIME_DIR -> ~/.dsh/screen-attention')
} else {
  console.log('  MISS RUNTIME_DIR 锚点')
}

// 确保 homedir 已导入
if (!/homedir/.test(s.split('\n').slice(0, 30).join('\n'))) {
  if (s.includes("from 'node:os'")) {
    s = s.replace(/import \{([^}]*)\} from 'node:os'/, (m, g) => `import {${g.trim().endsWith(',') ? g : g + ','} homedir } from 'node:os'`)
    console.log('  ok  homedir 加入 node:os 导入')
  } else {
    s = s.replace(/^(import .*\n)/, "$1import { homedir } from 'node:os'\n")
    console.log('  ok  新增 node:os 导入')
  }
}

writeFileSync(idx, s, 'utf8')

// ---------- 2) status-server.mjs: DIR 也改 ----------
const srv = 'permission-plugin/lib/status-server.mjs'
let t = readFileSync(srv, 'utf8')
const oldDir = /const DIR = [^\n]+/
if (oldDir.test(t)) {
  console.log('  当前 DIR: ' + t.match(oldDir)[0])
}
writeFileSync(srv, t, 'utf8')
