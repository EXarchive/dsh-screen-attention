/**
 * core/adapters/generic-desktop.mjs — 通用桌面考试程序适配器（模板驱动）
 *
 * 定位：所有"没有 CDP、只能看屏幕"的考试客户端都先走这一条。
 * 差异（界面布局、题号写法、选项样式、分数区位置）全部放进模板 JSON，
 * 改模板不改代码；模板表达不了的部分才值得写专门适配器（见文件末尾注释）。
 *
 * 分工（很重要，别在本文件里越界）：
 *   - 本适配器**不注入输入**。屏幕读取靠 ctx.gui 里注入的 ocr 函数，
 *     作答只产出"动作计划"，由上层 agent 用 saperm_click / saperm_hotkey /
 *     saperm_type 执行，执行完再 OCR 回读 verify 或调用 score()。
 *   - 不在 answerOne 里返回 ok:true。写了动作但没回读，只能说"计划好了"，
 *     不能说"答对了" —— 这是本仓库所有适配器的统一铁律（registry.mjs 顶部）。
 *
 * ── 为什么 read 要做自证伪 ─────────────────────────────────────────────
 * 历史事故：OCR 区域配错，同一道题被重复识别，脚本把「60 题」原样上报，
 * 人以为整卷都读到了，实际只读到一题，后面 59 题一个没答。事后复盘发现
 * 只要加一句"相邻题题干相同就报警"就能拦住。
 * 所以这里的 read 必须满足：题数 0 / 题干为空 / 选项少于 2 / 相邻题题干完全
 * 相同 → 一律写进 anomalies 并让 ok:false。宁可报错让人来看，也不拿坏数据
 * 往下走（坏数据会自动答错一整卷，比报错贵得多）。
 */
import { registerAdapter } from '../registry.mjs';
import {
  GuiBridge,
  BUILTIN_TEMPLATES,
  normalizeAnswer,
  extractScore,
  sortLines,
} from '../gui.mjs';

/** 不参与题干/选项解析的区域：答案卡和分数区里也有数字和字母，混进来会污染切题 */
const SKIP_REGIONS = new Set(['answerCard', 'score', 'scorecard', 'status']);

/** 填空题/问答题天然可能没有"选项"，不套"选项少于 2"这条 */
const NO_OPTION_TYPES = new Set(['填空题', '问答题']);

function normStem(s) {
  return String(s == null ? '' : s).replace(/\s+/g, '');
}

/**
 * 折叠"同位置同文本"的行（跨区域重复读到同一行）。
 * 判据是文本 + 坐标落在同一个 3px 网格里：同一行被两个重叠区域各读一次 → 折叠；
 * 两道题题干恰好一模一样但位置不同 → 保留（那种情况交给 duplicate-stem 报警处理）。
 */
function dedupeLines(lines, tol = 3) {
  const seen = new Set();
  const out = [];
  for (const ln of lines) {
    const key = `${String(ln.text == null ? '' : ln.text).replace(/\s+/g, '')}|${Math.round((Number(ln.x) || 0) / tol)}|${Math.round((Number(ln.y) || 0) / tol)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ln);
  }
  return out;
}

function refOf(question) {
  if (!question || typeof question !== 'object') return null;
  return { index: question.index, qid: question.qid || null, type: question.type || null };
}

/** 模板来源：ctx.template（对象或内置 id）> ctx.gui.template；都没有就是配置缺失 */
function resolveTemplate(ctx = {}) {
  const t = ctx.template != null ? ctx.template : (ctx.gui && ctx.gui.template ? ctx.gui.template : null);
  if (t == null) return { ok: false, reason: 'no-template', detail: 'ctx 里没有 template：传模板对象，或传 BUILTIN_TEMPLATES 里的 id' };
  if (typeof t === 'string') {
    const hit = BUILTIN_TEMPLATES.find(x => x.id === t);
    if (!hit) {
      return { ok: false, reason: 'unknown-template', detail: `没有名为 ${t} 的内置模板（可用：${BUILTIN_TEMPLATES.map(x => x.id).join(' / ')}）` };
    }
    return { ok: true, template: hit, source: 'builtin' };
  }
  if (typeof t !== 'object') return { ok: false, reason: 'bad-template', detail: 'template 必须是对象或内置模板 id' };
  return { ok: true, template: t, source: t.source || 'inline' };
}

/**
 * 拿到可用的 GuiBridge。
 * 优先用上层已经建好的那一个（ctx.gui），因为同一屏的 screenshot/coords 由它统一管；
 * 同时允许 ctx.ocr 覆盖它的 ocr，这样"换一屏重新注入读取口"不用重建对象。
 */
function ensureGui(ctx = {}) {
  const injected = ctx && ctx.ocr;
  if (ctx.gui && typeof ctx.gui.readRegion === 'function') {
    if (typeof injected === 'function' && ctx.gui.ocr !== injected) ctx.gui.ocr = injected;
    if (!ctx.gui.ocr) return { ok: false, reason: 'no-ocr', detail: 'ctx.gui 里没有 ocr 函数，也没有传 ctx.ocr' };
    return { ok: true, gui: ctx.gui };
  }
  const rt = resolveTemplate(ctx);
  if (!rt.ok) return rt;
  const ocr = typeof injected === 'function' ? injected : (ctx.gui && typeof ctx.gui.ocr === 'function' ? ctx.gui.ocr : null);
  if (!ocr) return { ok: false, reason: 'no-ocr', detail: '没有可用的 ocr：传 ctx.ocr(region) => [{text,x,y,w,h}]' };
  try {
    const gui = new GuiBridge({
      template: rt.template,
      screenshot: ctx.screenshot || null,
      ocr,
      coords: ctx.coords || 'screen',
    });
    return { ok: true, gui };
  } catch (e) {
    return { ok: false, reason: 'bad-template', detail: String(e.message || e) };
  }
}

/** 读失败时的统一返回：形状必须和成功时一致，上层才不用分支处理 */
function emptyRead(anomalies, extra = {}) {
  const { title = null, ...rest } = extra;
  return {
    ok: false,
    platform: 'desktop',
    adapter: 'generic-desktop',
    page: { title, url: null, kind: 'desktop' },
    questions: [],
    anomalies,
    warnings: [],
    ...rest,
  };
}

export const genericDesktop = {
  id: 'generic-desktop',
  label: '通用桌面考试程序（模板驱动）',
  kind: 'desktop',
  capabilities: { read: true, answer: true, submit: false, score: true, nav: false, batch: false },

  /**
   * 识别分 0..1。
   * 规则：
   *   1) probe.template 显式给了模板 → 直接用这个模板的 detect 规则打分；
   *      显式指定但 detect 不中 → 给 0.5（用户点了名，仍然比别的适配器优先，但记下来）
   *   2) 没给模板 → 逐个内置模板打分取最高；
   *   3) 再加上：明确走 GUI 传输（transport='gui'）或给了窗口标题时给一个"这就是桌面路线"的地板分。
   * 为什么要地板分：桌面上拿不到 URL/DOM，浏览器适配器一律 0 分，此时"有个窗口"本身就是
   * 桌面路线的证据；但没有窗口标题也没有模板时不给分（避免把随便什么界面都认成考试）。
   */
  detect(probe = {}) {
    const p = probe || {};
    let best = 0;

    if (p.template != null) {
      const rt = resolveTemplate(p);
      if (rt.ok) {
        let gui;
        try {
          gui = new GuiBridge({ template: rt.template });
        } catch {
          return 0;
        }
        const m = gui.match(p);
        return m > 0 ? Math.max(0.9, m) : 0.5;
      }
      return 0;
    }

    for (const tpl of BUILTIN_TEMPLATES) {
      let gui;
      try {
        gui = new GuiBridge({ template: tpl });
      } catch {
        continue;
      }
      const m = gui.match(p);
      if (m > best) best = m;
    }

    const hasWindow = !!(p.windowTitle || p.processName);
    const guiTransport = p.transport === 'gui' || p.mode === 'desktop' || !!p.gui;
    if (hasWindow && guiTransport) best = Math.max(best, 0.45);
    else if (guiTransport && !hasWindow) best = Math.max(best, 0.25);
    // 有窗口标题但标题不像考试（如"记事本"）时保持 0：别去抢浏览器适配器的活

    return Math.round(Math.min(1, best) * 1000) / 1000;
  },

  /**
   * 读当前这一屏的题目。
   *
   * ctx = { transport:'gui', gui:GuiBridge, ocr, template?, screenshot?, coords?, windowTitle? }
   *
   * 返回字段：
   *   ok         自证伪通过（没有 anomalies）才为 true
   *   platform   'desktop:<模板id>'（ok:false 时退化成 'desktop'）
   *   page       { title, url:null, kind:'desktop' }
   *   questions  [{ index, qid, type, stem, options:[{key,text,rect}], current }]
   *              qid 形如 '<模板id>:q3' —— 带模板前缀，避免不同客户端同题号撞库
   *   anomalies  硬问题（会 ok:false），每条是中文说明
   *   warnings   软问题（不影响 ok），如"没有题号锚点，靠选项字母重复切块"
   *   template   { id, label, path, source }
   *   regions    每个区域读到了多少行 —— 排查"某区域是不是压根没配对"用
   *   screenshot { path, rect } | null
   */
  async read(ctx = {}) {
    const g = ensureGui(ctx);
    if (!g.ok) {
      return emptyRead([`${g.reason}：${g.detail || ''}`.trim()], { title: ctx.windowTitle || null });
    }
    const gui = g.gui;
    const tpl = gui.template;

    const anomalies = [];
    const warnings = [];
    const regions = [];
    const all = [];

    const names = Object.keys(tpl.regions).filter(n => !SKIP_REGIONS.has(n));
    if (!names.length) {
      return emptyRead(['no-readable-region：模板 regions 里除了答案卡/分数区没有可读区域'], {
        title: ctx.windowTitle || null,
        template: { id: tpl.id, label: tpl.label, path: tpl.path || null, source: tpl.source },
      });
    }

    for (const name of names) {
      let lines = [];
      try {
        lines = await gui.readRegion(name);
      } catch (e) {
        anomalies.push(`ocr-error:${name}：${String(e && e.message ? e.message : e)}`);
        regions.push({ name, lines: 0, error: true });
        continue;
      }
      regions.push({ name, lines: lines.length });
      if (!lines.length) anomalies.push(`empty-region:${name}（OCR 一行都没读到：区域坐标可能不对，或窗口不在这个位置）`);
      all.push(...lines);
    }

    // 按阅读顺序还原：模板区域只是裁剪提示，多区域的行必须重新按 y/x 排序，
    // 否则题干和选项会错位 —— 错位就是把 A 题的选项挂到 B 题上作答。
    //
    // 排序前先去重：两个区域叠在一起（stem 和 options 都裁到整屏、或用户把区域画宽了）
    // 时，同一行会被读两次，题数直接翻倍。这正是"脚本坏了自己不知道"的另一种长相，
    // 所以在入口就把同位置同文本的行折叠掉；文本相同但位置不同的行绝不动（那是真的重复题）。
    const ordered = sortLines(dedupeLines(all), { rowTolerance: 8 });
    const parsed = gui.parse(ordered);
    const parseWarnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
    const parseAnomalies = Array.isArray(parsed.anomalies) ? parsed.anomalies : [];
    warnings.push(...parseWarnings);
    anomalies.push(...parseAnomalies);

    const questions = parsed.map((q, i) => ({
      index: q.index != null ? q.index : i + 1,
      // 带模板前缀：同一个题库里可能同时存着两个客户端的"第 3 题"，不隔离会互相污染
      qid: `${tpl.id}:${q.qid || `t${q.index || i + 1}`}`,
      type: q.type || '未知',
      stem: q.stem || '',
      options: Array.isArray(q.options)
        ? q.options.map(o => (o.rect ? { key: o.key, text: o.text, rect: o.rect } : { key: o.key, text: o.text }))
        : [],
      current: q.current || null,
      rect: q.rect || null,
    }));

    // ── 自证伪（硬要求，一条都不能省）───────────────────────────────
    if (!questions.length) anomalies.push('no-questions：一题都没解析出来（模板锚点和界面对不上，或区域读错了）');

    for (const q of questions) {
      if (!q.stem) anomalies.push(`empty-stem:第${q.index}题（题干为空：题号锚点可能切错，或题干被拆到了选项区）`);
      if (q.options.length < 2 && !NO_OPTION_TYPES.has(q.type)) {
        anomalies.push(`few-options:第${q.index}题只有 ${q.options.length} 个选项（选择题至少 2 个，否则就是没读全）`);
      }
    }

    // 相邻题题干完全相同：历史事故就是栽在这里（同一题被当成 60 题）
    for (let i = 1; i < questions.length; i++) {
      const a = normStem(questions[i - 1].stem);
      const b = normStem(questions[i].stem);
      if (a !== '' && a === b) {
        anomalies.push(`duplicate-adjacent-stem:第${questions[i - 1].index}题与第${questions[i].index}题题干完全相同（多半是重复读了同一屏，别当两题答）`);
      }
    }

    // 非相邻重复也给信号：可能是整屏被 OCR 读了两遍（滚动没生效）
    const seen = new Map();
    for (const q of questions) {
      const key = normStem(q.stem);
      if (!key) continue;
      if (seen.has(key)) {
        anomalies.push(`duplicate-stem:第${seen.get(key)}题与第${q.index}题重复（整屏可能被读了两次）`);
      } else {
        seen.set(key, q.index);
      }
    }

    return {
      ok: anomalies.length === 0,
      platform: `desktop:${tpl.id}`,
      adapter: 'generic-desktop',
      page: { title: ctx.windowTitle || null, url: null, kind: 'desktop' },
      questions,
      anomalies,
      warnings,
      template: { id: tpl.id, label: tpl.label, path: tpl.path || null, source: tpl.source },
      regions,
      screenshot: ctx.screenshot ? { path: ctx.screenshot.path || null, rect: ctx.screenshot.rect || null } : null,
    };
  },

  /**
   * 作答一题：只出计划，不点。
   *
   * 返回（计划可用，还没执行）：
   *   { ok:false, needsExecution:true, reason:'needs-execution', question, expected, mode,
   *     steps:[{do:'click',x,y,note} | {do:'hotkey',keys,note} | {do:'type',text,note}],
   *     verify:{how:'ocr',region,expect}, howTo }
   *   注意 ok 一定是 false —— 没执行、没回读，就不是"答好了"。上层看到 needsExecution
   *   就去执行，别把它当失败，也别当成功。
   *
   * 返回（计划不出来）：
   *   { ok:false, needsExecution:false, reason, missing:[中文说明], steps:[] }
   *   reason ∈ empty-answer / bad-answer-format / missing-coordinates / missing-hotkey-map /
   *            single-choice-needs-one-key / multi-choice-needs-two-keys / text-answer-for-choice-question /
   *            no-question / no-template / no-ocr / bad-template
   *
   * 执行方式（上层 agent 侧）：
   *   1. 依次执行 steps：click → saperm_click(x,y)；hotkey → saperm_hotkey(keys)；
   *      type → saperm_type(text)
   *   2. 立刻按 verify 回读：saperm_vision(engine='ocr', 区域=verify.region)，
   *      看到 verify.expect（选项字母/判断题词/键入的文字）才算生效
   *   3. 回读不中就重试一次（坐标可能因为滚动/弹窗过期），仍不中就把这题标 unverified 并停，
   *      不要把"没生效"当"已答完"继续往下走
   *   4. 全卷答完想看分数就调 score()
   */
  async answerOne(ctx = {}, { question, answer } = {}) {
    const g = ensureGui(ctx);
    if (!g.ok) {
      return { ok: false, needsExecution: false, reason: g.reason, detail: g.detail || null, missing: [g.detail || g.reason], steps: [] };
    }
    const gui = g.gui;

    // 先按题型把答案格式过一遍：格式不对就没有"坐标缺不缺"这回事了
    const norm = normalizeAnswer(answer, question && question.type, gui.template);
    if (!norm.ok) {
      return {
        ok: false,
        needsExecution: false,
        reason: norm.reason,
        question: refOf(question),
        expected: null,
        missing: [norm.detail || `答案「${answer == null ? '' : answer}」不符合题型 ${(question && question.type) || '未知'} 的格式`],
        steps: [],
      };
    }

    const plan = gui.planAnswer(question, answer);
    if (!plan.ok) {
      return {
        ok: false,
        needsExecution: false,
        reason: plan.reason,
        question: refOf(question),
        expected: plan.expected == null ? null : plan.expected,
        missing: plan.missing || [],
        steps: [],
      };
    }

    return {
      ok: false,           // 没执行、没回读 → 永远不是 true（registry 铁律）
      needsExecution: true,
      reason: 'needs-execution',
      question: refOf(question),
      expected: plan.expected,
      mode: plan.mode,
      steps: plan.steps,
      verify: plan.verify,
      template: { id: gui.template.id, label: gui.template.label },
      howTo: '用上层 agent 的 saperm_click / saperm_hotkey / saperm_type 依次执行 steps（坐标已是屏幕绝对坐标）；'
        + '执行完立刻按 verify 做 OCR 回读，命中 verify.expect 才算这一步生效；不中就重试一次，仍不中就把这题标 unverified 并停。',
    };
  },

  /**
   * 读分数：按模板 scoreRegion（默认 answerCard）取 OCR，抽 满分/得分/成绩/N分。
   *
   * 返回：
   *   { ok:true, full, score, raw, region, papers }
   *     full   满分（读到才给，否则 null）—— 数值，不取整
   *     score  得分（读到才给，否则 null）
   *     raw    该区域 OCR 拼起来的原文 —— 排查"到底读到了什么"必须留着
   *     papers 形如 [{n:1,score:88}] 的历次作答（部分客户端会列出来）
   *   { ok:false, reason, raw, region }
   *     reason='no-score-region'   模板里没有答案卡/分数区（这是配置问题，不是页面问题）
   *           'empty-score-region' 区域有但一个字没读到（窗口位置/遮挡问题）
   *           'no-score-number'    读到了文字但抠不出数字（模板区域可能盖住了标题而不是分数）
   *   注意：抽不到就 ok:false，不返回 0 分 —— "0 分"和"没读到"混了会误报已交卷。
   */
  async score(ctx = {}) {
    const g = ensureGui(ctx);
    if (!g.ok) return { ok: false, reason: g.reason, raw: '', full: null, score: null, detail: g.detail || null };
    const gui = g.gui;
    const region = gui.template.scoreRegion || 'answerCard';

    if (!gui.hasRegion(region)) {
      return {
        ok: false,
        reason: 'no-score-region',
        raw: '',
        full: null,
        score: null,
        region,
        detail: `模板 ${gui.template.id} 没有 regions.${region}；桌面客户端分数可能在标题栏或弹出框里，把区域补上再读`,
      };
    }

    let lines = [];
    try {
      lines = await gui.readRegion(region);
    } catch (e) {
      return { ok: false, reason: 'ocr-error', raw: '', full: null, score: null, region, detail: String(e && e.message ? e.message : e) };
    }

    const raw = lines.map(l => String(l.text || '')).join(' ').replace(/\s+/g, ' ').trim();
    if (!raw) {
      return { ok: false, reason: 'empty-score-region', raw: '', full: null, score: null, region };
    }

    const parsed = extractScore(raw);
    if (parsed.score == null && parsed.full == null) {
      return { ok: false, reason: 'no-score-number', raw, full: null, score: null, region };
    }
    return {
      ok: true,
      full: parsed.full,
      score: parsed.score,
      raw,
      region,
      papers: parsed.papers,
    };
  },
};

// 自注册：与 registry.mjs 的约定一致（同一个 id 重复注册是覆盖，不是报错）
registerAdapter(genericDesktop);

export default genericDesktop;
