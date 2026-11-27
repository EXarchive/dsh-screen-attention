// 本地验证 lib/client.js 是否符合 DSH client module system 的 lazy-CJS factory 格式。
// 只提供最小 window.__ModuleLoader__ + 假 require，不启动浏览器。
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const requested = []
let loaded = null

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded = spec
      // 假 require：返回最小可用的 React 形状，记录被请求的模块名
      const mod = spec.factory((name) => {
        requested.push(name)
        if (name === 'react') {
          return {
            createElement: (...a) => ({ type: 'el', props: a }),
            useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
            useEffect: () => {},
            useCallback: (f) => f,
            Fragment: 'Fragment',
          }
        }
        return {}
      })
      loaded.moduleExports = mod
    },
  },
}

const file = resolve('permission-plugin/lib/client.js')
await import(pathToFileURL(file).href)

const ok = []
ok.push(['__ModuleLoader__.load 被调用', !!loaded])
ok.push(['id 是包名', loaded && loaded.id === 'dsh-screen-attention-perm'])
ok.push(['factory 是函数', loaded && typeof loaded.factory === 'function'])
const ex = loaded && loaded.moduleExports
ok.push(['exports.apply 是函数', ex && typeof ex.apply === 'function'])
ok.push(['exports.inject 是数组', ex && Array.isArray(ex.inject)])
ok.push(['inject 含 slots', ex && ex.inject.includes('slots')])
ok.push(['require 了 react', requested.includes('react')])

// 模拟调用 apply，验证 slot 注册参数
let registered = null
let injectedAs = null
if (ex && typeof ex.apply === 'function') {
  ex.apply({
    slots: {
      inject(name, fn) { injectedAs = injectedAs || []; injectedAs.push(name); fn() },
      register(opts, comp) {
        registered = registered || []; registered.push({ opts, comp })
      },
    },
  })
}
ok.push(['apply 用 slots.inject 包裹', Array.isArray(injectedAs) && injectedAs.length === 2])
ok.push(['apply 注册了 slot', !!registered])
ok.push(['注册了 main（面板正文）', registered && registered.some(r => r.opts.name === 'main' && r.opts.key === 'screen-attention')])
ok.push(['注册了 sidebar.panellist（左栏入口）', registered && registered.some(r => r.opts.name === 'sidebar.panellist' && r.opts.id === 'screen-attention')])
ok.push(['每处都提供了组件函数', registered && registered.every(r => typeof r.comp === 'function')])

let pass = true
for (const [name, cond] of ok) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name)
  if (!cond) pass = false
}
console.log('required modules:', JSON.stringify(requested))
console.log(pass ? '\nRESULT: PASS' : '\nRESULT: FAIL')
process.exit(pass ? 0 : 1)
