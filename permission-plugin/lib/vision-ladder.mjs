/**
 * core/vision-ladder.mjs — "看一次"的成本梯度决策（纯函数，可单测）
 *
 * 问题：本地能力有四个档，成本差一个数量级（实测 2026-11-25）：
 *   peek      截图不解析          <0.3s   0 token
 *   read      OCR + UIA/检测       1.2-2s  0 token（本地）
 *   understand VLM 生成（qwen3-vl） 8-15s   0 token 但吃显存、慢
 * AI 每一句"看一眼"都上 VLM，就是拿 10 秒换一行字——所以需要一个明确的梯子。
 *
 * 规则（顺序即优先级）：
 *   1 显式 mode → 听调用方的
 *   2 turbo 或关掉 localModel.vision → 永不升 understand（这是面板开关的语义）
 *   3 问题里带语义意图（描述/判断/布局/在干什么…）→ understand
 *   4 没有语义意图 → read（先便宜地读文字与元素）
 *   5 read 什么都读不出来，且调用方确实要"看" → 升 understand
 */

export const TIERS = ['peek', 'read', 'understand'];

/** 语义意图：这些词说明"要理解画面"，OCR/元素拿不到 */
const SEMANTIC = /描述|说明|判断|看起来|是什么|干什么|做什么|在做什么|布局|排版|配色|颜色|风格|为什么|怎么样|怎么回事|几个|多少|有没有|是否|能不能|识别这|分析|总结|讲讲|说说|画面|场景|表情|状态/;

/** 明确只想要文字/元素：不要升 VLM */
const TEXTUAL = /文字|文本|写了|内容|标题|按钮|链接|输入框|第几|列表|菜单|选项|路径|网址/;

/** read 档是否有货：OCR 有文字或 UIA 有元素，就算读到了 */
export function readHasContent(read) {
  if (!read) return false;
  const texts = (read.texts || read.items || read.words || []);
  const elements = (read.elements || []);
  const text = String(read.text || '');
  return texts.length > 0 || elements.length > 0 || text.trim().length >= 2;
}

/**
 * @param {object} o
 *  - mode           'peek'|'read'|'understand'|'auto'（默认 auto）
 *  - prompt         调用方问的话（决定要不要理解画面）
 *  - turbo          面板的 turbo（最大速度 / 不计 token）
 *  - visionEnabled  control.localModel.vision
 *  - readResult     已知的 read 结果（第二轮决策用；第一轮不传）
 * @returns {{tier:string, why:string, semantic:boolean, textual:boolean}}
 */
export function decideTier({ mode = 'auto', prompt = '', turbo = false, visionEnabled = true, readResult = null } = {}) {
  const m = String(mode || 'auto').toLowerCase();
  const p = String(prompt || '');
  const semantic = SEMANTIC.test(p);
  const textual = TEXTUAL.test(p);

  if (TIERS.includes(m)) return { tier: m, why: 'explicit-mode', semantic, textual };

  if (turbo) return { tier: 'read', why: 'turbo-skips-vlm', semantic, textual };
  if (visionEnabled === false) return { tier: 'read', why: 'vision-disabled', semantic, textual };

  // 纯文字诉求：明确不要升（省 10 秒）
  if (textual && !semantic) return { tier: 'read', why: 'textual-intent', semantic, textual };
  if (semantic) return { tier: 'understand', why: 'semantic-intent', semantic, textual };

  // 已经读过一次且没读到东西 → 升 VLM 兜底
  if (readResult !== null && !readHasContent(readResult)) {
    return { tier: 'understand', why: 'read-empty-escalate', semantic, textual };
  }

  // 默认：什么都没说就先便宜地读
  return { tier: 'read', why: 'default-cheap-first', semantic, textual };
}

/** 估算某档的典型耗时（给返回体与面板用，来自本机实测） */
export const TIER_COST = {
  peek: { ms: 300, note: '截图不解析' },
  read: { ms: 1800, note: 'OCR + 元素（本地，免费）' },
  understand: { ms: 10500, note: 'VLM 生成（吃显存，慢）' },
};
