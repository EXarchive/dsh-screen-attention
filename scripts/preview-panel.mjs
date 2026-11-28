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
// 白名单漏标签就会静默不渲染（em 漏了导致选块的小字说明消失，排查了半天）
const HTML_TAGS = new Set(['div', 'span', 'button', 'input', 'select', 'option', 'svg', 'path', 'rect', 'small', 'i', 'b', 'em', 'u', 'strong', 'label', 'br', 'hr', 'p'])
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
let fakeSchema = { ok: true, updatedAt: new Date().toISOString(), controls: [], values: {} }
try {
  const r = await fetch('http://127.0.0.1:9333/api/schema', { signal: AbortSignal.timeout(1500) })
  fakeSchema = await r.json()
  console.log('预览用真实 schema：', fakeSchema.controls.length, '项')
} catch {
  console.log('服务没在跑，用空 schema')
}const fakeState = {
  helper: { online: true },
  guard: { hid: { ready: true, keyboard: 'hp-usb-keyboard', mouse: 'logitech-usb-optical-mouse' } },
  recent: [
    { at: '2026-11-27T12:03:45Z', name: 'saperm_look', ms: 412, ok: true },
    { at: '2026-11-27T12:03:41Z', name: 'saperm_click', ms: 511, ok: true },
    { at: '2026-11-27T12:03:38Z', name: 'saperm_invoke', ms: 88, ok: false },
    { at: '2026-11-27T12:03:33Z', name: 'saperm_preflight', ms: 205, ok: true },
    { at: '2026-11-27T12:03:29Z', name: 'saperm_stroke', ms: 1902, ok: true },
  ],
}

// ── 假 React 实现 ──
let stateIdx = 0
const fakeReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.length === 1 ? children[0] : children.length ? children : undefined },
  }),
  useState: (init) => {
    // 用一个简单的按调用顺序注入表：前两个是 schema/state，其余用组件自己的初始值。
    // 之前是固定 [schema,state,null,false,0] 序列，组件一加 state 就错位
    // （evFilter 拿到 null -> toLowerCase 报错）。
    const inject = [fakeSchema, fakeState]
    const v = stateIdx < inject.length ? inject[stateIdx] : init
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
  .wrap{width:100%;padding:0}
${css}
</style></head>
<body><div class="wrap">${body}</div></body></html>`

fs.writeFileSync('out/preview-panel.html', html)
console.log('已生成 out/preview-panel.html')
console.log('节点数约:', (body.match(/</g) || []).length)
