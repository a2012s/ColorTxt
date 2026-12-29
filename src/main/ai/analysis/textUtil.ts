/** 文本工具：码位↔UTF-16 偏移映射（模型按码位计数，JS 字符串按 UTF-16 索引）、句子迭代。 */

export const SENTENCE_END = "。！？…」』”\"'";

/**
 * 把模型返回的「码位偏移」映射为 JS 字符串的 UTF-16 索引。
 * 纯 CJK 文本两者一致；含 emoji / 生僻字（代理对）时模型按码位计数，必须转换。
 */
export class Utf16Mapper {
  /** 每个码位起点对应的 UTF-16 索引 */
  private boundaries: number[] = [];

  constructor(text: string) {
    let i = 0;
    for (const _ch of text) {
      this.boundaries.push(i);
      i += _ch.length; // 代理对长度为 2
    }
    this.boundaries.push(i); // 哨兵：len 映射到 text.length
  }

  fromCodePoint(cp: number): number {
    if (cp <= 0) return 0;
    if (cp >= this.boundaries.length - 1) return this.boundaries[this.boundaries.length - 1]!;
    return this.boundaries[cp]!;
  }

  codePointLength(): number {
    return this.boundaries.length - 1;
  }
}

/** 按行迭代（移植 chaiwenAgent _iter_sentences），返回 [起始UTF16索引, 行文本]。 */
export function iterSentences(text: string): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  const lines = text.split("\n");
  let offset = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      const lead = line.length - line.trimStart().length;
      out.push([offset + lead, trimmed]);
    }
    offset += line.length + 1;
  }
  return out;
}

/** 空白规范化（用于台词回查定位前的匹配）。 */
export function normalizeForMatch(s: string): string {
  return s.replace(/\s+/g, "");
}

/**
 * 逐字回查 quote 在原文中的位置（移植 chaiwenAgent merge._locate_quote）：
 * 1) 精确子串匹配；2) 标点/空白规范化后匹配（窗口 ≤500 字），命中后回填规范化前的原文片段。
 * 返回 [原文片段, UTF-16 起点]；未命中返回 null。
 */
export function locateQuote(text: string, quote: string): [string, number] | null {
  const q = quote.trim();
  if (q.length < 4) return null;
  const exact = text.indexOf(q);
  if (exact >= 0) return [q, exact];
  // 规范化匹配：在原文上滑动窗口比较
  const normText = normalizeForMatch(text);
  const normQ = normalizeForMatch(q);
  if (normQ.length < 4) return null;
  const hit = normText.indexOf(normQ);
  if (hit < 0) return null;
  // 由规范化索引反查原文区间：逐个码位累计非空白字符
  let normPos = 0;
  let start = -1;
  let end = -1;
  for (let i = 0; i < text.length && end < 0; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) continue;
    if (normPos === hit) start = i;
    normPos++;
    if (normPos === hit + normQ.length) end = i + 1;
  }
  if (start < 0 || end < 0) return null;
  return [text.slice(start, end), start];
}
