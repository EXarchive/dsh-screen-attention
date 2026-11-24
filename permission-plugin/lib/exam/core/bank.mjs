/**
 * core/bank.mjs — 题库（JSONL，按题干指纹索引）
 *
 * 只存"已知正确"的答案：source 字段标明来源（bank/solver/manual），
 * 允许同一指纹多条记录，取最后一次成功作答（verified=true）的答案。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export function defaultBankPath() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'exam-autopilot', 'bank.jsonl');
}

export class Bank {
  constructor(path = defaultBankPath()) {
    this.path = path;
    this.loaded = false;
    this.map = new Map();
  }

  load() {
    if (this.loaded) return this;
    this.map.clear();
    if (existsSync(this.path)) {
      const lines = readFileSync(this.path, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || !rec.fp) continue;
        const prev = this.map.get(rec.fp);
        // 后写覆盖；但已验证的优先
        if (!prev || rec.verified || !prev.verified) this.map.set(rec.fp, { ...prev, ...rec });
      }
    }
    this.loaded = true;
    return this;
  }

  get(fp) {
    this.load();
    return this.map.get(fp) || null;
  }

  set({ fp, answer, stem = null, source = 'manual', confidence = 0.9, verified = false, note = null, meta = null }) {
    const rec = { fp, answer, stem, source, confidence, verified, note, meta, ts: new Date().toISOString() };
    if (!this.loaded) this.load();
    this.map.set(fp, rec);
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(this.path, JSON.stringify(rec) + '\n', 'utf8');
    return rec;
  }

  /** 回读校验通过后调用：把这些题的答案标记 verified 并入库 */
  commitVerified(rows) {
    let n = 0;
    for (const r of rows) {
      if (!r.fp || !r.answer || !r.verified) continue;
      this.set({ fp: r.fp, answer: r.answer, stem: r.stem, source: r.source || 'verified', confidence: r.confidence ?? 0.95, verified: true, note: 'readback-verified' });
      n++;
    }
    return n;
  }

  stats() {
    this.load();
    const all = [...this.map.values()];
    return {
      path: this.path,
      total: all.length,
      verified: all.filter(x => x.verified).length,
      bySource: all.reduce((a, x) => { a[x.source || '?'] = (a[x.source || '?'] || 0) + 1; return a; }, {}),
    };
  }

  dump(limit = 200) {
    this.load();
    return [...this.map.values()].slice(0, limit);
  }
}

export { writeFileSync };
