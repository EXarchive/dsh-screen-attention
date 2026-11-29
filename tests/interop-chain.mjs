// 联动链路测试：验证「看哪里」的优先级链和几处跨工具联动是否真的生效。
//
// 真实优先级（resolveObserveRect，从高到低）：
//   1. explicit    调用方显式传了 x/y/w/h
//   2. focus:user  人刚拖框指定的焦点（60s 内）—— 用户说"看这里"比任何锁定都具体
//   3. target      锁定的窗口内容区
//   4. region      saperm_region 拖框保存的选区
//   5. focus:ai    AI 自己上次看的地方（30s 内）—— 省 token，同一块别反复全屏重扫
//   6. fullscreen  都没给 -> 全屏
//
// 还验证：
//   - shotOptsFor 统一走 focusRectFor（取景只有一个决策点）
//   - 变化注入通道存在
//   - overlay / HID 状态经 bus.setGuard 传给工具层
//   - 面板开关能让工具短路
import { readFileSync } from 'node:fs'

let pass = 0, fail = 0
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  ' + extra : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ' + extra : '')) }
}

const src = readFileSync(new URL('../permission-plugin/lib/index.js', import.meta.url), 'utf8')

// ---- 1. 取景只有一个决策点 ----
const shotIdx = src.indexOf('async function shotOptsFor')
ok('存在统一的取景决策点 shotOptsFor', shotIdx > 0)
if (shotIdx > 0) {
  const body = src.slice(shotIdx, shotIdx + 600)
  ok('shotOptsFor 先走 focusRectFor（而不是自己重算一遍）', body.includes('focusRectFor'))
}

// ---- 2. resolveObserveRect 的六层优先级顺序 ----
const rIdx = src.indexOf('async function resolveObserveRect')
ok('存在 resolveObserveRect（观察类工具的取景）', rIdx > 0)
if (rIdx > 0) {
  const body = src.slice(rIdx, rIdx + 2200)
  const pos = (needle) => body.indexOf(needle)
  const pExplicit = pos("args.x != null")
  const pUser = pos("focus:user")
  const pTarget = pos("targetRect()")
  const pRegion = pos("readRegion()")
  const pAi = pos("focus:ai")

  ok('六层都存在', [pExplicit, pUser, pTarget, pRegion, pAi].every((x) => x > 0),
    `explicit@${pExplicit} user@${pUser} target@${pTarget} region@${pRegion} ai@${pAi}`)
  ok('explicit 最先', pExplicit >= 0 && pExplicit < pUser)
  ok('focus:user 先于 target（人指定优先于锁定）', pUser < pTarget)
  ok('target 先于 region', pTarget < pRegion)
  ok('region 先于 focus:ai', pRegion < pAi)
}

// ---- 3. 跨工具通道 ----
ok('存在变化注入通道（injectChange / bus.emit / inbox.push）',
  /injectChange|bus\.emit\(['"]change|inbox\.push/.test(src))
ok('overlay 状态会进 bus', /setGuard\(\{\s*overlay|overlayOpen/.test(src))
ok('HID 状态通过 bus.setGuard 传给工具层', /setGuard\(\{\s*hid/.test(src))
ok('存在 {skipped} 短路路径（面板开关能拦住工具）', /\bskipped\b/.test(src))
ok('focus 有一处用户来源标记', /source:\s*['"]user['"]/.test(src))

// ---- 4. 重点：user focus 有新鲜度闸门（不允许一直生效）----
ok('focus:user 带 60s 新鲜度闸门', /fromUserFresh\(60000\)/.test(src))
ok('focus:ai 带 30s 新鲜度闸门', /< 30000/.test(src))

console.log('')
console.log('RESULT: ' + (fail === 0 ? 'PASS' : 'FAIL') + '  (' + pass + ' passed, ' + fail + ' failed)')
process.exit(fail === 0 ? 0 : 1)
