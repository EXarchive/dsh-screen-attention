/**
 * core/gui.mjs — 桌面软件路线（模板驱动）：屏幕解析 + 动作计划
 *
 * 为什么要这条路：考试/答题不全是网页。客户端考试程序、没有 CDP 的桌面应用、
 * 老式 Flash / ActiveX 壳，拿不到 DOM，只能"看屏幕 + 点鼠标敲键盘"。
 * 屏幕感知与输入注入由宿主插件 dsh-screen-attention（saperm_*）提供；
 * **本模块自己不注入任何输入**，只把"该点哪里、该按什么"算成动作计划（steps），
 * 由上层 agent 用 saperm_click / saperm_hotkey / saperm_type 执行。
 * 这么切的两个理由：注入动作可以被审计/复述（谁点了哪、为什么点），
 * 以及"算计划"和"做动作"分开后，算错了不会先把界面点乱。
 *
 * ── 两条历史事故，直接写成这里的硬约束 ───────────────────────────────
 * 事故 A「脚本坏了自己不知道」：OCR 区域配错 / 模板锚点不匹配时，同一道题被
 *   重复识别几十次，脚本把「60 题」原样上报，人以为整卷都读到了，实际只读到一题。
 *   → 解析结果必须能自证伪：题数 0、题干空、选项 < 2、相邻题题干完全相同，
 *     一律进 anomalies 并让 ok=false（真正的判定在 adapters/generic-desktop.mjs
 *     的 read 里，本文件的 parse 只负责把可疑点挑出来）。
 * 事故 B「瞎点」：模板没标定坐标时，脚本按占位 0,0 去点，等于点屏幕左上角，
 *   把界面点乱（严重时点到关闭 / 交卷按钮，不可逆）。
 *   → planAnswer 里坐标缺失或仍是占位 (0,0) 一律 ok:false，并在 missing 里
 *     说清缺哪个选项的坐标、为什么缺，**绝不返回"半个计划"**让上层去补。
 *
 * ── 坐标系 ────────────────────────────────────────────────────────────
 * template.regions、template.optionSlots、OCR 返回的行，默认都按
 * **屏幕绝对坐标**理解（saperm_view / saperm_locate / saperm_vision 返回的
 * 就是屏幕坐标，planAnswer 产出的 x/y 因此可以直接喂给 saperm_click）。
 * 如果你手里是"窗口内相对坐标"：构造时传 coords:'window'，并把
 * screenshot.rect（这个窗口在屏幕上的位置）一起给出来，本类会把偏移加回去。
 *
 * ── 模板是可加字段的 JSON，改模板不用改代码 ──────────────────────────
 * 见 BUILTIN_TEMPLATES 与 loadTemplate/validateTemplate 的字段说明。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

// ── 判断题词表 ────────────────────────────────────────────────────────
// 各家客户端的判断题写法：按键用 1/2、选项写 对/错、有的写 √/×、有的写 true/false。
// 这里只做"认出它是判断题的答案"，真正点哪里仍由模板 / OCR 坐标决定。
const JUDGE_TRUE_TOKENS = ['true', 't', '1', 'y', 'yes', '对', '正确', '√', '是', '√'];
const JUDGE_FALSE_TOKENS = ['false', 'f', '0', 'n', 'no', '错', '错误', '×', 'x', '否'];

// 判断题"整行就是这个词"用的正则（模板没给 patterns.judge 时的兜底）
const JUDGE_LINE_RE = /^(对|错|正确|错误|√|×|true|false|t|f)$/i;

/**
 * 取行的矩形。OCR 返回的字段各家不一样：{x,y,w,h} / {left,top,width,height} /
 * 嵌套 {rect:{...}}，这里统一成 {x,y,w,h}，缺的补 0（缺坐标会在 planAnswer 里露出来）。
 */
function numOf(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/** 选项字母归一：'b.' / 'B、' / 'b ' → 'B'；非 A-H 一律返回 '' */
function normKey(s) {
  const m = String(s == null ? '' : s).toUpperCase().match(/[A-H]/g);
  return m ? [...new Set(m)].sort().join('') : '';
}

/** 词元归一：小写 + 去掉空白与常见标点，用来比对 对/错、true/false 这类词 */
function normToken(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s.、．，,。:：;；!！?？"'“”‘’()（）[\]【】]/g, '')
    .trim();
}

function asStrArray(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(x => String(x)).filter(x => x !== '');
  return [String(v)];
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

/** 模板里的 patterns 允许写正则字符串，也允许代码里直接给 RegExp */
export function toReg(v) {
  if (v instanceof RegExp) {
    const flags = v.flags.replace(/[gy]/g, '');
    return new RegExp(v.source, flags);
  }
  return new RegExp(String(v), 'i');
}

/** 编译模板的四类锚点；坏正则在这里就炸，别等到解析时安静地什么都不匹配 */
function compilePatterns(patterns = {}) {
  const out = { qno: null, option: null, judge: null, current: null };
  for (const k of ['qno', 'option', 'judge', 'current']) {
    if (patterns[k] == null || patterns[k] === '') continue;
    try {
      out[k] = toReg(patterns[k]);
    } catch (e) {
      throw new Error(`patterns.${k} 不是合法正则：${e.message}`);
    }
  }
  return out;
}

function rectOf(line) {
  if (!line) return null;
  const x = numOf(line.x);
  const y = numOf(line.y);
  if (x == null || y == null) return null;
  const w = numOf(line.w);
  const h = numOf(line.h);
  return { x, y, w: w == null ? 0 : w, h: h == null ? 0 : h };
}

function unionRect(a, b) {
  if (!a) return b ? { ...b } : null;
  if (!b) return a;
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + (a.w || 0), b.x + (b.w || 0));
  const y2 = Math.max(a.y + (a.h || 0), b.y + (b.h || 0));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** 矩形中心；只有 x/y 没 w/h 时当作"点击点本身"（模板允许只给一个点） */
function centerOf(rect) {
  if (!rect) return null;
  const x = numOf(rect.x);
  const y = numOf(rect.y);
  if (x == null || y == null) return null;
  const w = numOf(rect.w);
  const h = numOf(rect.h);
  const cx = w && w > 0 ? x + w / 2 : x;
  const cy = h && h > 0 ? y + h / 2 : y;
  return { x: Math.round(cx), y: Math.round(cy) };
}

/**
 * 占位坐标判定。模板里写 0 是"我还没标定"，不是"点在屏幕左上角"。
 * 两个都是 0 才算占位 —— 贴左边但 y 有值(x=0,y=420)是合法布局。
 */
function isPlaceholderPoint(p) {
  if (!p) return true;
  return Math.abs(p.x) < 1 && Math.abs(p.y) < 1;
}

function sameOptionKey(a, b) {
  return normToken(a) !== '' && normToken(a) === normToken(b);
}

function judgeKeyOf(token) {
  const t = normToken(token);
  if (!t) return null;
  if (JUDGE_TRUE_TOKENS.some(x => normToken(x) === t)) return 'true';
  if (JUDGE_FALSE_TOKENS.some(x => normToken(x) === t)) return 'false';
  return null;
}

function isJudgeWord(token) {
  // 只认明确的判断词（不含裸数字：单选答案也可能写 '1'，那是选项序号，不是"对"）
  const t = normToken(token);
  if (!t) return false;
  return JUDGE_TRUE_TOKENS.some(x => normToken(x) === t && !/^\d$/.test(x))
    || JUDGE_FALSE_TOKENS.some(x => normToken(x) === t && !/^\d$/.test(x));
}

/**
 * 把 OCR 行按阅读顺序排好：先按 y 分行（同一行容差内），行内按 x。
 * 为什么必须排：模板 regions 只是"这一屏的裁剪提示"，从多个区域拿到的行如果不
 * 还原阅读顺序，题干和选项会错位 —— 错位就等于把 A 题的选项挂到 B 题上作答。
 */
export function sortLines(lines = [], { rowTolerance = 8 } = {}) {
  const tol = Math.max(1, Number(rowTolerance) || 8);
  return [...lines].sort((a, b) => {
    const ba = Math.round((Number(a.y) || 0) / tol);
    const bb = Math.round((Number(b.y) || 0) / tol);
    if (ba !== bb) return ba - bb;
    return (Number(a.x) || 0) - (Number(b.x) || 0);
  });
}

/**
 * 答案归一化：把上层给的答案（'B' / 'b' / 'AB' / 'true' / '对' / 一段填空文字）
 * 变成"要点哪些选项 / 要敲什么字"。
 *
 * 返回：
 *   { ok, mode:'keys'|'judge'|'text', keys:[], tokens:[], text, reason?, missing? }
 *   - mode='keys'  选择题：keys 是排好序的选项字母（多选按字母序，跟题目习惯一致）
 *   - mode='judge' 判断题：judge 是 'true'|'false'，tokens 是各家写法词表（找选项时用）
 *   - mode='text'  填空/问答：text 是要键入的原文
 */
export function normalizeAnswer(answer, type = '未知', template = null) {
  const raw = answer == null ? '' : String(answer).trim();
  const t = normText(type) || '未知';
  const fail = (reason, extra = {}) => ({ ok: false, reason, mode: null, keys: [], tokens: [], text: '', ...extra });

  if (!raw) return fail('empty-answer');

  const jm = template && template.actions && template.actions.judgeMap ? template.actions.judgeMap : null;
  const trueTokens = [...JUDGE_TRUE_TOKENS, ...(jm ? asStrArray(jm.true) : [])];
  const falseTokens = [...JUDGE_FALSE_TOKENS, ...(jm ? asStrArray(jm.false) : [])];
  const low = normToken(raw);
  const hitTrue = trueTokens.some(x => normToken(x) === low);
  const hitFalse = falseTokens.some(x => normToken(x) === low);

  // 判断题：模板声明了类型，或类型未知但答案明显是判断词（'1' 这种裸数字不算，见 isJudgeWord）
  if (t === '判断题' || (t === '未知' && isJudgeWord(raw))) {
    if (hitTrue) return { ok: true, mode: 'judge', judge: 'true', keys: ['true'], tokens: trueTokens.map(normToken), text: raw };
    if (hitFalse) return { ok: true, mode: 'judge', judge: 'false', keys: ['false'], tokens: falseTokens.map(normToken), text: raw };
    return fail('bad-judge-answer', { detail: `判断题答案只认 对/错/√/×/true/false（模板 actions.judgeMap 可加词），收到「${raw}」` });
  }

  // 填空/问答：原样给文本，不做字母提取（否则答案 "A4 纸" 会被掰成选项 A）
  if (t === '填空题' || t === '问答题') {
    return { ok: true, mode: 'text', keys: [], tokens: [], text: raw };
  }

  const letters = [...new Set((raw.toUpperCase().match(/[A-H]/g) || []))].sort();

  if (t === '多选题') {
    if (letters.length < 2) return fail('multi-choice-needs-two-keys', { keys: letters, detail: `多选题答案「${raw}」只解析出 ${letters.length} 个选项字母` });
    return { ok: true, mode: 'keys', keys: letters, tokens: [], text: raw };
  }

  if (t === '单选题') {
    if (letters.length === 1) return { ok: true, mode: 'keys', keys: letters, tokens: [], text: raw };
    if (letters.length > 1) return fail('single-choice-needs-one-key', { keys: letters, detail: `单选题答案「${raw}」出现多个字母，不猜，请人工确认` });
    return fail('bad-answer-format', { detail: `单选题答案里没有 A-H 的选项字母：「${raw}」` });
  }

  // 类型未知：有唯一字母就当单选；没有字母就当文本（由 planAnswer 再拦一道：
  // 题里已经有 >=2 个选项时不允许走文本键，防止把一段话打进选择题）
  if (letters.length === 1) return { ok: true, mode: 'keys', keys: letters, tokens: [], text: raw, guessed: 'single' };
  if (!letters.length) return { ok: true, mode: 'text', keys: [], tokens: [], text: raw, guessed: 'text' };
  return fail('unknown-question-type', { keys: letters, detail: `题型未知且答案含多个字母：「${raw}」` });
}

/**
 * 从一段文本里抠分数。返回 { full, score, papers }。
 * 优先级：满分/总分 → 得分/成绩/分数 → 任意 "N分" → "85/100" 形式。
 * 抽不到就是 null，不猜 0（0 分和"没读到"是两件事，混了会误报已交卷）。
 */
export function extractScore(input) {
  const text = normText(input);
  const out = { full: null, score: null, best: null, papers: [] };
  if (!text) return out;
  const toNum = (s) => {
    const n = Number(String(s).replace(/[^\d.]/g, ''));
    return Number.isFinite(n) ? n : null;
  };

  const fullM = text.match(/(?:试卷)?满分\s*[:：]?\s*(\d+(?:\.\d+)?)/)
    || text.match(/总分\s*[:：]?\s*(\d+(?:\.\d+)?)/)
    || text.match(/总成绩\s*[:：]?\s*(\d+(?:\.\d+)?)/);
  if (fullM) out.full = toNum(fullM[1]);

  // 最高成绩单独记：不少客户端先写「本次成绩 0 分」（还没判卷/刚交卷），
  // 真正能代表水平的是「最高成绩」。直接报本次成绩会误报 0 分。
  const bestM = text.match(/最高成绩\s*[:：]?\s*(\d+(?:\.\d+)?)/);
  if (bestM) out.best = toNum(bestM[1]);

  const scoreM = text.match(/(?:本次|考试|最终|当前)?(?:得分|成绩|分数)\s*[:：]?\s*(\d+(?:\.\d+)?)/);
  if (scoreM) out.score = toNum(scoreM[1]);

  if (out.score == null) {
    const anyM = text.match(/(\d+(?:\.\d+)?)\s*分/);
    if (anyM) out.score = toNum(anyM[1]);
  }

  const frac = text.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  if (frac) {
    if (out.score == null) out.score = toNum(frac[1]);
    if (out.full == null) out.full = toNum(frac[2]);
  }

  for (const m of text.matchAll(/第\s*(\d+)\s*次(?:作答)?[^0-9]{0,8}(\d+(?:\.\d+)?)\s*分/g)) {
    out.papers.push({ n: Number(m[1]), score: toNum(m[2]) });
  }

  // 最高成绩优先当"这次成绩"：它是判卷结论，比可能还是 0 的"本次成绩"可靠
  if (out.best != null) out.score = out.best;
  return out;
}

/**
 * 模板校验 + 归一化。loadTemplate 与 GuiBridge 构造函数共用同一条代码路径，
 * 保证"文件里的模板"和"代码里内联的模板"按同一套规则被检查。
 * 只做结构和类型检查，不猜业务（猜业务的部分在 parse/planAnswer）。
 */
export function validateTemplate(raw, { where = '模板' } = {}) {
  const at = where || '模板';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${at}: 模板必须是 JSON 对象（顶层是 {...}）`);
  }

  const id = normText(raw.id);
  if (!id) throw new Error(`${at}: 缺少 id（字符串，用来在 registry/CLI 里点名的唯一标识）`);
  const label = normText(raw.label) || id;

  // regions：没有区域就没法取 OCR —— 这是"读"的地基，缺了直接抛，不做兜底
  const regionsRaw = raw.regions;
  if (!regionsRaw || typeof regionsRaw !== 'object' || Array.isArray(regionsRaw)) {
    throw new Error(`${at}: 缺少 regions（对象，至少要有 stem 与 options 两个区域）`);
  }
  const regions = {};
  for (const [name, r] of Object.entries(regionsRaw)) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(`${at}: regions.${name} 必须是对象 {x,y,w,h}`);
    }
    const rect = { x: numOf(r.x), y: numOf(r.y), w: numOf(r.w != null ? r.w : r.width), h: numOf(r.h != null ? r.h : r.height) };
    for (const k of ['x', 'y', 'w', 'h']) {
      if (rect[k] == null) throw new Error(`${at}: regions.${name}.${k} 必须是数字`);
    }
    if (rect.w <= 0 || rect.h <= 0) {
      throw new Error(`${at}: regions.${name} 的 w/h 必须大于 0（宽高为 0 的裁剪区 OCR 一定拿不到行，属于"脚本坏了自己不知道"的典型来源）`);
    }
    regions[name] = rect;
  }
  for (const need of ['stem', 'options']) {
    if (!regions[need]) throw new Error(`${at}: regions 缺少 ${need} 区域（题干与选项必须各自有裁剪区，才能按锚点切分）`);
  }

  // patterns：没有锚点就把整屏词糊成一题，等于放弃自证伪
  const patternsRaw = raw.patterns;
  if (!patternsRaw || typeof patternsRaw !== 'object' || Array.isArray(patternsRaw)) {
    throw new Error(`${at}: 缺少 patterns（至少要有 qno，且 option 与 judge 至少有一个）`);
  }
  const patterns = {};
  for (const k of ['qno', 'option', 'judge', 'current']) {
    const v = patternsRaw[k];
    if (v == null || v === '') continue;
    try {
      toReg(v);
    } catch (e) {
      throw new Error(`${at}: patterns.${k} 不是合法正则：${e.message}`);
    }
    patterns[k] = v;
  }
  if (!patterns.qno) throw new Error(`${at}: patterns.qno 缺失（题号锚点，多题解析必须靠它切分）`);
  if (!patterns.option && !patterns.judge) {
    throw new Error(`${at}: patterns.option 与 patterns.judge 至少要有一个（否则认不出选项）`);
  }

  // optionSlots：可选。存在时每一格必须有 x/y（占位写 0，好让 planAnswer 认出"未标定"）
  const optionSlots = [];
  if (raw.optionSlots != null) {
    if (!Array.isArray(raw.optionSlots)) throw new Error(`${at}: optionSlots 必须是数组`);
    raw.optionSlots.forEach((s, i) => {
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`${at}: optionSlots[${i}] 必须是对象`);
      const slot = {
        key: s.key != null ? String(s.key) : null,
        text: s.text != null ? String(s.text) : null,
        x: numOf(s.x),
        y: numOf(s.y),
        w: numOf(s.w != null ? s.w : s.width),
        h: numOf(s.h != null ? s.h : s.height),
        note: s.note != null ? String(s.note) : null,
      };
      if (slot.x == null || slot.y == null) {
        throw new Error(`${at}: optionSlots[${i}] 缺 x/y —— 没标定就写 0，不要省略字段（省略和标定到 0 位置在我这里必须能区分）`);
      }
      optionSlots.push(slot);
    });
  }

  const acts = raw.actions && typeof raw.actions === 'object' && !Array.isArray(raw.actions) ? raw.actions : {};
  if (acts.optionClick != null && acts.optionClick !== 'click' && acts.optionClick !== 'hotkey') {
    throw new Error(`${at}: actions.optionClick 只能是 'click' 或 'hotkey'，收到「${acts.optionClick}」`);
  }
  const actions = {
    optionClick: acts.optionClick === 'hotkey' ? 'hotkey' : 'click',
    hotkeyMap: acts.hotkeyMap && typeof acts.hotkeyMap === 'object' ? { ...acts.hotkeyMap } : {},
    submitHotkey: acts.submitHotkey ? String(acts.submitHotkey) : null,
    nextHotkey: acts.nextHotkey ? String(acts.nextHotkey) : null,
    fillFocus: acts.fillFocus && typeof acts.fillFocus === 'object'
      ? { x: numOf(acts.fillFocus.x), y: numOf(acts.fillFocus.y), w: numOf(acts.fillFocus.w), h: numOf(acts.fillFocus.h) }
      : null,
    judgeMap: acts.judgeMap && typeof acts.judgeMap === 'object' ? acts.judgeMap : null,
  };

  const d = raw.detect && typeof raw.detect === 'object' ? raw.detect : {};
  const detect = {
    windowTitleIncludes: asStrArray(d.windowTitleIncludes),
    processNames: asStrArray(d.processNames),
  };

  const verifyRaw = raw.verify && typeof raw.verify === 'object' ? raw.verify : {};

  // 未知字段原样保留（用户可以在模板里塞自己的备注/扩展，不影响这里的行为）
  return {
    ...raw,
    id,
    label,
    type: normText(raw.type) || null,
    detect,
    regions,
    patterns,
    optionSlots,
    actions,
    verify: { region: verifyRaw.region ? String(verifyRaw.region) : null },
    scoreRegion: raw.scoreRegion ? String(raw.scoreRegion) : 'answerCard',
    note: raw.note != null ? String(raw.note) : null,
    source: raw.source || 'inline',
    path: raw.path || null,
  };
}

/**
 * 读一个模板 JSON 文件。
 * BOM 要手动剥：Windows 上记事本另存的 UTF-8 带 BOM，JSON.parse 会直接炸，
 * 报错信息还只说 "Unexpected token \uFEFF"，看不出是编码问题。
 */
export function loadTemplate(path) {
  const abs = resolve(String(path));
  if (!existsSync(abs)) throw new Error(`模板文件不存在: ${abs}`);
  let raw;
  try {
    const text = readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`模板不是合法 JSON: ${abs}: ${e.message}`);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && !normText(raw.id)) {
    // id 缺了就用文件名兜底：用户第一次拷模板最容易漏这个字段
    raw = { ...raw, id: basename(abs, extname(abs)) };
  }
  const tpl = validateTemplate(raw, { where: abs });
  return { ...tpl, path: abs, source: 'file' };
}

/**
 * 扫目录里的 *.json，返回 [{ id, label, path, regions, slots, calibrated }]。
 * 坏文件不中断扫描：正常模板照常返回，解析失败的在返回数组的 .errors 里，
 * 让 CLI 能一次把"哪些模板能加载、哪些坏了"全列出来。
 * 目录不存在返回空数组（不抛）—— 第一次跑还没建模板目录是常态。
 */
export function listTemplates(dir) {
  const abs = resolve(String(dir || '.'));
  const out = [];
  const errors = [];
  let entries = [];
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    errors.push({ path: abs, error: String(e.message || e) });
  }
  for (const ent of entries) {
    if (!ent || !ent.isFile || !ent.isFile()) continue;
    if (!/\.json$/i.test(ent.name)) continue;
    const p = join(abs, ent.name);
    try {
      const tpl = loadTemplate(p);
      out.push({
        id: tpl.id,
        label: tpl.label,
        path: p,
        regions: Object.keys(tpl.regions),
        slots: tpl.optionSlots.length,
        // calibrated 只看槽位：模板有槽位且全部不是占位 (0,0) 才算标定过
        calibrated: tpl.optionSlots.length > 0 && tpl.optionSlots.every(s => !isPlaceholderPoint({ x: s.x, y: s.y })),
      });
    } catch (e) {
      errors.push({ path: p, error: String(e.message || e) });
    }
  }
  out.sort((a, b) => String(a.label).localeCompare(String(b.label), 'zh-Hans-CN'));
  out.errors = errors;
  return out;
}

/**
 * 内置模板。坐标一律写 0 = "未标定"：宁可 planAnswer 报"坐标缺失"，
 * 也不要让脚本按 0,0 去点屏幕左上角（事故 B）。
 * 校准方法：对目标窗口跑 saperm_view 截图 + saperm_locate('A.') 读实际坐标，
 * 或者用 saperm_vision(engine='ocr') 拿每个选项框的 rect，抄进 optionSlots。
 */
export const BUILTIN_TEMPLATES = [
  {
    id: 'builtin-four-option',
    label: '四选项单选通用版（纵向排列·坐标需校准）',
    source: 'builtin',
    note: '四个选项纵向排列的单选题客户端。optionSlots 里的 x/y 全是 0，是占位不是坐标 —— '
      + '必须先用 saperm_view / saperm_locate 量出 A/B/C/D 各自的实际屏幕坐标再填。'
      + '如果目标程序支持数字键选答（1/2/3/4），把 actions.optionClick 改成 "hotkey" '
      + '就能完全绕开坐标标定，比量坐标稳。',
    type: null,
    detect: {
      windowTitleIncludes: ['考试', '答题', '练习', '测试', 'Exam'],
      processNames: ['examclient.exe', 'exam.exe', 'kaoshi.exe', 'kaoshikeruan.exe'],
    },
    regions: {
      stem: { x: 60, y: 120, w: 1200, h: 200 },
      options: { x: 60, y: 330, w: 1200, h: 500 },
      answerCard: { x: 1300, y: 120, w: 400, h: 700 },
    },
    patterns: {
      qno: '^\\s*(\\d+)[.、]',
      option: '^\\s*([A-H])[.、．]\\s*(.*)$',
      judge: '^(对|错|正确|错误|√|×)$',
    },
    optionSlots: [
      { key: 'A', text: null, x: 0, y: 0, note: '第 1 行选项（纵向排列）。占位坐标，需按实际窗口校准' },
      { key: 'B', text: null, x: 0, y: 0, note: '第 2 行选项（纵向排列）。占位坐标，需按实际窗口校准' },
      { key: 'C', text: null, x: 0, y: 0, note: '第 3 行选项（纵向排列）。占位坐标，需按实际窗口校准' },
      { key: 'D', text: null, x: 0, y: 0, note: '第 4 行选项（纵向排列）。占位坐标，需按实际窗口校准' },
    ],
    actions: {
      optionClick: 'click',
      hotkeyMap: { A: '1', B: '2', C: '3', D: '4' },
      submitHotkey: 'CTRL+ENTER',
      nextHotkey: 'PAGEDOWN',
      fillFocus: null,
    },
  },
  {
    id: 'builtin-judge',
    label: '判断题通用版（对/错 两槽·坐标需校准）',
    source: 'builtin',
    note: '判断题客户端（两个选项：对/错、正确/错误、√/×）。两个槽位坐标都是 0 占位，'
      + '必须先量坐标。若程序支持 1/2 键，把 actions.optionClick 改成 "hotkey" 并把 '
      + 'hotkeyMap 写成 {"true":"1","false":"2"}，就不用标定坐标。'
      + '判断题常见的坑：选项不是 A/B 而是"对/错"两个字，所以这里的槽位用 key true/false + text 对/错，'
      + 'planAnswer 会用答案词表（含中文、符号）去认它。',
    type: '判断题',
    detect: {
      windowTitleIncludes: ['考试', '答题', '判断', 'Exam'],
      processNames: ['examclient.exe', 'exam.exe', 'kaoshi.exe'],
    },
    regions: {
      stem: { x: 60, y: 120, w: 1200, h: 220 },
      options: { x: 60, y: 360, w: 600, h: 160 },
      answerCard: { x: 1300, y: 120, w: 400, h: 700 },
    },
    patterns: {
      qno: '^\\s*(\\d+)[.、]',
      judge: '^(对|错|正确|错误|√|×|true|false|T|F)$',
      option: '^\\s*([A-H])[.、．]\\s*(.*)$',
    },
    optionSlots: [
      { key: 'true', text: '对', x: 0, y: 0, note: '"对/正确/√" 那个按钮。占位坐标，需按实际窗口校准' },
      { key: 'false', text: '错', x: 0, y: 0, note: '"错/错误/×" 那个按钮。占位坐标，需按实际窗口校准' },
    ],
    actions: {
      optionClick: 'click',
      hotkeyMap: { true: '1', false: '2' },
      submitHotkey: 'CTRL+ENTER',
      nextHotkey: 'PAGEDOWN',
      fillFocus: null,
    },
  },
];

/**
 * 把 OCR 回来的一行（形态各异）归一成 {text,x,y,w,h}。
 * 认这些字段名：text/content/words/line；rect/box/或自身；x/left/x1、y/top/y1，
 * 以及 x2/y2（用差值补宽高）。认不出来就返回 null，让上层看到"少了一行"。
 */
function normalizeLine(item) {
  if (item == null) return null;
  if (typeof item === 'string') {
    const t = normText(item);
    return t ? { text: t, x: 0, y: 0, w: 0, h: 0 } : null;
  }
  if (typeof item !== 'object') return null;
  const text = normText(item.text != null ? item.text : (item.content != null ? item.content : (item.words != null ? item.words : item.line)));
  if (!text) return null;
  const r = item.rect && typeof item.rect === 'object' ? item.rect : (item.box && typeof item.box === 'object' ? item.box : item);
  let x = numOf(r.x != null ? r.x : (r.left != null ? r.left : r.x1));
  let y = numOf(r.y != null ? r.y : (r.top != null ? r.top : r.y1));
  let w = numOf(r.w != null ? r.w : (r.width != null ? r.width : null));
  let h = numOf(r.h != null ? r.h : (r.height != null ? r.height : null));
  const x2 = numOf(r.x2);
  const y2 = numOf(r.y2);
  if (x == null) x = x2 != null ? x2 : 0;
  if (y == null) y = y2 != null ? y2 : 0;
  if (w == null) w = numOf(r.x2) != null ? Math.max(0, numOf(r.x2) - x) : 0;
  if (h == null) h = numOf(r.y2) != null ? Math.max(0, numOf(r.y2) - y) : 0;
  return { text, x, y, w, h };
}

export class GuiBridge {
  /**
   * @param {object}   opt
   * @param {object}   opt.template   布局模板（见 BUILTIN_TEMPLATES / validateTemplate）
   * @param {object}   [opt.screenshot] { path, rect:{x,y,w,h} } 当前截图；coords='window' 时 rect 必填
   * @param {Function} [opt.ocr]      (region, name) => Promise<[{text,x,y,w,h}]>；由宿主注入（插件内不自己调 OCR）
   * @param {'screen'|'window'} [opt.coords] 模板/OCR 坐标是屏幕绝对还是窗口相对，默认 screen
   */
  constructor({ template, screenshot = null, ocr = null, coords = 'screen' } = {}) {
    if (template == null) {
      throw new Error('GuiBridge 需要 template（布局模板对象）；可用 BUILTIN_TEMPLATES 或 loadTemplate(path)');
    }
    const where = template && typeof template === 'object' && template.path ? String(template.path) : '内联模板';
    this.template = validateTemplate(template, { where });
    this.screenshot = screenshot && typeof screenshot === 'object'
      ? { path: screenshot.path || null, rect: screenshot.rect ? { ...screenshot.rect } : null }
      : null;
    this.ocr = typeof ocr === 'function' ? ocr : null;
    this.coords = coords === 'window' ? 'window' : 'screen';
    this.re = compilePatterns(this.template.patterns);
  }

  /** 窗口相对坐标 → 屏幕坐标的偏移量；coords='screen' 时恒为 0 */
  origin() {
    if (this.coords !== 'window') return { x: 0, y: 0 };
    const r = this.screenshot && this.screenshot.rect;
    if (!r) return { x: 0, y: 0 };
    return { x: numOf(r.x) || 0, y: numOf(r.y) || 0 };
  }

  hasRegion(name) {
    return !!this.template.regions[name];
  }

  region(name) {
    const r = this.template.regions[name];
    if (!r) throw new Error(`模板 ${this.template.id} 没有区域 ${name}（现有：${Object.keys(this.template.regions).join('/')}）`);
    return r;
  }

  /**
   * 读一个区域的行。ocr 由外部注入 —— 插件里不自己调 OCR/截屏，
   * 这样同一份代码在宿主（saperm_vision）和离线回放（假 OCR）里跑法一致。
   */
  async readRegion(name) {
    if (!this.ocr) {
      throw new Error('GuiBridge 没有 ocr 函数：构造时传 ocr，或者自己取行后调用 parse(lines)');
    }
    const region = this.region(name);
    const out = await this.ocr(region, name);
    const items = Array.isArray(out)
      ? out
      : (out && Array.isArray(out.lines) ? out.lines : (out && Array.isArray(out.items) ? out.items : []));
    const o = this.origin();
    const lines = [];
    for (const it of items) {
      const ln = normalizeLine(it);
      if (!ln) continue;
      ln.region = name;
      if (o.x || o.y) { ln.x += o.x; ln.y += o.y; }
      lines.push(ln);
    }
    return lines;
  }

  /** 只返回 0..1 的分（registry 用这个） */
  match(probe = {}) {
    return this.matchDetail(probe).score;
  }

  /**
   * 打分细则（0..1）：
   *   detect 里只配了标题 → 命中 1 / 不中 0
   *   detect 里只配了进程 → 同上
   *   两个都配了 → 标题 0.6 + 进程 0.4（标题更容易被用户改，权重给低一点）
   *   detect 是空的 → 0 分（"什么都能匹配"等于没有识别能力，宁可让上层显式指定模板）
   */
  matchDetail(probe = {}) {
    const d = this.template.detect || {};
    const title = String(probe.windowTitle || probe.title || '');
    const procRaw = String(probe.processName || '');
    const proc = procRaw ? basename(procRaw.replace(/\\/g, '/')).toLowerCase() : '';
    const titleList = Array.isArray(d.windowTitleIncludes) ? d.windowTitleIncludes : [];
    const procList = Array.isArray(d.processNames) ? d.processNames : [];
    const hasTitle = titleList.length > 0;
    const hasProc = procList.length > 0;
    if (!hasTitle && !hasProc) {
      return { score: 0, titleScore: null, processScore: null, titleHits: [], processHits: [], why: 'no-detect-rules' };
    }
    const tl = title.toLowerCase();
    const titleHits = hasTitle ? titleList.filter(s => tl.includes(String(s).toLowerCase())) : [];
    const processHits = hasProc ? procList.filter((s) => {
      const n = String(s).toLowerCase();
      return proc === n || (proc !== '' && proc.includes(n));
    }) : [];
    const titleScore = hasTitle ? (titleHits.length ? 1 : 0) : null;
    const processScore = hasProc ? (processHits.length ? 1 : 0) : null;
    let score;
    if (hasTitle && hasProc) score = 0.6 * titleScore + 0.4 * processScore;
    else if (hasTitle) score = titleScore;
    else score = processScore;
    return { score: round3(score), titleScore, processScore, titleHits, processHits, why: 'rules' };
  }

  /**
   * OCR 行 → Question[]（统一结构：{index,qid,qno,type,stem,options,current,rect}）。
   *
   * 切分靠模板锚点：
   *   patterns.qno    行首题号      → 新题开始
   *   patterns.option 行首 A-H      → 当前题的选项
   *   patterns.judge  整行就是判断词 → 当前题的选项（判断题没有 A/B 前缀）
   * 没有题号锚点的界面，用两个启发式兜底切块：同一个选项字母第二次出现、
   * 判断题词出现第 3 次（判断题最多两个选项）。两者都会记进 warnings，
   * 因为它们说明模板锚点和界面对不上，需要人看一眼。
   *
   * 返回的数组带两个附带属性（数组本身仍然是 Question[]）：
   *   .anomalies  硬问题（如题号重复）——上层应据此拒绝继续
   *   .warnings   软问题（切块启发式、题号缺失）——只提示
   */
  parse(lines = []) {
    const arr = (Array.isArray(lines) ? lines : []).map(normalizeLine).filter(Boolean);
    const out = [];
    const warnings = [];
    const anomalies = [];
    const qnoSeen = new Map();
    let cur = null;

    const start = (qno, firstText) => {
      cur = {
        index: out.length + 1,
        qid: null,
        qno: qno == null ? null : qno,
        type: null,
        stem: firstText ? firstText : '',
        options: [],
        current: null,
        rect: null,
      };
      out.push(cur);
      return cur;
    };

    for (const ln of arr) {
      const t = normText(ln.text);
      if (!t) continue;

      // 1) 题号锚点
      const mq = this.re.qno ? this.re.qno.exec(t) : null;
      if (mq) {
        const qno = Number(mq[1]);
        start(Number.isFinite(qno) ? qno : null, normText(t.slice(mq[0].length)));
        cur.rect = unionRect(cur.rect, rectOf(ln));
        if (Number.isFinite(qno)) {
          if (qnoSeen.has(qno)) anomalies.push(`duplicate-qno:${qno}（同一题号出现两次，可能重复读了整屏）`);
          qnoSeen.set(qno, true);
        }
        continue;
      }

      // 2) 选项锚点
      const mo = this.re.option ? this.re.option.exec(t) : null;
      if (mo) {
        const key = normKey(mo[1]) || normText(mo[1]);
        const text = normText(mo[2]);
        if (!cur) {
          warnings.push('选项出现在任何题号之前，按无题号页面处理（已自动建题）');
          start(null, '');
        }
        if (cur.options.some(o => o.key === key)) {
          // 同一题里同一个字母又出现 → 这不是同一题了，是没有题号锚点的界面
          warnings.push(`选项 ${key} 重复出现，按"新题"切块（模板缺 patterns.qno 时才会走这条）`);
          start(null, '');
        }
        cur.options.push({ key, text, rect: rectOf(ln) });
        cur.rect = unionRect(cur.rect, rectOf(ln));
        continue;
      }

      // 3) 判断题选项
      const mj = this.re.judge ? this.re.judge.exec(t) : (JUDGE_LINE_RE.exec(t) ? [t, t] : null);
      if (mj) {
        const token = normText(mj[1] != null ? mj[1] : t);
        if (!cur) {
          warnings.push('判断词出现在任何题号之前，按无题号页面处理（已自动建题）');
          start(null, '');
        }
        if (cur.options.length >= 2) {
          warnings.push('判断题出现第 3 个判断词，按"新题"切块');
          start(null, '');
        }
        cur.options.push({ key: judgeKeyOf(token) || token, text: token, rect: rectOf(ln) });
        cur.rect = unionRect(cur.rect, rectOf(ln));
        continue;
      }

      // 4) 续行：题干没选项 → 拼题干；已经有选项 → 拼到最后一个选项
      //    （OCR 常把长选项拆成两行；不拼回去会被当成新的一行干扰切分）
      if (!cur) {
        warnings.push('首行没有题号，按无题号页面处理（已自动建题）');
        start(null, t);
        cur.rect = unionRect(cur.rect, rectOf(ln));
        continue;
      }
      if (cur.options.length) {
        const last = cur.options[cur.options.length - 1];
        last.text = normText(last.text ? `${last.text} ${t}` : t);
        last.rect = unionRect(last.rect, rectOf(ln));
      } else {
        cur.stem = normText(cur.stem ? `${cur.stem} ${t}` : t);
      }
      cur.rect = unionRect(cur.rect, rectOf(ln));
    }

    // 收尾：题型、qid、当前答案回显
    const currentMatches = [];
    if (this.re.current) {
      for (const ln of arr) {
        const m = this.re.current.exec(normText(ln.text));
        if (m) currentMatches.push({ value: normText(m[1]), y: ln.y, x: ln.x });
      }
    }
    for (const q of out) {
      q.type = this.classifyType(q);
      q.qid = q.qno != null ? `q${q.qno}` : `t${q.index}`;
      if (currentMatches.length) {
        // 只认"落在这道题纵向范围内"的那一条，避免把第 1 题的"我的答案"贴到第 5 题
        const r = q.rect;
        const hit = currentMatches.find(m => (r ? m.y >= r.y - 8 && m.y <= r.y + r.h + 8 : false));
        if (hit) q.current = hit.value;
      }
    }

    out.anomalies = anomalies;
    out.warnings = warnings;
    return out;
  }

  /** 题型判定：模板声明优先（判断题模板整卷都是判断题），否则按题干关键词 + 选项形状 */
  classifyType(q) {
    const declared = normText(this.template.type);
    if (declared) return declared;
    const stem = q && q.stem ? q.stem : '';
    if (/多选|多项选择|不定项/.test(stem)) return '多选题';
    if (/判断/.test(stem)) return '判断题';
    if (/填空/.test(stem)) return '填空题';
    if (/问答|简答|论述/.test(stem)) return '问答题';
    const opts = Array.isArray(q && q.options) ? q.options : [];
    if (opts.length >= 2 && opts.every(o => judgeKeyOf(o.text) !== null || judgeKeyOf(o.key) !== null)) return '判断题';
    if (opts.length >= 2) return '单选题';
    return '未知';
  }

  /**
   * 给一道题算动作序列。**不执行**，只产出计划。
   *
   * 返回（成功）：
   *   { ok:true, mode:'click'|'hotkey'|'text', expected, steps:[...], verify:{...}, resolved:[...] }
   *     steps 里每个元素：
   *       { do:'click',  x, y, note }        坐标为屏幕绝对坐标，喂 saperm_click(x,y)
   *       { do:'hotkey', keys:[...], note }  keys 大写键名，喂 saperm_hotkey(keys)
   *       { do:'type',   text, note }        喂 saperm_type(text)
   *     verify：{ how:'ocr', region, expect } —— 执行完必须按这个回读校验，命中 expect 才算成功
   * 返回（失败）：{ ok:false, reason, missing:[中文说明...], steps:[] }
   *   失败时 steps 一定是空数组：不返回"半个计划"，避免上层先执行一半。
   */
  planAnswer(question, answer) {
    const tpl = this.template;
    const fail = (reason, missing = [], extra = {}) => ({ ok: false, reason, missing, steps: [], ...extra });

    if (!question || typeof question !== 'object') return fail('no-question', ['question：没有传入题目对象']);
    const q = question;
    const qLabel = q.index != null ? `第${q.index}题` : (q.qid || '当前题');

    const norm = normalizeAnswer(answer, q.type, tpl);
    if (!norm.ok) {
      return fail(norm.reason, [norm.detail || `answer：「${answer == null ? '' : answer}」不符合 ${q.type || '未知'} 的答案格式`], { expected: null });
    }

    const acts = tpl.actions || {};
    const mode = acts.optionClick === 'hotkey' ? 'hotkey' : 'click';
    const steps = [];

    // ── 填空/问答：只要文本 ─────────────────────────────────────────
    if (norm.mode === 'text') {
      const opts = Array.isArray(q.options) ? q.options : [];
      if (opts.length >= 2) {
        // 有 2 个以上选项却给了一段文字答案 → 这是"答案格式错"，不能靠打字糊过去
        return fail('text-answer-for-choice-question', [
          `这是一道有 ${opts.length} 个选项的选择题，但答案「${norm.text}」不是选项字母`,
        ]);
      }
      const focus = acts.fillFocus || null;
      if (focus) {
        const c = centerOf(focus);
        if (!c) return fail('fill-focus-invalid', ['actions.fillFocus 缺 x/y，点不到输入框']);
        if (isPlaceholderPoint(c)) {
          return fail('fill-focus-uncalibrated', [`actions.fillFocus 是占位坐标 (${c.x},${c.y})，需要按实际窗口标定后才能点`]);
        }
        steps.push({ do: 'click', x: c.x, y: c.y, note: `${qLabel}：先点输入框把光标放进去（模板 actions.fillFocus）` });
      }
      steps.push({
        do: 'type',
        text: norm.text,
        note: `${qLabel}：键入答案${focus ? '' : '（模板没给 actions.fillFocus，依赖上层先点好输入框，否则字会打到别处）'}`,
      });
      return { ok: true, mode: 'text', expected: norm.text, steps, verify: this.verifyFor(q, norm, norm.text), resolved: [] };
    }

    // ── 判断题 / 选择题 ───────────────────────────────────────────
    if (mode === 'hotkey') {
      // 快捷键路线：完全不需要坐标（这是没法定标时最稳的路）
      for (const key of norm.keys) {
        const hk = this.resolveHotkey(key, norm);
        if (!hk.ok) {
          return fail('missing-hotkey-map', [
            `option:${key} 在模板 actions.hotkeyMap 里没有映射（当前映射键：${Object.keys(acts.hotkeyMap || {}).join('/') || '空'}）`,
          ], { expected: null });
        }
        // 判断题的 key 是 true/false，写进说明里人看不懂，换成"对/错"这种实际词
        const label = norm.mode === 'judge' ? this.expectedString(q, norm, []) : key;
        steps.push({ do: 'hotkey', keys: hk.keys, note: `${qLabel}：用快捷键选 ${label}（模板 actions.optionClick=hotkey，${key} → ${hk.keys.join('+')}）` });
      }
      const expected = this.expectedString(q, norm, []);
      return { ok: true, mode: 'hotkey', expected, steps, verify: this.verifyFor(q, norm, expected), resolved: [] };
    }

    const resolved = [];
    const missing = [];
    for (const key of norm.keys) {
      const r = this.resolveOptionRect(q, key, norm);
      if (r.ok) resolved.push({ key, ...r });
      else missing.push(this.explainMissing(key, r));
    }
    if (missing.length) return fail('missing-coordinates', missing, { expected: null, resolved });

    for (const r of resolved) {
      steps.push({
        do: 'click',
        x: r.x,
        y: r.y,
        note: `${qLabel}：点选 ${r.key}${r.text ? `（${String(r.text).slice(0, 20)}）` : ''} — 坐标来自${r.sourceLabel}`,
      });
    }
    const expected = this.expectedString(q, norm, resolved);
    return { ok: true, mode: 'click', expected, steps, verify: this.verifyFor(q, norm, expected), resolved };
  }

  /** 失败原因写成人话（上层 agent 要能照着去校准模板，而不是只看到 no-slot） */
  explainMissing(key, r) {
    const head = `option:${key} 缺可点的坐标`;
    if (r && r.reason === 'slot-uncalibrated') {
      return `${head} —— 模板 optionSlots 里有这个槽位但坐标是占位 0，需按实际屏幕校准（用 saperm_locate 量出真实 x/y 后填进模板）`;
    }
    if (r && r.reason === 'slot-without-coords') {
      return `${head} —— 模板 optionSlots 里匹配到的槽位没有 x/y`;
    }
    const tried = r && Array.isArray(r.tried) ? r.tried.map(x => `${x.from}${x.why ? `（${x.why}）` : ''}`).join('；') : '';
    return `${head} —— OCR 返回的题目里这个选项没有 rect，模板 optionSlots 也没有能匹配的槽位${tried ? `。已查：${tried}` : ''}`;
  }

  /**
   * 选项坐标解析，优先级：
   *   1. question.options[i].rect  —— OCR 当次带出来的真实框（最准，跟着当前滚动位置走）
   *   2. 模板 optionSlots           —— 一屏固定槽位：先按 key 匹配，纯位置型模板按序号匹配
   *   3. 都没有 → 失败（事故 B：绝不按 0,0 瞎点）
   */
  resolveOptionRect(question, key, norm) {
    const tried = [];
    const opts = Array.isArray(question.options) ? question.options : [];

    const hit = opts.find(o => this.optionMatches(o, key, norm));
    if (hit) {
      const c = hit.rect ? centerOf(hit.rect) : null;
      if (c && !isPlaceholderPoint(c)) {
        return { ok: true, x: c.x, y: c.y, source: 'ocr', sourceLabel: ' OCR 带出的选项框', text: hit.text || '' };
      }
      tried.push({ from: 'question.options', why: c ? `坐标是 (${c.x},${c.y}) 占位/无意义` : '没有 rect（OCR 没带位置）' });
      if (c && isPlaceholderPoint(c)) {
        // 坐标是 0,0 的 OCR 结果不能拿去点，但还可以继续试模板槽位
      }
    } else {
      tried.push({ from: 'question.options', why: `没有这个选项（现有 key：${opts.map(o => o.key).join('/') || '无'}）` });
    }

    const slots = Array.isArray(this.template.optionSlots) ? this.template.optionSlots : [];
    let slot = slots.find(s => this.slotMatches(s, key, norm));
    let sourceLabel = ' 模板 optionSlots（按 key 匹配）';
    if (!slot) {
      // 纯位置型模板：槽位一律没写 key，就按"这个选项在题里的第几个"对应
      const idx = opts.findIndex(o => this.optionMatches(o, key, norm));
      const allNoKey = slots.length > 0 && slots.every(s => !s.key);
      if (idx >= 0 && allNoKey && slots[idx]) {
        slot = slots[idx];
        sourceLabel = ` 模板 optionSlots[${idx}]（按位置匹配）`;
      }
    }
    if (!slot) {
      tried.push({ from: 'template.optionSlots', why: slots.length ? '没有匹配的槽位' : '模板没有 optionSlots' });
      return { ok: false, reason: 'no-slot', tried };
    }

    const c = centerOf(slot);
    if (!c) {
      tried.push({ from: 'template.optionSlots', why: '槽位缺 x/y' });
      return { ok: false, reason: 'slot-without-coords', tried };
    }
    if (isPlaceholderPoint(c)) {
      tried.push({ from: 'template.optionSlots', why: `槽位坐标是占位 (${c.x},${c.y})` });
      return { ok: false, reason: 'slot-uncalibrated', tried };
    }
    return { ok: true, x: c.x, y: c.y, source: 'template', sourceLabel, text: slot.text || '' };
  }

  optionMatches(option, key, norm) {
    if (!option) return false;
    if (norm && norm.mode === 'judge') {
      const toks = norm.tokens || [];
      return toks.includes(normToken(option.key)) || toks.includes(normToken(option.text));
    }
    return normKey(option.key) === key || normToken(option.key) === String(key || '').toLowerCase();
  }

  slotMatches(slot, key, norm) {
    if (!slot) return false;
    if (norm && norm.mode === 'judge') {
      const toks = norm.tokens || [];
      const sk = normToken(slot.key);
      const st = normToken(slot.text);
      return (sk !== '' && toks.includes(sk)) || (st !== '' && toks.includes(st));
    }
    const sk = normKey(slot.key);
    return sk !== '' && sk === key;
  }

  /** 'CTRL+ENTER' / ['CTRL','ENTER'] / 数字 '1' → 大写键名数组 */
  resolveHotkey(key, norm) {
    const map = (this.template.actions && this.template.actions.hotkeyMap) || {};
    const wants = [];
    wants.push(key);
    if (norm && norm.mode === 'judge') {
      for (const t of norm.tokens || []) wants.push(t);
      if (norm.judge) wants.push(norm.judge);
    }
    for (const w of wants) {
      const v = map[w] != null ? map[w] : (map[String(w).toUpperCase()] != null ? map[String(w).toUpperCase()] : map[normToken(w)]);
      if (v == null || String(v).trim() === '') continue;
      const keys = Array.isArray(v)
        ? v.map(x => String(x).trim().toUpperCase()).filter(Boolean)
        : String(v).split('+').map(x => x.trim().toUpperCase()).filter(Boolean);
      if (keys.length) return { ok: true, keys };
    }
    return { ok: false, keys: [] };
  }

  /** 回读时期望读到的东西：选择/判断写选项字母或词，填空写键入的原文 */
  expectedString(question, norm, resolved) {
    if (norm.mode === 'text') return norm.text;
    if (norm.mode === 'judge') {
      const hit = (resolved || [])[0];
      if (hit && hit.text) return String(hit.text);
      if (hit && hit.key) return String(hit.key);
      const opt = (question.options || []).find(o => this.optionMatches(o, norm.keys[0], norm));
      return opt ? String(opt.text || opt.key) : (norm.judge === 'true' ? '对' : '错');
    }
    return norm.keys.join('');
  }

  /**
   * 回读校验描述。为什么一定要带 verify：桌面路线的"点过了"没有任何意义，
   * 只有 OCR 回读看到选中标记/答案回显，才算这一步真的生效。
   * 区域选择：模板 verify.region > 填空题用 answerCard（答案常回显在侧栏）> options；都没有就退回 stem。
   */
  verifyFor(question, norm, expected) {
    const want = (this.template.verify && this.template.verify.region)
      || (norm && norm.mode === 'text' ? 'answerCard' : 'options');
    const has = this.hasRegion(want);
    const region = has ? want : 'stem';
    const v = { how: 'ocr', region, expect: expected };
    if (!has) {
      v.note = `模板没有 ${want} 区域，回读退回 stem 区；建议给模板补 regions.${want}，否则回读只看到题干`;
    }
    return v;
  }
}
