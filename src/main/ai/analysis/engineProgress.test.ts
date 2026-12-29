/** 引擎进度上报：每个窗口一落定就要 emit 一次 progress，不能等整波 allSettled（零 token，假 caller）。 */

import { describe, expect, it } from "vitest";

import { runAnalysis } from "./engine.ts";
import type { JsonCaller } from "./extract.ts";
import type { AnalysisEvent } from "@shared/analysisTypes";
import type { AIChatEndpoint } from "@shared/aiTypes";

const CHAT: AIChatEndpoint = {
  baseUrl: "https://example.com/v1",
  apiKey: "sk-test",
  model: "test-model",
  maxTokens: 4096,
};

/** 4 个窗口共 3 章正文，够凑出多个 chunk */
const CHAPTERS = [1, 2, 3].map((i) => ({
  index: i,
  title: `第${i}章`,
  text: `第${i}章\n` + "他推开门，屋里没有灯。桌上摊着一本账册。".repeat(120),
}));

function okJson(chapter: number): string {
  return JSON.stringify({
    beats: [
      {
        summary: `第${chapter}章节拍`,
        quote: "他推开门",
        chapter_index: chapter,
        kind: "推进",
      },
    ],
    highlights: [],
    characters: [],
    relations: [],
    window_summary: `第${chapter}章概要`,
    genre_primary: "武侠",
    genre_secondary: [],
    genre_confidence: 0.8,
    chapter_indices: [chapter],
  });
}

/** 每个窗口延迟不同，用来检查「谁先完成谁先报进度」 */
function makeCaller(delays: number[]): JsonCaller {
  let n = 0;
  return async () => {
    const delay = delays[n % delays.length] ?? 0;
    const my = n % delays.length;
    n++;
    await new Promise((r) => setTimeout(r, delay));
    return { content: okJson((my % 3) + 1), reasoning: "", truncated: false };
  };
}

describe("engine 进度上报", () => {
  it("每个窗口完成即上报，进度单调递增且最终等于窗口总数", async () => {
    const events: AnalysisEvent[] = [];
    const run = await runAnalysis({
      bookHash: "h",
      filePath: "/tmp/x.md",
      fileName: "x.md",
      fromChapter: 1,
      count: 3,
      chapters: CHAPTERS,
      chat: CHAT,
      callJson: makeCaller([30, 5, 20, 10, 1, 15, 25, 8]),
      saveRun: () => {},
      onEvent: (ev) => events.push(ev),
    });

    const progresses = events.filter(
      (ev): ev is Extract<AnalysisEvent, { type: "progress" }> => ev.type === "progress" && ev.stage === "EXTRACTING",
    );
    expect(progresses.length).toBeGreaterThanOrEqual(run.result.coverage.chunksTotal);
    // 单调递增（同一个窗口不会被重复计数）
    for (let i = 1; i < progresses.length; i++) {
      expect(progresses[i]!.chunksDone).toBeGreaterThanOrEqual(progresses[i - 1]!.chunksDone);
    }
    expect(progresses.at(-1)!.chunksDone).toBe(run.result.coverage.chunksTotal);
    expect(progresses.at(-1)!.chunksFailed).toBe(run.result.coverage.chunksFailed);
    // 首条进度必须早于最后一条窗口落定：不能用「整波结束再报」的实现
    const firstExtractIdx = events.findIndex(
      (ev) => ev.type === "progress" && ev.stage === "EXTRACTING" && ev.chunksDone > 0,
    );
    const lastEventIdx = events.length - 1;
    expect(firstExtractIdx).toBeLessThan(lastEventIdx);
  });

  it("单窗口失败不拖累整波，失败计数与告警都按窗口记", async () => {
    const events: AnalysisEvent[] = [];
    let n = 0;
    const caller: JsonCaller = async () => {
      n++;
      if (n === 2) throw new Error("boom");
      return { content: okJson(1), reasoning: "", truncated: false };
    };
    const run = await runAnalysis({
      bookHash: "h",
      filePath: "/tmp/x.md",
      fileName: "x.md",
      fromChapter: 1,
      count: 3,
      chapters: CHAPTERS,
      chat: CHAT,
      callJson: caller,
      saveRun: () => {},
      onEvent: (ev) => events.push(ev),
    });
    const cov = run.result.coverage;
    expect(cov.chunksSucceeded + cov.chunksFailed).toBe(cov.chunksTotal);
    expect(cov.chunksSucceeded).toBeGreaterThan(0);
    expect(cov.warnings.some((w) => w.includes("抽取失败"))).toBe(cov.chunksFailed > 0);
  });
});
