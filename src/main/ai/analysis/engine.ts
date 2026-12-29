/** 拆文编排引擎：分块 → 并发波次抽取 → 归并 → 指标 → 持久化 → 事件流。
 * 中止：signal 在波次/阶段边界检查（移植 chaiwenAgent pipeline/extractor 的取消机制）。 */

import { randomUUID } from "node:crypto";
import type { AIChatEndpoint } from "@shared/aiTypes";
import type {
  AnalysisChapterInput,
  AnalysisCoverage,
  AnalysisEvent,
  AnalysisRun,
  AnalysisRunResult,
} from "@shared/analysisTypes";
import { ExtractionError, extractWindow } from "./extract";
import type { ExtractThinkingEvent, JsonCaller } from "./extract";
import { buildChunks, coverRatio, layoutChapters, DEFAULT_ANALYSIS_CHUNKING } from "./chunker";
import { mergeExtractions } from "./merge";
import { computePacing } from "./metrics";
import { saveAnalysisRun } from "./store";

const CONCURRENCY = 4;
const ANALYSIS_SCHEMA_VERSION = "1.0.0";

export class AnalysisEngineError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AnalysisEngineOptions {
  bookHash: string;
  filePath: string;
  fileName: string;
  fromChapter: number;
  count: number;
  /** renderer 传入的章节（1-based index + 标题 + 正文，含标题行） */
  chapters: AnalysisChapterInput[];
  chat: AIChatEndpoint;
  signal?: AbortSignal;
  /** 抽取时是否让模型先思考（思考过程经 thinking 事件实时推给面板；默认关，省预算更稳） */
  showThinking?: boolean;
  /** 测试注入点：给窗口抽取换掉真实模型调用 */
  callJson?: JsonCaller;
  /** 测试注入点：换掉落盘（默认写 sqlite） */
  saveRun?: (run: AnalysisRun, chapters: AnalysisChapterInput[]) => void;
  onEvent: (ev: AnalysisEvent) => void;
}

function chapterRangeLabel(indices: number[]): string {
  if (indices.length === 0) return "（未知章）";
  if (indices.length === 1) return `第 ${indices[0]} 章`;
  return `第 ${Math.min(...indices)} ~ ${Math.max(...indices)} 章`;
}

export async function runAnalysis(opts: AnalysisEngineOptions): Promise<AnalysisRun> {
  const { bookHash, filePath, fileName, fromChapter, count, chapters, chat, signal, onEvent, showThinking, callJson } = opts;
  const persistRun = opts.saveRun ?? saveAnalysisRun;

  if (chapters.length === 0) {
    throw new AnalysisEngineError("ANALYSIS_EMPTY_RANGE", "章节范围内没有正文可拆");
  }

  const runId = `a${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const createdAt = new Date().toISOString();

  const emit = (ev: AnalysisEvent) => {
    try {
      onEvent(ev);
    } catch {
      /* 事件发送失败不阻断引擎 */
    }
  };

  const checkAborted = () => {
    if (signal?.aborted) throw new ExtractionError("ANALYSIS_ABORTED", "已中止");
  };

  // 1) 布局 + 分块
  const text = chapters.map((c) => c.text).join("\n");
  const laidOut = layoutChapters(chapters);
  const mergeChapters = laidOut.map((c) => ({
    chapterIndex: c.index,
    charStart: c.charStart,
    charEnd: c.charEnd,
  }));
  const chunks = buildChunks(text, chapters, DEFAULT_ANALYSIS_CHUNKING);
  if (chunks.length === 0) {
    throw new AnalysisEngineError("ANALYSIS_EMPTY_RANGE", "章节范围内没有正文可拆");
  }

  const coverageWarnings: string[] = [];
  const coverage: AnalysisCoverage = {
    chunksTotal: chunks.length,
    chunksSucceeded: 0,
    chunksFailed: 0,
    charCoverage: coverRatio(text, chunks),
    warnings: coverageWarnings,
  };

  emit({ type: "progress", stage: "CHUNKED", chunksDone: 0, chunksTotal: chunks.length, chunksFailed: 0 });

  // 2) 并发波次抽取
  const results = new Map<string, import("./extract").WindowExtraction>();
  const failedChunks: string[] = [];

  /**
   * 思考过程按块攒够一定长度再发，避免每个 token 一次 IPC（53 窗口 × 上万字会把主线程打满）。
   * 面板只保留每个窗口的尾部文本，攒批后仍然能看出「模型在想什么 / 想偏了没有」。
   */
  const createThinkingSink = (chunkId: string, chapterRange: string) => {
    let pending = "";
    const flush = () => {
      if (!pending) return;
      emit({ type: "thinking", chunkId, chapterRange, phase: "delta", delta: pending });
      pending = "";
    };
    return (ev: ExtractThinkingEvent) => {
      if (ev.kind === "start") {
        flush();
        emit({
          type: "thinking",
          chunkId,
          chapterRange,
          phase: "start",
          attempt: ev.attempt,
          note: `${ev.note} · ${ev.windowChars} 字`,
        });
      } else if (ev.kind === "delta") {
        pending += ev.text;
        if (pending.length >= 480) flush();
      } else {
        flush();
        emit({
          type: "thinking",
          chunkId,
          chapterRange,
          phase: "end",
          attempt: ev.attempt,
          ok: ev.ok,
          reason: ev.reason,
          chars: ev.reasoningChars,
        });
      }
    };
  };
  for (let waveStart = 0; waveStart < chunks.length; waveStart += CONCURRENCY) {
    checkAborted();
    const wave = chunks.slice(waveStart, waveStart + CONCURRENCY);
    // 每个窗口一落定就记账并上报进度：开思考时单窗能跑 20s+，等整波 allSettled 才动会让 UI 像卡死
    const runOne = async (chunk: (typeof chunks)[number]) => {
      try {
        const ex = await extractWindow({
          chat,
          fileName,
          chapterRange: chapterRangeLabel(chunk.chapterIndices),
          text: chunk.text,
          chapterIndices: chunk.chapterIndices,
          signal,
          showThinking: showThinking === true,
          callJson,
          onThinking: createThinkingSink(chunk.chunkId, chapterRangeLabel(chunk.chapterIndices)),
        });
        results.set(chunk.chunkId, ex);
        coverage.chunksSucceeded++;
        if (ex.beats.length === 0 && ex.highlights.length === 0 && ex.characters.length === 0 && ex.relations.length === 0) {
          coverageWarnings.push(`${chunk.chunkId} 无有效抽取（模型未识别到结构）`);
        }
      } catch (err) {
        coverage.chunksFailed++;
        failedChunks.push(chunk.chunkId);
        coverageWarnings.push(
          `${chunk.chunkId} 抽取失败：${err instanceof ExtractionError ? err.code : "LLM_ERROR"}${
            err instanceof Error ? `（${err.message.slice(0, 180)}）` : ""
          }`,
        );
      }
      emit({
        type: "progress",
        stage: "EXTRACTING",
        chunksDone: coverage.chunksSucceeded + coverage.chunksFailed,
        chunksTotal: chunks.length,
        chunksFailed: coverage.chunksFailed,
      });
    };
    await Promise.all(wave.map(runOne));
  }
  checkAborted();

  if (results.size === 0) {
    throw new AnalysisEngineError(
      "ANALYSIS_ALL_FAILED",
      `全部 ${chunks.length} 个窗口抽取失败（${failedChunks.slice(0, 3).join(", ")}…），请检查模型配置与网络`,
    );
  }

  // 3) 归并
  emit({ type: "progress", stage: "MERGED", chunksDone: chunks.length, chunksTotal: chunks.length, chunksFailed: coverage.chunksFailed });
  const merged = mergeExtractions({ text, chapters: mergeChapters, chunks, results });
  checkAborted();

  // 4) 指标（规则代码计算，不交给 LLM）
  emit({ type: "progress", stage: "COMPUTED", chunksDone: chunks.length, chunksTotal: chunks.length, chunksFailed: coverage.chunksFailed });
  const pacing = computePacing({ text, chapters: mergeChapters, beats: merged.beats, highlights: merged.highlights });

  // 5) 组装结果 + 持久化
  const result: AnalysisRunResult = {
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    bookHash,
    fileName,
    fromChapter,
    toChapter: fromChapter + count - 1,
    totalChars: text.length,
    analysisParams: {
      windowChars: DEFAULT_ANALYSIS_CHUNKING.windowChars,
      overlapChars: DEFAULT_ANALYSIS_CHUNKING.overlapChars,
      llmModel: chat.model,
      temperature: 0.2,
      maxConcurrency: CONCURRENCY,
      dropRiskVersion: "1.0",
    },
    coverage: {
      chunksTotal: coverage.chunksTotal,
      chunksSucceeded: coverage.chunksSucceeded,
      chunksFailed: coverage.chunksFailed,
      charCoverage: coverage.charCoverage,
      warnings: [...coverageWarnings, ...merged.warnings],
    },
    beats: merged.beats,
    highlights: merged.highlights,
    characters: merged.characters,
    relations: merged.relations,
    pacing,
    genre: merged.genre,
    mergeStats: merged.stats,
    warnings: merged.warnings,
  };

  const run: AnalysisRun = {
    runId,
    bookHash,
    filePath,
    fileName,
    fromChapter,
    toChapter: result.toChapter,
    totalChars: text.length,
    model: chat.model,
    status: "done",
    createdAt,
    result,
  };

  persistRun(run, chapters);
  emit({ type: "done", run });
  return run;
}
