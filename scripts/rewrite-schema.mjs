// 重写 CTL_SCHEMA：性能三项合成一个档位滑块 + 全部说明重写得更具体。
// 两份定义（Node 顶层 / PAGE 模板）同时替换，避免漂移。
import fs from 'node:fs'

const p = 'permission-plugin/lib/status-server.mjs'
let s = fs.readFileSync(p, 'utf8')

const NEW = `const CTL_SCHEMA = [
  // 性能：三个 bool 其实是同一条降级链，用档位滑块表达才看得懂。
  // levels 里 set 的字段直接写进配置（turbo / localModel.*），UI 不再单独列这三项。
  { path: 'perf', type: 'level', label: '性能档位',
    desc: '要不要花 10 秒让本地模型看懂画面。极速只截图+OCR（最快最省）；完整允许 VLM（最准）。',
    levels: [
      { value: 0, name: '极速', sub: '只截图 + OCR，零 VLM', set: { turbo: true, 'localModel.enabled': true, 'localModel.maxSpeed': true } },
      { value: 1, name: '快速', sub: '关 VLM，其他照常', set: { turbo: false, 'localModel.enabled': true, 'localModel.maxSpeed': true } },
      { value: 2, name: '完整', sub: '允许 VLM 理解画面', set: { turbo: false, 'localModel.enabled': true, 'localModel.maxSpeed': false } },
    ] },

  { path: 'vision.budgetTokensPerMin', type: 'num', label: '视觉流 token 预算',
    desc: '每分钟最多为「持续看图」花多少图片 token。用完就自动缩图降级，不会突然中断。', min: 0, max: 60000, step: 500, unit: 'tok/min' },
  { path: 'vision.intervalMs', type: 'num', label: '采样间隔',
    desc: '多久抓一次屏幕。800ms 适合盯动画/进度条，5000ms 以上适合看长文档；静止画面会自动跳过不花 token。', min: 800, max: 60000, step: 100, unit: 'ms' },
  { path: 'vision.frames', type: 'num', label: '每次拼帧数',
    desc: '一次发几张帧拼成网格图。看图 token 不随张数线性涨，所以宁可多留一帧——漏掉变化的那一帧才是真贵。', min: 1, max: 12, step: 1, unit: '帧' },
  { path: 'vision.quality', type: 'sel', label: '图片清晰度',
    desc: '单帧分辨率与 token 的折中：low≈242 / standard≈370 / high≈590 / ultra≈820 token。验收细节（数字、细小控件）至少用 high。',
    options: ['low', 'standard', 'high', 'ultra'] },
  { path: 'vision.onlyChanges', type: 'bool', label: '静默跳过静止画面',
    desc: '画面没变就不发图。关掉后会按采样间隔一直发同一张，纯烧 token。', },

  { path: 'inject.enabled', type: 'bool', label: '允许插件主动发消息',
    desc: '允许我把「看到的变化」「答题结果」这类事件塞进当前会话。关掉后只能等你来问。' },
  { path: 'inject.wake', type: 'bool', label: '注入时打断当前回合',
    desc: '开：事件一到立刻打断我在做的事。关：排队等我这一轮结束再送达（更礼貌，但慢）。' },

  { path: 'input.uia', type: 'bool', label: 'UIA 后台点击',
    desc: '通过无障碍接口直接触发按钮，鼠标不动、窗口不用在前台。缺点：部分应用（Electron/WinUI）暴露了控件却不响应，试了没反应就用原生鼠标。' },
  { path: 'input.native', type: 'bool', label: '原生鼠标 (SendInput)',
    desc: '最通用的软件注入。会被游戏、远程桌面、严格 Raw Input 应用和反作弊直接过滤掉。' },
  { path: 'input.driver', type: 'bool', label: '虚拟 HID 硬件设备',
    desc: '在设备管理器里建出真实键鼠，注入走硬件层，和真人操作在系统看来一样。需要装驱动，失败会自动回退到原生鼠标。' },

  { path: 'overlay.enabled', type: 'bool', label: '屏幕浮窗',
    desc: '在屏幕上开一个小窗显示我正在看什么。不影响你的操作，可以用它验证我有没有看错地方。' },
  { path: 'overlay.focusBox', type: 'bool', label: '浮窗里画焦点框',
    desc: '把当前注意力区域用红框标出来。配合浮窗用，单开没意义。' },

  { path: 'guard.requireIdleMs', type: 'num', label: '抢输入前的空闲门槛',
    desc: '你要这么久没碰键鼠，我才允许自动动鼠标。设太小会和你抢鼠标——正在用电脑时至少 1500ms。', min: 0, max: 10000, step: 100, unit: 'ms' },
];`

const replaced = s.replace(/const CTL_SCHEMA = \[[\s\S]*?\n\];/g, NEW)
if (replaced === s) {
  console.error('没匹配到 CTL_SCHEMA')
  process.exit(1)
}
fs.writeFileSync(p, replaced)
const n = (replaced.match(/const CTL_SCHEMA/g) || []).length
console.log('替换了', n, '处 CTL_SCHEMA')
console.log('desc 条数:', (replaced.match(/desc: /g) || []).length)
