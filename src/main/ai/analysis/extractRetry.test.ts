/** 抽取重试阶梯 / 窗口切半 / 偏移合并 的单测（全部走注入的假 caller，零 token）。 */

import { describe, expect, it } from "vitest";

import {
  ExtractionError,
  EXTRACT_MIN_TOKENS,
  extractWindow,
  mergeWindowExtractions,
  shiftExtraction,
  splitWindowText,
  type JsonCaller,
  type WindowExtraction,
} from "./extract.ts";
import type { AIChatEndpoint } from "@shared/aiTypes";

const CHAT: AIChatEndpoint = {
  baseUrl: "https://example.com/v1",
  apiKey: "sk-test",
  model: "test-model",
  maxTokens: 4096,
};

const SAMPLE_TEXT =
  "第1章 起\n".repeat(1) +
  "他推开门，屋里没有灯。".repeat(160) +
  "桌上摊着一本账册，页脚写着三月初七。".repeat(80);

function emptyExtraction(): WindowExtraction {
  return {
    beats: [],
    highlights: [],
    characters: [],
    relations: [],
    window_summary: "",
    genre_primary: null,
    genre_secondary: [],
    genre_confidence: 0,
    chapter_indices: [],
  };
}

const VALID_JSON = JSON.stringify({
  beats: [
    {
      chapter_index: 1,
      char_start: 0,
      char_end: 12,
      beat_type: "hook_open",
      narrative_stage: "opening",
      summary: "推门进屋",
      quote: "他推开门",
      conflict_intensity: 2,
      stakes: "未知",
      participants: ["他"],
      hook_strength: 3,
      confidence: 0.7,
    },
  ],
  highlights: [],
  characters: [{ name: "他", role: "protagonist", traits: ["谨慎"], goal: "查清账册来源" }],
  relations: [],
  window_summary: "推门进屋发现账册",
  genre_primary: "悬疑",
  genre_secondary: [],
  genre_confidence: 0.8,
  chapter_indices: [1],
});

type Call = {
  thinking: boolean;
  maxTokens: number;
  user: string;
};

function scriptedCaller(
  replies: Array<{ content: string; reasoning?: string; truncated?: boolean }>,
): { caller: JsonCaller; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const caller: JsonCaller = async (opts) => {
    calls.push({ thinking: opts.thinking, maxTokens: opts.maxTokens, user: opts.user });
    const reply = replies[Math.min(i, replies.length - 1)]!;
    i++;
    // 模拟流式：把推理 / 正文分片推给 onDelta，验证思考过程能透到上层
    if (reply.reasoning && opts.onDelta) {
      for (const piece of reply.reasoning.match(/[\s\S]{1,40}/g) ?? []) {
        opts.onDelta({ kind: "reasoning", text: piece });
      }
    }
    if (reply.content && opts.onDelta) {
      const half = Math.ceil(reply.content.length / 2);
      opts.onDelta({ kind: "content", text: reply.content.slice(0, half) });
      opts.onDelta({ kind: "content", text: reply.content.slice(half) });
    }
    return {
      content: reply.content,
      reasoning: reply.reasoning ?? "",
      truncated: reply.truncated ?? false,
    };
  };
  return { caller, calls };
}

describe("splitWindowText 窗口切半", () => {
  it("切出的两段拼回去与原文逐字相等，偏移正确", () => {
    const parts = splitWindowText(SAMPLE_TEXT);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.text + parts[1]!.text).toBe(SAMPLE_TEXT);
    expect(parts[0]!.offset).toBe(0);
    expect(parts[1]!.offset).toBe(parts[0]!.text.length);
  });

  it("切点落在句末标点上（不把一句话劈开）", () => {
    const parts = splitWindowText(SAMPLE_TEXT);
    expect(parts[0]!.text.endsWith("。")).toBe(true);
  });

  it("短窗口不切", () => {
    const parts = splitWindowText("短文本。");
    expect(parts).toHaveLength(1);
    expect(parts[0]!.offset).toBe(0);
  });
});

describe("shiftExtraction / mergeWindowExtractions", () => {
  it("半窗偏移平移回整窗坐标", () => {
    const ex: WindowExtraction = {
      ...emptyExtraction(),
      beats: [
        {
          chapter_index: 1,
          char_start: 10,
          char_end: 20,
          beat_type: "turn",
          narrative_stage: "turn",
          summary: "s",
          quote: "q",
          conflict_intensity: 3,
          stakes: "未知",
          participants: [],
          hook_strength: 0,
          confidence: 0.6,
        },
      ],
      highlights: [
        {
          chapter_index: 1,
          char_offset: 5,
          highlight_type: "reversal",
          summary: "h",
          quote: "q",
          intensity: 4,
          evidence_verified: true,
        },
      ],
    };
    const shifted = shiftExtraction(ex, 100);
    expect(shifted.beats[0]!.char_start).toBe(110);
    expect(shifted.beats[0]!.char_end).toBe(120);
    expect(shifted.highlights[0]!.char_offset).toBe(105);
    // 不改原对象
    expect(ex.beats[0]!.char_start).toBe(10);
  });

  it("合并后按字符位置排序，摘要取较长的一条", () => {
    const a: WindowExtraction = { ...emptyExtraction(), window_summary: "短" };
    const b: WindowExtraction = { ...emptyExtraction(), window_summary: "更长的摘要内容" };
    const merged = mergeWindowExtractions([b, a]);
    expect(merged.window_summary).toBe("更长的摘要内容");
    expect(merged.chapter_indices).toEqual([]);
  });
});

describe("extractWindow 三档重试", () => {
  it("第一档空正文（预算被思考吃光）→ 第二档关思考成功", async () => {
    const { caller, calls } = scriptedCaller([
      { content: "", reasoning: "很长的思考", truncated: true },
      { content: VALID_JSON, truncated: false },
    ]);
    const events: string[] = [];
    const ex = await extractWindow({
      chat: CHAT,
      fileName: "书.epub",
      chapterRange: "第 1 章",
      text: SAMPLE_TEXT,
      chapterIndices: [1],
      showThinking: true,
      callJson: caller,
      onThinking: (ev) => events.push(ev.kind),
    });

    expect(calls).toHaveLength(2);
    // 第一档按设置开思考，第二档强制关
    expect(calls[0]!.thinking).toBe(true);
    expect(calls[1]!.thinking).toBe(false);
    // 开思考那一档预算压到 4096（注定要被思考吃光，只为把过程流出来），
    // 关思考那一档才用预算下限 8192（不吃聊天配置里的 4096）
    expect(calls[0]!.maxTokens).toBe(4096);
    expect(calls[1]!.maxTokens).toBe(EXTRACT_MIN_TOKENS);
    expect(ex.beats).toHaveLength(1);
    expect(ex.window_summary).toBe("推门进屋发现账册");
    expect(events.filter((e) => e === "start")).toHaveLength(2);
    expect(events).toContain("end");
    expect(events).toContain("delta");
  });

  it("前两档都失败 → 第三档窗口切半，偏移已平移", async () => {
    const halfJson = (offset: number) =>
      JSON.stringify({
        beats: [
          {
            chapter_index: 1,
            char_start: offset,
            char_end: offset + 8,
            beat_type: "other",
            narrative_stage: "establish",
            summary: "半窗节拍",
            quote: "半窗",
            conflict_intensity: 2,
            stakes: "未知",
            participants: [],
            hook_strength: 0,
            confidence: 0.6,
          },
        ],
        highlights: [],
        characters: [{ name: "他", role: "protagonist", traits: [], goal: null }],
        relations: [],
        window_summary: "半窗",
        genre_primary: null,
        genre_secondary: [],
        genre_confidence: 0,
        chapter_indices: [1],
      });
    const { caller, calls } = scriptedCaller([
      { content: "", reasoning: "思考吃光预算", truncated: true },
      { content: "{\"beats\": [", truncated: false },
      { content: halfJson(0), truncated: false },
      { content: halfJson(0), truncated: false },
    ]);
    const ex = await extractWindow({
      chat: CHAT,
      fileName: "书.epub",
      chapterRange: "第 1 章",
      text: SAMPLE_TEXT,
      chapterIndices: [1],
      callJson: caller,
    });

    expect(calls).toHaveLength(4);
    expect(calls[2]!.user).not.toBe(calls[3]!.user); // 两次各自只带半窗原文
    expect(ex.beats).toHaveLength(2);
    const offsets = ex.beats.map((b) => b.char_start).sort((a, b) => a - b);
    // 第二个半窗的 char_start=0 已平移到半窗起点
    expect(offsets[1]).toBeGreaterThan(offsets[0]!);
    expect(offsets[1]).toBe(splitWindowText(SAMPLE_TEXT)[1]!.offset);
  });

  it("三档全失败 → 报 ANALYSIS_OUTPUT_TRUNCATED 且带取证信息", async () => {
    const { caller } = scriptedCaller([
      { content: "", reasoning: "一直思考", truncated: true },
    ]);
    await expect(
      extractWindow({
        chat: CHAT,
        fileName: "书.epub",
        chapterRange: "第 1 章",
        text: SAMPLE_TEXT,
        chapterIndices: [1],
        callJson: caller,
      }),
    ).rejects.toMatchObject({ code: "ANALYSIS_OUTPUT_TRUNCATED" });
    // 失败时也把思考字符数写进消息，便于判断是「思考吃光预算」还是别的原因
    try {
      await extractWindow({
        chat: CHAT,
        fileName: "书.epub",
        chapterRange: "第 1 章",
        text: SAMPLE_TEXT,
        chapterIndices: [1],
        callJson: caller,
      });
    } catch (e) {
      expect(e).toBeInstanceOf(ExtractionError);
      expect((e as Error).message).toContain("思考");
    }
  });

  it("不开思考且一次成功时只调一次", async () => {
    const { caller, calls } = scriptedCaller([{ content: VALID_JSON }]);
    await extractWindow({
      chat: CHAT,
      fileName: "书.epub",
      chapterRange: "第 1 章",
      text: SAMPLE_TEXT,
      chapterIndices: [1],
      callJson: caller,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.thinking).toBe(false);
  });
});
