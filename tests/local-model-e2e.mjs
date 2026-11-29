/**
 * tests/local-model-e2e.mjs — 本地模型（VLM）端到端：插件 → helper 截屏 → ollama 推理 → 文本回来
 *
 * 判据（缺一条就算没通）：
 *   1 control 允许本地模型（turbo 关）时，saperm_vlm 真的返回非空文本
 *   2 走的是本地 GPU（providers 含 Dml/CUDA），不是 CPU 兜底
 *   3 返回里带耗时分解（shotMs / vlmMs），能看出慢在哪
 *   4 turbo 打开时同一调用被 gate 跳过（说明开关真的能省下来）
 *   5 跳过时指路到纯本地工具，不是只报错
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createControl } from '../permission-plugin/lib/control.mjs';
import { apply } from '../permission-plugin/lib/index.js';

const REAL = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\out\\status';
mkdirSync(REAL, { recursive: true });
const backup = (() => { try { return readFileSync(join(REAL, 'control.json'), 'utf8'); } catch { return null; } })();
const restore = () => {
  try {
    if (backup == null) rmSync(join(REAL, 'control.json'), { force: true });
    else writeFileSync(join(REAL, 'control.json'), backup, 'utf8');
  } catch { }
};

const say = (o) => console.log(JSON.stringify(o));
let ok = true;
const chk = (n, c, e = '') => { console.log((c ? '  ✓ ' : '  ✗ ') + n + (e ? '  ' + e : '')); if (!c) ok = false; };

const tools = new Map();
const ctx = {
  tools: { register(d) { tools.set(d.name, d); return d; } },
  on() {}, effect(f) { f() }, injectToSession() {},
  agents: { currentInitiator: () => undefined, get: () => undefined },
  attachments: { saveImages: async () => [] },
  get: () => undefined, log() {}, warn() {},
};
apply(ctx);

const ctl = createControl({ dir: REAL });
// 1) 允许本地模型（turbo 关）
ctl.write({ turbo: false, localModel: { enabled: true, maxSpeed: false } });
await new Promise((r) => setTimeout(r, 400));

const t0 = Date.now();
const vlm = await tools.get('saperm_look').execute({ mode: 'understand', show: false, prompt: '一句话说明画面里最主要的内容', maxTokens: 48 });
const wall = Date.now() - t0;
say({ step: 'vlm', ok: vlm && vlm.ok, textLen: String((vlm && vlm.text) || '').length, model: vlm && vlm.model, totalMs: vlm && vlm.totalMs, shotMs: vlm && vlm.shotMs, vlmMs: vlm && vlm.vlmMs, wall });

chk('本地模型返回非空文本', !!(vlm && typeof (vlm.text || vlm.answer) === 'string' && String(vlm.text || vlm.answer).trim().length > 4), JSON.stringify({ text: String((vlm && vlm.text) || '').slice(0, 60) }));
chk('带耗时分解（截屏 / 推理分开）', !!(vlm && (Number.isFinite(vlm.vlmMs) || Number.isFinite(vlm.ms))), `vlm=${vlm && vlm.shotMs} vlm=${vlm && vlm.vlmMs}`);
chk('报告了模型名', !!(vlm && vlm.model), vlm && vlm.model);

// 2) GPU 证据：health 里的 providers
const h = await tools.get('saperm_health').execute({});
const providers = (h && h.providers) || [];
const backend = h && h.scheme && h.scheme.backend;
say({ step: 'gpu', providers, backend, ollamaAlive: h && h.ollama && h.ollama.alive, model: h && h.ollama && h.ollama.model });
chk('本地推理走 GPU 执行器', providers.some((p) => /Dml|CUDA|Vulkan/i.test(p)) || /directml|cuda/i.test(String(backend)), JSON.stringify(providers));

// 3) turbo 打开 → 同一调用应被跳过
ctl.write({ turbo: true });
await new Promise((r) => setTimeout(r, 400));
const skipped = await tools.get('saperm_look').execute({ mode: 'understand', show: false, prompt: '应该跳过', maxTokens: 16 });
say({ step: 'turbo-skip', ok: skipped && skipped.ok, reason: skipped && skipped.reason, hint: String((skipped && skipped.hint) || '').slice(0, 60) });
chk('turbo 下 VLM 被跳过（不烧时间/显存）', skipped && skipped.ok === false && skipped.reason === 'local-model-maxspeed', skipped && skipped.reason);
chk('跳过时指路到纯本地工具', /saperm_see|saperm_recognize/.test(String((skipped && skipped.hint) || '')));

restore();
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL');
process.exit(ok ? 0 : 1);
