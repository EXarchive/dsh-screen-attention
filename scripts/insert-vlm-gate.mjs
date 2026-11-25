// 在 4 个 VLM 工具的 ensureOllama() 之前插入 vlmGate 门（按行号从后往前插，避免行号漂移）
import { readFileSync, writeFileSync } from 'node:fs';

const p = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\permission-plugin\\lib\\index.js';
const lines = readFileSync(p, 'utf8').split('\n');

// 找所有 `await ensureOllama()` 且不是函数定义本身的行
const targets = [];
for (let i = 0; i < lines.length; i++) {
  if (/const (?:rt|_rt) = await ensureOllama\(\)/.test(lines[i])) targets.push(i);
}
console.log('call sites:', targets.map((i) => i + 1).join(','));

let inserted = 0;
for (const idx of targets.reverse()) {
  const pad = (lines[idx].match(/^\s*/) || [''])[0];
  lines.splice(idx, 0, `${pad}const _gate = vlmGate(); if (_gate) return _gate`);
  inserted++;
}

writeFileSync(p, lines.join('\n'), 'utf8');
console.log('inserted gates:', inserted);
