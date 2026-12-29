/** 拆文结果 → Markdown 报告（口径与 chaiwenAgent exporter 对齐，无对标章节）。 */

import type { AnalysisRun } from "@shared/analysisTypes";

const BEAT_LABELS: Record<string, string> = {
  hook_open: "开篇钩子",
  goal_set: "目标设定",
  conflict_escalate: "冲突升级",
  setback: "受挫",
  turn: "转折",
  payoff: "兑现",
  foreshadow_plant: "伏笔埋设",
  foreshadow_payoff: "伏笔回收",
  reveal: "揭露",
  emotional_low: "情绪低谷",
  other: "其他",
};
const HIGHLIGHT_LABELS: Record<string, string> = {
  face_slap: "打脸",
  dominate: "碾压",
  breakthrough: "突破",
  fortune: "机遇",
  reversal: "反转",
  protect: "护短",
  reveal_status: "身份揭露",
  crowd_shock: "众人震惊",
  romance_high: "感情高光",
  other: "其他",
};
const ROLE_LABELS: Record<string, string> = {
  protagonist: "主角",
  antagonist: "反派",
  ally: "盟友",
  mentor: "导师",
  love_interest: "恋情",
  minor: "次要",
};
const RELATION_LABELS: Record<string, string> = {
  kinship: "血缘",
  mentor: "师徒",
  love: "恋爱",
  ally: "同盟",
  enemy: "敌对",
  hierarchy: "上下级",
  rival: "竞争",
};
const CHANGE_LABELS: Record<string, string> = {
  establish: "建立",
  deepen: "加深",
  worsen: "恶化",
  reverse: "反转",
  break: "破裂",
};

function beatLabel(t: string): string {
  return BEAT_LABELS[t] ?? t;
}
function highlightLabel(t: string): string {
  return HIGHLIGHT_LABELS[t] ?? t;
}

export function buildAnalysisReportMarkdown(run: AnalysisRun): string {
  const r = run.result;
  if (!r) {
    return `# 《${run.fileName}》拆文报告\n\n（该拆文任务尚未完成，无报告。）\n`;
  }
  const lines: string[] = [];
  const d = r.pacing.derived as Record<string, number | number[] | string | null | undefined>;

  lines.push(`# 《${run.fileName}》拆文报告`);
  lines.push("");
  lines.push(`- 生成时间：${r.generatedAt}`);
  lines.push(`- 拆文范围：第 ${r.fromChapter} ~ ${r.toChapter} 章 ｜ ${r.totalChars} 字`);
  lines.push(
    `- 模型：${r.analysisParams.llmModel} ｜ 窗口 ${r.analysisParams.windowChars} 字 / 重叠 ${r.analysisParams.overlapChars} 字`,
  );
  if (r.genre.primary) {
    lines.push(
      `- 题材：${r.genre.primary}${r.genre.secondary.length > 0 ? ` / ${r.genre.secondary.join("、")}` : ""}（置信度 ${r.genre.confidence}）`,
    );
  }
  lines.push(`- 文本覆盖率：${(r.coverage.charCoverage * 100).toFixed(1)}%（成功 ${r.coverage.chunksSucceeded}/${r.coverage.chunksTotal} 窗口，失败 ${r.coverage.chunksFailed}）`);
  lines.push("");

  // 一、核心结论
  lines.push("## 一、核心结论");
  lines.push("");
  if (d && Object.keys(d).length > 0) {
    lines.push(`- 开篇分：**${d.opening_score ?? "-"}**（范围前 3 章加权，满分 1.0）`);
    lines.push(`- 平均冲突强度：${d.avg_conflict_intensity ?? "-"} / 5`);
    lines.push(`- 平均爽点密度：${d.avg_highlight_density ?? "-"} 个/千字`);
    lines.push(`- 平均对话占比：${d.avg_dialogue_ratio ?? "-"}`);
    lines.push(`- 平均弃书风险：${d.avg_drop_risk ?? "-"} / 5`);
    const peaks = d.peak_chapters as number[] | undefined;
    if (Array.isArray(peaks) && peaks.length > 0) {
      lines.push(`- 节奏最好的章节：${peaks.map((i) => `第${i}章`).join("、")}`);
    }
    const risky = d.risky_chapters as number[] | undefined;
    if (Array.isArray(risky) && risky.length > 0) {
      lines.push(`- 弃书风险偏高章节：${risky.map((i) => `第${i}章`).join("、")}`);
    }
  } else {
    lines.push("- 指标不足，无法给出结论。");
  }
  lines.push("");

  // 二、问题提示
  lines.push("## 二、问题提示");
  lines.push("");
  const flagLines = [...r.pacing.flags, ...r.coverage.warnings];
  if (flagLines.length > 0) {
    for (const f of flagLines.slice(0, 30)) lines.push(`- ${f}`);
  } else {
    lines.push("- 未触发规则告警项。");
  }
  lines.push("");

  // 三、章节节奏表
  lines.push("## 三、章节节奏表");
  lines.push("");
  lines.push("| 章 | 字数 | 节拍 | 爽点 | 冲突 | 密度(个/千字) | 对话占比 | 钩子 | 弃书风险 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const p of r.pacing.points) {
    lines.push(
      `| ${p.chapterIndex} | ${p.charCount} | ${p.beatCount} | ${p.highlightCount} | ${p.conflictIntensity} | ${p.highlightDensity} | ${p.dialogueRatio} | ${p.hookStrength} | ${p.dropRisk}${p.carried ? "*" : ""} |`,
    );
  }
  if (r.pacing.points.some((p) => p.carried)) {
    lines.push("");
    lines.push("> 带 * 的章无有效节拍，冲突强度沿用前一章数值。");
  }
  lines.push("");

  // 四、爽点 TOP 10
  lines.push("## 四、爽点 TOP 10");
  lines.push("");
  const top = [...r.highlights].sort((a, b) => b.intensity - a.intensity || b.confidence - a.confidence).slice(0, 10);
  if (top.length > 0) {
    for (const h of top) {
      lines.push(`- 第${h.chapterIndex}章 · ${highlightLabel(h.type)}（强度 ${h.intensity}）：「${h.quote}」`);
    }
  } else {
    lines.push("- 未识别到可定位的爽点证据。");
  }
  lines.push("");

  // 五、主要人物
  lines.push("## 五、主要人物");
  lines.push("");
  if (r.characters.length > 0) {
    lines.push("| 人物 | 角色 | 首现章 | 末现章 | 重要度 | 目标 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const c of [...r.characters].sort((a, b) => b.importance - a.importance).slice(0, 15)) {
      lines.push(`| ${c.name} | ${ROLE_LABELS[c.role] ?? c.role} | 第${c.firstChapter}章 | 第${c.lastChapter}章 | ${c.importance.toFixed(2)} | ${c.goal ?? "-"} |`);
    }
  } else {
    lines.push("- 未识别到人物。");
  }
  lines.push("");

  // 六、人物关系
  lines.push("## 六、人物关系");
  lines.push("");
  if (r.relations.length > 0) {
    const nameOf = new Map(r.characters.map((c) => [c.characterId, c.name]));
    for (const rel of r.relations) {
      const from = nameOf.get(rel.fromId) ?? rel.fromId;
      const to = nameOf.get(rel.toId) ?? rel.toId;
      const ev = rel.evidenceQuote ? ` 证据：「${rel.evidenceQuote}」` : "";
      lines.push(`- ${from} → ${to}（${RELATION_LABELS[rel.type] ?? rel.type}/${CHANGE_LABELS[rel.change] ?? rel.change}，强度 ${rel.intensity}，第${rel.startChapter}~${rel.endChapter}章）${ev}`);
    }
  } else {
    lines.push("- 未识别到人物关系。");
  }
  lines.push("");

  // 七、情节节点清单
  lines.push("## 七、情节节点清单");
  lines.push("");
  if (r.beats.length > 0) {
    lines.push("| 章 | 类型 | 叙事阶段 | 冲突 | 钩子 | 摘要 | 原文锚点 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const b of r.beats) {
      const anchor = b.evidenceVerified
        ? `已验证「${b.evidenceQuote.slice(0, 40)}」`
        : b.evidenceQuote
          ? `未验证「${b.evidenceQuote.slice(0, 40)}」`
          : "无";
      lines.push(`| ${b.chapterIndex} | ${beatLabel(b.beatType)} | ${b.narrativeStage} | ${b.conflictIntensity} | ${b.hookStrength} | ${b.summary.replace(/\|/g, "｜")} | ${anchor.replace(/\|/g, "｜")} |`);
    }
  } else {
    lines.push("- 未识别到情节节点。");
  }
  lines.push("");

  // 八、数据质量
  lines.push("## 八、数据质量");
  lines.push("");
  lines.push(`- 节拍证据锚点已验证：${r.mergeStats.beatsVerified}（未验证 ${r.mergeStats.beatsUnverified}）`);
  lines.push(`- 锚点判重合并：${r.mergeStats.anchorDuplicates} · 区间去重：${r.mergeStats.droppedDuplicates}`);
  lines.push(`- 爽点证据丢弃：${r.mergeStats.droppedQuotes} · 规范化定位：${r.mergeStats.normalizedQuotes}`);
  lines.push(`- 关系证据置空：${r.mergeStats.relationQuotesDropped}`);
  lines.push("");
  return lines.join("\n");
}
