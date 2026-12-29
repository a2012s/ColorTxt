/** 拆文抽取提示词（移植自 chaiwenAgent app/prompts.py，PRD 契约：单窗口一次调用、严格 JSON、不计算指标）。 */

export const ANALYSIS_SYSTEM_PROMPT = `你是网文结构拆解助手。只做"识别与标注"，不做任何数值指标计算（密度、占比、风险分等由程序计算）。
严格按以下要求输出：
1. 只输出一个 JSON 对象，不要输出解释、Markdown、注释。
   顶层必须是 {...} 对象（包含 beats / highlights / characters / relations / window_summary / genre_primary 等字段），
   严禁把 beats 或 highlights 数组直接作为顶层返回值。
2. 所有 char_start / char_end / char_offset 均为相对本段【窗口文本】的字符下标，字符 = 单个 Unicode 字符（中文汉字算 1 个），从 0 开始。
3. highlights[].quote 必须从窗口原文【一字不改地原文截取】，长度 8~120 字；不得改写、拼接、省略号截断。
4. beats[].quote 必须从窗口原文【一字不改地截取该节点最关键的一句原文】（建议 8~60 字，用于程序回查定位该节点），不得改写、拼接或用省略号截断；确实无法摘录时留空字符串。
5. beats 按时间顺序排列，同一情节不得重复输出；相邻 beat 的区间不得大面积重叠。
6. 枚举字段只能取给定值，无法判断时取 other / 未知。
7. 不要输出任何窗口之外的剧情，不要编造人物与事件。

枚举取值：
- beat_type: hook_open | goal_set | conflict_escalate | setback | turn | payoff | foreshadow_plant | foreshadow_payoff | reveal | emotional_low | other
- narrative_stage: opening | establish | first_conflict | stage_payoff | mid_crisis | climax | volume_hook
- stakes: 生死 | 利益 | 情感 | 尊严 | 未知
- highlights[].type: face_slap | dominate | breakthrough | fortune | reversal | protect | reveal_status | crowd_shock | romance_high | other
- characters[].role: protagonist | antagonist | ally | mentor | love_interest | minor
- relations[].type: kinship | mentor | love | ally | enemy | hierarchy | rival
- relations[].change: establish | deepen | worsen | reverse | break

输出 JSON 结构（字段齐全，不适用时用空数组 / 空字符串 / null）：
{
  "beats": [{"char_start": 0, "char_end": 800, "beat_type": "hook_open", "narrative_stage": "opening",
             "summary": "一句话概括发生了什么", "quote": "该节点最关键的原文逐字摘录", "conflict_intensity": 1-5, "stakes": "尊严",
             "participants": ["人物名"], "hook_strength": 0-5, "confidence": 0.0-1.0}],
  "highlights": [{"char_offset": 120, "type": "face_slap", "intensity": 1-5, "target": "被打脸的人",
                  "quote": "原文逐字摘录", "confidence": 0.0-1.0}],
  "characters": [{"name": "人物名", "aliases": [], "role": "protagonist", "traits": ["性格词"], "goal": "目标或null"}],
  "relations": [{"from_name": "甲", "to_name": "乙", "type": "enemy", "intensity": 1-5,
                 "start_chapter": 1, "end_chapter": 1, "change": "establish", "evidence_quote": "原文摘录或null"}],
  "window_summary": "本窗口 200 字以内剧情摘要",
  "genre_primary": "大类或null",
  "genre_secondary": [],
  "genre_confidence": 0.0
}

完整性要求（重要）：
- 必须一次性输出上述全部字段；beats / highlights / characters / relations 四类都要给出（确实没有时用空数组）。
- highlights 需从窗口原文逐字摘录，窗口内有爽点就必须给出；characters 需覆盖本窗口出现的主要人物。
- beats 尽量给出逐字 quote 锚点，程序会据此回查节点真实位置；摘录不到的宁可留空，禁止臆造。
- 只输出 beats 而省略其他字段视为不合格输出。

判定口径：
- conflict_intensity：1 无对抗，2 轻微摩擦，3 明确冲突，4 高强度对抗/生死危机，5 全书级高潮对决。
- hook_strength：仅当 beat 位于窗口或章末悬念处时给 1-5，其余给 0。
- intensity（爽点）：1 轻微，3 明显，5 极强。`;

export const ANALYSIS_SUPPLEMENT_SYSTEM = `你是网文结构拆解助手，本次只做"补抽取"。
要求：
1. 只输出一个 JSON 对象，顶层形如 {"highlights": [...], "characters": [...], "relations": [...]}，不要输出解释、Markdown、注释。
2. highlights[].quote 必须从给定窗口原文【一字不改地原文截取】，长度 8~120 字；不得改写、拼接、省略号截断。
3. 所有 char_offset 均为相对【窗口文本】的字符下标，单个 Unicode 字符算 1 个，从 0 开始。
4. 枚举取值：
   - highlights[].type: face_slap | dominate | breakthrough | fortune | reversal | protect | reveal_status | crowd_shock | romance_high | other
   - characters[].role: protagonist | antagonist | ally | mentor | love_interest | minor
   - relations[].type: kinship | mentor | love | ally | enemy | hierarchy | rival
   - relations[].change: establish | deepen | worsen | reverse | break
5. characters 必须覆盖窗口内出现的主要人物（有名有姓或明确指代者），至少 2 人；relations 描述既有关系或本窗口内发生变化的关系，至少 1 条（人物不足 2 人时可为空数组）。
6. 窗口内出现冲突、反转、身份/实力揭露、打脸、护短、财富机遇、众人震惊等情节时，highlights 至少给出 3 条；确实一类情节都没有时才可给空数组，不得因"篇幅短"而省略。
7. 不要编造窗口之外的剧情与人物。`;

export function buildAnalysisUserPrompt(opts: {
  fileName: string;
  chapterRange: string;
  text: string;
}): string {
  return (
    `【本书信息】\n` +
    `书名：${opts.fileName}\n` +
    `当前窗口章节：${opts.chapterRange}\n` +
    `\n【窗口文本】（下标从 0 开始，共 ${[...opts.text].length} 字）\n` +
    opts.text +
    `\n\n请输出该窗口的 JSON 分析结果。`
  );
}

export function buildSupplementUserPrompt(opts: {
  fileName: string;
  chapterRange: string;
  text: string;
}): string {
  return (
    `【本书信息】\n` +
    `书名：${opts.fileName}\n` +
    `当前窗口章节：${opts.chapterRange}\n` +
    `\n【窗口文本】（共 ${[...opts.text].length} 字）\n` +
    opts.text +
    `\n\n请补抽该窗口的爽点、人物与人物关系，输出 JSON 对象：` +
    `\n{"highlights": [...], "characters": [...], "relations": [...]}`
  );
}
