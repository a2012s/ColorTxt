/** 单窗口 LLM 抽取：调用、JSON 解析、字段校正、证据回填、补抽（移植自 chaiwenAgent extractor.py）。 */

import { chatCompletionOnce } from "../chat/chat";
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

const RETRY_DELAYS = [1000, 2000];

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

async function callLlmJson(
  chat: AIChatEndpoint,
  system: string,
  user: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (signal?.aborted) throw new ExtractionError("ANALYSIS_ABORTED", "已中止");
    try {
      const { text } = await chatCompletionOnce({
        chat,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0.2,
        signal,
      });
      const parsed = extractJsonBlock(text);
      if (parsed) return parsed;
      lastError = new ExtractionError("ANALYSIS_JSON_INVALID", "模型输出不是合法 JSON");
    } catch (e) {
      if (e instanceof ExtractionError) throw e;
      lastError = e instanceof Error ? e : new Error(String(e));
    }
    if (attempt < RETRY_DELAYS.length) {
      try {
        await sleep(RETRY_DELAYS[attempt]!, signal);
      } catch {
        throw new ExtractionError("ANALYSIS_ABORTED", "已中止");
      }
    }
  }
  throw lastError instanceof ExtractionError
    ? lastError
    : new ExtractionError("ANALYSIS_LLM_FAILED", lastError?.message ?? "模型调用失败");
}

export interface ExtractWindowOptions {
  chat: AIChatEndpoint;
  fileName: string;
  chapterRange: string;
  text: string; // 窗口原文（UTF-16 切片）
  chapterIndices: number[];
  signal?: AbortSignal;
}

/** 抽取一个窗口：主调用 → 字段校正 → 证据回填 → 必要时补抽。 */
export async function extractWindow(opts: ExtractWindowOptions): Promise<WindowExtraction> {
  const userPrompt = buildAnalysisUserPrompt({
    fileName: opts.fileName,
    chapterRange: opts.chapterRange,
    text: opts.text,
  });
  const raw = await callLlmJson(opts.chat, ANALYSIS_SYSTEM_PROMPT, userPrompt, opts.signal);
  let extraction = coerceWindowExtraction(raw, opts.chapterIndices, opts.text);

  // 主调用只返回 beats 时，补抽 highlights/characters/relations
  const needsSupplement =
    extraction.beats.length > 0 &&
    extraction.highlights.length === 0 &&
    extraction.characters.length === 0 &&
    extraction.relations.length === 0;
  if (needsSupplement) {
    try {
      const suppRaw = await callLlmJson(
        opts.chat,
        ANALYSIS_SUPPLEMENT_SYSTEM,
        buildSupplementUserPrompt({
          fileName: opts.fileName,
          chapterRange: opts.chapterRange,
          text: opts.text,
        }),
        opts.signal,
      );
      const supp = coerceWindowExtraction(suppRaw, opts.chapterIndices, opts.text);
      extraction.highlights = supp.highlights;
      extraction.characters = supp.characters;
      extraction.relations = supp.relations;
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
