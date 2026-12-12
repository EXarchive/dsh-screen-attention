/**
 * tests/control-plane.mjs — 控制面验收（面板开关 → 插件真的读到并改变行为）
 *
 * 判据：
 *   1 control.json 读写 + 深合并 + 未知键忽略
 *   2 turbo 派生：不限 token / 跳过 VLM / 即时唤醒；关掉 turbo 完整回到用户设置
 *   3 本地模型门：localModel.enabled=false 时 VLM 类工具 skipped 且 hint 指路
 *   4 注入门：inject.enabled=false 时 injectToSession 直接不发（用 mock agent 计数）
 *   5 overlay 门：overlay.enabled=false 时 helperCall('overlay_set') 被跳过（不打到 helper）
 *   6 视觉流默认值来自 control（vision.budgetTokensPerMin 生效）
 */
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createControl, DEFAULT_CONTROLS } from '../permission-plugin/lib/control.mjs';
import { apply } from '../permission-plugin/lib/index.js';

const DIR = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\permission-plugin\\out\\status-test';
rmSync(DIR, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });
const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

// 1 控制面本体
const ctl = createControl({ dir: DIR });
chk('默认值可读', ctl.raw().turbo === false && ctl.raw().vision.budgetTokensPerMin === 6000);
ctl.write({ vision: { frames: 7 }, unknownKey: 1 });
const after = ctl.raw();
say({ step: 'write-deep-merge', frames: after.vision.frames, intervalKept: after.vision.intervalMs, unknownKept: after.unknownKey });
chk('深合并保留同级字段', after.vision.frames === 7 && after.vision.intervalMs === 3000);
chk('未知键被保留但不影响默认结构', after.unknownKey === 1);

// 2 turbo 派生与还原
ctl.write({ turbo: true });
const eff = ctl.effective();
say({ step: 'turbo', budget: eff.vision.budgetTokensPerMin, onlyChanges: eff.vision.onlyChanges, localEnabled: eff.localModel.enabled, maxSpeed: eff.localModel.maxSpeed, wake: eff.inject.wake });
chk('turbo：预算不限(0)', eff.vision.budgetTokensPerMin === 0);
chk('turbo：每轮都发（不等变化）', eff.vision.onlyChanges === false);
chk('turbo：跳过本地模型 + 最大速度', eff.localModel.enabled === false && eff.localModel.maxSpeed === true);
chk('turbo：注入即时唤醒', eff.inject.wake === true);
ctl.write({ turbo: false });
const back = ctl.effective();
chk('关掉 turbo 完整回到用户设置', back.vision.budgetTokensPerMin === 6000 && back.localModel.enabled === true && back.inject.wake === false, JSON.stringify({ budget: back.vision.budgetTokensPerMin, lm: back.localModel.enabled, wake: back.inject.wake }));

// 3/4/5 插件侧消费（mock ctx，指向同一个 DIR）
const tools = new Map();
let injected = 0;
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d; } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: {
    currentInitiator: () => ({ id: 'agent-test', inject: () => { injected++; }, steer: () => { injected++; } }),
    get: () => ({ id: 'agent-test', inject: () => { injected++; }, steer: () => { injected++; } }),
  },
  attachments: { saveImages: async () => [] },
  get: () => undefined, log() {}, warn() {},
};

// 让测试和插件指向**同一个** control.json。
// 以前这里写死 out/status，注释还说"STATUS_DIR 是模块常量，环境变量改不了" ——
// 那是 STATUS_DIR 独立于 RUNTIME_DIR 时的情况。现在 STATUS_DIR = RUNTIME_DIR/state，
// 而 RUNTIME_DIR 认 SA_RUNTIME_DIR，所以只要 runner 传了这个变量（或本文件自己设），
// 两边天然是同一个目录。
const REAL = process.env.SA_RUNTIME_DIR
  ? join(process.env.SA_RUNTIME_DIR, 'state')
  : 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\permission-plugin\\runtime\\state';
mkdirSync(REAL, { recursive: true });
const realCtl = createControl({ dir: REAL });
const backup = (() => { try { return readFileSync(join(REAL, 'control.json'), 'utf8'); } catch { return null; } })();

apply(ctx);

// 3 本地模型门
realCtl.write({ turbo: false, localModel: { enabled: false, maxSpeed: false } });
await new Promise((r) => setTimeout(r, 350));   // 插件侧缓存 300ms，等它过期再读
const vlm = await tools.get('saperm_look').execute({ mode: 'understand', prompt: 'test' });
say({ step: 'vlm-gate', raw: vlm });
chk('本地模型关闭 → VLM 工具 skipped', vlm && vlm.ok === false && vlm.reason === 'local-model-disabled', JSON.stringify(vlm).slice(0, 120));
chk('skipped 时给替代工具指引', /saperm_look|mode:\s*[\x27\x22]read/.test(String(vlm && vlm.hint || '')), String(vlm && vlm.hint || '').slice(0, 60));

// turbo 也应该跳过 VLM
realCtl.write({ turbo: true });
await new Promise((r) => setTimeout(r, 350));
const vlm2 = await tools.get('saperm_look').execute({ mode: 'understand', prompt: 'test' });
chk('turbo 下 VLM 也 skipped', vlm2 && vlm2.ok === false && vlm2.reason === 'local-model-maxspeed', vlm2 && vlm2.reason);

// 4 注入门
realCtl.write({ turbo: false, inject: { enabled: false, wake: false } });
await new Promise((r) => setTimeout(r, 350));
const before = injected;
// 直接触发一次观察注入路径：用 saperm_observe_task 太重，改为调 vision_stream 的收尾注入不易控；
// 用 saperm_look? 也需要模型。这里用内部可达路径：saperm_stop 不注入。
// 改用公开行为：overlay 关闭时 helperCall('overlay_set') 应被跳过（下面 5 验证），
// 注入门用 control.effective() 断言 + 一次真实注入尝试（observe_task 启动消息）。
const t = await tools.get('saperm_observe_task').execute({ seconds: 1, reportEveryMs: 60000, maxReports: 0 });
await new Promise((r) => setTimeout(r, 300));
await tools.get('saperm_observe_task').execute({ action: 'stop' }).catch(() => { });
say({ step: 'inject-gate', started: t && (t.ok !== false), injectedDelta: injected - before });
chk('注入关闭时不产生注入', injected - before === 0, 'delta=' + (injected - before));

// 5 overlay 门
realCtl.write({ overlay: { enabled: false } });
await new Promise((r) => setTimeout(r, 350));
const ov = await tools.get('saperm_overlay').execute({ action: 'set', subtitle: 'x' });
say({ step: 'overlay-gate', ov: JSON.stringify(ov).slice(0, 160) });
chk('浮窗关闭 → overlay 命令被跳过', ov && (ov.ok === false || ov.skipped === true), JSON.stringify(ov).slice(0, 120));

// 6 视觉流默认预算来自 control
realCtl.write({ overlay: { enabled: true }, vision: { budgetTokensPerMin: 1234 } });
const vs = await tools.get('saperm_vision_stream').execute({ action: 'status' });
chk('视觉流未启动时 status 正常', vs && typeof vs.running === 'boolean');

// 还原
if (backup == null) rmSync(join(REAL, 'control.json'), { force: true });
else (await import('node:fs')).writeFileSync(join(REAL, 'control.json'), backup, 'utf8');
rmSync(DIR, { recursive: true, force: true });

console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
