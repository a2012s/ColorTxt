/** 拆文面板状态机：章节范围选择 → 启动拆文（事件推进度）→ 结果加载 → 接地聊天。 */

import { computed, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import type { Chapter } from "../chapter";
import type ReaderMain from "../components/ReaderMain.vue";
import {
  getChapterPlainTextByIndex,
  type ReaderLinesSource,
} from "../utils/currentChapterPlainText";
import { hashBookBrowser } from "../utils/aiBookHash";
import type {
  AnalysisChapterInput,
  AnalysisEvent,
  AnalysisRun,
  AnalysisRunResult,
} from "@shared/analysisTypes";

export type AnalysisStatus = "idle" | "running" | "done" | "error" | "aborted";

type AnalysisStage = "CHUNKED" | "EXTRACTING" | "MERGED" | "COMPUTED" | "EXPORTED";

export function useNovelAnalysis(opts: {
  sessionFilePath: Ref<string | null>;
  physicalReaderPath: Ref<string | null>;
  chapters: Ref<Chapter[]>;
  activeChapterIdx: Ref<number>;
  readerMainRef: Ref<InstanceType<typeof ReaderMain> | null>;
}) {
  const bookHash = ref("");
  const runs = ref<Array<Omit<AnalysisRun, "result">>>([]);
  const currentRun = ref<AnalysisRun | null>(null);
  const status = ref<AnalysisStatus>("idle");
  const progress = ref({ stage: "CHUNKED" as AnalysisStage, done: 0, total: 0, failed: 0 });
  const errorMessage = ref("");
  const fromChapter = ref(1);
  const count = ref(10);

  // ------------------------------------------------ 思考过程（SSE 流式）
  /** 是否让模型先思考并把过程显示出来；关掉更快更省 token，开着能看清模型在想什么 / 想偏了没有 */
  const showThinking = ref(readThinkingPref());
  /** 每个窗口只留尾部文本，53 个窗口全留会把 DOM 撑爆 */
  const THINKING_KEEP_CHARS = 6000;
  /** 已完成窗口最多留几条（其余折叠成计数） */
  const THINKING_KEEP_DONE = 6;
  /** 折叠标记只加一次，避免每轮 trim 都插一遍前缀 */
  const FOLD_MARK = "…（前文已折叠）…";

  const thinkingWindows = ref<
    Array<{
      chunkId: string;
      chapterRange: string;
      text: string;
      status: "streaming" | "done" | "failed";
      note: string;
      reason: string;
      chars: number;
      /** 本窗口被折叠掉的字符数（只留尾部，避免 DOM 无限增长） */
      foldedChars: number;
      updatedAt: number;
    }>
  >([]);
  const thinkingTotalChars = ref(0);
  /** 累计折叠掉的字符数（不是折叠次数） */
  const thinkingFoldedChars = ref(0);

  function readThinkingPref(): boolean {
    try {
      return localStorage.getItem("colortxt.analysis.showThinking") !== "0";
    } catch {
      return true;
    }
  }

  function setShowThinking(next: boolean) {
    showThinking.value = next;
    try {
      localStorage.setItem("colortxt.analysis.showThinking", next ? "1" : "0");
    } catch {
      /* 存不下就只管本次 */
    }
  }

  function resetThinking() {
    thinkingWindows.value = [];
    thinkingTotalChars.value = 0;
    thinkingFoldedChars.value = 0;
  }

  function makeThinkingItem(ev: Extract<AnalysisEvent, { type: "thinking" }>) {
    return {
      chunkId: ev.chunkId,
      chapterRange: ev.chapterRange,
      text: "",
      status: "streaming" as const,
      note: "",
      reason: "",
      chars: 0,
      foldedChars: 0,
      updatedAt: Date.now(),
    };
  }

  /** 只留尾部文本：折叠标记只加一次，并把被丢掉的字符数记下来给 UI 显示 */
  function trimThinkingText(item: { text: string; foldedChars: number }) {
    if (item.text.length <= THINKING_KEEP_CHARS) return 0;
    let tail = item.text.slice(-THINKING_KEEP_CHARS);
    // 上一轮留下的标记可能正好落在尾部开头，先剥掉再重新加，避免标记叠加
    while (tail.startsWith(FOLD_MARK)) {
      tail = tail.slice(FOLD_MARK.length).replace(/^\n/, "");
    }
    const dropped = item.text.length - tail.length;
    item.text = `${FOLD_MARK}\n${tail}`;
    item.foldedChars += dropped;
    thinkingFoldedChars.value += dropped;
    return dropped;
  }

  function applyThinkingEvent(ev: Extract<AnalysisEvent, { type: "thinking" }>) {
    const list = thinkingWindows.value;
    let item = list.find((w) => w.chunkId === ev.chunkId);
    if (ev.phase === "start") {
      if (!item) {
        item = makeThinkingItem(ev);
        list.push(item);
      }
      item.status = "streaming";
      item.note = ev.note ?? item.note;
      item.reason = "";
      item.updatedAt = Date.now();
    } else if (ev.phase === "delta") {
      if (!item) {
        item = makeThinkingItem(ev);
        list.push(item);
      }
      item.text += ev.delta ?? "";
      thinkingTotalChars.value += (ev.delta ?? "").length;
      trimThinkingText(item);
      item.updatedAt = Date.now();
    } else {
      if (!item) return;
      item.status = ev.ok ? "done" : "failed";
      item.reason = ev.reason ?? "";
      item.chars = ev.chars ?? item.text.length;
      item.note = item.note || `第 ${ev.attempt ?? 1} 次尝试`;
      item.updatedAt = Date.now();
      // 只留最近几条已完成窗口，其余丢正文保留状态，避免长跑后列表无限增长
      const finished = list.filter((w) => w.status !== "streaming");
      if (finished.length > THINKING_KEEP_DONE) {
        const drop = finished
          .sort((a, b) => a.updatedAt - b.updatedAt)
          .slice(0, finished.length - THINKING_KEEP_DONE);
        for (const d of drop) {
          if (d.text) d.foldedChars += d.text.length;
          d.text = "";
        }
      }
    }
    // 触发响应式（数组元素原地改，vue 能追踪对象属性；这里保险起见重排一次）
    thinkingWindows.value = [...list].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const requestIdRef = ref(0);
  let offAnalysisEvent: (() => void) | undefined;

  const chapterCount = computed(() => opts.chapters.value.length);
  const toChapter = computed(() =>
    Math.min(Math.max(fromChapter.value, 1) + Math.max(count.value, 1) - 1, Math.max(chapterCount.value, 1)),
  );
  const rangeLabel = computed(() =>
    chapterCount.value === 0 ? "（无章节）" : `第 ${fromChapter.value} ~ ${toChapter.value} 章`,
  );

  async function refreshBookHash() {
    bookHash.value = "";
    if (!opts.sessionFilePath.value || !opts.physicalReaderPath.value) return;
    try {
      const st = await window.colorTxt.stat(opts.physicalReaderPath.value);
      if (!st.isFile) return;
      bookHash.value = await hashBookBrowser(
        opts.sessionFilePath.value,
        st.size,
        st.mtimeMs,
      );
    } catch {
      bookHash.value = "";
    }
  }

  async function collectRangeChapters(): Promise<AnalysisChapterInput[]> {
    const reader = opts.readerMainRef.value as unknown as ReaderLinesSource | null;
    const out: AnalysisChapterInput[] = [];
    for (let i = fromChapter.value - 1; i < toChapter.value; i++) {
      const ch = opts.chapters.value[i];
      if (!ch) continue;
      const text = getChapterPlainTextByIndex(reader, opts.chapters.value, i, 512_000);
      out.push({ index: i + 1, title: ch.title || `第 ${i + 1} 章`, text });
    }
    return out;
  }

  function fileNameFromPath(p: string): string {
    const parts = p.split(/[\\/]/);
    return parts[parts.length - 1] ?? "未命名";
  }

  async function start() {
    if (status.value === "running") return;
    if (chapterCount.value === 0) {
      status.value = "error";
      errorMessage.value = "当前文件没有可拆的章节";
      return;
    }
    if (!bookHash.value) await refreshBookHash();
    if (!bookHash.value) {
      status.value = "error";
      errorMessage.value = "无法计算书籍标识（文件可能未保存到磁盘）";
      return;
    }
    const chapters = await collectRangeChapters();
    const totalChars = chapters.reduce((s, c) => s + c.text.length, 0);
    if (totalChars === 0) {
      status.value = "error";
      errorMessage.value = "所选章节范围没有正文";
      return;
    }
    const requestId = Date.now() + Math.floor(Math.random() * 1000);
    requestIdRef.value = requestId;
    status.value = "running";
    errorMessage.value = "";
    progress.value = { stage: "CHUNKED", done: 0, total: 0, failed: 0 };
    resetThinking();
    const resp = await window.colorTxt.analysis.start({
      requestId,
      bookHash: bookHash.value,
      filePath: opts.physicalReaderPath.value ?? opts.sessionFilePath.value ?? "",
      fileName: fileNameFromPath(
        opts.physicalReaderPath.value ?? opts.sessionFilePath.value ?? "未命名",
      ),
      from: fromChapter.value,
      count: toChapter.value - fromChapter.value + 1,
      chapters,
      showThinking: showThinking.value,
    });
    if (!resp.ok) {
      status.value = "error";
      errorMessage.value = resp.error;
    }
  }

  function abort() {
    if (requestIdRef.value) void window.colorTxt.analysis.abort(requestIdRef.value);
  }

  async function loadRuns() {
    if (!bookHash.value) return;
    try {
      runs.value = await window.colorTxt.analysis.runs(bookHash.value);
    } catch {
      runs.value = [];
    }
  }

  async function loadRun(runId: string) {
    try {
      const run = await window.colorTxt.analysis.result(runId);
      currentRun.value = run;
      if (run) status.value = "done";
    } catch {
      currentRun.value = null;
    }
  }

  // ------------------------------------------------ 接地聊天
  const chatMessages = ref<Array<{ role: "user" | "assistant"; content: string }>>([]);
  const chatStreaming = ref(false);
  const chatRequestIdRef = ref(0);
  let chatOffFns: Array<() => void> = [];

  async function ask(question: string) {
    const run = currentRun.value;
    if (!run || !run.result || chatStreaming.value || !question.trim()) return;
    const requestId = -(Date.now() + Math.floor(Math.random() * 1000)); // 负数避免与 AI 助手 requestId 冲突
    chatRequestIdRef.value = requestId;
    const userMsg = { role: "user" as const, content: question };
    const assistantMsg = { role: "assistant" as const, content: "" };
    chatMessages.value.push(userMsg, assistantMsg);
    chatStreaming.value = true;

    const offChunk = window.colorTxt.ai.onChatChunk((ev) => {
      if (ev.requestId === requestId) assistantMsg.content += ev.delta;
    });
    const cleanup = () => {
      for (const fn of chatOffFns) fn();
      chatOffFns = [];
    };
    chatOffFns = [offChunk];
    const offDone = window.colorTxt.ai.onChatDone((ev) => {
      if (ev.requestId !== requestId) return;
      chatStreaming.value = false;
      cleanup();
    });
    const offErr = window.colorTxt.ai.onChatError((ev) => {
      if (ev.requestId !== requestId) return;
      chatStreaming.value = false;
      assistantMsg.content += `\n\n（错误：${ev.message}）`;
      cleanup();
    });
    chatOffFns.push(offDone, offErr);

    const resp = await window.colorTxt.analysis.chatStart({
      requestId,
      runId: run.runId,
      question: question.trim(),
      bookMeta: {
        fileTitle: run.fileName,
        chapterCount: chapterCount.value,
        currentChapterIndex: opts.activeChapterIdx.value,
        currentChapterTitle: opts.chapters.value[opts.activeChapterIdx.value]?.title ?? "",
      },
    });
    if (!resp.ok) {
      chatStreaming.value = false;
      assistantMsg.content = resp.error;
      cleanup();
    }
  }

  onMounted(() => {
    offAnalysisEvent = window.colorTxt.analysis.onEvent((payload) => {
      if (payload.requestId !== requestIdRef.value) return;
      const ev = payload as AnalysisEvent;
      if (ev.type === "thinking") {
        applyThinkingEvent(ev);
      } else if (ev.type === "progress") {
        progress.value = {
          stage: ev.stage,
          done: ev.chunksDone,
          total: ev.chunksTotal,
          failed: ev.chunksFailed,
        };
      } else if (ev.type === "done") {
        status.value = "done";
        currentRun.value = ev.run;
        void loadRuns();
      } else if (ev.type === "aborted") {
        status.value = "aborted";
      } else if (ev.type === "error") {
        status.value = "error";
        errorMessage.value = `${ev.code}：${ev.message}`;
      }
    });
    void refreshBookHash().then(() => loadRuns());
  });

  onBeforeUnmount(() => {
    offAnalysisEvent?.();
    offAnalysisEvent = undefined;
    for (const fn of chatOffFns) fn();
    chatOffFns = [];
    chatStreaming.value = false;
  });

  return {
    bookHash,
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
    loadRuns,
    ask,
    refreshBookHash,
  };
}

export type NovelAnalysisResult = AnalysisRunResult;
