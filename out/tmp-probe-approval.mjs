// 最小复现：为什么 ask 策略下 pre-execute 返回 next 而不是 ask
const mod = await import('file:///C:/Users/Administrator/PycharmProjects/dsh-screen-attention/permission-plugin/lib/index.js')

let policy = 'ask'
const approvalMock = {
  config: { policy: 'ask' },
  effectivePolicy: () => policy,
}
const tools = new Map()
const hooks = {}
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d } },
  on(ev, fn) { hooks[ev] = fn },
  effect(fn) { fn() },
  get(name) { return name === 'approval' ? approvalMock : undefined },
  agents: { currentInitiator: () => ({ id: 'a1', session: {} }), get: () => ({ id: 'a1', session: {} }) },
  log() {}, warn() {},
}
mod.apply(ctx)
await new Promise((r) => setTimeout(r, 800))

console.log('hooks keys:', Object.keys(hooks).join(','))
console.log('pre 源码前 200 字:', String(hooks['tools/pre-execute']).slice(0, 200).replace(/\s+/g, ' '))
const pre = hooks['tools/pre-execute']
const next = () => ({ kind: 'next' })

policy = 'ask'
const P = { id: 'a2', session: {} }
const r1 = pre({ name: 'saperm_click', agent: P }, next)
console.log('policy=ask, a2 首次 click ->', JSON.stringify(r1))

policy = 'never'
const r2 = pre({ name: 'saperm_click', agent: { id: 'a3', session: {} } }, next)
console.log('policy=never, a3 首次 click ->', JSON.stringify(r2))

// 检查插件的 approvalPolicyOf 到底看到什么
policy = 'ask'
const st = await tools.get('saperm_status').execute({})
console.log('status.approvalPolicy ->', st.approvalPolicy)

// 直接验证 mock 被读到的值
console.log('effectivePolicy({}) ->', approvalMock.effectivePolicy({}))
process.exit(0)
