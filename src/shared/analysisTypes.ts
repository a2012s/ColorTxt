/** 拆文（小说结构拆解）main/renderer 共享类型。
 *
 * 口径与 chaiwenAgent 对齐：LLM 只做语义标注，数值指标全部由 main 进程规则代码计算；
 * 所有 quote/evidence_quote 必须逐字摘录原文，由 merge 层回查定位防幻觉。
 */

export interface AnalysisChapterInput {
  /** 1-based 章节号（全书口径） */
  index: number;
  title: string;
  text: string;
}

export interface AnalysisRangeRequest {
  /** 1-based 起始章节 */
  from: number;
  /** 章节数量（from ~ from+count-1） */
  count: number;
}

export type AnalysisBeatType =
  | "hook_open"
  | "goal_set"
  | "conflict_escalate"
  | "setback"
  | "turn"
  | "payoff"
  | "foreshadow_plant"
  | "foreshadow_payoff"
  | "reveal"
  | "emotional_low"
  | "other";

export type AnalysisNarrativeStage =
  | "opening"
  | "establish"
  | "first_conflict"
  | "stage_payoff"
  | "mid_crisis"
  | "climax"
  | "volume_hook";

export type AnalysisStakes = "生死" | "利益" | "情感" | "尊严" | "未知";

export type AnalysisHighlightType =
  | "face_slap"
  | "dominate"
  | "breakthrough"
  | "fortune"
  | "reversal"
  | "protect"
  | "reveal_status"
  | "crowd_shock"
  | "romance_high"
  | "other";

export type AnalysisCharacterRole =
  | "protagonist"
  | "antagonist"
  | "ally"
  | "mentor"
  | "love_interest"
  | "minor";

export type AnalysisRelationType =
  | "kinship"
  | "mentor"
  | "love"
  | "ally"
  | "enemy"
  | "hierarchy"
  | "rival";

export type AnalysisRelationChange =
  | "establish"
  | "deepen"
  | "worsen"
  | "reverse"
  | "break";

/** LLM 原始输出契约（单窗口一次调用、严格 JSON） */
export interface RawAnalysisBeat {
  char_start?: number;
  char_end?: number;
  beat_type?: string;
  narrative_stage?: string;
  summary?: string;
  /** 节点关键台词的原文逐字摘录（merge 层回查定位） */
  quote?: string;
  conflict_intensity?: number;
  stakes?: string;
  participants?: string[];
  hook_strength?: number;
  confidence?: number;
}

export interface RawAnalysisHighlight {
  char_offset?: number;
  type?: string;
  intensity?: number;
  target?: string;
  quote?: string;
  confidence?: number;
}

export interface RawAnalysisCharacter {
  name?: string;
  aliases?: string[];
  role?: string;
  traits?: string[];
  goal?: string | null;
}

export interface RawAnalysisRelation {
  from_name?: string;
  to_name?: string;
  type?: string;
  intensity?: number;
  start_chapter?: number;
  end_chapter?: number;
  change?: string;
  evidence_quote?: string | null;
}

export interface RawWindowExtraction {
  beats?: RawAnalysisBeat[];
  highlights?: RawAnalysisHighlight[];
  characters?: RawAnalysisCharacter[];
  relations?: RawAnalysisRelation[];
  window_summary?: string;
  genre_primary?: string | null;
  genre_secondary?: string[];
  genre_confidence?: number;
}

/** merge 后的最终结构 */
export interface AnalysisBeat {
  beatId: string;
  chunkId: string | null;
  chapterIndex: number;
  charStart: number;
  charEnd: number;
  beatType: AnalysisBeatType;
  narrativeStage: AnalysisNarrativeStage;
  summary: string;
  conflictIntensity: number;
  stakes: AnalysisStakes;
  participants: string[];
  hookStrength: number;
  relatedBeatId: string | null;
  confidence: number;
  evidenceQuote: string;
  evidenceVerified: boolean;
}

export interface AnalysisHighlight {
  highlightId: string;
  chapterIndex: number;
  charOffset: number;
  type: AnalysisHighlightType;
  intensity: number;
  target: string;
  setupBeatId: string | null;
  buildupChars: number;
  quote: string;
  confidence: number;
}

export interface AnalysisCharacter {
  characterId: string;
  name: string;
  aliases: string[];
  role: AnalysisCharacterRole;
  firstChapter: number;
  lastChapter: number;
  appearanceWindows: number;
  importance: number;
  traits: string[];
  goal: string | null;
}

export interface AnalysisRelation {
  relationId: string;
  fromId: string;
  toId: string;
  type: AnalysisRelationType;
  polarity: number;
  intensity: number;
  startChapter: number;
  endChapter: number;
  change: AnalysisRelationChange;
  evidenceQuote: string | null;
}

export interface AnalysisPacingPoint {
  chapterIndex: number;
  charCount: number;
  beatCount: number;
  highlightCount: number;
  conflictIntensity: number;
  highlightDensity: number;
  dialogueRatio: number;
  hookStrength: number;
  sceneCount: number | null;
  dropRisk: number;
  carried: boolean;
}

export interface AnalysisCoverage {
  chunksTotal: number;
  chunksSucceeded: number;
  chunksFailed: number;
  charCoverage: number;
  warnings: string[];
}

export interface AnalysisPacing {
  unit: "chapter";
  points: AnalysisPacingPoint[];
  volumeSummary: Array<Record<string, unknown>>;
  flags: string[];
  derived: Record<string, number | number[] | string | null>;
}

export interface AnalysisRunResult {
  schemaVersion: string;
  generatedAt: string;
  bookHash: string;
  fileName: string;
  fromChapter: number;
  toChapter: number;
  totalChars: number;
  analysisParams: {
    windowChars: number;
    overlapChars: number;
    llmModel: string;
    temperature: number;
    maxConcurrency: number;
    dropRiskVersion: string;
  };
  coverage: AnalysisCoverage;
  beats: AnalysisBeat[];
  highlights: AnalysisHighlight[];
  characters: AnalysisCharacter[];
  relations: AnalysisRelation[];
  pacing: AnalysisPacing;
  genre: {
    primary: string | null;
    secondary: string[];
    confidence: number;
  };
  mergeStats: {
    beatsVerified: number;
    beatsUnverified: number;
    anchorDuplicates: number;
    droppedDuplicates: number;
    droppedQuotes: number;
    normalizedQuotes: number;
    relationQuotesDropped: number;
  };
  warnings: string[];
}

export interface AnalysisRun {
  runId: string;
  bookHash: string;
  filePath: string;
  fileName: string;
  fromChapter: number;
  toChapter: number;
  totalChars: number;
  model: string;
  status: "done" | "failed";
  createdAt: string;
  result: AnalysisRunResult | null;
  errorMessage?: string;
}

/** main → renderer 事件 */
export type AnalysisEvent =
  | {
      type: "progress";
      stage: "CHUNKED" | "EXTRACTING" | "MERGED" | "COMPUTED" | "EXPORTED";
      chunksDone: number;
      chunksTotal: number;
      chunksFailed: number;
    }
  | {
      /** 抽取时的思考 / 生成过程（流式；渲染层按窗口聚合后用 Markdown 展示） */
      type: "thinking";
      chunkId: string;
      chapterRange: string;
      phase: "start" | "delta" | "end";
      attempt?: number;
      note?: string;
      delta?: string;
      ok?: boolean;
      reason?: string;
      chars?: number;
    }
  | { type: "done"; run: AnalysisRun }
  | { type: "error"; code: string; message: string }
  | { type: "aborted" };

export interface AnalysisStartPayload {
  requestId: number;
  bookHash: string;
  filePath: string;
  fileName: string;
  from: number;
  count: number;
  chapters: AnalysisChapterInput[];
  /** 是否让模型先思考并把过程流式显示（默认关：结构化抽取关思考更快更稳，开着也更费 token） */
  showThinking?: boolean;
}

export interface AnalysisChatPayload {
  requestId: number;
  runId: string;
  question: string;
  bookMeta: {
    fileTitle: string;
    chapterCount: number;
    currentChapterIndex: number;
    currentChapterTitle: string;
  };
}
