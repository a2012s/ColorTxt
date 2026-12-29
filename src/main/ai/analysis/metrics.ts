/** 规则计算：节拍密度、爽点密度、对话占比、钩子、弃书风险、开篇分（移植自 chaiwenAgent metrics.py，全部由代码计算，不交给 LLM）。 */

import type {
  AnalysisBeat,
  AnalysisHighlight,
  AnalysisPacing,
  AnalysisPacingPoint,
} from "@shared/analysisTypes";
import type { MergeChapter } from "./merge";

const QUOTE_RE = /["“”「」『』]([\s\S]+?)["“”「」『』]/g;

export interface MetricsCfg {
  dropRiskVersion: string;
  densityBaseline: number;
  openingWeakThreshold: number;
  stagnantZoneMinRun: number;
  densityDropThreshold: number;
  hookWeakThreshold: number;
  weakChapterDropRisk: number;
}

export const DEFAULT_METRICS_CFG: MetricsCfg = {
  dropRiskVersion: "1.0",
  densityBaseline: 0.5,
  openingWeakThreshold: 2.5,
  stagnantZoneMinRun: 3,
  densityDropThreshold: 0.2,
  hookWeakThreshold: 2.5,
  weakChapterDropRisk: 3.5,
};

function clip(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function beatWeight(beat: AnalysisBeat, chapter: MergeChapter): number {
  const start = Math.max(beat.charStart, chapter.charStart);
  const end = Math.min(beat.charEnd, chapter.charEnd);
  return Math.max(end - start, 0);
}

export function dialogueRatio(text: string): number {
  const total = [...text.replace(/\s/g, "")].length;
  if (total === 0) return 0;
  let quoted = 0;
  for (const m of text.matchAll(QUOTE_RE)) {
    quoted += [...m[1]!.replace(/\s/g, "")].length;
  }
  return Math.round(Math.min(quoted / total, 1) * 10000) / 10000;
}

export function computePacing(opts: {
  text: string;
  chapters: MergeChapter[];
  beats: AnalysisBeat[];
  highlights: AnalysisHighlight[];
  cfg?: MetricsCfg;
}): AnalysisPacing {
  const cfg = opts.cfg ?? DEFAULT_METRICS_CFG;
  const { text, chapters, beats, highlights } = opts;

  const beatsByChapter = new Map<number, AnalysisBeat[]>();
  for (const b of beats) {
    const list = beatsByChapter.get(b.chapterIndex) ?? [];
    list.push(b);
    beatsByChapter.set(b.chapterIndex, list);
  }
  const highlightsByChapter = new Map<number, AnalysisHighlight[]>();
  for (const h of highlights) {
    const list = highlightsByChapter.get(h.chapterIndex) ?? [];
    list.push(h);
    highlightsByChapter.set(h.chapterIndex, list);
  }

  const points: AnalysisPacingPoint[] = [];
  let stagnantRun = 0;
  let previousConflict: number | null = null;

  for (const chapter of chapters) {
    const chapterBeats = (beatsByChapter.get(chapter.chapterIndex) ?? []).slice().sort((a, b) => a.charStart - b.charStart);
    const chapterHighlights = highlightsByChapter.get(chapter.chapterIndex) ?? [];
    const charCount = Math.max(chapter.charEnd - chapter.charStart, 1);

    const weightedTotal = chapterBeats.reduce((s, b) => s + beatWeight(b, chapter), 0);
    let conflict: number;
    let carried: boolean;
    if (chapterBeats.length > 0 && weightedTotal > 0) {
      conflict =
        chapterBeats.reduce((s, b) => s + b.conflictIntensity * beatWeight(b, chapter), 0) /
        weightedTotal;
      carried = false;
    } else if (previousConflict !== null) {
      conflict = previousConflict;
      carried = true;
    } else {
      conflict = 0;
      carried = true;
    }
    conflict = Math.round(conflict * 1000) / 1000;

    let hook: number;
    if (chapterBeats.length > 0) {
      hook = chapterBeats[chapterBeats.length - 1]!.hookStrength;
      if (hook === 0) {
        hook = Math.round(Math.max(...chapterBeats.map((b) => b.conflictIntensity)));
      }
    } else {
      hook = Math.round(conflict);
    }

    const density = Math.round((chapterHighlights.length / (charCount / 1000)) * 1000) / 1000;

    const stagnant = conflict < 2.0 && chapterHighlights.length === 0;
    stagnantRun = stagnant ? stagnantRun + 1 : 0;

    let dropRisk = clip(
      2.5 - 0.8 * (conflict - 3) - 1.2 * (density - 0.5) - 0.4 * (hook - 3) + 0.5 * Math.max(0, stagnantRun - 1),
      0,
      5,
    );

    // 爽点爆发点：hook 高于近三章均值时给 -0.5 补偿
    const window = points.slice(-3).map((p) => p.hookStrength);
    if (window.length > 0 && hook > window.reduce((s, v) => s + v, 0) / window.length && chapterHighlights.length > 0) {
      dropRisk = clip(dropRisk - 0.5, 0, 5);
    }

    const chapterText = text.slice(chapter.charStart, chapter.charEnd);
    points.push({
      chapterIndex: chapter.chapterIndex,
      charCount: chapter.charEnd - chapter.charStart,
      beatCount: chapterBeats.length,
      highlightCount: chapterHighlights.length,
      conflictIntensity: conflict,
      highlightDensity: density,
      dialogueRatio: dialogueRatio(chapterText),
      hookStrength: hook,
      sceneCount: null,
      dropRisk: Math.round(dropRisk * 100) / 100,
      carried,
    });
    previousConflict = conflict;
  }

  return {
    unit: "chapter",
    points,
    volumeSummary: computeVolumes(points),
    flags: computeFlags(points, cfg),
    derived: computeDerived(points, cfg),
  };
}

function shortLabel(indices: number[], limit = 8): string {
  const head = indices.slice(0, limit).map((i) => `第${i}章`).join("、");
  return indices.length > limit ? `${head} 等 ${indices.length} 章` : head;
}

function computeFlags(points: AnalysisPacingPoint[], cfg: MetricsCfg): string[] {
  const flags: string[] = [];
  const weak = points
    .filter((p) => p.conflictIntensity < 2.5 && p.highlightDensity < 0.3 && p.hookStrength < 2.5)
    .map((p) => p.chapterIndex);
  if (weak.length > 0) flags.push(`平淡章：${shortLabel(weak)}`);

  if (points.length > 0) {
    const opening = points.slice(0, 3);
    const openingWeak = opening
      .filter((p) => p.hookStrength < cfg.hookWeakThreshold || p.highlightDensity < cfg.densityBaseline)
      .map((p) => p.chapterIndex);
    if (openingWeak.length > 0) flags.push(`开篇偏弱：${shortLabel(openingWeak)}`);
  }

  let run = 0;
  const zones: string[] = [];
  for (const p of points) {
    const stagnant = p.conflictIntensity < 2.0 && p.highlightCount === 0;
    run = stagnant ? run + 1 : 0;
    if (run === cfg.stagnantZoneMinRun) {
      zones.push(`第${p.chapterIndex - run + 1}-${p.chapterIndex}章`);
    }
  }
  if (zones.length > 0) flags.push("停滞区：" + zones.join("、"));

  const risky = points.filter((p) => p.dropRisk >= cfg.weakChapterDropRisk).map((p) => p.chapterIndex);
  if (risky.length > 0) flags.push(`弃书风险偏高：${shortLabel(risky)}`);

  if (points.length >= 2) {
    const half = Math.max(1, Math.floor(points.length / 2));
    const firstHalf = points.slice(0, half);
    const secondHalf = points.slice(half);
    const firstDensity = firstHalf.reduce((s, p) => s + p.highlightDensity, 0) / firstHalf.length;
    const secondDensity = secondHalf.reduce((s, p) => s + p.highlightDensity, 0) / secondHalf.length;
    if (firstDensity > 0 && (firstDensity - secondDensity) / firstDensity > cfg.densityDropThreshold) {
      flags.push(`爽点密度下滑：前段 ${firstDensity.toFixed(2)} → 后段 ${secondDensity.toFixed(2)} 每千字`);
    }
  }
  return flags;
}

function computeDerived(
  points: AnalysisPacingPoint[],
  cfg: MetricsCfg,
): Record<string, number | number[] | string | null> {
  if (points.length === 0) return {};
  const opening = points.slice(0, 3);
  const hookNorm = opening.reduce((s, p) => s + Math.min(p.hookStrength / 5, 1), 0) / opening.length;
  const densityNorm = opening.reduce((s, p) => s + Math.min(p.highlightDensity / 1.5, 1), 0) / opening.length;
  const conflictNorm = opening.reduce((s, p) => s + Math.min(p.conflictIntensity / 5, 1), 0) / opening.length;
  const openingScore = 0.4 * hookNorm + 0.3 * densityNorm + 0.3 * conflictNorm;

  const peak = [...points].sort((a, b) => a.dropRisk - b.dropRisk).slice(0, 3).map((p) => p.chapterIndex);
  const risky = points.filter((p) => p.dropRisk >= cfg.weakChapterDropRisk).map((p) => p.chapterIndex);
  const maxPoint = points.reduce((a, b) => (b.dropRisk > a.dropRisk ? b : a), points[0]!);

  return {
    opening_score: Math.round(openingScore * 1000) / 1000,
    avg_conflict_intensity:
      Math.round((points.reduce((s, p) => s + p.conflictIntensity, 0) / points.length) * 1000) / 1000,
    avg_highlight_density:
      Math.round((points.reduce((s, p) => s + p.highlightDensity, 0) / points.length) * 1000) / 1000,
    avg_dialogue_ratio:
      Math.round((points.reduce((s, p) => s + p.dialogueRatio, 0) / points.length) * 1000) / 1000,
    avg_drop_risk: Math.round((points.reduce((s, p) => s + p.dropRisk, 0) / points.length) * 100) / 100,
    max_drop_risk_chapter: maxPoint.chapterIndex,
    peak_chapters: peak,
    risky_chapters: risky,
    drop_risk_version: cfg.dropRiskVersion,
  };
}

function computeVolumes(points: AnalysisPacingPoint[]): AnalysisPacing["volumeSummary"] {
  // ColorTxt 章节无卷号，统一按卷 0 汇总（与 chaiwenAgent 单卷口径一致）
  if (points.length === 0) return [];
  const riskSorted = [...points].sort((a, b) => a.dropRisk - b.dropRisk);
  return [
    {
      volume_index: 0,
      chapter_range: [points[0]!.chapterIndex, points[points.length - 1]!.chapterIndex],
      char_count: points.reduce((s, p) => s + p.charCount, 0),
      avg_conflict:
        Math.round((points.reduce((s, p) => s + p.conflictIntensity, 0) / points.length) * 1000) / 1000,
      avg_density:
        Math.round((points.reduce((s, p) => s + p.highlightDensity, 0) / points.length) * 1000) / 1000,
      avg_hook: Math.round((points.reduce((s, p) => s + p.hookStrength, 0) / points.length) * 1000) / 1000,
      peak_chapters: riskSorted.slice(0, 2).map((p) => p.chapterIndex),
      weak_chapters: riskSorted.slice(-2).filter((p) => p.dropRisk >= 3.0).map((p) => p.chapterIndex),
    },
  ];
}
