/** 拆文接地聊天：拆文结构摘要 + 范围原文检索（向量/关键词兜底）注入现有聊天流。 */

import type { WebContents } from "electron";
import { streamChatCompletion } from "../chat/chat";
import { embedTexts } from "../rag/embedding";
import type { AIConfig } from "@shared/aiTypes";
import type { AnalysisChatPayload, AnalysisRunResult } from "@shared/analysisTypes";
import { buildChunks, layoutChapters } from "./chunker";
import { getAnalysisRun, loadRangeChapters } from "./store";

const RETRIEVAL_TOP_K = 6;
const CONTEXT_BEAT_CAP = 120;
const CONTEXT_TOTAL_CAP = 9000;

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/** 关键词兜底检索（向量不可用时）：问题 2-gram 在块中的命中密度。 */
function keywordScore(chunkText: string, question: string): number {
  const q = question.trim();
  if (!q) return 0;
  const grams: string[] = [];
  for (let i = 0; i + 1 < q.length; i++) {
    const g = q.slice(i, i + 2);
    if (!/\s/.test(g)) grams.push(g);
  }
  if (grams.length === 0) return 0;
  let hits = 0;
  for (const g of grams) {
    if (chunkText.includes(g)) hits++;
  }
  return hits / grams.length;
}

/** 拆文结果 → 聊天上下文摘要（节点清单 + 人物 + 关系 + 节奏结论）。 */
export function buildAnalysisContext(result: AnalysisRunResult): string {
  const lines: string[] = [
    `## 拆文结构摘要（范围：第 ${result.fromChapter} ~ ${result.toChapter} 章，共 ${result.totalChars} 字）`,
  ];
  if (result.genre.primary) {
    lines.push(`- 题材：${result.genre.primary}${result.genre.secondary.length > 0 ? ` / ${result.genre.secondary.join("、")}` : ""}`);
  }
  if (result.characters.length > 0) {
    const top = result.characters.slice(0, 12);
    lines.push(
      `- 主要人物：${top.map((c) => `${c.name}（${c.role}${c.goal ? `，目标：${c.goal}` : ""}）`).join("；")}`,
    );
  }
  if (result.relations.length > 0) {
    lines.push(
      `- 人物关系：${result.relations.slice(0, 15).map((r) => {
        const from = result.characters.find((c) => c.characterId === r.fromId)?.name ?? r.fromId;
        const to = result.characters.find((c) => c.characterId === r.toId)?.name ?? r.toId;
        return `${from}→${to}（${r.type}/${r.change}）`;
      }).join("；")}`,
    );
  }
  if (result.beats.length > 0) {
    lines.push("- 情节节点清单（按时间序）：");
    for (const b of result.beats.slice(0, CONTEXT_BEAT_CAP)) {
      const quote = b.evidenceVerified && b.evidenceQuote ? ` 原文锚点：「${b.evidenceQuote.slice(0, 40)}」` : "";
      lines.push(`  · 第${b.chapterIndex}章 [${b.beatType}/${b.narrativeStage}] 冲突${b.conflictIntensity}：${b.summary}${quote}`);
    }
    if (result.beats.length > CONTEXT_BEAT_CAP) {
      lines.push(`  …（共 ${result.beats.length} 个节点，仅列前 ${CONTEXT_BEAT_CAP} 个）`);
    }
  }
  const d = result.pacing.derived;
  if (d && Object.keys(d).length > 0) {
    lines.push(
      `- 节奏结论：开篇分 ${d.opening_score ?? "-"}，平均冲突 ${d.avg_conflict_intensity ?? "-"}，爽点密度 ${d.avg_highlight_density ?? "-"}/千字，平均弃书风险 ${d.avg_drop_risk ?? "-"}/5`,
    );
  }
  if (result.pacing.flags.length > 0) {
    lines.push(`- 结构告警：${result.pacing.flags.join("；")}`);
  }
  const out = lines.join("\n");
  return out.length > CONTEXT_TOTAL_CAP ? `${out.slice(0, CONTEXT_TOTAL_CAP)}\n…（摘要过长已截断）` : out;
}

export async function startAnalysisChat(opts: {
  payload: AnalysisChatPayload;
  config: AIConfig;
  webContents: WebContents;
  signal?: AbortSignal;
}): Promise<void> {
  const { payload, config, webContents, signal } = opts;
  const fail = (message: string) => {
    webContents.send("ai:chat:error", { requestId: payload.requestId, message });
  };

  const run = getAnalysisRun(payload.runId);
  if (!run || !run.result) {
    fail("拆文结果不存在，请先完成拆文");
    return;
  }

  // 1) 结构摘要上下文
  const analysisContext = buildAnalysisContext(run.result);

  // 2) 范围原文检索
  const rangeChapters = loadRangeChapters(payload.runId);
  let snippets: Array<{ chapterIndex: number; chapterTitle: string; content: string }> = [];
  try {
    const laid = layoutChapters(rangeChapters);
    const rangeText = rangeChapters.map((c) => c.text).join("\n");
    const chunks = buildChunks(rangeText, rangeChapters, {
      windowChars: 8000,
      overlapChars: 1000,
      minTailChars: 1200,
      snapLimit: 300,
      minChapterChars: 500,
    });
    const candidates = chunks.map((c, i) => ({
      chapterIndex: c.chapterIndices[0] ?? laid[i]?.index ?? 0,
      chapterTitle: rangeChapters.find((rc) => rc.index === (c.chapterIndices[0] ?? 0))?.title ?? "",
      content: c.text,
    }));

    if (config.embeddingEnabled && candidates.length > 0) {
      try {
        const vectors = await embedTexts(
          config.embedding,
          [payload.question, ...candidates.map((c) => c.content)],
          signal,
          config,
        );
        const qVec = vectors[0]!;
        const scored = candidates
          .map((c, i) => ({ c, score: cosine(qVec, vectors[i + 1]!) }))
          .sort((a, b) => b.score - a.score);
        snippets = scored.slice(0, RETRIEVAL_TOP_K).map((s) => s.c);
      } catch {
        snippets = keywordRetrieve(candidates, payload.question);
      }
    } else {
      snippets = keywordRetrieve(candidates, payload.question);
    }
  } catch {
    snippets = [];
  }

  // 3) 复用现有聊天流（requestId 由 renderer 生成，abort 走 ai:chat:abort）
  await streamChatCompletion({
    chat: config.chat,
    payload: {
      requestId: payload.requestId,
      messages: [{ role: "user", content: payload.question }],
      ragSnippets: snippets,
      bookMeta: payload.bookMeta,
      deepThinking: false,
      analysisContext,
    },
    configSystemPromptExtra: "",
    webContents,
  });
}

function keywordRetrieve(
  candidates: Array<{ chapterIndex: number; chapterTitle: string; content: string }>,
  question: string,
): Array<{ chapterIndex: number; chapterTitle: string; content: string }> {
  return candidates
    .map((c) => ({ c, score: keywordScore(c.content, question) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, RETRIEVAL_TOP_K)
    .map((s) => s.c);
}
