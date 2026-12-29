<script setup lang="ts">
/** 拆文面板：章节范围选择（n ~ n+m）→ 拆文 → 结果（节点/爽点/人物/关系/节奏/质量）→ 接地聊天。
 * 仅通过 window.colorTxt.analysis / ai  IPC 与主进程交互。 */

import { computed, nextTick, ref, toRef, watch } from "vue";
import AiMarkdown from "./AiMarkdown.vue";
import type { Chapter } from "../chapter";
import type ReaderMain from "../components/ReaderMain.vue";
import { useNovelAnalysis } from "../composables/useNovelAnalysis";
import { appToast } from "../services/appToast";
import type { AnalysisRunResult } from "@shared/analysisTypes";

const props = defineProps<{
  sessionFilePath: string | null;
  physicalReaderPath: string | null;
  chapters: Chapter[];
  activeChapterIdx: number;
  readerMainRef: InstanceType<typeof ReaderMain> | null;
  panelVisible?: boolean;
}>();

const emit = defineEmits<{
  (e: "jump-to-source", payload: { chapterIdx: number; quote: string }): void;
}>();

function jumpToSource(chapterIndex: number, quote = "") {
  emit("jump-to-source", { chapterIdx: chapterIndex - 1, quote });
}

const {
  runs,
  currentRun,
  status,
  progress,
  errorMessage,
  fromChapter,
  count,
  chapterCount,
  toChapter,
  rangeLabel,
  chatMessages,
  chatStreaming,
  showThinking,
  setShowThinking,
  thinkingWindows,
  thinkingTotalChars,
  thinkingFoldedChars,
  start,
  abort,
  loadRun,
  ask,
} = useNovelAnalysis({
  sessionFilePath: toRef(props, "sessionFilePath"),
  physicalReaderPath: toRef(props, "physicalReaderPath"),
  chapters: toRef(props, "chapters"),
  activeChapterIdx: toRef(props, "activeChapterIdx"),
  readerMainRef: toRef(props, "readerMainRef"),
});

const result = computed<AnalysisRunResult | null>(() => currentRun.value?.result ?? null);

const chapterOptions = computed(() =>
  props.chapters.map((c, i) => ({
    value: i + 1,
    label: `第${i + 1}章 ${c.title || "（无标题）"}`,
  })),
);

const canStart =
  computed(() => chapterCount.value > 0 && status.value !== "running");

const running = computed(() => status.value === "running");
const progressPct = computed(() =>
  progress.value.total > 0
    ? Math.min(100, Math.round((progress.value.done / progress.value.total) * 100))
    : 0,
);

type ResultTab = "beats" | "highlights" | "characters" | "relations" | "pacing" | "quality";
const activeResultTab = ref<ResultTab>("beats");

const chatQuestion = ref("");
const chatListRef = ref<HTMLElement | null>(null);

// ------------------------------------------------ 思考过程展示
const thinkingOpen = ref(true);
const thinkingBoxRef = ref<HTMLElement | null>(null);
const thinkingFollow = ref(true);

const liveThinking = computed(() =>
  thinkingWindows.value.filter((w) => w.status === "streaming" && w.text),
);

watch(
  () => [thinkingTotalChars.value, liveThinking.value.length],
  async () => {
    if (!thinkingOpen.value || !thinkingFollow.value) return;
    await nextTick();
    const box = thinkingBoxRef.value;
    if (box) box.scrollTop = box.scrollHeight;
  },
);

function onThinkingScroll() {
  const box = thinkingBoxRef.value;
  if (!box) return;
  // 用户往上翻就暂停跟随，翻回底部再恢复
  thinkingFollow.value = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
}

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

async function sendQuestion() {
  const q = chatQuestion.value.trim();
  if (!q) return;
  chatQuestion.value = "";
  await ask(q);
  nextTick(() => {
    chatListRef.value?.scrollTo({ top: chatListRef.value.scrollHeight });
  });
}

async function exportReport() {
  const run = currentRun.value;
  if (!run || !run.result) return;
  try {
    const resp = await window.colorTxt.analysis.reportMarkdown(run.runId);
    if (!resp.ok) {
      appToast(resp.error, { kind: "danger" });
      return;
    }
    const baseName = run.fileName.replace(/\.[^.]+$/, "");
    const defaultPath = `${baseName}_拆文报告_第${run.fromChapter}-${run.toChapter}章.md`;
    const saved = await window.colorTxt.showSaveDialog({
      title: "导出拆文报告",
      defaultPath,
      filters: [{ name: "Markdown", extensions: ["md"] }],
      properties: ["showOverwriteConfirmation"],
    });
    if (saved.canceled || !saved.filePath) return;
    const w = await window.colorTxt.writeTextFile(saved.filePath, resp.markdown, "utf-8");
    if (w.ok) {
      appToast(`报告已导出：${saved.filePath}`, { kind: "success" });
    } else {
      appToast(`写入失败：${w.message}`, { kind: "danger" });
    }
  } catch (e) {
    appToast(`导出失败：${e instanceof Error ? e.message : String(e)}`, { kind: "danger" });
  }
}
</script>

<template>
  <div class="analysisPanel">
    <!-- 范围与启动 -->
    <section class="analysisSection">
      <div class="analysisSectionTitle">拆文范围</div>
      <div class="rangeRow">
        <label class="rangeLabel">从</label>
        <select v-model.number="fromChapter" class="rangeSelect" :disabled="running">
          <option v-for="opt in chapterOptions" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
        <label class="rangeLabel">共</label>
        <input
          v-model.number="count"
          type="number"
          min="1"
          max="500"
          class="rangeCount"
          :disabled="running"
        />
        <span class="rangeLabel">章</span>
      </div>
      <div class="rangeSummary">
        {{ rangeLabel }}
        <span v-if="status !== 'running'" class="rangeHint">（{{ toChapter - fromChapter + 1 }} 章）</span>
      </div>
      <div class="actionRow">
        <button v-if="!running" class="primaryBtn" :disabled="!canStart" @click="void start()">
          开始拆文
        </button>
        <button v-else class="abortBtn" @click="abort()">停止</button>
        <select
          v-if="!running && runs.length > 0"
          class="historySelect"
          title="历史拆文记录"
          @change="loadRun(($event.target as HTMLSelectElement).value)"
        >
          <option value="">历史记录…</option>
          <option v-for="r in runs" :key="r.runId" :value="r.runId">
            {{ r.fromChapter }}~{{ r.toChapter }} 章 · {{ r.createdAt.slice(5, 16) }}
          </option>
        </select>
      </div>
      <div v-if="running" class="progressBlock">
        <div class="progressBarWrap">
          <div class="progressBar" :style="{ width: progressPct + '%' }" />
        </div>
        <div class="progressText">
          {{ progress.stage }} · {{ progress.done }}/{{ progress.total }} 窗口
          <span v-if="progress.failed > 0" class="progressFailed">（失败 {{ progress.failed }}）</span>
        </div>
      </div>
      <div v-if="status === 'aborted'" class="hintWarn">已停止（已完成窗口的结果保留在本地，可断点重跑）。</div>
      <div v-if="status === 'error'" class="hintError">{{ errorMessage }}</div>
      <div v-if="status === 'idle'" class="hint">
        选择章节范围后开始拆文；需要先在「设置 → AI 阅读助手」配置对话模型与 Key。
      </div>
      <label class="thinkingToggle" :class="{ disabled: running }">
        <input
          type="checkbox"
          :checked="showThinking"
          :disabled="running"
          @change="setShowThinking(($event.target as HTMLInputElement).checked)"
        />
        <span>流式输出思考过程</span>
        <span class="thinkingToggleHint">
          开：能看清模型怎么想、哪一窗想偏了，但更慢更费 token；关：直接出结构化结果（抽取本身默认不思考）
        </span>
      </label>
    </section>

    <!-- 思考过程（SSE 流式，Markdown） -->
    <section v-if="thinkingWindows.length > 0" class="analysisSection thinkingSection">
      <div class="thinkingHeader" @click="thinkingOpen = !thinkingOpen">
        <span class="thinkingTitle">
          {{ thinkingOpen ? "▾" : "▸" }} 思考过程
          <span class="thinkingMeta">
            {{ thinkingWindows.length }} 窗口已响应 · 累计 {{ thinkingTotalChars }} 字符
            <span v-if="thinkingFoldedChars > 0">· 折叠 {{ thinkingFoldedChars }} 字符</span>
          </span>
        </span>
        <span v-if="liveThinking.length > 0" class="thinkingLive">
          <span class="liveDot" />{{ liveThinking.length }} 个窗口正在生成
        </span>
      </div>
      <div v-if="thinkingOpen" class="thinkingBody">
        <div ref="thinkingBoxRef" class="thinkingScroll" @scroll="onThinkingScroll">
          <div v-for="w in thinkingWindows" :key="w.chunkId" class="thinkingItem">
            <div class="thinkingItemHead">
              <span class="thinkingChunkId">{{ w.chunkId }}</span>
              <span class="thinkingRange">{{ w.chapterRange }}</span>
              <span
                class="thinkingStatus"
                :class="w.status === 'failed' ? 'bad' : w.status === 'done' ? 'ok' : 'live'"
              >
                {{
                  w.status === "streaming"
                    ? "生成中"
                    : w.status === "done"
                      ? "完成"
                      : `失败 · ${w.reason || "未知原因"}`
                }}
              </span>
              <span class="thinkingNote">{{ w.note }}</span>
              <span v-if="w.status !== 'streaming'" class="thinkingChars">
                {{ w.chars }} 字符<span v-if="w.foldedChars > 0"> · 折叠 {{ w.foldedChars }}</span>
              </span>
            </div>
            <div v-if="w.text" class="thinkingText">
              <AiMarkdown :source="w.text" />
            </div>
            <div v-else class="thinkingEmpty">
              {{ w.status === "streaming" ? "等待模型输出…" : "（正文已折叠，只保留状态）" }}
            </div>
          </div>
        </div>
        <div class="thinkingFoot">
          思考过程只是观察通道，不参与归并与指标计算；开启「流式输出思考过程」时模型会先推理再出 JSON，
          若推理把输出预算吃光，程序会自动关闭思考重试，失败会重试并在必要时把窗口切半。
        </div>
      </div>
    </section>

    <!-- 结果 -->
    <section v-if="result" class="analysisSection analysisResult">
      <div class="resultHeader">
        <span class="resultTitle">
          拆文结果 · 第 {{ result.fromChapter }}~{{ result.toChapter }} 章 · {{ result.totalChars }} 字
        </span>
        <div class="resultHeaderRight">
          <span class="resultMeta">模型 {{ result.analysisParams.llmModel }}</span>
          <button class="tabBtn" @click="void exportReport()">导出报告</button>
        </div>
      </div>
      <div class="resultMetaRow">
        <span>节拍 {{ result.beats.length }}</span>
        <span>爽点 {{ result.highlights.length }}</span>
        <span>人物 {{ result.characters.length }}</span>
        <span>关系 {{ result.relations.length }}</span>
        <span v-if="result.genre.primary">题材 {{ result.genre.primary }}</span>
      </div>

      <div class="tabRow">
        <button
          v-for="tab in [
            { id: 'beats', label: '节点清单' },
            { id: 'highlights', label: '爽点' },
            { id: 'characters', label: '人物' },
            { id: 'relations', label: '关系' },
            { id: 'pacing', label: '节奏' },
            { id: 'quality', label: '质量' },
          ]"
          :key="tab.id"
          class="tabBtn"
          :class="{ active: activeResultTab === tab.id }"
          @click="activeResultTab = tab.id as ResultTab"
        >
          {{ tab.label }}
        </button>
      </div>

      <!-- 节点清单 -->
      <div v-if="activeResultTab === 'beats'" class="tabBody">
        <div v-if="result.beats.length === 0" class="empty">该范围未识别到节拍。</div>
        <div v-else class="beatList">
          <div
            v-for="b in result.beats"
            :key="b.beatId"
            class="beatItem"
            @click="jumpToSource(b.chapterIndex, b.evidenceQuote)"
          >
            <div class="beatTop">
              <span class="beatChapter">第{{ b.chapterIndex }}章</span>
              <span class="beatType">{{ beatLabel(b.beatType) }}</span>
              <span class="beatStage">{{ b.narrativeStage }}</span>
              <span class="beatIntensity">冲突 {{ b.conflictIntensity }}</span>
              <span class="beatHook" v-if="b.hookStrength > 0">钩子 {{ b.hookStrength }}</span>
              <span class="beatVerified" :class="{ ok: b.evidenceVerified, bad: !b.evidenceVerified }">
                {{ b.evidenceVerified ? "锚点已验证" : "锚点未验证" }}
              </span>
            </div>
            <div class="beatSummary">{{ b.summary }}</div>
            <div v-if="b.evidenceQuote" class="beatQuote">「{{ b.evidenceQuote }}」</div>
          </div>
        </div>
      </div>

      <!-- 爽点 -->
      <div v-else-if="activeResultTab === 'highlights'" class="tabBody">
        <div v-if="result.highlights.length === 0" class="empty">该范围未识别到可定位的爽点。</div>
        <div v-else class="beatList">
          <div v-for="h in result.highlights" :key="h.highlightId" class="beatItem" @click="jumpToSource(h.chapterIndex, h.quote)">
            <div class="beatTop">
              <span class="beatChapter">第{{ h.chapterIndex }}章</span>
              <span class="beatType">{{ highlightLabel(h.type) }}</span>
              <span class="beatIntensity">强度 {{ h.intensity }}</span>
              <span v-if="h.target" class="beatStage">→ {{ h.target }}</span>
            </div>
            <div class="beatQuote">「{{ h.quote }}」</div>
          </div>
        </div>
      </div>

      <!-- 人物 -->
      <div v-else-if="activeResultTab === 'characters'" class="tabBody">
        <table v-if="result.characters.length > 0" class="dataTable">
          <thead>
            <tr><th>人物</th><th>角色</th><th>首现</th><th>末现</th><th>重要度</th><th>目标</th></tr>
          </thead>
          <tbody>
            <tr v-for="c in result.characters" :key="c.characterId" class="clickable" @click="jumpToSource(c.firstChapter)">
              <td>{{ c.name }}<span v-if="c.aliases.length" class="sub">（{{ c.aliases.join("、") }}）</span></td>
              <td>{{ ROLE_LABELS[c.role] ?? c.role }}</td>
              <td>{{ c.firstChapter }}</td>
              <td>{{ c.lastChapter }}</td>
              <td>{{ c.importance.toFixed(2) }}</td>
              <td class="sub">{{ c.goal ?? "-" }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">该范围未识别到人物。</div>
      </div>

      <!-- 关系 -->
      <div v-else-if="activeResultTab === 'relations'" class="tabBody">
        <div v-if="result.relations.length === 0" class="empty">该范围未识别到人物关系。</div>
        <div v-else class="beatList">
          <div
            v-for="r in result.relations"
            :key="r.relationId"
            class="beatItem"
            @click="jumpToSource(r.startChapter, r.evidenceQuote ?? '')"
          >
            <div class="beatTop">
              <template v-for="c in result.characters" :key="c.characterId">
                <span v-if="c.characterId === r.fromId" class="beatChapter">{{ c.name }}</span>
              </template>
              <span class="beatType">{{ RELATION_LABELS[r.type] ?? r.type }}</span>
              <template v-for="c in result.characters" :key="c.characterId">
                <span v-if="c.characterId === r.toId" class="beatChapter">{{ c.name }}</span>
              </template>
              <span class="beatStage">{{ CHANGE_LABELS[r.change] ?? r.change }}</span>
              <span class="beatIntensity">强度 {{ r.intensity }}</span>
              <span class="beatHook">第{{ r.startChapter }}~{{ r.endChapter }}章</span>
            </div>
            <div v-if="r.evidenceQuote" class="beatQuote">「{{ r.evidenceQuote }}」</div>
          </div>
        </div>
      </div>

      <!-- 节奏 -->
      <div v-else-if="activeResultTab === 'pacing'" class="tabBody">
        <div v-if="result.pacing.derived.opening_score != null" class="derivedRow">
          <span>开篇分 <b>{{ result.pacing.derived.opening_score }}</b></span>
          <span>平均冲突 <b>{{ result.pacing.derived.avg_conflict_intensity }}</b></span>
          <span>爽点密度 <b>{{ result.pacing.derived.avg_highlight_density }}</b>/千字</span>
          <span>对话占比 <b>{{ result.pacing.derived.avg_dialogue_ratio }}</b></span>
          <span>平均弃书风险 <b>{{ result.pacing.derived.avg_drop_risk }}</b>/5</span>
        </div>
        <table class="dataTable">
          <thead>
            <tr><th>章</th><th>字数</th><th>节拍</th><th>爽点</th><th>冲突</th><th>密度</th><th>对话</th><th>钩子</th><th>风险</th></tr>
          </thead>
          <tbody>
            <tr v-for="p in result.pacing.points" :key="p.chapterIndex" @click="jumpToSource(p.chapterIndex)" class="clickable">
              <td>{{ p.chapterIndex }}{{ p.carried ? "*" : "" }}</td>
              <td>{{ p.charCount }}</td>
              <td>{{ p.beatCount }}</td>
              <td>{{ p.highlightCount }}</td>
              <td>{{ p.conflictIntensity }}</td>
              <td>{{ p.highlightDensity }}</td>
              <td>{{ p.dialogueRatio }}</td>
              <td>{{ p.hookStrength }}</td>
              <td>
                <span class="riskBarWrap"><span class="riskBar" :style="{ width: (p.dropRisk / 5) * 100 + '%' }" /></span>
                {{ p.dropRisk }}
              </td>
            </tr>
          </tbody>
        </table>
        <div class="hint">带 * 的章无有效节拍，冲突强度沿用前一章。</div>
        <div v-if="result.pacing.flags.length" class="flagsList">
          <div v-for="(f, i) in result.pacing.flags" :key="i" class="flagItem">⚠ {{ f }}</div>
        </div>
      </div>

      <!-- 质量 -->
      <div v-else class="tabBody">
        <div class="qualityGrid">
          <div>文本覆盖率：{{ (result.coverage.charCoverage * 100).toFixed(1) }}%</div>
          <div>窗口：成功 {{ result.coverage.chunksSucceeded }} / 失败 {{ result.coverage.chunksFailed }} / 共 {{ result.coverage.chunksTotal }}</div>
          <div>节拍锚点已验证：{{ result.mergeStats.beatsVerified }}（未验证 {{ result.mergeStats.beatsUnverified }}）</div>
          <div>锚点判重合并：{{ result.mergeStats.anchorDuplicates }} · 区间去重：{{ result.mergeStats.droppedDuplicates }}</div>
          <div>爽点证据丢弃：{{ result.mergeStats.droppedQuotes }} · 规范化定位：{{ result.mergeStats.normalizedQuotes }}</div>
          <div>关系证据置空：{{ result.mergeStats.relationQuotesDropped }}</div>
        </div>
        <div v-if="result.warnings.length" class="flagsList">
          <div v-for="(w, i) in result.warnings" :key="i" class="flagItem">⚠ {{ w }}</div>
        </div>
        <div v-else class="hint">无质量告警。</div>
      </div>
    </section>

    <!-- 接地聊天 -->
    <section class="analysisSection analysisChat">
      <div class="analysisSectionTitle">针对性聊天（依据拆文结果 + 原文检索）</div>
      <div ref="chatListRef" class="chatList">
        <div v-for="(m, i) in chatMessages" :key="i" class="chatMsg" :class="m.role">
          <div class="chatBubble">{{ m.content }}</div>
        </div>
        <div v-if="!result && chatMessages.length === 0" class="hint">
          先选择章节范围并「开始拆文」，完成后可针对拆文结果与原文提问。
        </div>
        <div v-else-if="chatMessages.length === 0" class="hint">
          例如：「主角的目标什么时候转变的？」「第几章的冲突最强？」「王彪和林越的关系怎么变化的？」
        </div>
      </div>
      <div class="chatInputRow">
        <input
          v-model="chatQuestion"
          class="chatInput"
          :placeholder="result ? '针对拆文结果提问…' : '先完成一次拆文，再提问'"
          :disabled="chatStreaming || !result"
          @keydown.enter="void sendQuestion()"
        />
        <button
          class="primaryBtn"
          :disabled="chatStreaming || !result || !chatQuestion.trim()"
          @click="void sendQuestion()"
        >
          发送
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.analysisPanel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  font-size: 12px;
}
.analysisSection {
  display: flex;
  flex-direction: column;
  gap: 6px;
  /* 面板本身是滚动容器：区块不许被压缩，否则文字会挤出来跟下一块重叠 */
  flex: 0 0 auto;
}
.analysisSectionTitle {
  font-weight: 600;
  font-size: 12px;
  opacity: 0.9;
}
.rangeRow {
  display: flex;
  align-items: center;
  gap: 6px;
}
.rangeLabel {
  opacity: 0.8;
}
.rangeSelect {
  flex: 1;
  min-width: 0;
  max-width: 220px;
}
.rangeCount {
  width: 64px;
}
.rangeSelect,
.rangeCount,
.historySelect {
  background: transparent;
  color: inherit;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 4px;
  padding: 3px 6px;
}
.rangeSummary {
  opacity: 0.85;
}
.rangeHint {
  opacity: 0.6;
}
.actionRow {
  display: flex;
  gap: 8px;
  align-items: center;
}
.primaryBtn,
.abortBtn {
  border: none;
  border-radius: 4px;
  padding: 5px 12px;
  cursor: pointer;
  font-size: 12px;
}
.primaryBtn {
  background: #2f7d4f;
  color: #fff;
}
.primaryBtn:disabled {
  opacity: 0.5;
  cursor: default;
}
.abortBtn {
  background: #a63d3d;
  color: #fff;
}
.historySelect {
  flex: 1;
  min-width: 0;
}
.progressBlock {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.progressBarWrap {
  height: 6px;
  border-radius: 3px;
  background: rgba(128, 128, 128, 0.25);
  overflow: hidden;
}
.progressBar {
  height: 100%;
  background: #2f7d4f;
  transition: width 0.3s;
}
.progressText {
  opacity: 0.85;
}
.progressFailed {
  color: #d07a3a;
}
.hint {
  opacity: 0.55;
  line-height: 1.5;
}
.hintWarn {
  color: #d0a03a;
}
.hintError {
  color: #d05a5a;
  line-height: 1.5;
}
.analysisResult {
  min-height: 0;
}
.resultHeader {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: baseline;
}
.resultHeaderRight {
  display: flex;
  gap: 8px;
  align-items: center;
}
.resultTitle {
  font-weight: 600;
}
.resultMeta {
  opacity: 0.55;
  font-size: 11px;
}
.resultMetaRow {
  display: flex;
  gap: 10px;
  opacity: 0.8;
  flex-wrap: wrap;
}
.tabRow {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.tabBtn {
  background: transparent;
  color: inherit;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 4px;
  padding: 3px 8px;
  cursor: pointer;
  font-size: 11px;
}
.tabBtn.active {
  background: rgba(128, 128, 128, 0.25);
}
.tabBody {
  max-height: 46vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.empty {
  opacity: 0.55;
  padding: 8px 0;
}
.beatList {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.beatItem {
  border: 1px solid rgba(128, 128, 128, 0.25);
  border-radius: 6px;
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  cursor: pointer;
}
.beatItem:hover {
  background: rgba(128, 128, 128, 0.12);
}
.beatTop {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.beatChapter {
  font-weight: 600;
}
.beatType {
  background: rgba(47, 125, 79, 0.25);
  border-radius: 3px;
  padding: 0 5px;
}
.beatStage,
.beatHook {
  opacity: 0.65;
}
.beatIntensity {
  opacity: 0.8;
}
.beatVerified {
  margin-left: auto;
  font-size: 10px;
  opacity: 0.6;
}
.beatVerified.ok {
  color: #2f7d4f;
}
.beatVerified.bad {
  color: #d0a03a;
}
.beatSummary {
  line-height: 1.5;
}
.beatQuote {
  opacity: 0.75;
  font-size: 11px;
  line-height: 1.5;
}
.sub {
  opacity: 0.65;
  font-size: 11px;
}
.dataTable {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}
.dataTable th,
.dataTable td {
  border-bottom: 1px solid rgba(128, 128, 128, 0.2);
  padding: 3px 4px;
  text-align: left;
  white-space: nowrap;
}
.dataTable th {
  opacity: 0.6;
  font-weight: 500;
}
.clickable {
  cursor: pointer;
}
.clickable:hover {
  background: rgba(128, 128, 128, 0.12);
}
.derivedRow {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  opacity: 0.9;
}
.riskBarWrap {
  display: inline-block;
  width: 40px;
  height: 6px;
  border-radius: 3px;
  background: rgba(128, 128, 128, 0.25);
  vertical-align: middle;
  margin-right: 4px;
  overflow: hidden;
}
.riskBar {
  display: block;
  height: 100%;
  background: #d05a5a;
}
.flagsList {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.flagItem {
  color: #d0a03a;
  line-height: 1.5;
}
.qualityGrid {
  display: flex;
  flex-direction: column;
  gap: 4px;
  opacity: 0.9;
  line-height: 1.6;
}
.analysisChat {
  display: flex;
  flex-direction: column;
  min-height: 180px;
}
.chatList {
  flex: 1;
  min-height: 120px;
  max-height: 32vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid rgba(128, 128, 128, 0.25);
  border-radius: 6px;
  padding: 6px;
}
.chatMsg {
  display: flex;
}
.chatMsg.user {
  justify-content: flex-end;
}
.chatBubble {
  max-width: 88%;
  border-radius: 8px;
  padding: 5px 8px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.chatMsg.user .chatBubble {
  background: rgba(47, 125, 79, 0.3);
}
.chatMsg.assistant .chatBubble {
  background: rgba(128, 128, 128, 0.18);
}
.chatInputRow {
  display: flex;
  gap: 6px;
}
.chatInput {
  flex: 1;
  min-width: 0;
  background: transparent;
  color: inherit;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 4px;
  padding: 4px 8px;
  font-size: 12px;
}

/* ------------------------------------------------ 思考过程 */
.thinkingToggle {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  font-size: 12px;
  cursor: pointer;
  flex-wrap: wrap;
}
.thinkingToggle.disabled {
  opacity: 0.6;
  cursor: default;
}
.thinkingToggleHint {
  opacity: 0.55;
  font-size: 11px;
}
.thinkingSection {
  gap: 6px;
}
.thinkingHeader {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
  flex-wrap: wrap;
}
.thinkingTitle {
  font-weight: 600;
  display: flex;
  gap: 8px;
  align-items: baseline;
  flex-wrap: wrap;
}
.thinkingMeta {
  font-weight: 400;
  opacity: 0.6;
  font-size: 11px;
}
.thinkingLive {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: #2f7d4f;
}
.liveDot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #2f7d4f;
  animation: thinkingPulse 1.1s ease-in-out infinite;
}
@keyframes thinkingPulse {
  0%, 100% { opacity: 0.25; }
  50% { opacity: 1; }
}
.thinkingBody {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.thinkingScroll {
  max-height: 34vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 4px;
}
.thinkingItem {
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 6px;
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.thinkingItemHead {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  font-size: 11px;
}
.thinkingChunkId {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  opacity: 0.8;
}
.thinkingRange {
  font-weight: 600;
}
.thinkingStatus {
  border-radius: 3px;
  padding: 0 5px;
  background: rgba(128, 128, 128, 0.18);
}
.thinkingStatus.ok {
  color: #2f7d4f;
  background: rgba(47, 125, 79, 0.18);
}
.thinkingStatus.bad {
  color: #b3413c;
  background: rgba(179, 65, 60, 0.18);
}
.thinkingStatus.live {
  color: #2f7d4f;
  background: rgba(47, 125, 79, 0.12);
}
.thinkingNote,
.thinkingChars {
  opacity: 0.6;
}
.thinkingChars {
  margin-left: auto;
}
.thinkingText {
  font-size: 12px;
  line-height: 1.6;
  opacity: 0.9;
  word-break: break-word;
}
.thinkingEmpty {
  font-size: 11px;
  opacity: 0.5;
}
.thinkingFoot {
  font-size: 11px;
  opacity: 0.55;
  line-height: 1.5;
}
</style>
