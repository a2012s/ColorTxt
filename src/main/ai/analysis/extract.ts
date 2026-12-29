/** 单窗口 LLM 抽取：调用、JSON 解析、字段校正、证据回填、补抽（移植自 chaiwenAgent extractor.py）。 */

import { streamCompletionOnce } from "../chat/chat";
import type { AIChatEndpoint } from "@shared/aiTypes";
import { ANALYSIS_SUPPLEMENT_SYSTEM, ANALYSIS_SYSTEM_PROMPT, buildAnalysisUserPrompt, buildSupplementUserPrompt } from "./prompt";
import { iterSentences, Utf16Mapper } from "./textUtil";

export const BEAT_TYPES = [
  "hook_open", "goal_set", "conflict_escalate", "setback", "turn", "payoff",
  "foreshadow_plant", "foreshadow_payoff", "reveal", "emotional_low", "other",
] as const;
export const NARRATIVE_STAGES = [
  "opening", "establish", "first_conflict", "stage_payoff", "mid_crisis", "climax", "volume_hook",
] as const;
export const STAKES = ["生死", "利益", "情感", "尊严", "未知"] as const;
export const HIGHLIGHT_TYPES = [
  "face_slap", "dominate", "breakthrough", "fortune", "reversal", "protect",
  "reveal_status", "crowd_shock", "romance_high", "other",
] as const;
export const CHARACTER_ROLES = [
  "protagonist", "antagonist", "ally", "mentor", "love_interest", "minor",
] as const;
export const RELATION_TYPES = [
  "kinship", "mentor", "love", "ally", "enemy", "hierarchy", "rival",
] as const;
export const RELATION_CHANGES = [
  "establish", "deepen", "worsen", "reverse", "break",
] as const;

/** 题材关键词投票规则（移植 chaiwenAgent extractor.GENRE_RULES） */
export const GENRE_RULES: Array<[string, string[]]> = [
  ["玄幻", ["灵气", "修为", "元婴", "筑基", "金丹", "宗门", "丹药", "妖兽", "功法", "师兄", "境界"]],
  ["仙侠", ["飞剑", "仙门", "渡劫", "道侣", "剑仙", "洞府", "仙尊", "灵根"]],
  ["都市", ["公司", "合同", "老板", "加班", "地铁", "总监", "写字楼", "项目", "面试", "甲方", "报表"]],
  ["悬疑", ["尸体", "命案", "警", "凶手", "证据", "档案", "验尸", "失踪", "侦探", "死亡"]],
  ["科幻", ["飞船", "星际", "量子", "机甲", "人工智能", "太空", "舰", "实验舱"]],
  ["历史", ["皇帝", "朝堂", "将军", "边关", "圣旨", "科举", "王爷", "朝中"]],
  ["言情", ["心动", "暗恋", "告白", "婚礼", "喜欢他", "喜欢她", "心跳"]],
  ["武侠", ["江湖", "刀客", "客栈", "内力", "剑法", "门派", "镖局", "侠客", "轻功", "刀"]],
  ["游戏", ["副本", "BOSS", "玩家", "技能点", "公会", "打怪"]],
];
export const GENRE_MIN_HITS = 3;
export const GENRE_SINGLE_CHAR_MIN = 4;

export interface CoercedBeat {
  chapter_index: number | null;
  char_start: number;
  char_end: number;
  beat_type: string;
  narrative_stage: string;
  summary: string;
  quote: string;
  conflict_intensity: number;
  stakes: string;
  participants: string[];
  hook_strength: number;
  confidence: number;
}

export interface CoercedHighlight {
  chapter_index: number | null;
  char_offset: number;
  type: string;
  intensity: number;
  target: string;
  quote: string;
  confidence: number;
}

export interface CoercedCharacter {
  name: string;
  aliases: string[];
  role: string;
  traits: string[];
  goal: string | null;
}

export interface CoercedRelation {
  from_name: string;
  to_name: string;
  type: string;
  intensity: number;
  start_chapter: number;
  end_chapter: number;
  change: string;
  evidence_quote: string | null;
}

export interface WindowExtraction {
  beats: CoercedBeat[];
  highlights: CoercedHighlight[];
  characters: CoercedCharacter[];
  relations: CoercedRelation[];
  window_summary: string;
  genre_primary: string | null;
  genre_secondary: string[];
  genre_confidence: number;
  chapter_indices: number[];
}

export class ExtractionError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 从模型输出中提取 JSON 对象（容忍 ```json 围栏与前后杂文）。 */
export function extractJsonBlock(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]! : text;
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    const parsed = JSON.parse(candidate.slice(first, last + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function coerceEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const v = typeof value === "string" ? value.trim() : "";
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function coerceInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function coerceFloat(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}

/**
 * 校正单窗口原始输出：枚举收敛、偏移截断到窗口内、quote 限长。
 * 注意：模型按码位计数偏移，本函数统一转换为 UTF-16 索引（与 chunker/merge 口径一致）。
 */
export function coerceWindowExtraction(
  raw: Record<string, unknown>,
  chapterIndices: number[],
  windowText: string,
): WindowExtraction {
  const mapper = new Utf16Mapper(windowText);
  const cpLen = mapper.codePointLength();
  const clampCpToUtf16 = (v: unknown, fallback: number): number =>
    mapper.fromCodePoint(coerceInt(v, fallback, 0, cpLen));

  const beats: CoercedBeat[] = [];
  if (Array.isArray(raw.beats)) {
    for (const b of raw.beats) {
      if (!isRecord(b)) continue;
      const start = clampCpToUtf16(b.char_start, 0);
      let end = clampCpToUtf16(b.char_end, start + 1);
      if (end <= start) end = start + 1;
      const chapterIndexRaw =
        typeof b.chapter_index === "number" && Number.isFinite(b.chapter_index)
          ? Math.trunc(b.chapter_index)
          : null;
      beats.push({
        chapter_index: chapterIndexRaw,
        char_start: start,
        char_end: end,
        beat_type: coerceEnum(b.beat_type, BEAT_TYPES, "other"),
        narrative_stage: coerceEnum(b.narrative_stage, NARRATIVE_STAGES, "establish"),
        summary: typeof b.summary === "string" ? b.summary.trim() : "",
        quote: typeof b.quote === "string" ? b.quote.trim().slice(0, 120) : "",
        conflict_intensity: coerceInt(b.conflict_intensity, 3, 1, 5),
        stakes: coerceEnum(b.stakes, STAKES, "未知"),
        participants: strList(b.participants),
        hook_strength: coerceInt(b.hook_strength, 0, 0, 5),
        confidence: coerceFloat(b.confidence, 0.6, 0, 1),
      });
    }
  }

  const highlights: CoercedHighlight[] = [];
  if (Array.isArray(raw.highlights)) {
    for (const h of raw.highlights) {
      if (!isRecord(h)) continue;
      const chapterIndexRaw =
        typeof h.chapter_index === "number" && Number.isFinite(h.chapter_index)
          ? Math.trunc(h.chapter_index)
          : null;
      highlights.push({
        chapter_index: chapterIndexRaw,
        char_offset: clampCpToUtf16(h.char_offset, 0),
        type: coerceEnum(h.type, HIGHLIGHT_TYPES, "other"),
        intensity: coerceInt(h.intensity, 3, 1, 5),
        target: typeof h.target === "string" ? h.target.trim() : "",
        quote: typeof h.quote === "string" ? h.quote.trim().slice(0, 120) : "",
        confidence: coerceFloat(h.confidence, 0.6, 0, 1),
      });
    }
  }

  const characters: CoercedCharacter[] = [];
  if (Array.isArray(raw.characters)) {
    for (const c of raw.characters) {
      if (!isRecord(c)) continue;
      const name = typeof c.name === "string" ? c.name.trim() : "";
      if (!name) continue;
      characters.push({
        name,
        aliases: strList(c.aliases),
        role: coerceEnum(c.role, CHARACTER_ROLES, "minor"),
        traits: strList(c.traits),
        goal: typeof c.goal === "string" && c.goal.trim() ? c.goal.trim() : null,
      });
    }
  }

  const relations: CoercedRelation[] = [];
  if (Array.isArray(raw.relations)) {
    for (const r of raw.relations) {
      if (!isRecord(r)) continue;
      const from = typeof r.from_name === "string" ? r.from_name.trim() : "";
      const to = typeof r.to_name === "string" ? r.to_name.trim() : "";
      if (!from || !to) continue;
      relations.push({
        from_name: from,
        to_name: to,
        type: coerceEnum(r.type, RELATION_TYPES, "ally"),
        intensity: coerceInt(r.intensity, 1, 1, 5),
        start_chapter: coerceInt(r.start_chapter, 0, 0, 1e9),
        end_chapter: coerceInt(r.end_chapter, 0, 0, 1e9),
        change: coerceEnum(r.change, RELATION_CHANGES, "establish"),
        evidence_quote: typeof r.evidence_quote === "string" && r.evidence_quote.trim() ? r.evidence_quote.trim() : null,
      });
    }
  }

  const genreSecondary = strList(raw.genre_secondary);
  return {
    beats,
    highlights,
    characters,
    relations,
    window_summary: typeof raw.window_summary === "string" ? raw.window_summary.trim().slice(0, 400) : "",
    genre_primary: typeof raw.genre_primary === "string" && raw.genre_primary.trim() ? raw.genre_primary.trim() : null,
    genre_secondary: genreSecondary,
    genre_confidence: coerceFloat(raw.genre_confidence, 0, 0, 1),
    chapter_indices: chapterIndices,
  };
}

/** 空 quote 高亮按偏移回填所在句子（移植 chaiwenAgent 证据回填）。 */
export function backfillEvidence(extraction: WindowExtraction, chunkText: string): number {
  const sentences = iterSentences(chunkText);
  let backfilled = 0;
  for (const h of extraction.highlights) {
    if (h.quote.trim()) continue;
    if (h.char_offset < 0) continue;
    for (const [start, seg] of sentences) {
      if (start <= h.char_offset && h.char_offset < start + seg.length) {
        h.quote = seg.slice(0, 120);
        backfilled++;
        break;
      }
    }
  }
  // 回填不到的悬空高亮丢弃
  const before = extraction.highlights.length;
  extraction.highlights = extraction.highlights.filter((h) => h.quote.trim().length > 0);
  return backfilled + (before - extraction.highlights.length);
}

/** 题材关键词投票（单窗口信号）。 */
export function voteGenre(text: string): { primary: string | null; secondary: string[]; confidence: number } {
  const hits: Array<[string, number]> = [];
  for (const [label, words] of GENRE_RULES) {
    let count = 0;
    for (const w of words) {
      let idx = text.indexOf(w);
      while (idx >= 0) {
        count++;
        idx = text.indexOf(w, idx + w.length);
      }
    }
    if (count > 0) hits.push([label, count]);
  }
  if (hits.length === 0) return { primary: null, secondary: [], confidence: 0 };
  hits.sort((a, b) => b[1] - a[1]);
  const top = hits[0]!;
  const confidence = Math.min(0.95, 0.45 + top[1] * 0.05);
  return {
    primary: top[0],
    secondary: hits.slice(1, 3).map((h) => h[0]),
    confidence: Math.round(confidence * 100) / 100,
  };
}

/**
 * 抽取阶段的最小输出预算。
 *
 * 实测（金庸第 7 章 6000 字窗口，deepseek-v4.1-flash-1214）：
 * - 不关思考：max_tokens 4096 / 8192 / 16384 全部被 reasoning 吃光（reasoning_tokens = 预算，
 *   text_tokens = 0，finish_reason = length），content 恒为空；
 * - 关思考（enable_thinking=false）：4096 预算下 finish_reason=stop，一次吐完 9410 字符合法 JSON。
 * 所以这里给结构化抽取一个独立预算下限，不再直接吃聊天配置里的 4096。
 */
export const EXTRACT_MIN_TOKENS = 8192;
/** 补抽同样按这个下限走：字段少但窗口文本一样长，便宜不了多少 */
const EXTRACT_SUPPLEMENT_TOKENS = 4096;
/**
 * 开思考那一档的预算上限（字节省着花）。
 * 实测该端点不关思考时 4096/8192/16384 都会被思考吃满并返回空正文，
 * 所以「开思考」这一档注定要浪费一次调用：把它的预算压到 4096，只为把思考过程流出来给人看，
 * 真正的结构化输出交给第二档（关思考 + 8192）。
 */
const THINKING_SAMPLE_TOKENS = 4096;
/** 窗口切半的下限：再小就没有结构可拆了 */
const SPLIT_MIN_CHARS = 800;

export type JsonCaller = (opts: {
  chat: AIChatEndpoint;
  system: string;
  user: string;
  signal?: AbortSignal;
  thinking: boolean;
  maxTokens: number;
  onDelta?: (delta: { kind: "reasoning" | "content"; text: string }) => void;
}) => Promise<{ content: string; reasoning: string; truncated: boolean }>;

export const defaultJsonCaller: JsonCaller = async (o) => {
  const res = await streamCompletionOnce({
    chat: o.chat,
    messages: [
      { role: "system", content: o.system },
      { role: "user", content: o.user },
    ],
    temperature: 0.2,
    maxTokens: o.maxTokens,
    thinking: o.thinking,
    signal: o.signal,
    onDelta: o.onDelta,
  });
  return { content: res.content, reasoning: res.reasoning, truncated: res.truncated };
};

/** 抽取期间推给渲染层的思考 / 生成过程（拆文面板实时 Markdown） */
export type ExtractThinkingEvent =
  | { kind: "start"; attempt: number; windowChars: number; thinking: boolean; note: string }
  | { kind: "delta"; channel: "reasoning" | "content"; text: string }
  | {
      kind: "end";
      attempt: number;
      ok: boolean;
      reason: string;
      reasoningChars: number;
      contentChars: number;
    };

/**
 * 在句末标点处把窗口切成两半（找不到标点就按字数对半切）。
 * 返回的两个片段首尾相接、无重叠，拼回去与原文逐字相等。
 */
export function splitWindowText(text: string): Array<{ text: string; offset: number }> {
  if (text.length < SPLIT_MIN_CHARS * 2) return [{ text, offset: 0 }];
  const mid = Math.floor(text.length / 2);
  const window = 600;
  let cut = -1;
  for (let d = 0; d <= window; d++) {
    const forward = mid + d;
    if (forward < text.length && "。！？…」』”".includes(text[forward]!)) {
      cut = forward + 1;
      break;
    }
    const backward = mid - d;
    if (backward > 0 && "。！？…」』”".includes(text[backward - 1]!)) {
      cut = backward;
      break;
    }
  }
  if (cut <= 0 || cut >= text.length) cut = mid;
  return [
    { text: text.slice(0, cut), offset: 0 },
    { text: text.slice(cut), offset: cut },
  ];
}

/** 半窗抽取的偏移是相对半窗的，合并前平移回整窗坐标 */
export function shiftExtraction(extraction: WindowExtraction, offset: number): WindowExtraction {
  if (offset === 0) return extraction;
  return {
    ...extraction,
    beats: extraction.beats.map((b) => ({
      ...b,
      char_start: b.char_start + offset,
      char_end: b.char_end + offset,
    })),
    highlights: extraction.highlights.map((h) => ({
      ...h,
      char_offset: h.char_offset + offset,
    })),
  };
}

/** 合并半窗结果：数组相接，摘要取较长的一条 */
export function mergeWindowExtractions(list: WindowExtraction[]): WindowExtraction {
  if (list.length === 0) {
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
  if (list.length === 1) return list[0]!;
  const summaries = list.map((e) => e.window_summary).filter(Boolean);
  return {
    beats: list.flatMap((e) => e.beats).sort((a, b) => a.char_start - b.char_start),
    highlights: list.flatMap((e) => e.highlights).sort((a, b) => a.char_offset - b.char_offset),
    characters: list.flatMap((e) => e.characters),
    relations: list.flatMap((e) => e.relations),
    window_summary: summaries.sort((a, b) => b.length - a.length)[0] ?? "",
    genre_primary: list.find((e) => e.genre_primary)?.genre_primary ?? null,
    genre_secondary: list.flatMap((e) => e.genre_secondary),
    genre_confidence: Math.max(...list.map((e) => e.genre_confidence)),
    chapter_indices: list.flatMap((e) => e.chapter_indices),
  };
}

interface AttemptOutcome {
  extraction: WindowExtraction | null;
  /** 失败原因：empty / truncated / json-invalid / llm-error */
  reason: string;
  contentChars: number;
  reasoningChars: number;
  /** 模型原文片段，供结果告警里给出证据 */
  snippet: string;
}

async function attemptOnce(opts: {
  caller: JsonCaller;
  chat: AIChatEndpoint;
  system: string;
  user: string;
  signal?: AbortSignal;
  thinking: boolean;
  maxTokens: number;
  windowText: string;
  chapterIndices: number[];
  onDelta?: (delta: { kind: "reasoning" | "content"; text: string }) => void;
}): Promise<AttemptOutcome> {
  let res: { content: string; reasoning: string; truncated: boolean };
  try {
    res = await opts.caller({
      chat: opts.chat,
      system: opts.system,
      user: opts.user,
      signal: opts.signal,
      thinking: opts.thinking,
      maxTokens: opts.maxTokens,
      onDelta: opts.onDelta,
    });
  } catch (e) {
    if (e instanceof ExtractionError) throw e;
    if (opts.signal?.aborted) throw new ExtractionError("ANALYSIS_ABORTED", "已中止");
    const message = e instanceof Error ? e.message : String(e);
    return {
      extraction: null,
      reason: `llm-error: ${message.slice(0, 160)}`,
      contentChars: 0,
      reasoningChars: 0,
      snippet: "",
    };
  }

  const content = res.content.trim();
  const reasoningChars = res.reasoning.length;
  if (!content) {
    // 预算被思考吃光：这不是网络问题，必须与「模型没吐 JSON」分开报，否则看不出根因
    return {
      extraction: null,
      reason: res.truncated ? "truncated-empty" : "empty-content",
      contentChars: 0,
      reasoningChars,
      snippet: res.reasoning.slice(0, 160),
    };
  }

  const parsed = extractJsonBlock(content);
  if (!parsed) {
    return {
      extraction: null,
      reason: res.truncated ? "truncated-json" : "json-invalid",
      contentChars: content.length,
      reasoningChars,
      snippet: content.slice(-160),
    };
  }

  return {
    extraction: coerceWindowExtraction(parsed, opts.chapterIndices, opts.windowText),
    reason: "",
    contentChars: content.length,
    reasoningChars,
    snippet: "",
  };
}

export interface ExtractWindowOptions {
  chat: AIChatEndpoint;
  fileName: string;
  chapterRange: string;
  text: string; // 窗口原文（UTF-16 切片）
  chapterIndices: number[];
  signal?: AbortSignal;
  /** 是否让模型先思考（思考会实时推到拆文面板；开启时若预算被吃光会自动关思考重试） */
  showThinking?: boolean;
  /** 测试注入点 */
  callJson?: JsonCaller;
  onThinking?: (ev: ExtractThinkingEvent) => void;
}

/**
 * 抽取一个窗口：主调用 → 字段校正 → 证据回填 → 必要时补抽。
 *
 * 三档重试，逐档换策略而不是原地重发同一句提示词（同提示词重发只会复现同一次截断）：
 * 1) 按调用方设置决定是否开思考，预算取下限 8192；
 * 2) 关思考 + 同预算（结构化抽取不需要长推理，实测这一步即可把「9 个整窗失败」救回来）；
 * 3) 窗口在句末标点处切半，各抽一次后按偏移合并，避免小模型窗口过大整体报废。
 */
export async function extractWindow(opts: ExtractWindowOptions): Promise<WindowExtraction> {
  const caller = opts.callJson ?? defaultJsonCaller;
  const budget = Math.max(opts.chat.maxTokens ?? 0, EXTRACT_MIN_TOKENS);
  const thinking = opts.showThinking === true;
  const emit = (ev: ExtractThinkingEvent) => {
    try {
      opts.onThinking?.(ev);
    } catch {
      /* 观察通道失败不影响抽取 */
    }
  };

  const userPrompt = buildAnalysisUserPrompt({
    fileName: opts.fileName,
    chapterRange: opts.chapterRange,
    text: opts.text,
  });

  const runAttempt = async (
    attempt: number,
    label: string,
    useThinking: boolean,
    text: string,
    chapterIndices: number[],
  ): Promise<AttemptOutcome> => {
    const attemptBudget = useThinking ? Math.min(budget, THINKING_SAMPLE_TOKENS) : budget;
    emit({
      kind: "start",
      attempt,
      windowChars: text.length,
      thinking: useThinking,
      note: label,
    });
    const outcome = await attemptOnce({
      caller,
      chat: opts.chat,
      system: ANALYSIS_SYSTEM_PROMPT,
      user:
        text === opts.text
          ? userPrompt
          : buildAnalysisUserPrompt({
              fileName: opts.fileName,
              chapterRange: opts.chapterRange,
              text,
            }),
      signal: opts.signal,
      thinking: useThinking,
      maxTokens: attemptBudget,
      windowText: text,
      chapterIndices,
      onDelta: (delta) => emit({ kind: "delta", channel: delta.kind, text: delta.text }),
    });
    emit({
      kind: "end",
      attempt,
      ok: outcome.extraction !== null,
      reason: outcome.reason,
      reasoningChars: outcome.reasoningChars,
      contentChars: outcome.contentChars,
    });
    return outcome;
  };

  // 档 1：按调用方设置（默认关思考；开启时顺便把思考过程推给面板）
  let outcome = await runAttempt(1, thinking ? "开思考 · 主抽取" : "关思考 · 主抽取", thinking, opts.text, opts.chapterIndices);
  if (outcome.extraction) return await finalize(outcome.extraction, opts);

  // 档 2：关思考重试（预算被 reasoning 吃光的典型情形）
  if (!opts.signal?.aborted) {
    outcome = await runAttempt(2, "关思考 · 重试", false, opts.text, opts.chapterIndices);
    if (outcome.extraction) return await finalize(outcome.extraction, opts);
  }

  // 档 3：窗口切半
  if (!opts.signal?.aborted) {
    const parts = splitWindowText(opts.text);
    if (parts.length > 1) {
      const pieces: WindowExtraction[] = [];
      for (const part of parts) {
        const half = await runAttempt(3, "窗口切半", false, part.text, opts.chapterIndices);
        if (half.extraction) pieces.push(shiftExtraction(half.extraction, part.offset));
      }
      if (pieces.length > 0) return await finalize(mergeWindowExtractions(pieces), opts);
    }
  }

  const code = outcome.reason.startsWith("truncated")
    ? "ANALYSIS_OUTPUT_TRUNCATED"
    : outcome.reason.startsWith("llm-error")
      ? "ANALYSIS_LLM_FAILED"
      : "ANALYSIS_JSON_INVALID";
  throw new ExtractionError(
    code,
    `窗口抽取失败（${outcome.reason}；思考 ${outcome.reasoningChars} 字符，正文 ${outcome.contentChars} 字符；模型原文末尾「${outcome.snippet.slice(0, 60)}」）`,
  );
}

/** 主抽取成功后的补抽与兜底（原逻辑保持不变） */
async function finalize(extraction: WindowExtraction, opts: ExtractWindowOptions): Promise<WindowExtraction> {
  const caller = opts.callJson ?? defaultJsonCaller;
  const needsSupplement =
    extraction.beats.length > 0 &&
    extraction.highlights.length === 0 &&
    extraction.characters.length === 0 &&
    extraction.relations.length === 0;

  if (needsSupplement && !opts.signal?.aborted) {
    try {
      const suppRaw = await attemptOnce({
        caller,
        chat: opts.chat,
        system: ANALYSIS_SUPPLEMENT_SYSTEM,
        user: buildSupplementUserPrompt({
          fileName: opts.fileName,
          chapterRange: opts.chapterRange,
          text: opts.text,
        }),
        signal: opts.signal,
        thinking: false,
        maxTokens: Math.max(opts.chat.maxTokens ?? 0, EXTRACT_SUPPLEMENT_TOKENS),
        windowText: opts.text,
        chapterIndices: opts.chapterIndices,
      });
      if (suppRaw.extraction) {
        extraction.highlights = suppRaw.extraction.highlights;
        extraction.characters = suppRaw.extraction.characters;
        extraction.relations = suppRaw.extraction.relations;
      }
    } catch {
      // 补抽失败不阻断主流程
    }
  }

  backfillEvidence(extraction, opts.text);
  // 题材：窗口模型未给时用关键词投票兜底
  if (!extraction.genre_primary) {
    const guess = voteGenre(opts.text);
    extraction.genre_primary = guess.primary;
    extraction.genre_secondary = guess.secondary;
    extraction.genre_confidence = guess.confidence;
  }
  return extraction;
}
