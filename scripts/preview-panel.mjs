// 把 client.js 的面板离线渲染成 HTML，用于本地预览视觉效果。
// 假 React：createElement → HTML 字符串；useState 给固定值；useEffect 不执行。
// 不启动浏览器、不连服务，纯静态，便于肉眼检查排版/配色/层级。
import fs from 'node:fs'

let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) { loaded = spec },
  },
}

// ── 假 React ──
const HTML_TAGS = new Set(['div', 'span', 'button', 'input', 'select', 'option', 'svg', 'path', 'rect', 'small', 'i', 'b'])
function render(node) {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(render).join('')
  const { type, props } = node
  if (typeof type === 'function') return render(type(props || {}))
  if (!HTML_TAGS.has(type)) return ''
  const { children, ...rest } = props || {}
  const attrs = Object.entries(rest)
    .filter(([k]) => !/^on[A-Z]/.test(k) && k !== 'dangerouslySetInnerHTML')
    .map(([k, v]) => {
      if (v == null || v === false) return ''
      if (k === 'className') return ` class="${v}"`
      if (k === 'style') return ''
      if (k === 'role' || k.startsWith('aria-') || k === 'title') return ` ${k}="${v}"`
      return ` ${k}="${v}"`
    })
    .join('')
  const selfClose = ['input', 'path', 'rect'].includes(type) && !children
  if (selfClose) return `<${type}${attrs}>`
  return `<${type}${attrs}>${render(children)}</${type}>`
}

// ── 假数据（贴近真实 schema/state 形状）──
const fakeSchema = {
  ok: true,
  updatedAt: new Date().toISOString(),
  controls: [
    { path: 'turbo', type: 'bool', label: '最大速度 / 不计 token' },
    { path: 'localModel.enabled', type: 'bool', label: '启用本地模型 (VLM)' },
    { path: 'localModel.maxSpeed', type: 'bool', label: '只看速度（跳过 VLM）' },
    { path: 'vision.budgetTokensPerMin', type: 'num', label: '视觉流预算 token/分', min: 0, max: 60000, step: 500 },
    { path: 'vision.intervalMs', type: 'num', label: '视觉流间隔 ms', min: 800, max: 60000, step: 100 },
    { path: 'vision.frames', type: 'num', label: '每次拼帧数', min: 1, max: 12, step: 1 },
    { path: 'vision.quality', type: 'sel', label: '清晰度', options: ['low', 'standard', 'high', 'ultra'] },
    { path: 'vision.onlyChanges', type: 'bool', label: '只在有变化时发图' },
    { path: 'inject.enabled', type: 'bool', label: '允许自动注入会话' },
    { path: 'inject.wake', type: 'bool', label: '注入立刻唤醒（打断）' },
    { path: 'input.uia', type: 'bool', label: '允许 UIA 后台点击' },
    { path: 'input.native', type: 'bool', label: '允许原生鼠标 (SendInput)' },
    { path: 'input.driver', type: 'bool', label: '走虚拟 HID 设备（需装驱动）' },
    { path: 'overlay.enabled', type: 'bool', label: '显示浮窗' },
    { path: 'overlay.focusBox', type: 'bool', label: '画焦点红框' },
    { path: 'guard.requireIdleMs', type: 'num', label: '用户空闲阈值 ms', min: 0, max: 10000, step: 100 },
  ],
  values: {
    turbo: true,
    localModel: { enabled: true, maxSpeed: false },
    vision: { budgetTokensPerMin: 6000, intervalMs: 3000, frames: 4, quality: 'high', onlyChanges: true },
    inject: { enabled: true, wake: false },
    input: { uia: false, native: true, driver: true },
    overlay: { enabled: false, focusBox: false },
    guard: { requireIdleMs: 1500 },
  },
}
const fakeState = {
  helper: { online: true },
  guard: { hid: { ready: true, keyboard: 'hp-usb-keyboard', mouse: 'logitech-usb-optical-mouse' } },
  recent: [{ name: 'saperm_click', ms: 511, ok: true }],
}

// ── 假 React 实现 ──
let stateIdx = 0
const fakeReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.length === 1 ? children[0] : children.length ? children : undefined },
  }),
  useState: (init) => {
    // 依次给：schema / state / err / busy / tick
    const seq = [fakeSchema, fakeState, null, false, 0]
    const v = seq[stateIdx % seq.length]
    stateIdx++
    return [v, () => {}]
  },
  useEffect: () => {},
  useCallback: (fn) => fn,
  Fragment: 'div',
}

// 载入真实 client.js，拿到 apply
await import('../permission-plugin/lib/client.js')
if (!loaded) {
  console.error('client.js 没有调用 __ModuleLoader__.load')
  process.exit(1)
}
const ex = loaded.factory((name) => {
  if (name === 'react') return fakeReact
  return {}
})

// 抓 main 的组件
let pageComp = null
ex.apply({
  slots: {
    inject: (name, fn) => fn(),
    register: (opts, comp) => {
      if (opts.name === 'main') pageComp = comp
    },
  },
})
if (!pageComp) {
  console.error('没有注册 main 面板')
  process.exit(1)
}

stateIdx = 0
const body = render(pageComp({}))

// CSS 从 client.js 里抽出来（同一份，避免预览和真实样式漂移）
const src = fs.readFileSync('permission-plugin/lib/client.js', 'utf8')
const cssMatch = src.match(/const CSS = `([\s\S]*?)`\n/)
const css = cssMatch ? cssMatch[1] : ''

const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>屏幕插件 · 面板预览</title>
<style>
  html,body{margin:0;padding:0;background:#14161c;color:#e6e8ee}
  body{display:flex;justify-content:center;min-height:100vh}
  .wrap{width:100%;max-width:820px;padding:10px 0 40px}
${css}
</style></head>
<body><div class="wrap">${body}</div></body></html>`

fs.writeFileSync('out/preview-panel.html', html)
console.log('已生成 out/preview-panel.html')
console.log('节点数约:', (body.match(/</g) || []).length)
