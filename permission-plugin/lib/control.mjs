/**
 * lib/control.mjs — 控制面（面板 ↔ 插件的双向开关）
 *
 * 现状的问题：状态是单向的（插件写 state.json → 面板只读渲染）。
 * 要让"面板上的开关"真的管用，必须有反方向：面板写 control.json → 插件读并生效。
 *
 * 设计要点：
 *   · 跨进程仍用文件（原子写 tmp+rename），插件侧按 mtime 缓存 300ms，不轮询不占 CPU
 *   · 所有键都有默认值；未知键忽略、缺失键用默认，面板加新开关不需要改插件
 *   · turbo = "最大速度、不计 token" 的总闸：它不直接改底层字段，而是在 effective() 里派生，
 *     这样关掉 turbo 能完整回到用户原来设的参数（不会被覆盖丢失）
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_CONTROLS = {
  version: 1,
  /** 最大速度：跳过本地模型、视觉流不限 token、注入即时唤醒 */
  turbo: false,
  localModel: { enabled: true, maxSpeed: false },
  vision: { budgetTokensPerMin: 6000, intervalMs: 3000, frames: 4, quality: 'low', onlyChanges: true },
  inject: { enabled: true, wake: false },
  // driver：走虚拟 HID 设备（HIDMaestro UMDF2 驱动）而不是 SendInput。
  // 默认关：装驱动需要管理员且会改设备管理器，不能默认动用户的机器。
  input: { uia: true, native: true, driver: false },
  overlay: { enabled: true, focusBox: true },
  // narrate：操作时让人知道 AI 在干什么。
  // beforeAction 默认开 —— 这是可观测性的底线：每次点/输入之前先说出来，
  // 人和录屏观众都能立刻发现「它要点错地方了」。
  // autoOnAction 默认关 —— 持续讲解每 6 秒跑一次 VLM，开销大，按需开。
  narrate: { beforeAction: true, autoOnAction: false },
  // enabled：答题模块（exam_* 13 个工具 / 6108 行）默认不加载。要恢复设 true 或 SA_EXAM=1。
  exam: { enabled: false, preferUia: true, bankWrite: true },
  guard: { requireIdleMs: 1500 },
};

const DEEP_MERGE = (base, patch) => {
  const out = Array.isArray(base) ? [...base] : { ...(base || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = DEEP_MERGE(out[k] && typeof out[k] === 'object' ? out[k] : {}, v);
    } else {
      out[k] = v;
    }
  }
  return out;
};

export function createControl({ dir, cacheMs = 300 } = {}) {
  const file = join(dir, 'control.json');
  let cache = null;
  let cacheAt = 0;
  let cacheMtime = 0;

  function raw() {
    try {
      if (!existsSync(file)) return DEEP_MERGE(DEFAULT_CONTROLS, {});
      const st = statSync(file);
      // mtime 相同**且**没过期才用缓存。
      // 只比 mtime 会漏读：面板连点两次开关可能落在同一毫秒，mtime 不变 → 插件永远读旧值（实测踩过）。
      if (cache && st.mtimeMs === cacheMtime && (Date.now() - cacheAt) < cacheMs) return cache;
      const j = JSON.parse(readFileSync(file, 'utf8'));
      cache = DEEP_MERGE(DEFAULT_CONTROLS, j);
      cacheMtime = st.mtimeMs;
      cacheAt = Date.now();
      return cache;
    } catch {
      return cache || DEEP_MERGE(DEFAULT_CONTROLS, {});
    }
  }

  /** 面板/工具写入（深合并），返回写入后的完整配置 */
  function write(patch) {
    const next = DEEP_MERGE(raw(), patch || {});
    next.version = Number(next.version) || 1;
    next.updatedAt = new Date().toISOString();
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = file + '.tmp';
      writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      renameSync(tmp, file);
      cache = next;
      cacheMtime = statSync(file).mtimeMs;
      cacheAt = Date.now();
    } catch { }
    return next;
  }

  function reset() {
    try { write(DEFAULT_CONTROLS); } catch { }
    return raw();
  }

  /**
   * 最终生效值（turbo 在这里派生，不污染用户设置）
   * turbo = 最大速度 / 不计 token：
   *   · 视觉流：不限预算、最小间隔、每轮都发（不等变化）、低清晰度换速度
   *   · 本地模型：maxSpeed=true（调用方据此跳过 VLM，直接 OCR/检测）
   *   · 注入：即时唤醒（steer），不再等下个 step
   */
  function effective() {
    const c = raw();
    const e = JSON.parse(JSON.stringify(c));
    if (c.turbo === true) {
      e.vision = {
        ...e.vision,
        budgetTokensPerMin: 0,      // 0 = 不限
        intervalMs: 800,
        frames: Math.min(6, Math.max(2, Number(e.vision.frames) || 4)),
        quality: 'low',
        onlyChanges: false,         // 每轮都发：速度优先
      };
      e.localModel = { ...e.localModel, enabled: false, maxSpeed: true };
      e.inject = { ...e.inject, enabled: true, wake: true };
    }
    e.derivedFromTurbo = c.turbo === true;
    return e;
  }

  /** 常用便捷读法 */
  const isOn = (path) => {
    let v = effective();
    for (const k of String(path).split('.')) v = v == null ? undefined : v[k];
    return v === true;
  };

  return { file, raw, write, reset, effective, isOn, _cacheAt: () => cacheAt };
}
