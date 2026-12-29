/** 跨窗口归并：证据回查定位、防幻觉丢弃、滑窗去重（区间重叠率 + 证据锚点判近）、
 * 人物别名聚合、关系无向去重、题材投票（移植自 chaiwenAgent merge.py，含锚点判重增强）。 */

import type {
  AnalysisBeat,
  AnalysisCharacter,
  AnalysisHighlight,
  AnalysisRelation,
  AnalysisRelationChange,
  AnalysisRelationType,
} from "@shared/analysisTypes";
import type { AnalysisChunk } from "./chunker";
import { voteGenre } from "./extract";
import type { WindowExtraction } from "./extract";
import { locateQuote } from "./textUtil";

export interface MergeChapter {
  chapterIndex: number; // 1-based
  charStart: number;
  charEnd: number;
}

export interface MergeStats {
  beatsVerified: number;
  beatsUnverified: number;
  anchorDuplicates: number;
  droppedDuplicates: number;
  droppedQuotes: number;
  normalizedQuotes: number;
  relationQuotesDropped: number;
}

export interface MergeOutput {
  beats: AnalysisBeat[];
  highlights: AnalysisHighlight[];
  characters: AnalysisCharacter[];
  relations: AnalysisRelation[];
  genre: { primary: string | null; secondary: string[]; confidence: number };
  warnings: string[];
  stats: MergeStats;
}

const OVERLAP_TOLERANCE = 0.6;
/** 两节拍证据锚点距离小于该值（UTF-16 索引）视为同一节点 */
const ANCHOR_DUP_WINDOW = 120;

const PLACEHOLDER_GENRES = new Set(["", "其他", "未知", "其他题材"]);

const POLARITY: Record<string, number> = {
  love: 1,
  ally: 1,
  kinship: 1,
  mentor: 1,
  enemy: -1,
  rival: -1,
  hierarchy: 0,
};

const BEAT_TYPES = new Set([
  "hook_open", "goal_set", "conflict_escalate", "setback", "turn", "payoff",
  "foreshadow_plant", "foreshadow_payoff", "reveal", "emotional_low", "other",
]);
const HIGHLIGHT_TYPES = new Set([
  "face_slap", "dominate", "breakthrough", "fortune", "reversal", "protect",
  "reveal_status", "crowd_shock", "romance_high", "other",
]);
const CHARACTER_ROLES = new Set([
  "protagonist", "antagonist", "ally", "mentor", "love_interest", "minor",
]);
const RELATION_TYPES = new Set(["kinship", "mentor", "love", "ally", "enemy", "hierarchy", "rival"]);
const RELATION_CHANGES = new Set(["establish", "deepen", "worsen", "reverse", "break"]);

interface BeatCandidate {
  chunkId: string;
  chapterIndex: number;
  charStart: number;
  charEnd: number;
  beatType: string;
  narrativeStage: string;
  summary: string;
  conflictIntensity: number;
  stakes: string;
  participants: string[];
  hookStrength: number;
  confidence: number;
  evidenceQuote: string;
  evidenceVerified: boolean;
  anchorOffset: number | null;
}

function locateChapter(chapters: MergeChapter[], pos: number): number {
  for (const c of chapters) {
    if (c.charStart <= pos && pos < c.charEnd) return c.chapterIndex;
  }
  return chapters.length > 0 ? chapters[chapters.length - 1]!.chapterIndex : 1;
}

function overlapRatio(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const inter = Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
  const union = Math.max(aEnd, bEnd) - Math.min(aStart, bStart);
  return union > 0 ? inter / union : 0;
}

export function mergeExtractions(opts: {
  text: string;
  chapters: MergeChapter[];
  chunks: AnalysisChunk[];
  results: Map<string, WindowExtraction>;
}): MergeOutput {
  const { text, chapters, chunks, results } = opts;

  const warnings: string[] = [];
  const stats: MergeStats = {
    beatsVerified: 0,
    beatsUnverified: 0,
    anchorDuplicates: 0,
    droppedDuplicates: 0,
    droppedQuotes: 0,
    normalizedQuotes: 0,
    relationQuotesDropped: 0,
  };

  // ------------------------------------------------ beats（证据锚定 + 判重）
  const candidates: BeatCandidate[] = [];
  for (const chunk of chunks) {
    const extraction = results.get(chunk.chunkId);
    if (!extraction) continue;
    for (const beat of extraction.beats) {
      let localStart = Math.max(0, Math.min(beat.char_start, chunk.text.length));
      let localEnd = Math.max(localStart + 1, Math.min(beat.char_end, chunk.text.length));
      let globalStart = chunk.charStart + localStart;
      let globalEnd = chunk.charStart + localEnd;
      let chapter = locateChapter(chapters, Math.floor((globalStart + globalEnd) / 2));

      let evidenceQuote = "";
      let evidenceVerified = false;
      let anchorOffset: number | null = null;
      const quoteText = beat.quote.trim();
      if (quoteText.length >= 4) {
        const located = locateQuote(chunk.text, quoteText);
        if (located) {
          const [fragment, localIndex] = located;
          const quoteEnd = localIndex + fragment.length;
          // 模型偏移未覆盖锚点时，把区间扩展到包含该锚点
          if (!(localStart <= localIndex && localEnd >= quoteEnd)) {
            localStart = Math.min(localStart, localIndex);
            localEnd = Math.max(localEnd, quoteEnd);
            globalStart = chunk.charStart + localStart;
            globalEnd = chunk.charStart + localEnd;
          }
          // 章节归属以锚点位置为准（quote 中点），纠正模型偏移误归
          anchorOffset = chunk.charStart + localIndex;
          chapter = locateChapter(chapters, anchorOffset + Math.floor(fragment.length / 2));
          evidenceQuote = fragment;
          evidenceVerified = true;
          stats.beatsVerified++;
        } else {
          stats.beatsUnverified++;
        }
      }

      candidates.push({
        chunkId: chunk.chunkId,
        chapterIndex: chapter,
        charStart: globalStart,
        charEnd: globalEnd,
        beatType: beat.beat_type,
        narrativeStage: beat.narrative_stage,
        summary: beat.summary,
        conflictIntensity: beat.conflict_intensity,
        stakes: beat.stakes,
        participants: beat.participants,
        hookStrength: beat.hook_strength,
        confidence: beat.confidence,
        evidenceQuote,
        evidenceVerified,
        anchorOffset,
      });
    }
  }

  candidates.sort((a, b) => a.charStart - b.charStart || b.confidence - a.confidence);
  const accepted: BeatCandidate[] = [];
  for (const item of candidates) {
    let duplicate = false;
    for (const kept of accepted) {
      if (kept.chapterIndex !== item.chapterIndex) continue;
      if (kept.beatType !== item.beatType) continue;
      if (overlapRatio(kept.charStart, kept.charEnd, item.charStart, item.charEnd) >= OVERLAP_TOLERANCE) {
        duplicate = true;
        break;
      }
      // 锚点判近：滑窗重叠区同一事件会被两个窗口各抽一次，区间重叠率不足 0.6 时逃逸；
      // 逐字锚点距离很近（或落在对方区间内）即判重
      const ka = kept.anchorOffset;
      const ia = item.anchorOffset;
      if (ka !== null && ia !== null) {
        if (Math.abs(ka - ia) <= ANCHOR_DUP_WINDOW) {
          duplicate = true;
          stats.anchorDuplicates++;
          break;
        }
      } else if (ia !== null && kept.charStart <= ia && ia <= kept.charEnd) {
        duplicate = true;
        stats.anchorDuplicates++;
        break;
      } else if (ka !== null && item.charStart <= ka && ka <= item.charEnd) {
        duplicate = true;
        stats.anchorDuplicates++;
        break;
      }
    }
    if (duplicate) {
      stats.droppedDuplicates++;
      continue;
    }
    accepted.push(item);
  }

  const beats: AnalysisBeat[] = accepted.map((item, i) => ({
    beatId: `b${String(i + 1).padStart(5, "0")}`,
    chunkId: item.chunkId,
    chapterIndex: item.chapterIndex,
    charStart: item.charStart,
    charEnd: item.charEnd,
    beatType: (BEAT_TYPES.has(item.beatType) ? item.beatType : "other") as AnalysisBeat["beatType"],
    narrativeStage: item.narrativeStage as AnalysisBeat["narrativeStage"],
    summary: item.summary.slice(0, 200),
    conflictIntensity: item.conflictIntensity,
    stakes: item.stakes as AnalysisBeat["stakes"],
    participants: item.participants,
    hookStrength: item.hookStrength,
    relatedBeatId: null,
    confidence: item.confidence,
    evidenceQuote: item.evidenceQuote,
    evidenceVerified: item.evidenceVerified,
  }));

  // 伏笔关联：同一章内 payoff/turn/reveal 找最近的 plant
  for (const beat of beats) {
    if (["payoff", "foreshadow_payoff", "reveal", "turn"].includes(beat.beatType)) {
      let related: string | null = null;
      for (const prev of beats) {
        if (
          prev.beatType === "foreshadow_plant" &&
          prev.chapterIndex === beat.chapterIndex &&
          prev.charEnd <= beat.charStart
        ) {
          related = prev.beatId;
        }
      }
      beat.relatedBeatId = related;
    }
  }

  // ------------------------------------------------ highlights（证据必须精确可定位）
  interface HlRow {
    chunkId: string;
    chapterIndex: number;
    charOffset: number;
    type: string;
    intensity: number;
    target: string;
    quote: string;
    confidence: number;
  }
  const hlRows: HlRow[] = [];
  for (const chunk of chunks) {
    const extraction = results.get(chunk.chunkId);
    if (!extraction) continue;
    for (const h of extraction.highlights) {
      const quote = h.quote.trim();
      if (quote.length < 4) {
        stats.droppedQuotes++;
        continue;
      }
      let localIndex = chunk.text.indexOf(quote);
      let finalQuote = quote;
      if (localIndex < 0) {
        const located = locateQuote(chunk.text, quote);
        if (!located) {
          stats.droppedQuotes++;
          continue;
        }
        [finalQuote, localIndex] = located;
        stats.normalizedQuotes++;
      }
      const globalOffset = chunk.charStart + localIndex;
      hlRows.push({
        chunkId: chunk.chunkId,
        chapterIndex: locateChapter(chapters, globalOffset),
        charOffset: globalOffset,
        type: h.type,
        intensity: h.intensity,
        target: h.target.slice(0, 60),
        quote: finalQuote,
        confidence: h.confidence,
      });
    }
  }
  hlRows.sort((a, b) => a.charOffset - b.charOffset);
  const hlDeduped: HlRow[] = [];
  for (const item of hlRows) {
    const prev = hlDeduped[hlDeduped.length - 1];
    if (prev && prev.quote === item.quote && prev.chapterIndex === item.chapterIndex) {
      stats.droppedDuplicates++;
      continue;
    }
    hlDeduped.push(item);
  }

  const plantBeats = beats.filter((b) => b.beatType === "foreshadow_plant");
  const highlights: AnalysisHighlight[] = hlDeduped.map((item, index) => {
    let setupBeatId: string | null = null;
    let buildup = 0;
    for (const plant of plantBeats) {
      if (plant.charEnd <= item.charOffset) {
        setupBeatId = plant.beatId;
        buildup = item.charOffset - plant.charEnd;
      }
    }
    return {
      highlightId: `h${String(index + 1).padStart(5, "0")}`,
      chapterIndex: item.chapterIndex,
      charOffset: item.charOffset,
      type: (HIGHLIGHT_TYPES.has(item.type) ? item.type : "other") as AnalysisHighlight["type"],
      intensity: item.intensity,
      target: item.target,
      setupBeatId,
      buildupChars: Math.max(buildup, 0),
      quote: item.quote,
      confidence: item.confidence,
    };
  });

  // ------------------------------------------------ characters（别名聚合 + 关系占位人物）
  interface NameStat {
    aliases: Set<string>;
    roles: Map<string, number>;
    traits: string[];
    goal: string | null;
  }
  const nameStats = new Map<string, NameStat>();
  const register = (name: string, role: string, traits: string[] | null, goal: string | null): string => {
    const key = name.trim();
    if (!key) return "";
    let stat = nameStats.get(key);
    if (!stat) {
      stat = { aliases: new Set(), roles: new Map(), traits: [], goal: null };
      nameStats.set(key, stat);
    }
    if (role) stat.roles.set(role, (stat.roles.get(role) ?? 0) + 1);
    for (const t of traits ?? []) {
      if (t && !stat.traits.includes(t)) stat.traits.push(t);
    }
    if (goal && !stat.goal) stat.goal = goal;
    return key;
  };

  const aliasMap = new Map<string, string>();
  for (const extraction of results.values()) {
    for (const c of extraction.characters) {
      const primary = register(c.name, c.role, c.traits, c.goal);
      if (!primary) continue;
      for (const alias of c.aliases) {
        const a = alias.trim();
        if (a && a !== primary) {
          aliasMap.set(a, primary);
          nameStats.get(primary)!.aliases.add(a);
        }
      }
    }
  }

  interface RelationRow {
    fromName: string;
    toName: string;
    type: string;
    intensity: number;
    startChapter: number;
    endChapter: number;
    change: string;
    evidenceQuote: string | null;
  }
  const relationRows: RelationRow[] = [];
  for (const extraction of results.values()) {
    for (const r of extraction.relations) {
      const fromName = aliasMap.get(r.from_name.trim()) ?? r.from_name.trim();
      const toName = aliasMap.get(r.to_name.trim()) ?? r.to_name.trim();
      if (!fromName || !toName || fromName === toName) continue;
      register(fromName, "minor", null, null);
      register(toName, "minor", null, null);
      // 关系证据同样要求可回溯：逐字回查原文，臆造/改写的证据置空并计数
      let evidence = (r.evidence_quote ?? "").trim();
      if (evidence.length >= 4 && !locateQuote(text, evidence)) {
        evidence = "";
        stats.relationQuotesDropped++;
      }
      relationRows.push({
        fromName,
        toName,
        type: r.type,
        intensity: r.intensity,
        startChapter: r.start_chapter,
        endChapter: r.end_chapter,
        change: r.change,
        evidenceQuote: evidence || null,
      });
    }
  }

  const chapterTexts = chapters.map(
    (c) => [c.chapterIndex, text.slice(c.charStart, c.charEnd)] as const,
  );
  const countOccurrences = (haystack: string, needle: string): number => {
    let count = 0;
    let idx = haystack.indexOf(needle);
    while (idx >= 0) {
      count++;
      idx = haystack.indexOf(needle, idx + needle.length);
    }
    return count;
  };
  const chapterHitScore = (n: string): number =>
    chapterTexts.reduce((s, [, t]) => s + (t.includes(n) ? 1 : 0), 0);
  const orderedNames = [...nameStats.keys()].sort(
    (a, b) => chapterHitScore(b) - chapterHitScore(a) || a.localeCompare(b),
  );

  const nameToId = new Map<string, string>();
  const characters: AnalysisCharacter[] = orderedNames.map((name, index) => {
    const stat = nameStats.get(name)!;
    const hits = chapterTexts
      .map(([idx, t]) => [idx, countOccurrences(t, name)] as const)
      .filter(([, cnt]) => cnt > 0);
    const totalHits = hits.reduce((s, [, c]) => s + c, 0);
    let role = "minor";
    let best = 0;
    for (const [r, c] of stat.roles) {
      if (c > best) {
        best = c;
        role = r;
      }
    }
    const id = `ch_${String(index + 1).padStart(3, "0")}`;
    nameToId.set(name, id);
    return {
      characterId: id,
      name,
      aliases: [...stat.aliases].sort(),
      role: (CHARACTER_ROLES.has(role) ? role : "minor") as AnalysisCharacter["role"],
      firstChapter: hits.length > 0 ? hits[0]![0] : 0,
      lastChapter: hits.length > 0 ? hits[hits.length - 1]![0] : 0,
      appearanceWindows: hits.length,
      importance: Math.round(Math.min(1, totalHits / Math.max(chapters.length * 3, 1)) * 10000) / 10000,
      traits: stat.traits.slice(0, 8),
      goal: stat.goal,
    };
  });

  // 关系按无向去重：(A,B) 与 (B,A) 视为同一段关系，合并章节区间与强度
  const relationIndex = new Map<string, number>();
  const relations: AnalysisRelation[] = [];
  for (const row of relationRows) {
    const fromId = nameToId.get(row.fromName);
    const toId = nameToId.get(row.toName);
    if (!fromId || !toId) continue;
    const key = [fromId < toId ? fromId : toId, fromId < toId ? toId : fromId, row.type].join("|");
    const existing = relationIndex.get(key);
    if (existing !== undefined) {
      const target = relations[existing]!;
      const starts = [target.startChapter, row.startChapter].filter((c) => c > 0);
      target.startChapter = starts.length > 0 ? Math.min(...starts) : 0;
      target.endChapter = Math.max(target.endChapter, row.endChapter);
      target.intensity = Math.max(target.intensity, row.intensity);
      continue;
    }
    const type = (RELATION_TYPES.has(row.type) ? row.type : "ally") as AnalysisRelationType;
    relationIndex.set(key, relations.length);
    relations.push({
      relationId: `r${String(relations.length + 1).padStart(4, "0")}`,
      fromId,
      toId,
      type,
      polarity: POLARITY[type] ?? 0,
      intensity: row.intensity,
      startChapter: row.startChapter,
      endChapter: row.endChapter,
      change: (RELATION_CHANGES.has(row.change) ? row.change : "establish") as AnalysisRelationChange,
      evidenceQuote: row.evidenceQuote,
    });
  }

  // ------------------------------------------------ 题材投票
  const primaryVotes = new Map<string, number>();
  const secondaryVotes = new Map<string, number>();
  for (const extraction of results.values()) {
    if (extraction.genre_primary && !PLACEHOLDER_GENRES.has(extraction.genre_primary)) {
      primaryVotes.set(extraction.genre_primary, (primaryVotes.get(extraction.genre_primary) ?? 0) + 1);
    }
    for (const tag of extraction.genre_secondary) {
      if (!PLACEHOLDER_GENRES.has(tag)) {
        secondaryVotes.set(tag, (secondaryVotes.get(tag) ?? 0) + 1);
      }
    }
  }
  let genre: MergeOutput["genre"] = { primary: null, secondary: [], confidence: 0 };
  if (primaryVotes.size > 0) {
    const sortedPrimary = [...primaryVotes.entries()].sort((a, b) => b[1] - a[1]);
    const sortedSecondary = [...secondaryVotes.entries()].sort((a, b) => b[1] - a[1]);
    genre = {
      primary: sortedPrimary[0]![0],
      secondary: sortedSecondary.slice(0, 3).map(([t]) => t),
      confidence: Math.round((sortedPrimary[0]![1] / Math.max(results.size, 1)) * 1000) / 1000,
    };
  } else {
    // 全范围关键词兜底（窗口过短、特征词分散时）
    const guess = voteGenre(text);
    if (guess.primary) {
      genre = { primary: guess.primary, secondary: guess.secondary, confidence: guess.confidence };
      warnings.push(`题材由全文关键词规则兜底判定：${guess.primary}（置信度 ${guess.confidence}）`);
    }
  }

  if (stats.droppedQuotes > 0) warnings.push(`${stats.droppedQuotes} 条爽点证据未能在原文精确定位，已丢弃`);
  if (stats.normalizedQuotes > 0) warnings.push(`${stats.normalizedQuotes} 条爽点证据经标点/空白规范化后定位，已回填原文片段`);
  if (stats.droppedDuplicates > 0) warnings.push(`${stats.droppedDuplicates} 条跨窗口重复内容已合并`);
  if (stats.anchorDuplicates > 0) warnings.push(`${stats.anchorDuplicates} 个滑窗重叠区重复节拍经证据锚点判近合并（区间重叠率未达阈值但锚点相同）`);
  if (stats.beatsUnverified > 0) warnings.push(`${stats.beatsUnverified} 个节拍未给出可逐字定位的原文锚点，章节归属沿用模型偏移，证据可信度低`);
  if (stats.relationQuotesDropped > 0) warnings.push(`${stats.relationQuotesDropped} 条人物关系证据未能在原文逐字定位，已置空`);

  return { beats, highlights, characters, relations, genre, warnings, stats };
}
