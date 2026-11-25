/**
 * scripts/remove-dead-exports.mjs — 删除审计确认的死导出（一次性，可回滚）
 *
 * 只删"全仓仅出现 1 次（就是定义处）"的导出函数体。
 * 做法：定位 `export function NAME(` 或 `export const NAME =`，
 *      用括号/数组配对找到结束位置，连同紧邻上方的 JSDoc 一起删掉。
 * 每个文件删完立刻 node --check 之外还要人工核对 diff（git status / git diff）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const LIB = 'C:\\Users\\Administrator\\PycharmProjects\\dsh-screen-attention\\permission-plugin\\lib';
const TARGETS = [
  ['browser.mjs', 'readPidFile'],
  ['geometry.mjs', 'stillValid'],            // exam/core/input
  ['helper.mjs', 'hasBridge'],               // exam/core/input
  ['registry.mjs', 'aggregateSignals'],
  ['verify.mjs', 'probeFromBoolean'],        // exam/core
  ['verify.mjs', 'domProbe'],                // exam/core
  ['verify.mjs', 'changeProbe'],             // exam/core
  ['status-bus.mjs', 'defaultStatusDir'],
];

const resolvePath = (file) => {
  const cands = [
    join(LIB, file),
    join(LIB, 'exam', 'core', file),
    join(LIB, 'exam', 'core', 'input', file),
  ];
  return cands.find((p) => existsSync(p)) || null;
};

// 找函数体区间：从签名行起，按 {} 配对；若为 `export const x = ...;` 则到分号
function findRange(lines, name) {
  const sigRe = new RegExp(`^\\s*export\\s+(?:async\\s+)?(?:function|const)\\s+${name}\\b`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (sigRe.test(lines[i])) { start = i; break; }
  if (start < 0) return null;

  // 往上吞掉紧邻的 JSDoc 注释（/** ... */）
  let top = start;
  if (top > 0 && /\*\/\s*$/.test(lines[top - 1])) {
    let j = top - 1;
    while (j >= 0 && !/^\s*\/\*\*/.test(lines[j])) j--;
    if (j >= 0) top = j;
  }

  // 从签名行开始做括号配对（跳过字符串里的括号会失真，但这些函数体里没有复杂字符串）
  let depth = 0, seenBrace = false, end = start;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    const opens = (l.match(/[{(]/g) || []).length;
    const closes = (l.match(/[})]/g) || []).length;
    if (opens || closes) seenBrace = true;
    depth += opens - closes;
    if (seenBrace && depth <= 0) { end = i; break; }
    if (!seenBrace && /;\s*$/.test(l)) { end = i; break; }   // const x = ...;
  }
  // 吞掉后面的空行
  while (end + 1 < lines.length && lines[end + 1].trim() === '') end++;
  return { top, end };
}

let removed = 0;
for (const [file, name] of TARGETS) {
  const p = await resolvePath(file);
  if (!p) { console.log(`SKIP  ${file}:${name}（找不到文件）`); continue; }
  const lines = readFileSync(p, 'utf8').split('\n');
  const r = findRange(lines, name);
  if (!r) { console.log(`SKIP  ${file}:${name}（没找到签名）`); continue; }
  const snippet = lines.slice(r.top, r.end + 1).join('\n');
  if (!new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${name}\\b`).test(snippet)) {
    console.log(`SKIP  ${file}:${name}（区间不对，未删）`);
    continue;
  }
  lines.splice(r.top, r.end - r.top + 1);
  writeFileSync(p, lines.join('\n'), 'utf8');
  removed++;
  console.log(`DEL   ${file}:${name}  (${r.end - r.top + 1} 行)`);
}
console.log(`\n共删除 ${removed}/${TARGETS.length}`);
