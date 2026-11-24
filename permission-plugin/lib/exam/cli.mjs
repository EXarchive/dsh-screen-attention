#!/usr/bin/env node
/**
 * cli.mjs — 不依赖 DSH 也能跑的命令行入口
 *
 * 为什么单独做一个 CLI：
 *   插件壳要靠宿主加载，出问题时排查链路太长。CLI 直接跑 core，
 *   能证明「逻辑本身是对的」，也方便在不进 DSH 的情况下做回归。
 *
 * 用法：
 *   node cli.mjs open [--port 9223] [--url https://...] [--browser edge]
 *   node cli.mjs probe
 *   node cli.mjs read [--limit 5]
 *   node cli.mjs plan
 *   node cli.mjs fill --answers '{"1":"B","2":"AB"}'
 *   node cli.mjs submit --yes
 *   node cli.mjs verify [--expected 25]
 *   node cli.mjs sweep --urls urls.txt
 *   node cli.mjs bank stats|list
 */
import { readFileSync } from 'node:fs';
import { ensure, scanPorts } from './core/browser.mjs';
import { buildProbe, pickAdapter, listAdapters } from './core/registry.mjs';
import { runPage } from './core/pipeline.mjs';
import { reconcile, validateRead } from './core/guard.mjs';
import { Bank } from './core/bank.mjs';
import { solveQuestions, solverFromAnswers } from './core/solve.mjs';

import './core/adapters/chaoxing.mjs';
import './core/adapters/generic-web.mjs';
try { await import('./core/adapters/generic-desktop.mjs'); } catch { /* 桌面适配器可选 */ }

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const flags = {};
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    flags[k] = v;
  }
}

const out = (o) => { console.log(JSON.stringify(o, null, 2)); };
const fail = (msg, extra = {}) => { out({ ok: false, error: msg, ...extra }); process.exit(2); };

async function connect() {
  const port = Number(flags.port || 9223);
  const r = await ensure({ browser: flags.browser || 'edge', port, url: flags.url || 'about:blank', reuse: true });
  return r.cdp;
}

async function pickFor(cdp) {
  const probe = await buildProbe({ cdp });
  const picked = await pickAdapter(probe, { id: flags.adapter || null });
  if (!picked.adapter) fail('没有适配器认识这个页面', { candidates: picked.candidates.map(c => ({ id: c.adapter.id, score: c.score })) });
  return { adapter: picked.adapter, probe, score: picked.score };
}

const cacheOf = (cdp) => {
  const cache = {};
  return {
    transport: 'cdp', cdp, cache,
    carrier: {
      ...{},
      // 适配器把 frameId/kind 写在 cache 上，pipeline 通过同一对象读取
    },
  };
};

try {
  if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    out({
      ok: true,
      usage: [
        'open --port 9223 [--url URL] [--browser edge]',
        'probe',
        'read [--limit N] [--adapter id]',
        'plan',
        'fill --answers \'{"1":"B"}\' [--port 9223]',
        'submit --yes',
        'verify [--expected N]',
        'sweep --urls file.txt',
        'bank stats|list',
        'ports',
      ],
      adapters: listAdapters(),
    });
  } else if (cmd === 'ports') {
    out({ ok: true, live: await scanPorts() });
  } else if (cmd === 'open') {
    const port = Number(flags.port || 9223);
    const r = await ensure({ browser: flags.browser || 'edge', port, url: flags.url || 'about:blank', reuse: true });
    if (flags.url && flags.url !== 'about:blank') await r.cdp.nav(flags.url, { waitMs: 1500 });
    out({ ok: true, url: await r.cdp.url(), title: await r.cdp.title(), port, launched: r.launched, profile: r.isoDir, adapters: listAdapters() });
    r.cdp.close();
  } else if (cmd === 'probe' || cmd === 'read' || cmd === 'plan' || cmd === 'fill' || cmd === 'verify') {
    const cdp = await connect();
    const { adapter, probe, score } = await pickFor(cdp);
    const ctx = cacheOf(cdp);
    if (cmd === 'probe') {
      const read = await adapter.read(ctx);
      if (read.frameId) ctx.cache.frameId = read.frameId;
      if (read.kind) ctx.cache.kind = read.kind;
      const v = validateRead(read);
      out({ ok: v.ok, url: probe.url, title: probe.title, adapter: adapter.id, score, questions: (read.questions || []).length, anomalies: v.fatal, adsl: v.warn });
      cdp.close();
    } else if (cmd === 'read') {
      const read = await adapter.read(ctx);
      if (read.frameId) ctx.cache.frameId = read.frameId;
      if (read.kind) ctx.cache.kind = read.kind;
      const v = validateRead(read);
      const limit = Number(flags.limit || 9999);
      out({
        ok: v.ok, adapter: adapter.id, count: (read.questions || []).length,
        anomalies: v.fatal, warnings: v.warn,
        questions: (read.questions || []).slice(0, limit),
        score: read.score ?? null, full: read.full ?? null,
      });
      cdp.close();
    } else if (cmd === 'plan') {
      const read = await adapter.read(ctx);
      if (read.frameId) ctx.cache.frameId = read.frameId;
      if (read.kind) ctx.cache.kind = read.kind;
      const v = validateRead(read);
      if (!v.ok) fail('读取没过自证伪', { anomalies: v.fatal });
      const solved = await solveQuestions(read.questions, { bank: new Bank(), solver: null });
      out({ ok: true, plan: solved.results.map(r => ({ index: r.index, answer: r.answer, source: r.source, stem: (r.stem || '').slice(0, 70) })), unknown: solved.unknown });
      cdp.close();
    } else if (cmd === 'fill') {
      if (!flags.answers) fail('需要 --answers \'{"1":"B","2":"AB"}\'');
      const map = JSON.parse(flags.answers);
      const answers = Object.entries(map).map(([k, v]) => ({ index: Number(k), answer: String(v) }));
      const proxy = {
        ...adapter,
        async read(c) {
          const r0 = await adapter.read(c);
          if (r0.frameId) c.cache.frameId = r0.frameId;
          if (r0.kind) c.cache.kind = r0.kind;
          return r0;
        },
      };
      const res = await runPage({
        cdp, adapter: proxy, ctx, bank: new Bank(), solver: solverFromAnswers(answers),
        options: { dryRun: !!flags.dry, stopOnFail: flags.keepGoing ? false : true, commitBank: true },
      });
      out({
        ok: res.ok, stage: res.stage,
        verified: res.summary ? res.summary.ok : 0, failed: res.summary ? res.summary.failedDetail : [],
        results: (res.results || []).map(r => ({
      index: r.index, answer: r.answer, ok: r.ok, reason: r.reason,
      via: r.via || null,
      verify: r.verify ? { decidedBy: r.verify.decidedBy, ms: r.verify.elapsedMs, signals: (r.verify.signals || []).map(s => s.name + '@' + s.atMs) } : null,
    })),
      });
      cdp.close();
    } else if (cmd === 'verify') {
      const sc = typeof adapter.score === 'function' ? await adapter.score(ctx) : null;
      const r = reconcile({ expected: flags.expected != null ? Number(flags.expected) : null, actual: sc && sc.score, full: sc && sc.full });
      out({ ok: r.ok, ...sc, reconcile: r });
      cdp.close();
    }
  } else if (cmd === 'submit') {
    if (!flags.yes) fail('提交不可逆，需要 --yes');
    const cdp = await connect();
    const { adapter } = await pickFor(cdp);
    const ctx = cacheOf(cdp);
    const r = await adapter.submit(ctx);
    out({ ok: !!r.ok, ...r });
    cdp.close();
  } else if (cmd === 'sweep') {
    if (!flags.urls) fail('需要 --urls 文件或逗号分隔的 URL');
    let urls;
    if (String(flags.urls).includes(',')) urls = String(flags.urls).split(',').map(s => s.trim()).filter(Boolean);
    else urls = readFileSync(String(flags.urls), 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
    const cdp = await connect();
    const { adapter } = await pickFor(cdp);
    const ctx = cacheOf(cdp);
    const rows = [];
    for (const url of urls) {
      const t0 = Date.now();
      try {
        await cdp.nav(url, { waitMs: 500 });
        const read = await adapter.read(ctx);
        if (read.frameId) ctx.cache.frameId = read.frameId;
        if (read.kind) ctx.cache.kind = read.kind;
        const v = validateRead(read);
        rows.push({ url, ok: v.ok, ms: Date.now() - t0, questions: (read.questions || []).length, score: read.score ?? null, full: read.full ?? null, anomalies: v.fatal });
      } catch (e) {
        rows.push({ url, ok: false, ms: Date.now() - t0, error: String(e.message || e) });
      }
      process.stderr.write(`[${rows.length}/${urls.length}] ${rows[rows.length - 1].ok ? 'ok' : 'FAIL'}\n`);
    }
    out({ ok: rows.every(r => r.ok), total: rows.length, failed: rows.filter(r => !r.ok).length, rows });
    cdp.close();
  } else if (cmd === 'bank') {
    const b = new Bank();
    if (argv[1] === 'list') out({ ok: true, items: b.dump(200) });
    else out({ ok: true, ...b.stats() });
  } else {
    fail('未知命令: ' + cmd);
  }
} catch (e) {
  out({ ok: false, error: String(e && e.message || e), stack: String(e && e.stack || '').split('\n').slice(0, 4) });
  process.exit(1);
}
