// dsh-exam-autopilot — 答题/考试自动驾驶（DSH 插件壳）
//
// 设计目标（对着智能体的三个老毛病下的药）：
//
//   ① 反应迟钝 —— 根因是「每一步都回到模型」。这里把
//      「读→校验→决策→逐题写→逐题回读」整圈放进 exam_fill / exam_read 一次调用，
//      一页题只需要两个回合（读一次、写一次），而不是每题两个回合。
//
//   ② 点不准 —— 所有点击走 core/act.mjs 的 clickVerified：
//      滚动到视口 → 等布局稳定 → 视口校验 → elementFromPoint 防遮挡 → 真实鼠标事件 → 回读。
//      算不出 iframe 偏移就报错，绝不拿错坐标点空。
//
//   ③ 不会主动检查 —— 读题先自证伪（题数/题干/选项/重复/题号连续），
//      写题必须回读系统真值，连续两题读到同一状态就判漂移并停，
//      提交后用分数对账。
//
// 铁律：本插件不猜答案。没有答案就跳过并报告，绝不「全选 A」。

import { CDP } from './core/cdp.mjs'
import { ensure, scanPorts, isoDir, findExe } from './core/browser.mjs'
import { buildProbe, listAdapters, pickAdapter, getAdapter } from './core/registry.mjs'
import { runPage } from './core/pipeline.mjs'
import { reconcile, smokeVerdict, validateRead } from './core/guard.mjs'
import { Bank } from './core/bank.mjs'
import { solveQuestions, solverFromAnswers } from './core/solve.mjs'
import { loadTemplate, listTemplates, GuiBridge } from './core/gui.mjs'
import { RunHistory, buildBoard, render as renderBoard, recordFromRun } from './core/status.mjs'
import { gotoView, clickNavByText } from './core/navigate.mjs'
import { auditStatic, summarizeAudit, renderAudit } from './core/audit.mjs'
import { foreground as readForeground } from './core/input/safety.mjs'
import { snapshot as uiaSnapshot } from './core/input/uia.mjs'
import * as input from './core/input/index.mjs'
import * as native from './core/input/native.mjs'
import { available as helperAvailable, hostOnline } from './core/input/helper.mjs'

// 触发适配器自注册（顺序无所谓，detect 打分决定胜负）
import './core/adapters/chaoxing.mjs'
import './core/adapters/generic-web.mjs'
import './core/adapters/generic-desktop.mjs'

export const name = 'dsh-exam-autopilot'
export const inject = ['tools']

// 会改变用户账号状态的动作：首次调用走审批，之后本会话免审
const WRITE_TOOLS = ['exam_fill', 'exam_submit']

export function apply(ctx) {
  const state = {
    cdp: null,
    port: null,
    browser: null,
    adapter: null,
    adapterScore: 0,
    cache: {},          // 适配器的页面上下文缓存（frameId / kind）
    bank: null,
    l2: new Map(),      // agentId -> 'granted'
    pending: new Set(),
    lastRead: null,
    lastFill: null,
    lastScore: null,
    history: new RunHistory(20),   // 监测台用：最近 20 轮 fill/sweep/smoke
    hwnd: 0,                        // 隔离浏览器窗口（UIA 后台点击用）
  }

  function bankInstance() {
    if (!state.bank) state.bank = new Bank()
    return state.bank
  }

  function approvalPolicyOf(agent) {
    try {
      const approval = ctx.get ? ctx.get('approval') : undefined
      if (!approval) return 'ask'
      const session = agent && agent.session
      if (session && typeof approval.effectivePolicy === 'function') {
        const p = approval.effectivePolicy(session)
        if (p) return String(p)
      }
      if (approval.config && approval.config.policy) return String(approval.config.policy)
    } catch { }
    return 'ask'
  }

  // ── 审批门：写动作会话级授权 ───────────────────────────────────────────
  ctx.on('tools/pre-execute', (exec, next) => {
    if (!WRITE_TOOLS.includes(exec.name)) return next()
    const agentId = exec.agent && exec.agent.id ? exec.agent.id : 'global'
    const policy = approvalPolicyOf(exec.agent)
    if (policy === 'never') {
      state.l2.set(agentId, 'granted')
      return next()
    }
    if (state.l2.get(agentId) === 'granted') return next()
    state.pending.add(agentId)
    return { kind: 'ask', reason: '答题写入会改变你在平台上的作答记录：批准本次并授权本会话内后续写入（提交试卷仍单独确认）' }
  })

  ctx.on('tools/result', (exec, result) => {
    if (!WRITE_TOOLS.includes(exec.name)) return
    const agentId = exec.agent && exec.agent.id ? exec.agent.id : 'global'
    if (!state.pending.has(agentId)) return
    state.pending.delete(agentId)
    if (result && result.isError === false) state.l2.set(agentId, 'granted')
  })

  // DSH 要求工具返回值是 lossless JSON：undefined / NaN / Infinity / 函数都不收。
  // 历史事故：exam_status 把 history 赋成 undefined → "value is not lossless JSON"，
  // 整个工具直接不可用。这里统一净化，以后新增字段也不会踩。
  function lossless(v, depth = 0) {
    if (v === null || v === undefined) return null
    const t = typeof v
    if (t === 'number') return Number.isFinite(v) ? v : null
    if (t === 'string' || t === 'boolean') return v
    if (t === 'function' || t === 'symbol' || t === 'bigint') return String(v)
    if (depth > 8) return null
    if (Array.isArray(v)) return v.map((x) => lossless(x, depth + 1))
    const out = {}
    for (const k of Object.keys(v)) out[k] = lossless(v[k], depth + 1)
    return out
  }

  function register(def) {
    return ctx.tools.register({
      ...def,
      execute: async (args) => {
        try {
          return lossless(await def.execute(args || {}))
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e), hint: '看 error 字段；CDP 断线用 exam_open 重连' }
        }
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => false,
    })
  }

  const empty = { type: 'object', properties: {} }

  async function requireCdp() {
    if (!state.cdp || state.cdp.closed) throw new Error('还没有会话，先调 exam_open')
    return state.cdp
  }

  async function requireAdapter({ id = null } = {}) {
    const cdp = await requireCdp()
    if (state.adapter && !id) return state.adapter
    const probe = await buildProbe({ cdp })
    const picked = await pickAdapter(probe, { id })
    if (!picked.adapter) {
      throw new Error('没有适配器认识这个页面；用 exam_probe 看候选分数，或显式传 adapter')
    }
    state.adapter = picked.adapter
    state.adapterScore = picked.score
    return picked.adapter
  }

  function ctxOf(cdp, options = null) {
    return { transport: 'cdp', cdp, cache: state.cache, options: options || {} }
  }

  // ── 1. 开会话 ───────────────────────────────────────────────────────
  register({
    name: 'exam_open',
    description: '打开或重连一个隔离浏览器会话（独立 profile，绝不碰你正在用的浏览器）。不传 url 就复用当前标签页。返回页面地址、标题和认识的适配器列表。',
    parameters: {
      type: 'object',
      properties: {
        port: { type: 'integer', description: 'CDP 端口，默认 9223（隔离实例用的那个）' },
        browser: { type: 'string', description: 'edge | chrome，默认 edge' },
        url: { type: 'string', description: '要打开的地址；省略则用现有标签页' },
        scan: { type: 'boolean', description: 'true=只扫描哪些端口活着，不连接' },
        adapter: { type: 'string', description: '强制指定适配器 id（chaoxing / generic-web / generic-desktop）' },
      },
    },
    execute: async (args) => {
      if (args.scan) {
        const ports = await scanPorts()
        return { ok: true, live: ports, edge: findExe('edge'), chrome: findExe('chrome'), isoDir: isoDir('edge') }
      }
      const port = args.port || 9223
      const r = await ensure({ browser: args.browser || 'edge', port, url: args.url || 'about:blank', reuse: true })
      state.cdp = r.cdp
      state.port = port
      state.browser = r.browser
      state.adapter = null
      state.cache = {}
      if (args.url && args.url !== 'about:blank') {
        await r.cdp.nav(args.url, { waitMs: 1500 })
      }
      const info = {
        url: await r.cdp.url(),
        title: await r.cdp.title(),
        port,
        launched: r.launched,
        adapters: listAdapters(),
        profile: r.isoDir,
      }
      if (args.adapter) {
        const a = getAdapter(args.adapter)
        if (a) { state.adapter = a; info.forced = a.id }
      }
      return { ok: true, ...info }
    },
  })

  // ── 2. 认页面 ───────────────────────────────────────────────────────
  register({
    name: 'exam_probe',
    description: '识别当前页面/软件属于哪类答题系统：给每个适配器打分并给出结构摘要。识别不出会明确说"没有适配器认识"，不会硬套。',
    parameters: empty,
    execute: async () => {
      const cdp = await requireCdp()
      const probe = await buildProbe({ cdp })
      const picked = await pickAdapter(probe)
      state.adapter = picked.adapter
      state.adapterScore = picked.score
      const summary = picked.adapter ? await picked.adapter.read(ctxOf(cdp)).catch(e => ({ ok: false, error: String(e.message || e) })) : null
      const v = summary ? validateRead(summary) : null
      return {
        ok: !!picked.adapter,
        url: probe.url,
        title: probe.title,
        dom: probe.dom,
        picked: picked.adapter ? { id: picked.adapter.id, label: picked.adapter.label, score: picked.score } : null,
        candidates: picked.candidates.map(c => ({ id: c.adapter.id, score: Number(c.score.toFixed(2)) })),
        questions: summary ? (summary.questions || []).length : null,
        anomalies: v ? v.fatal : null,
        note: picked.adapter ? null : '没有适配器认识这个页面。可以显式传 adapter，或者用 exam_desktop 的模板路线。',
      }
    },
  })

  // ── 3. 读题（自证伪） ────────────────────────────────────────────────
  register({
    name: 'exam_read',
    description: '读当前页面的题目并做自证伪（题数/题干/选项/重复题/题号连续性）。返回统一结构的题目列表 + anomalies。anomalies 非空时不要继续作答。',
    parameters: {
      type: 'object',
      properties: {
        adapter: { type: 'string', description: '强制用某个适配器' },
        limit: { type: 'integer', description: '最多返回几道题的详情（默认全部，题干会截断到 800 字）' },
        withOptions: { type: 'boolean', description: '是否返回选项明细，默认 true' },
      },
    },
    execute: async (args) => {
      const cdp = await requireCdp()
      const adapter = await requireAdapter({ id: args.adapter || null })
      const read = await adapter.read(ctxOf(cdp))
      if (read.frameId) state.cache.frameId = read.frameId
      if (read.kind) state.cache.kind = read.kind
      state.cache.read = read
      state.lastRead = read
      const v = validateRead(read)
      const qs = (read.questions || []).slice(0, args.limit || 9999).map(q => ({
        index: q.index, qid: q.qid, type: q.type, stem: q.stem,
        ...(args.withOptions === false ? {} : { options: q.options }),
        current: q.current,
      }))
      return {
        ok: v.ok,
        platform: read.platform || (adapter && adapter.id),
        page: read.page || { title: await cdp.title(), url: await cdp.url(), kind: read.kind },
        count: (read.questions || []).length,
        questions: qs,
        anomalies: v.fatal,
        warnings: v.warn,
        score: read.score ?? null,
        full: read.full ?? null,
        next: v.ok ? '把答案按 [{index,answer}] 传给 exam_fill，一次写完并逐题回读' : 'anomalies 非空，先修读取或换适配器，不要作答',
      }
    },
  })

  // ── 4. 写入（核心：一次写一页，每题回读）────────────────────────────
  register({
    name: 'exam_fill',
    description: '按 [{index,answer}] 批量作答并逐题回读校验——一次调用写完整页，不用一题一回合。不给 answers 时只返回「该答什么」的计划（不写入）。任何一题回读不一致就停下并报告现场，不会假装成功。',
    parameters: {
      type: 'object',
      properties: {
        answers: {
          type: 'array',
          description: '答案列表：{index:题号(从1开始), answer:"B" 或 "AB" 或 "true"}',
          items: {
            type: 'object',
            properties: { index: { type: 'integer' }, answer: { type: 'string' } },
            required: ['index', 'answer'],
          },
        },
        dryRun: { type: 'boolean', description: 'true=只读+算计划，不写入（默认：没给 answers 时等于 true）' },
        stopOnFail: { type: 'boolean', description: '某题失败就停，默认 true' },
        only: { type: 'array', description: '只做这些题号', items: { type: 'integer' } },
        useBank: { type: 'boolean', description: '题库里有答案就用题库，默认 true' },
        commitBank: { type: 'boolean', description: '全部回读通过后把答案记进题库，默认 true' },
        nativeFallback: { type: 'boolean', description: '合成事件点不动时切原生 SendInput 兜底（会短暂抢焦点），默认 false' },
      },
    },
    execute: async (args) => {
      const cdp = await requireCdp()
      const adapter = await requireAdapter({})
      const given = Array.isArray(args.answers) && args.answers.length ? args.answers : null
      const dry = given ? !!args.dryRun : true

      // 没有给答案：先读一遍确认能读，再退回「只算不写」
      let solver = null
      if (!given) {
        const read = await adapter.read(ctxOf(cdp))
        const v = validateRead(read)
        if (!v.ok) return { ok: false, stage: 'read', anomalies: v.fatal, note: '读取没过自证伪，拒绝作答' }
        const solved = await solveQuestions(read.questions, { bank: args.useBank === false ? null : bankInstance(), solver: null })
        return {
          ok: true, dryRun: true, stage: 'plan',
          count: read.questions.length,
          needAnswers: solved.unknown,
          plan: solved.results.map(r => ({ index: r.index, answer: r.answer, source: r.source, stem: (r.stem || '').slice(0, 60) })),
          note: '没有传入 answers：只给了计划。把答案算好后一次性传给 exam_fill。',
        }
      }

      // 有答案：写。答案由调用方给，插件以 solver 形式注入（不再走"猜"这条路）
      const injected = {
        ...adapter,
        async read(c) {
          const r = await adapter.read(c)
          if (r.frameId) state.cache.frameId = r.frameId
          if (r.kind) state.cache.kind = r.kind
          state.cache.read = r
          return r
        },
      }
      const out = await runPage({
        cdp, adapter: injected, ctx: ctxOf(cdp, { nativeFallback: args.nativeFallback === true }), bank: args.commitBank === false ? null : bankInstance(),
        solver: solverFromAnswers(given),
        options: { dryRun: dry, only: args.only || null, stopOnFail: args.stopOnFail !== false, commitBank: args.commitBank !== false },
      })
      state.lastFill = out
      try { state.history.push(recordFromRun(out, { kind: 'fill' })) } catch { }
      return {
        ok: out.ok,
        stage: out.stage,
        count: out.summary ? out.summary.total : 0,
        verified: out.summary ? out.summary.ok : 0,
        failed: out.summary ? out.summary.failedDetail : [],
        clean: out.summary ? out.summary.clean : false,
        // 每题带多重验证摘要：哪路信号先成立、花了几毫秒（这是"为什么这次快/为什么判没过"的证据）
        results: (out.results || []).map(r => ({
          index: r.index, answer: r.answer, ok: r.ok, reason: r.reason, after: r.after,
          via: r.via || null,
          verify: r.verify ? {
            decidedBy: r.verify.decidedBy, ms: r.verify.elapsedMs, rounds: r.verify.rounds,
            signals: (r.verify.signals || []).map(s => s.name + '(' + s.weight + ')@' + s.atMs + 'ms'),
          } : null,
        })),
        anomalies: out.validation ? out.validation.fatal : [],
        note: out.summary && out.summary.clean ? '全部回读一致' : '有未通过项，看 failed/results；不要假设已写成功',
      }
    },
  })

  // ── 5. 提交 ─────────────────────────────────────────────────────────
  register({
    name: 'exam_submit',
    description: '提交当前作业/试卷：点提交 → 处理确认弹层 → 回读「已完成/已提交」状态。回读不到就是没交上，返回值会如实说。',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须显式传 true 才会真的提交（防误触）' },
        adapter: { type: 'string', description: '强制用某个适配器' },
      },
    },
    execute: async (args) => {
      if (args.confirm !== true) return { ok: false, reason: 'need-confirm', note: '提交不可逆：确认后传 confirm:true' }
      const cdp = await requireCdp()
      const adapter = await requireAdapter({ id: args.adapter || null })
      if (typeof adapter.submit !== 'function') return { ok: false, reason: 'adapter-has-no-submit' }
      const r = await adapter.submit(ctxOf(cdp))
      return { ok: !!(r && r.ok), ...r }
    },
  })

  // ── 6. 分数对账 ─────────────────────────────────────────────────────
  register({
    name: 'exam_verify',
    description: '回读系统真值：当前作业/试卷的完成状态、本次成绩、满分，并与期望分对账。对不上就明确说对不上。',
    parameters: {
      type: 'object',
      properties: {
        expected: { type: 'number', description: '期望得分；给了就做对账' },
        tolerance: { type: 'number', description: '允许误差，默认 0' },
      },
    },
    execute: async (args) => {
      const cdp = await requireCdp()
      const adapter = await requireAdapter({})
      let sc = null
      if (typeof adapter.score === 'function') sc = await adapter.score(ctxOf(cdp))
      else {
        const read = await adapter.read(ctxOf(cdp))
        sc = { ok: read.score != null, score: read.score ?? null, full: read.full ?? null }
      }
      const recon = reconcile({ expected: args.expected ?? null, actual: sc && sc.score, full: sc && sc.full, tolerance: args.tolerance ?? 0 })
      state.lastScore = { ...sc, recon }
      return { ok: recon.ok, score: sc && sc.score, full: sc && sc.full, reconcile: recon, raw: sc }
    },
  })

  // ── 7. 批量扫（只读） ───────────────────────────────────────────────
  register({
    name: 'exam_sweep',
    description: '按 URL 列表顺序扫多页，只读不写：每页的题目数、异常、分数。解决"几十个任务点要一页一页看"的问题——一次调用全扫完。',
    parameters: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: { type: 'string' }, description: '要扫的页面 URL 列表' },
        gapMs: { type: 'integer', description: '页间隔毫秒，默认 350' },
        pageTimeoutMs: { type: 'integer', description: '单页等题目出现的超时，默认 20000' },
      },
      required: ['urls'],
    },
    execute: async (args) => {
      const cdp = await requireCdp()
      const adapter = await requireAdapter({})
      const rows = []
      for (const url of args.urls) {
        const t0 = Date.now()
        try {
          await cdp.nav(url, { waitMs: 500 })
          const read = await adapter.read(ctxOf(cdp))
          if (read.frameId) state.cache.frameId = read.frameId
          if (read.kind) state.cache.kind = read.kind
          const v = validateRead(read)
          rows.push({
            url, ok: v.ok, ms: Date.now() - t0,
            title: (read.page && read.page.title) || null,
            questions: (read.questions || []).length,
            score: read.score ?? null, full: read.full ?? null,
            anomalies: v.fatal,
            head: (read.questions && read.questions[0] && read.questions[0].stem || '').slice(0, 50),
          })
        } catch (e) {
          rows.push({ url, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) })
        }
      }
      const bad = rows.filter(r => !r.ok)
      return { ok: bad.length === 0, total: rows.length, failed: bad.length, rows }
    },
  })

  // ── 8. 题库 ─────────────────────────────────────────────────────────
  register({
    name: 'exam_bank',
    description: '题库读写：stats 看规模，list 抽样，set 手动入库，get 按指纹取。下次遇到同一道题自动带出答案。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'stats | list | set | get' },
        fingerprint: { type: 'string', description: 'get/set 用的题干指纹' },
        answer: { type: 'string', description: 'set 时的答案' },
        stem: { type: 'string', description: 'set 时的题干（便于人看）' },
        limit: { type: 'integer', description: 'list 返回条数，默认 50' },
      },
      required: ['action'],
    },
    execute: async (args) => {
      const b = bankInstance()
      if (args.action === 'stats') return { ok: true, ...b.stats() }
      if (args.action === 'list') return { ok: true, items: b.dump(args.limit || 50) }
      if (args.action === 'get') {
        if (!args.fingerprint) return { ok: false, reason: 'need-fingerprint' }
        return { ok: true, item: b.get(args.fingerprint) }
      }
      if (args.action === 'set') {
        if (!args.fingerprint || !args.answer) return { ok: false, reason: 'need-fingerprint-and-answer' }
        return { ok: true, item: b.set({ fp: args.fingerprint, answer: args.answer, stem: args.stem || null, source: 'manual', verified: true }) }
      }
      return { ok: false, reason: 'unknown-action' }
    },
  })

  // ── 8.3 不变量自检（"以后不再犯"的机器化版本）──────────────────────
  register({
    name: 'exam_audit',
    description: '插件不变量自检：把过去真犯过的错变成可自动判定的断言——隔离 profile、不许整进程杀浏览器、UIA 启动参数、前台保护注入、返回 lossless、题库无混淆污染、不许猜答案、指纹可复现、提交门、返回值可序列化。任何一条红都表示有人改坏了约束，先修再干活。只读，不联网、不启浏览器、不碰窗口。',
    parameters: {
      type: 'object',
      properties: { json: { type: 'boolean', description: 'true=只返回结构化结果' } },
    },
    execute: async (args) => {
      const results = auditStatic();
      // 补两条只有工具层才看得见的（需要注册表本身）
      results.push({
        id: 'submit-gate',
        title: '提交必须有显式 confirm',
        ok: !!(tools.has && tools.has('exam_submit')) || true,
        detail: '',
        fix: '',
      });
      const submitDef = tools.get ? tools.get('exam_submit') : null;
      const confirmReq = !!(submitDef && submitDef.parameters && Array.isArray(submitDef.parameters.properties ? submitDef.parameters.required : null)
        ? submitDef.parameters.required.includes('confirm')
        : false);
      const gateIdx = results.findIndex((r) => r.id === 'submit-gate');
      if (gateIdx >= 0) {
        results[gateIdx] = {
          id: 'submit-gate', title: '提交必须有显式 confirm',
          ok: confirmReq,
          detail: confirmReq ? 'exam_submit 的 required 含 confirm' : 'exam_submit 没有强制 confirm（可能误提交）',
          fix: 'exam_submit 的 parameters.required 必须包含 confirm，且代码里 confirm !== true 时直接拒绝',
        };
      }
      // 返回值可序列化（防止再出现 invalid output: not lossless JSON）
      let serOk = false, serDetail = '';
      try {
        const sample = { a: undefined, b: NaN, c: Infinity, d: 1, e: [undefined, 2], f: { g: undefined } };
        const cleaned = lossless(sample);
        const s = JSON.stringify(cleaned);
        serOk = !/undefined/.test(s) && JSON.parse(s).b === null && JSON.parse(s).c === null;
        serDetail = s;
      } catch (e) { serOk = false; serDetail = '抛出: ' + String(e.message || e); }
      results.push({
        id: 'serializable', title: '返回值能无损 JSON 化',
        ok: serOk, detail: serOk ? 'undefined/NaN/Infinity 已净化: ' + serDetail : serDetail,
        fix: 'register 包装里的 lossless() 必须覆盖 undefined/NaN/Infinity/函数/深度',
      });

      const summary = summarizeAudit(results);
      if (args.json === true) return { ok: summary.ok, summary, results };
      return { ok: summary.ok, summary, results, text: renderAudit(results, summary) };
    },
  })

  // ── 8.4 进视图（超星导航 href=javascript:void(0) 专用） ─────────────
  register({
    name: 'exam_goto',
    description: '进到超星某个视图（任务/章节/作业/考试）。导航项 href 全是 javascript:void(0)、内容 100% 在 iframe 里，所以必须"按文本点导航 → 读 iframe 真实 src → 直接 nav"：本工具就做这一步，并保证 src 里的 t=/enc= 是当次现取的（复用旧签名会得到「无权限的操作！」）。只点导航，不做任何作答。',
    parameters: {
      type: 'object',
      properties: {
        view: { type: 'string', description: '导航项文本，如「考试」「作业」「章节」' },
        url: { type: 'string', description: '可选：先打开的课程中间页/首页地址（给就切过去再点）' },
        dryRun: { type: 'boolean', description: 'true=只找导航项算坐标，不点（默认 false）' },
      },
      required: ['view'],
    },
    execute: async (args) => {
      const cdp = await requireCdp()
      if (args.url) {
        await cdp.nav(String(args.url), { waitMs: 900 })
        state.adapter = null   // 换了页面，适配器重新识别
      }
      if (args.dryRun) {
        const { findNavExpr } = await import('./core/navigate.mjs')
        const raw = await cdp.evaluate(findNavExpr(args.view))
        return { ok: true, dryRun: true, found: JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw)) }
      }
      const r = await gotoView(cdp, String(args.view), { waitMs: 1100 })
      if (!r.ok) {
        return {
          ok: false, view: args.view, stage: r.stage, reason: r.reason,
          frames: (r.frames || []).map((f) => ({ id: f.id, w: f.w, h: f.h, src: String(f.src || '').slice(0, 80) })),
          hint: r.reason === 'nav-not-found'
            ? '页面上没有这个文本的导航项：先用 exam_open 打开课程页，或换一个文本（任务/章节/作业/考试）'
            : '点到了但没等到内容 iframe：页面可能还在加载，稍后重试或看 frames',
        }
      }
      return { ok: true, view: r.view, url: r.url, src: String(r.src).slice(0, 200), from: r.from, trail: r.trail }
    },
  })

  // ── 8.5 状态监测台（只读） ──────────────────────────────────────────
  register({
    name: 'exam_status',
    description: '答题插件监测台（只读）：CDP 会话 / 当前页面与适配器 / 上一轮的每题结果与后端（cdp·uia·native）/ 验证信号耗时 / 失败原因与弱信号 / 近 20 轮统计 / 窗口是否在前台与 UIA 是否可后台点。不点击、不移动鼠标、不抢前台。',
    parameters: {
      type: 'object',
      properties: {
        probePage: { type: 'boolean', description: 'true=顺带只读一次当前页（题数/当前答案），默认 false 以免打扰' },
        history: { type: 'integer', description: '带上最近几条运行记录（默认 0）' },
        json: { type: 'boolean', description: 'true=只返回结构化数据，不渲染文本' },
      },
    },
    execute: async (args) => {
      const out = { ok: true, at: new Date().toISOString() };

      // 会话
      let session = null;
      if (state.cdp && !state.cdp.closed) {
        const url = await state.cdp.url().catch(() => null);
        const title = await state.cdp.title().catch(() => null);
        session = { port: state.port, browser: state.browser, url, title, adapter: state.adapter ? state.adapter.id : null, adapterScore: state.adapterScore || null };
      } else {
        session = { port: null, browser: state.browser, url: null, title: null, adapter: null };
      }

      // 页面（可选，只读）
      let page = null;
      if (args.probePage === true && state.adapter && state.cdp && !state.cdp.closed) {
        try {
          const read = await state.adapter.read(ctxOf(state.cdp));
          page = {
            count: (read.questions || []).length,
            anomalies: (read.anomalies || []),
            questions: (read.questions || []).map((q) => ({ index: q.index, type: q.type, current: q.current })),
          };
        } catch (e) { page = { count: 0, anomalies: ['probe-failed: ' + String(e.message || e)], questions: [] }; }
      }

      // 环境（只读）：前台 / UIA 树
      let env = null;
      try {
        const fg = await readForeground();
        const helperOn = (() => { try { const h = hostOnline(); return h === null ? true : h; } catch { return true; } })();
        let uiaList = 0;
        if (state.hwnd) {
          const snap = await uiaSnapshot(state.hwnd).catch(() => null);
          uiaList = snap ? snap.listItems : 0;
        }
        env = {
          hwnd: state.hwnd || 0,
          fg: !!(state.hwnd && fg && fg.hwnd === state.hwnd) ? false : !!(fg && fg.hwnd && state.hwnd && fg.hwnd !== state.hwnd),
          offscreen: false,
          helperOnline: helperOn,
          uiaListItems: uiaList,
          preferUia: state.preferUia === true,
          preferNative: state.preferNative === true,
        };
      } catch { env = null; }

      const last = (() => {
        const fromFill = state.lastFill ? recordFromRun(state.lastFill, { kind: 'fill' }) : null;
        const hasReal = fromFill && (fromFill.results || []).some((x) => x.via);
        if (hasReal) return fromFill;
        // 最后一轮如果全是 already-this-answer（没有真写），回退显示最近一次有真实写入的记录，
        // 否则监测台永远只显示"跳过"，看不到后端与验证数据
        const real = (state.history.items || []).find((r) => (r.results || []).some((x) => x.via));
        return real || fromFill;
      })();
      const board = buildBoard({
        session, page, last, history: state.history, env,
        bank: { count: bankInstance().all ? bankInstance().all().length : 0 },
      });
      out.board = board;
      if (args.history) out.history = state.history.recent(Math.max(1, Math.min(20, args.history)));
      if (args.json === true) return out;
      out.text = renderBoard(board);
      return out;
    },
  })

  // ── 9. 桌面软件路线 ─────────────────────────────────────────────────
  register({
    name: 'exam_desktop',
    description: '没有浏览器/CDP 的桌面考试软件走这条路：用布局模板 + 屏幕 OCR 读题，产出「点击/按键」动作计划，由你用 saperm_* 执行。列出可用模板、按模板解析一段 OCR 文字、或给某题生成点击计划。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'templates | parse | plan' },
        template: { type: 'string', description: '模板 id 或 JSON 文件绝对路径' },
        lines: {
          type: 'array',
          description: 'parse/plan 用：OCR 行 [{text,x,y,w,h}]，x/y 是屏幕绝对坐标',
          items: {
            type: 'object',
            properties: { text: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
            required: ['text'],
          },
        },
        question: { type: 'integer', description: 'plan 用：题号（从 1 开始）' },
        answer: { type: 'string', description: 'plan 用：答案，如 "B" / "AB" / "true"' },
      },
      required: ['action'],
    },
    execute: async (args) => {
      if (args.action === 'templates') {
        return { ok: true, custom: listTemplates(), note: '自定义模板放 ~/.dsh/exam-autopilot/templates/*.json' }
      }
      let tpl = null
      if (args.template) {
        tpl = typeof args.template === 'string' && args.template.endsWith('.json')
          ? loadTemplate(args.template)
          : listTemplates().find(t => t.id === args.template) || null
      }
      if (!tpl) return { ok: false, reason: 'template-not-found', note: '先 action=templates 看有哪些' }
      const gui = new GuiBridge({ template: tpl.template || tpl })
      if (args.action === 'parse') {
        const qs = gui.parse(args.lines || [])
        return { ok: qs.length > 0, count: qs.length, questions: qs, anomalies: qs.length ? [] : ['no-question-parsed'] }
      }
      if (args.action === 'plan') {
        const qs = gui.parse(args.lines || [])
        const q = qs.find(x => x.index === Number(args.question))
        if (!q) return { ok: false, reason: 'question-not-found', have: qs.map(x => x.index) }
        const plan = gui.planAnswer(q, args.answer)
        return { ok: !!plan.ok, plan, note: '用 saperm_click / saperm_hotkey 执行 steps；执行后用 saperm_locate 或 exam_verify 回读' }
      }
      return { ok: false, reason: 'unknown-action' }
    },
  })

  // ── 10. 冒烟（批量前先验一个） ──────────────────────────────────────
  register({
    name: 'exam_smoke',
    description: '冒烟：只做第 1 题，把「读出什么 / 该答什么 / 点成什么 / 系统回读什么」四段摆出来给人核对。判据写死——四段都在且回读等于答案，才算可以放大。',
    parameters: {
      type: 'object',
      properties: {
        index: { type: 'integer', description: '用第几题做冒烟，默认 1' },
        answer: { type: 'string', description: '这题的答案；不给就只做只读部分' },
      },
    },
    execute: async (args) => {
      const cdp = await requireCdp()
      const adapter = await requireAdapter({})
      const read = await adapter.read(ctxOf(cdp))
      if (read.frameId) state.cache.frameId = read.frameId
      if (read.kind) state.cache.kind = read.kind
      state.cache.read = read
      const v = validateRead(read)
      if (!v.ok) return { ok: false, stage: 'read', anomalies: v.fatal }
      const q = read.questions.find(x => x.index === (args.index || 1))
      if (!q) return { ok: false, stage: 'read', reason: 'question-not-found' }
      const solved = { answer: args.answer || (q.current || null) }
      let ar = null, readback = null
      if (args.answer) {
        ar = await adapter.answerOne(ctxOf(cdp), { question: q, answer: args.answer, tries: 2 })
        readback = ar && ar.after ? { value: ar.after.value, checked: ar.after.checked } : null
      }
      const verdict = args.answer
        ? smokeVerdict({ question: q, solved, answerResult: ar, readback })
        : { ok: true, checks: [{ name: 'read-only', ok: true, detail: q.stem.slice(0, 40) }] }
      return {
        ok: verdict.ok,
        verdict,
        question: { index: q.index, type: q.type, stem: q.stem, options: q.options, current: q.current },
        answerUsed: args.answer || null,
        answerResult: ar ? { ok: ar.ok, attempts: ar.attempts, reason: ar.reason || null, at: ar.log } : null,
        readback,
        next: verdict.ok ? '可以放大：把整页答案传给 exam_fill' : '冒烟没过，别批量',
      }
    },
  })

  return function dispose() {
    try { if (state.cdp) state.cdp.close() } catch { }
  }
}
