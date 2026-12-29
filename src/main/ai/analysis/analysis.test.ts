/** 拆文引擎单测：文本工具 / 分块 / 抽取校正 / 归并（锚点判重+防幻觉）/ 节奏指标。 */

import { describe, expect, it } from "vitest";

import { buildAnalysisReportMarkdown } from "./report.ts";
import { buildChunks, coverRatio, layoutChapters, DEFAULT_ANALYSIS_CHUNKING } from "./chunker.ts";
import { coerceWindowExtraction, extractJsonBlock, voteGenre } from "./extract.ts";
import { mergeExtractions } from "./merge.ts";
import type { MergeChapter } from "./merge.ts";
import { computePacing } from "./metrics.ts";
import { locateQuote } from "./textUtil.ts";
import type { WindowExtraction } from "./extract.ts";
import type { AnalysisChapterInput } from "@shared/analysisTypes";

const CH1 =
  "第1章 起\n林越蹲在城隍庙的檐下，盯着手里的半块残符。\n这符是伪造的。他低声说，心里一片冰冷。\n他攥紧拳头，决心查出真相。\n";
const CH2 = "第2章 承\n翌日清晨，林越推开客栈房门，看见仇人王彪正坐在堂中。\n王彪冷笑一声，挥手召来四名打手。\n";
const CH3 =
  "第3章 转\n剑锋相接之际，他忽然识破了残符上的隐藏剑诀。\n一招破敌，众人皆为之一震。\n王彪脸色惨白，转身欲逃。\n";
const FULL_TEXT = CH1 + CH2 + CH3;

const CHAPTERS: AnalysisChapterInput[] = [
  { index: 1, title: "第1章 起", text: CH1 },
  { index: 2, title: "第2章 承", text: CH2 },
  { index: 3, title: "第3章 转", text: CH3 },
];

function baseExtraction(): WindowExtraction {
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

// ------------------------------------------------------------------ textUtil
describe("locateQuote 台词回查", () => {
  it("精确命中", () => {
    const hit = locateQuote(FULL_TEXT, "一招破敌，众人皆为之一震。");
    expect(hit).not.toBeNull();
    expect(hit![0]).toBe("一招破敌，众人皆为之一震。");
    expect(FULL_TEXT.slice(hit![1], hit![1] + hit![0].length)).toBe("一招破敌，众人皆为之一震。");
  });

  it("空白差异经规范化命中并回填原文片段", () => {
    const text = "他    终于来了。";
    const hit = locateQuote(text, "他终于来了。");
    expect(hit).not.toBeNull();
    expect(hit![0]).toBe("他    终于来了。");
  });

  it("臆造台词返回 null", () => {
    expect(locateQuote(FULL_TEXT, "这句话原文里根本不存在")).toBeNull();
  });

  it("过短 quote 不尝试定位", () => {
    expect(locateQuote(FULL_TEXT, "来了")).toBeNull();
  });
});

// ------------------------------------------------------------------ chunker
describe("分块", () => {
  it("短范围整段一个窗口，覆盖率近 1", () => {
    const laid = layoutChapters(CHAPTERS);
    expect(laid[0]!.charStart).toBe(0);
    expect(laid[2]!.charEnd).toBe(FULL_TEXT.length);
    const chunks = buildChunks(FULL_TEXT, CHAPTERS);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(coverRatio(FULL_TEXT, chunks)).toBeGreaterThan(0.99);
  });

  it("长文本窗口不跨章且句边界对齐", () => {
    const longCh1 = `第1章 起\n${"他拔剑，指向敌人，剑光如雪。" .repeat(800)}\n`;
    const longCh2 = `第2章 承\n${"她转身离去，城门在身后关闭。" .repeat(800)}\n`;
    const text = longCh1 + longCh2;
    const chapters: AnalysisChapterInput[] = [
      { index: 1, title: "第1章 起", text: longCh1 },
      { index: 2, title: "第2章 承", text: longCh2 },
    ];
    const chunks = buildChunks(text, chapters, {
      ...DEFAULT_ANALYSIS_CHUNKING,
      windowChars: 2000,
      overlapChars: 300,
    });
    expect(chunks.length).toBeGreaterThan(2);
    // 不跨章：每个窗口的文本要么全在 ch1 要么全在 ch2
    const ch1End = longCh1.length;
    for (const c of chunks) {
      const within1 = c.charEnd <= ch1End;
      const within2 = c.charStart >= ch1End;
      expect(within1 || within2).toBe(true);
    }
    // 窗口切点尽量落在句末（允许 snap 范围内）
    let sentenceEndCuts = 0;
    for (const c of chunks) {
      const tail = text.slice(Math.max(0, c.charEnd - 2), c.charEnd);
      if (/[。！？…」』”"']/.test(text[c.charEnd - 1] ?? "")) sentenceEndCuts++;
      void tail;
    }
    expect(sentenceEndCuts).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ extract 校正
describe("coerceWindowExtraction 字段校正", () => {
  it("越界偏移截断、非法枚举收敛、quote 限长", () => {
    const windowText = "你好世界，这是一个测试句子。";
    const raw = {
      beats: [
        {
          char_start: -5,
          char_end: 999999,
          beat_type: "bogus_type",
          narrative_stage: "opening",
          summary: "摘要",
          quote: "q".repeat(300),
          conflict_intensity: 9,
          stakes: "bogus",
          participants: ["林越"],
          hook_strength: 7,
          confidence: 2,
        },
      ],
      highlights: [
        { char_offset: 2, type: "bogus", intensity: 3, target: "t", quote: "测试句子", confidence: 0.5 },
      ],
      characters: [{ name: "林越", aliases: [], role: "bogus", traits: [], goal: "目标" }],
      relations: [
        { from_name: "甲", to_name: "乙", type: "bogus", intensity: 2, start_chapter: 1, end_chapter: 1, change: "bogus", evidence_quote: null },
      ],
      window_summary: "s",
      genre_primary: null,
      genre_secondary: [],
      genre_confidence: 0,
    };
    const ex = coerceWindowExtraction(raw, [1], windowText);
    expect(ex.beats[0]!.char_start).toBe(0);
    expect(ex.beats[0]!.char_end).toBeLessThanOrEqual(windowText.length);
    expect(ex.beats[0]!.beat_type).toBe("other");
    expect(ex.beats[0]!.stakes).toBe("未知");
    expect(ex.beats[0]!.hook_strength).toBeLessThanOrEqual(5);
    expect(ex.beats[0]!.confidence).toBeLessThanOrEqual(1);
    expect(ex.beats[0]!.quote.length).toBeLessThanOrEqual(120);
    expect(ex.highlights[0]!.type).toBe("other");
    expect(ex.characters[0]!.role).toBe("minor");
    expect(ex.relations[0]!.type).toBe("ally");
    expect(ex.relations[0]!.change).toBe("establish");
  });

  it("extractJsonBlock 容忍 markdown 围栏", () => {
    const parsed = extractJsonBlock('```json\n{"a": 1}\n```');
    expect(parsed).toEqual({ a: 1 });
    expect(extractJsonBlock("no json here")).toBeNull();
  });

  it("voteGenre 关键词投票", () => {
    const wuxia = "江湖刀客客栈内力剑法门派镖局侠客轻功";
    expect(voteGenre(wuxia).primary).toBe("武侠");
    expect(voteGenre("毫无特征词的普通叙述文本").primary).toBeNull();
  });
});

// ------------------------------------------------------------------ merge
describe("mergeExtractions 归并", () => {
  function twoWindowResults(): {
    text: string;
    chapters: MergeChapter[];
    chunks: ReturnType<typeof buildChunks>;
    results: Map<string, WindowExtraction>;
  } {
    const laid = layoutChapters(CHAPTERS);
    const splitAt = CH1.length + CH2.length; // 窗口边界落在 ch2/ch3 之间
    const chunks = [
      {
        chunkId: "c0001",
        chapterIndices: [1, 2],
        charStart: 0,
        charEnd: splitAt,
        text: FULL_TEXT.slice(0, splitAt),
      },
      {
        chunkId: "c0002",
        chapterIndices: [2, 3],
        charStart: splitAt - 40,
        charEnd: FULL_TEXT.length,
        text: FULL_TEXT.slice(splitAt - 40),
      },
    ];
    const chapters: MergeChapter[] = laid.map((c) => ({
      chapterIndex: c.index,
      charStart: c.charStart,
      charEnd: c.charEnd,
    }));

    const e1 = baseExtraction();
    // 同一事件（王彪召打手）被两个重叠窗口各抽一次：e2 区间错位使重叠率 < 0.6，
    // 但逐字锚点相同 → 应由锚点判重规则合并
    const dupQuote = "王彪冷笑一声，挥手召来四名打手。";
    const qGlobal = FULL_TEXT.indexOf(dupQuote);
    expect(qGlobal).toBeGreaterThan(0);
    e1.beats = [
      {
        chapter_index: 2,
        char_start: Math.max(0, qGlobal - 10),
        char_end: qGlobal + dupQuote.length + 10,
        beat_type: "conflict_escalate",
        narrative_stage: "first_conflict",
        summary: "王彪召来打手",
        quote: dupQuote,
        conflict_intensity: 3,
        stakes: "未知",
        participants: ["林越", "王彪"],
        hook_strength: 0,
        confidence: 0.8,
      },
    ];
    e1.highlights = [
      {
        chapter_index: 1,
        char_offset: chunks[0]!.text.indexOf("这符是伪造的。"),
        type: "reveal_status",
        intensity: 3,
        target: "残符",
        quote: "这符是伪造的。",
        confidence: 0.8,
      },
    ];
    e1.characters = [{ name: "林越", aliases: [], role: "protagonist", traits: ["坚韧"], goal: "查出真相" }];

    const e2 = baseExtraction();
    const c2Start = chunks[1]!.charStart;
    const qInC2 = qGlobal - c2Start;
    e2.beats = [
      {
        chapter_index: 2,
        char_start: qInC2 + 30,
        char_end: qInC2 + 70,
        beat_type: "conflict_escalate",
        narrative_stage: "first_conflict",
        summary: "王彪召来打手（另一窗口）",
        quote: dupQuote,
        conflict_intensity: 3,
        stakes: "未知",
        participants: ["林越", "王彪"],
        hook_strength: 0,
        confidence: 0.7,
      },
    ];
    e2.highlights = [
      {
        chapter_index: 3,
        char_offset: 0,
        type: "face_slap",
        intensity: 4,
        target: "王彪",
        quote: "臆造的台词原文里不存在",
        confidence: 0.9,
      },
    ];
    e2.characters = [
      { name: "林越", aliases: [], role: "protagonist", traits: [], goal: null },
      { name: "王彪", aliases: [], role: "antagonist", traits: [], goal: null },
    ];
    e2.relations = [
      {
        from_name: "林越",
        to_name: "王彪",
        type: "enemy",
        intensity: 3,
        start_chapter: 2,
        end_chapter: 3,
        change: "establish",
        evidence_quote: "臆造的关系证据",
      },
    ];

    const results = new Map<string, WindowExtraction>();
    results.set("c0001", e1);
    results.set("c0002", e2);
    return { text: FULL_TEXT, chapters, chunks: chunks as ReturnType<typeof buildChunks>, results };
  }

  it("锚点判重合并同事件节拍，防幻觉证据丢弃/置空", () => {
    const { text, chapters, chunks, results } = twoWindowResults();
    const merged = mergeExtractions({ text, chapters, chunks, results });

    // 两窗口同一事件 → 合并为 1 节拍，保留高置信度
    expect(merged.beats.length).toBe(1);
    expect(merged.stats.anchorDuplicates).toBe(1);
    expect(merged.stats.beatsVerified).toBe(2);
    expect(merged.beats[0]!.evidenceVerified).toBe(true);
    expect(merged.beats[0]!.confidence).toBe(0.8);
    expect(merged.beats[0]!.chapterIndex).toBe(2);

    // 爽点：合法的保留，臆造 quote 的丢弃
    expect(merged.highlights.length).toBe(1);
    expect(merged.highlights[0]!.quote).toBe("这符是伪造的。");
    expect(merged.stats.droppedQuotes).toBe(1);

    // 人物：两窗口合并去重
    expect(merged.characters.length).toBe(2);
    const linYue = merged.characters.find((c) => c.name === "林越");
    expect(linYue?.role).toBe("protagonist");
    expect(linYue?.goal).toBe("查出真相");

    // 关系：保留但臆造证据置空
    expect(merged.relations.length).toBe(1);
    expect(merged.relations[0]!.evidenceQuote).toBeNull();
    expect(merged.stats.relationQuotesDropped).toBe(1);

    // 题材：两窗口均未给 → 全文关键词兜底（含“客栈/打手/剑”等武侠词）
    expect(merged.genre.primary).toBe("武侠");

    expect(merged.warnings.length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ metrics
describe("computePacing 节奏指标", () => {
  it("逐章出点、弃书风险在 [0,5]、派生指标齐全", () => {
    const laid = layoutChapters(CHAPTERS);
    const chapters: MergeChapter[] = laid.map((c) => ({
      chapterIndex: c.index,
      charStart: c.charStart,
      charEnd: c.charEnd,
    }));
    const text = FULL_TEXT;
    const beats = [
      {
        beatId: "b00001",
        chunkId: "c0001",
        chapterIndex: 1,
        charStart: 5,
        charEnd: 60,
        beatType: "hook_open" as const,
        narrativeStage: "opening" as const,
        summary: "出场",
        conflictIntensity: 2,
        stakes: "未知" as const,
        participants: ["林越"],
        hookStrength: 3,
        relatedBeatId: null,
        confidence: 0.8,
        evidenceQuote: "林越蹲在城隍庙的檐下，盯着手里的半块残符。",
        evidenceVerified: true,
      },
      {
        beatId: "b00002",
        chunkId: "c0002",
        chapterIndex: 3,
        charStart: FULL_TEXT.length - 60,
        charEnd: FULL_TEXT.length - 10,
        beatType: "payoff" as const,
        narrativeStage: "climax" as const,
        summary: "破敌",
        conflictIntensity: 4,
        stakes: "生死" as const,
        participants: ["林越", "王彪"],
        hookStrength: 0,
        relatedBeatId: null,
        confidence: 0.9,
        evidenceQuote: "一招破敌，众人皆为之一震。",
        evidenceVerified: true,
      },
    ];
    const highlights = [
      {
        highlightId: "h00001",
        chapterIndex: 3,
        charOffset: FULL_TEXT.indexOf("一招破敌，众人皆为之一震。"),
        type: "crowd_shock" as const,
        intensity: 4,
        target: "众人",
        setupBeatId: null,
        buildupChars: 0,
        quote: "一招破敌，众人皆为之一震。",
        confidence: 0.9,
      },
    ];
    const pacing = computePacing({ text, chapters, beats, highlights });
    expect(pacing.points.length).toBe(3);
    for (const p of pacing.points) {
      expect(p.dropRisk).toBeGreaterThanOrEqual(0);
      expect(p.dropRisk).toBeLessThanOrEqual(5);
    }
    expect(pacing.derived.opening_score).toBeDefined();
    expect(pacing.derived.avg_drop_risk).toBeDefined();
    expect(pacing.derived.drop_risk_version).toBe("1.0");
    // 第 3 章有爽点，对话占比按引号计算
    expect(pacing.points[2]!.highlightCount).toBe(1);
  });
});

// ------------------------------------------------------------------ report
describe("buildAnalysisReportMarkdown 报告导出", () => {
  it("包含八大节与关键指标", () => {
    const run = {
      runId: "a_test",
      bookHash: "h",
      filePath: "/tmp/x.txt",
      fileName: "残符.txt",
      fromChapter: 1,
      toChapter: 3,
      totalChars: 100,
      model: "test-model",
      status: "done" as const,
      createdAt: "2026-01-01T00:00:00Z",
      result: {
        schemaVersion: "1.0.0",
        generatedAt: "2026-01-01T00:00:00Z",
        bookHash: "h",
        fileName: "残符.txt",
        fromChapter: 1,
        toChapter: 3,
        totalChars: 100,
        analysisParams: {
          windowChars: 6000,
          overlapChars: 800,
          llmModel: "test-model",
          temperature: 0.2,
          maxConcurrency: 4,
          dropRiskVersion: "1.0",
        },
        coverage: {
          chunksTotal: 1,
          chunksSucceeded: 1,
          chunksFailed: 0,
          charCoverage: 1,
          warnings: [],
        },
        beats: [
          {
            beatId: "b00001",
            chunkId: "c0001",
            chapterIndex: 1,
            charStart: 0,
            charEnd: 50,
            beatType: "hook_open",
            narrativeStage: "opening",
            summary: "主角出场",
            conflictIntensity: 2,
            stakes: "未知",
            participants: ["林越"],
            hookStrength: 3,
            relatedBeatId: null,
            confidence: 0.8,
            evidenceQuote: "林越蹲在城隍庙的檐下，盯着手里的半块残符。",
            evidenceVerified: true,
          },
        ],
        highlights: [
          {
            highlightId: "h00001",
            chapterIndex: 3,
            charOffset: 80,
            type: "crowd_shock",
            intensity: 4,
            target: "众人",
            setupBeatId: null,
            buildupChars: 0,
            quote: "一招破敌，众人皆为之一震。",
            confidence: 0.9,
          },
        ],
        characters: [
          {
            characterId: "ch_001",
            name: "林越",
            aliases: [],
            role: "protagonist",
            firstChapter: 1,
            lastChapter: 3,
            appearanceWindows: 3,
            importance: 1,
            traits: ["坚韧"],
            goal: "查出真相",
          },
        ],
        relations: [
          {
            relationId: "r0001",
            fromId: "ch_001",
            toId: "ch_002",
            type: "enemy",
            polarity: -1,
            intensity: 3,
            startChapter: 2,
            endChapter: 3,
            change: "establish",
            evidenceQuote: "看见仇人王彪正坐在堂中。",
          },
        ],
        pacing: {
          unit: "chapter" as const,
          points: [
            {
              chapterIndex: 1,
              charCount: 50,
              beatCount: 1,
              highlightCount: 0,
              conflictIntensity: 2,
              highlightDensity: 0,
              dialogueRatio: 0.1,
              hookStrength: 3,
              sceneCount: null,
              dropRisk: 2.5,
              carried: false,
            },
          ],
          volumeSummary: [],
          flags: ["开篇偏弱：第1章"],
          derived: {
            opening_score: 0.42,
            avg_drop_risk: 2.5,
            peak_chapters: [1],
            risky_chapters: [],
            drop_risk_version: "1.0",
          },
        },
        genre: { primary: "武侠", secondary: [], confidence: 0.5 },
        mergeStats: {
          beatsVerified: 1,
          beatsUnverified: 0,
          anchorDuplicates: 0,
          droppedDuplicates: 0,
          droppedQuotes: 0,
          normalizedQuotes: 0,
          relationQuotesDropped: 0,
        },
        warnings: [],
      },
    };
    const md = buildAnalysisReportMarkdown(run as never);
    expect(md).toContain("# 《残符.txt》拆文报告");
    expect(md).toContain("## 一、核心结论");
    expect(md).toContain("开篇分：**0.42**");
    expect(md).toContain("## 三、章节节奏表");
    expect(md).toContain("## 四、爽点 TOP 10");
    expect(md).toContain("「一招破敌，众人皆为之一震。」");
    expect(md).toContain("## 五、主要人物");
    expect(md).toContain("## 六、人物关系");
    expect(md).toContain("林越 → ch_002");
    expect(md).toContain("## 七、情节节点清单");
    expect(md).toContain("已验证「林越蹲在城隍庙的檐下");
    expect(md).toContain("## 八、数据质量");
    expect(md).toContain("武侠");
  });

  it("未完成运行返回占位报告", () => {
    const md = buildAnalysisReportMarkdown({
      runId: "x",
      bookHash: "h",
      filePath: "/tmp/x",
      fileName: "x.txt",
      fromChapter: 1,
      toChapter: 1,
      totalChars: 0,
      model: "m",
      status: "failed",
      createdAt: "",
      result: null,
    });
    expect(md).toContain("尚未完成");
  });
});
