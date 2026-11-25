// 一次性度量：每个 saperm_* 工具的接口宽度（参数数）与实现厚度（execute 行数、helper 调用次数）
// 用来做 codebase-design 的"浅模块"判定：接口宽 + 实现薄 = 转发器（pass-through）
import { readFileSync } from 'node:fs';

const p = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\permission-plugin\\lib\\index.js';
const src = readFileSync(p, 'utf8');
const lines = src.split('\n');

// 找每个 register({ name: 'saperm_x' ... }) 块：从 name 行到下一个 register({ 或文件尾
const marks = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/name: '(saperm_[a-z_]+)'/);
  if (m) marks.push({ name: m[1], line: i });
}
marks.push({ name: '__END__', line: lines.length });

const rows = [];
for (let k = 0; k < marks.length - 1; k++) {
  const start = marks[k].line;
  const end = marks[k + 1].line;
  const block = lines.slice(start, end).join('\n');
  // 参数个数：只数 parameters.properties 里的顶层键（粗略：形如 `        xxx: {`）
  const propsBlock = block.slice(block.indexOf('properties:'), block.indexOf('},', block.indexOf('properties:')) + 2);
  const paramCount = (propsBlock.match(/^\s{8}[a-z][a-zA-Z0-9]*:\s*\{/gm) || []).length;
  const helperCalls = (block.match(/helperCall\(/g) || []).length;
  const bodyLines = end - start;
  // execute 行数
  const exIdx = block.indexOf('execute: async');
  const exLen = exIdx >= 0 ? (block.slice(exIdx).match(/\n/g) || []).length : 0;
  rows.push({ name: marks[k].name, params: paramCount, blockLines: bodyLines, execLines: exLen, helperCalls });
}

// 按"转发器"程度排序：实现行数少、helper 调用 ≤2、参数 >=3
const thin = rows
  .filter((r) => r.helperCalls >= 1 && r.helperCalls <= 2 && r.execLines < 40)
  .sort((a, b) => a.execLines - b.execLines);

const wide = [...rows].sort((a, b) => b.params - a.params).slice(0, 10);

console.log('工具总数:', rows.length);
console.log('\n=== 参数最多的 10 个（接口最宽）===');
for (const r of wide) console.log(`  ${r.name.padEnd(26)} params=${String(r.params).padStart(2)}  实现=${String(r.execLines).padStart(3)}行  helper调用=${r.helperCalls}`);

console.log('\n=== 最像"转发器"的（实现 <40 行 + helper 1~2 次）===');
for (const r of thin) console.log(`  ${r.name.padEnd(26)} params=${String(r.params).padStart(2)}  实现=${String(r.execLines).padStart(3)}行  helper调用=${r.helperCalls}`);

const avgParams = (rows.reduce((a, b) => a + b.params, 0) / rows.length).toFixed(1);
const avgExec = Math.round(rows.reduce((a, b) => a + b.execLines, 0) / rows.length);
console.log(`\n平均：params=${avgParams}  实现=${avgExec}行  转发器型=${thin.length}/${rows.length}`);
