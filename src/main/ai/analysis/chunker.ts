/** 滑动窗口分块：不跨章、句边界对齐、短章合并（移植自 chaiwenAgent chunker.py）。 */

import type { AnalysisChapterInput } from "@shared/analysisTypes";

const SENTENCE_END = "。！？…」』”\"'";

export interface AnalysisChunk {
  chunkId: string;
  chapterIndices: number[];
  charStart: number;
  charEnd: number;
  text: string;
}

export interface AnalysisChunkingCfg {
  windowChars: number;
  overlapChars: number;
  minTailChars: number;
  snapLimit: number;
  minChapterChars: number;
}

export const DEFAULT_ANALYSIS_CHUNKING: AnalysisChunkingCfg = {
  windowChars: 6000,
  overlapChars: 800,
  minTailChars: 1200,
  snapLimit: 300,
  minChapterChars: 500,
};

interface InternalChapter extends AnalysisChapterInput {
  charStart: number;
  charEnd: number;
  charCount: number;
}

/** 由 renderer 传入的章节（1-based index + 标题 + 正文）构建带全局偏移的章节列表。 */
export function layoutChapters(chapters: AnalysisChapterInput[]): InternalChapter[] {
  let acc = 0;
  return chapters.map((c) => {
    const charCount = c.text.length;
    const laid = { ...c, charStart: acc, charEnd: acc + charCount, charCount };
    acc += charCount;
    return laid;
  });
}

function windowBounds(
  start: number,
  end: number,
  window: number,
  overlap: number,
  snap: number,
  text: string,
): Array<[number, number]> {
  const bounds: Array<[number, number]> = [];
  let pos = start;
  while (pos < end) {
    let approx = Math.min(pos + window, end);
    if (approx < end) {
      let cut = approx;
      for (let offset = 0; offset <= snap; offset++) {
        if (approx + offset < end && SENTENCE_END.includes(text[approx + offset] ?? "")) {
          cut = approx + offset + 1;
          break;
        }
        if (approx - offset > pos && SENTENCE_END.includes(text[approx - offset] ?? "")) {
          cut = approx - offset + 1;
          break;
        }
      }
      approx = cut;
    }
    bounds.push([pos, approx]);
    if (approx >= end) break;
    pos = Math.max(approx - overlap, pos + 1);
  }
  return bounds;
}

export function buildChunks(
  text: string,
  chapters: AnalysisChapterInput[],
  cfg: AnalysisChunkingCfg = DEFAULT_ANALYSIS_CHUNKING,
): AnalysisChunk[] {
  const window = cfg.windowChars;
  const overlap = Math.min(cfg.overlapChars, Math.max(Math.floor(window / 5), 0));
  const minTail = cfg.minTailChars;
  const minChapter = cfg.minChapterChars;

  const laid = layoutChapters(chapters);
  if (laid.length === 0) return [];

  // 1) 短章合并成"分组"，分组总长不超过 window 时整组一个窗口
  const groups: InternalChapter[][] = [];
  for (const chapter of laid) {
    if (groups.length > 0 && chapter.charCount < minChapter) {
      const prev = groups[groups.length - 1]!;
      const total = prev.reduce((s, c) => s + c.charCount, 0) + chapter.charCount;
      if (total <= window) {
        prev.push(chapter);
        continue;
      }
    }
    groups.push([chapter]);
  }

  // 2) 尾部分组过短则并入前一组
  const mergedGroups: InternalChapter[][] = [];
  for (const group of groups) {
    if (mergedGroups.length > 0) {
      const prev = mergedGroups[mergedGroups.length - 1]!;
      const totalPrev = prev.reduce((s, c) => s + c.charCount, 0);
      const totalCur = group.reduce((s, c) => s + c.charCount, 0);
      if (totalCur < minTail && totalPrev + totalCur <= window) {
        prev.push(...group);
        continue;
      }
    }
    mergedGroups.push([...group]);
  }

  // 3) 生成窗口
  const chunks: AnalysisChunk[] = [];
  for (const group of mergedGroups) {
    const indices = group.map((c) => c.index);
    const start = group[0]!.charStart;
    const end = group[group.length - 1]!.charEnd;
    const total = group.reduce((s, c) => s + c.charCount, 0);
    let bounds: Array<[number, number]>;
    if (total <= window && end - start <= window * 2) {
      bounds = [[start, end]];
    } else {
      bounds = [];
      for (const chapter of group) {
        bounds.push(
          ...windowBounds(chapter.charStart, chapter.charEnd, window, overlap, cfg.snapLimit, text),
        );
      }
    }
    for (const [ws, we] of bounds) {
      chunks.push({
        chunkId: `c${String(chunks.length + 1).padStart(4, "0")}`,
        chapterIndices: indices,
        charStart: ws,
        charEnd: we,
        text: text.slice(ws, we),
      });
    }
  }
  return chunks;
}

/** 文本覆盖率：被窗口覆盖的去重非空白字符数 / 总非空白字符数。 */
export function coverRatio(text: string, chunks: AnalysisChunk[]): number {
  if (!text) return 0;
  const total = [...text.replace(/\s/g, "")].length;
  if (total === 0) return 0;
  const covered = new Set<number>();
  for (const chunk of chunks) {
    for (let i = chunk.charStart; i < chunk.charEnd; i++) {
      if (!/\s/.test(text[i] ?? "")) covered.add(i);
    }
  }
  return Math.round((covered.size / total) * 10000) / 10000;
}
