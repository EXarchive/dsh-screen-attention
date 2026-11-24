/**
 * core/status.mjs — 插件监测台（答题插件自己的运行状态）
 *
 * 回答四个问题（全部来自真值，不靠"我记得跑过"）：
 *   1 会话在不在：CDP 端口/浏览器/当前 URL/识别到的适配器与分数
 *   2 页面现在什么样：题数、自证伪异常、每题当前答案（只读，绝不点）
 *   3 上一轮/近几轮干得怎么样：进度、每题用的后端（cdp/uia/native）、验证信号与耗时、失败原因
 *   4 环境能不能后台干：窗口 hwnd / 是否前台 / 是否 offscreen / helper 在线 / UIA 树是否可用
 *
 * 铁律：只读。不点击、不移动鼠标、不抢前台、不启动浏览器。
 */

const ICON = { ok: '✓', warn: '!', bad: '✗', idle: '-', unknown: '?' };

/** 环形缓冲：保留最近 N 次运行记录 */
export class RunHistory {
  constructor(limit = 20) { this.limit = limit; this.items = []; }
  push(rec) {
    this.items.unshift({ at: new Date().toISOString(), ...rec });
    if (this.items.length > this.limit) this.items.length = this.limit;
    return rec;
  }
  recent(n = 5) { return this.items.slice(0, n); }
  stats() {
    const all = this.items;
    if (!all.length) return { runs: 0 };
    const q = all.flatMap((r) => r.results || []);
    const okQ = q.filter((x) => x.ok).length;
    const byVia = {};
    for (const x of q) byVia[x.via || 'click'] = (byVia[x.via || 'click'] || 0) + 1;
    const ms = q.map((x) => x.ms).filter((x) => Number.isFinite(x));
    return {
      runs: all.length,
      questions: q.length,
      okRate: q.length ? Math.round((okQ / q.length) * 100) : null,
      byVia,
      avgVerifyMs: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null,
      lastFailReasons: [...new Set(q.filter((x) => !x.ok && x.reason).map((x) => x.reason))].slice(0, 3),
    };
  }
}

/**
 * @param {object} input
 *  - session {port, browser, url, title, adapter, adapterScore}
 *  - page    {count, anomalies[], questions:[{index,type,current,options}]}
 *  - last    {at, stage, ok, total, okCount, timings, results[]}
 *  - history RunHistory 实例
 *  - env     {hwnd, fg, offscreen, helperOnline, uiaListItems, preferUia, preferNative}
 *  - bank    {count}
 */
export function buildBoard({ session = null, page = null, last = null, history = null, env = null, bank = null } = {}) {
  const rows = [];
  const red = [];
  const warn = [];
  const sec = (title, list) => rows.push({ title, rows: list });

  if (session) {
    const connected = !!session.port;
    sec('会话', [
      { item: 'CDP', value: connected ? `127.0.0.1:${session.port} (${session.browser || 'edge'})` : '未连接（先 exam_open）', status: connected ? 'ok' : 'bad' },
      { item: '页面', value: (session.title || '').slice(0, 44) || '—', status: connected ? 'ok' : 'idle' },
      { item: 'URL', value: (session.url || '—').slice(0, 76), status: connected ? 'ok' : 'idle' },
      { item: '适配器', value: session.adapter ? `${session.adapter}${session.adapterScore != null ? ' (' + session.adapterScore + ')' : ''}` : (connected ? '未识别' : '—'), status: session.adapter ? 'ok' : (connected ? 'warn' : 'idle') },
    ]);
    if (!connected) red.push('CDP 未连接：先 exam_open');
    else if (!session.adapter) warn.push('当前页没有适配器认领：用 exam_probe 看候选分数');
  }

  if (page) {
    const qs = page.questions || [];
    const answered = qs.filter((q) => String(q.current || '').trim()).length;
    sec('页面', [
      { item: '题数', value: String(page.count ?? qs.length), status: (page.count ?? qs.length) ? 'ok' : 'warn' },
      { item: '已答', value: `${answered}/${qs.length}`, status: answered ? 'ok' : 'idle' },
      { item: '自证伪', value: (page.anomalies || []).length ? (page.anomalies || []).join(', ') : '无异常', status: (page.anomalies || []).length ? 'bad' : 'ok' },
    ]);
    if ((page.anomalies || []).length) red.push('读题异常（' + page.anomalies[0] + '）：按铁律拒绝作答');
    const preview = qs.slice(0, 8).map((q) => `#${q.index}${String(q.type || '').includes('判断') ? '(判)' : ''}=${String(q.current || '—')}`);
    if (preview.length) rows.push({ title: '答案概览（前 8 题）', rows: [{ item: '当前值', value: preview.join('  '), status: 'ok' }] });
  }

  if (last) {
    const rs = last.results || [];
    const okCount = last.okCount ?? rs.filter((r) => r.ok).length;
    // no-answer = "调用方没给这题答案所以跳过"，不是失败；只对真正尝试过的题判成败
    const attempted = rs.filter((r) => r.ok || r.reason !== 'no-answer');
    const skipped = rs.length - attempted.length;
    const allOk = attempted.length > 0 && attempted.every((r) => r.ok);
    const partial = !last.ok && allOk;
    const via = {};
    for (const r of rs) if (r.via) via[r.via] = (via[r.via] || 0) + 1;
    const msList = rs.map((r) => r.ms).filter((x) => Number.isFinite(x));
    const verdict = last.ok ? '通过' : (partial ? (skipped ? `部分完成（跳过 ${skipped} 题）` : '部分完成') : '未通过');
    sec('上一轮', [
      { item: '结果', value: `${last.stage || '—'} / ${verdict}  ${okCount}/${last.total ?? rs.length}`, status: last.ok ? 'ok' : (partial ? 'idle' : 'bad') },
      { item: '耗时分解', value: last.timings ? `读 ${last.timings.read}ms · 解 ${last.timings.solve}ms · 写 ${last.timings.write}ms` : '无', status: 'ok' },
      { item: '后端分布', value: Object.keys(via).length ? Object.entries(via).map(([k, v]) => `${k}×${v}`).join('  ') : '—', status: 'ok' },
      { item: '验证耗时', value: msList.length ? `avg ${Math.round(msList.reduce((a, b) => a + b, 0) / msList.length)}ms` : '—', status: 'ok' },
    ]);
    const fails = attempted.filter((r) => !r.ok).slice(0, 3);
    if (fails.length) {
      sec('失败原因', fails.map((r) => ({ item: `#${r.index}`, value: (r.reason || 'unknown') + (r.via ? ` (via ${r.via})` : ''), status: 'bad' })));
      warn.push('上一轮有未通过项：看 results 的 reason，别假设已写成功');
    }
    if (partial) warn.push(`上一轮只做了 ${okCount}/${last.total} 题（用了 only/answers 子集），其余题未动`);
    const weak = rs.filter((r) => r.weakOnly);
    if (weak.length) sec('弱信号告警', weak.map((r) => ({ item: `#${r.index}`, value: '界面有反应但真值没变（不算成功）', status: 'warn' })));
  } else {
    sec('上一轮', [{ item: '状态', value: '本会话还没跑过 fill/sweep', status: 'idle' }]);
  }

  if (history) {
    const s = history.stats();
    sec('历史', [
      { item: '运行次数', value: String(s.runs || 0), status: 'ok' },
      { item: '累计题数', value: String(s.questions || 0), status: 'ok' },
      { item: '通过率', value: s.okRate == null ? '—' : s.okRate + '%', status: s.okRate != null && s.okRate < 90 ? 'warn' : 'ok' },
      { item: '平均验证', value: s.avgVerifyMs == null ? '—' : s.avgVerifyMs + 'ms', status: 'ok' },
    ]);
  }

  if (env) {
    const uiaOk = Number(env.uiaListItems || 0) > 0;
    sec('环境（能否后台干）', [
      { item: '窗口 hwnd', value: env.hwnd ? String(env.hwnd) : '未知（未定位）', status: env.hwnd ? 'ok' : 'idle' },
      { item: '目标在前台', value: env.fg ? '是（后台注入会让位）' : '否', status: env.fg ? 'warn' : 'ok' },
      { item: 'offscreen', value: env.offscreen ? '是（UIA 不生成页面树）' : '否', status: env.offscreen ? 'warn' : 'ok' },
      { item: 'helper', value: env.helperOnline ? '在线' : '离线', status: env.helperOnline ? 'ok' : 'warn' },
      { item: 'UIA 页面元素', value: uiaOk ? `${env.uiaListItems} 个（可后台点）` : '未暖机/不可用', status: uiaOk ? 'ok' : 'idle' },
      { item: '后端偏好', value: `preferUia=${!!env.preferUia} native=${!!env.preferNative}`, status: 'ok' },
    ]);
    if (env.fg) warn.push('目标窗口当前在前台：后台注入会让位，等用户不用时再跑');
    if (!env.helperOnline) warn.push('helper 离线：原生注入/UIA 都不可用，先调 saperm_health 看');
  }

  if (bank) {
    sec('题库', [{ item: '已验证答案', value: `${bank.count} 条`, status: 'ok' }]);
  }

  return { at: new Date().toISOString(), sections: rows, red, warn, summary: { red: red.length, warn: warn.length } };
}

export function render(board) {
  const lines = [`答题插件监测台  ${new Date(board.at).toLocaleString('zh-CN')}   红 ${board.summary.red} / 黄 ${board.summary.warn}`];
  for (const s of board.sections) {
    lines.push('');
    lines.push(`【${s.title}】`);
    for (const r of s.rows) lines.push(`  ${ICON[r.status] || '?'} ${String(r.item).padEnd(14)} ${r.value}`);
  }
  if (board.red.length) { lines.push(''); lines.push('必须处理：'); board.red.forEach((x) => lines.push('  ✗ ' + x)); }
  if (board.warn.length) { lines.push(''); lines.push('注意：'); board.warn.forEach((x) => lines.push('  ! ' + x)); }
  return lines.join('\n');
}

/** 从 runPage 的返回里抽一条历史记录（统一口径，插件和 CLI 都用它） */
export function recordFromRun(out, extra = {}) {
  const rs = (out.results || []).map((r) => ({
    index: r.index, ok: !!r.ok, via: r.via || null,
    reason: r.reason || null,
    ms: r.verify && Number.isFinite(r.verify.elapsedMs) ? r.verify.elapsedMs : null,
    decidedBy: r.verify ? r.verify.decidedBy || null : null,
    weakOnly: !!(r.verify && r.verify.weakOnly),
  }));
  return {
    stage: out.stage || null,
    ok: !!out.ok,
    total: out.summary ? out.summary.total : rs.length,
    okCount: out.summary ? out.summary.ok : rs.filter((r) => r.ok).length,
    timings: out.timings || null,
    results: rs,
    ...extra,
  };
}
