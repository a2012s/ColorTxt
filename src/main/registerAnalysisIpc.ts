/** 拆文 IPC：analysis:start（后台运行 + 事件推进度）/ abort / runs / result / chat:start。 */

import { ipcMain, type WebContents } from "electron";
import { readActiveChatEndpoint } from "@shared/aiEndpointProfiles";
import type { AIConfig } from "@shared/aiTypes";
import type {
  AnalysisChatPayload,
  AnalysisEvent,
  AnalysisStartPayload,
} from "@shared/analysisTypes";
import { startAnalysisChat } from "./ai/analysis/analysisChat";
import { runAnalysis } from "./ai/analysis/engine";
import { buildAnalysisReportMarkdown } from "./ai/analysis/report";
import {
  ensureAnalysisTables,
  getAnalysisRun,
  listAnalysisRuns,
} from "./ai/analysis/store";
import { ExtractionError } from "./ai/analysis/extract";
import { loadAiConfig } from "./ai/infra/config";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const analysisAbortControllers = new Map<number, AbortController>();

export function registerAnalysisIpcHandlers(): void {
  void loadAiConfig();
  ensureAnalysisTables();

  ipcMain.handle(
    "analysis:start",
    async (evt, payloadRaw: unknown): Promise<{ ok: true; requestId: number } | { ok: false; error: string }> => {
      if (!isRecord(payloadRaw)) return { ok: false, error: "无效参数" };
      const p = payloadRaw as unknown as AnalysisStartPayload;
      if (
        typeof p.requestId !== "number" ||
        typeof p.bookHash !== "string" ||
        typeof p.from !== "number" ||
        typeof p.count !== "number" ||
        p.count < 1 ||
        !Array.isArray(p.chapters) ||
        p.chapters.length === 0
      ) {
        return { ok: false, error: "无效参数（需 requestId/bookHash/from/count/chapters）" };
      }

      let config: AIConfig;
      try {
        config = await loadAiConfig();
      } catch (e) {
        return { ok: false, error: `AI 配置加载失败：${errMessage(e)}` };
      }
      if (!config.aiEnabled) {
        return { ok: false, error: "AI 功能未启用（设置 → AI 阅读助手）" };
      }
      const chat = readActiveChatEndpoint(config);
      if (!chat.apiKey.trim() || !chat.model.trim()) {
        return { ok: false, error: "未配置对话模型与 Key（设置 → AI 阅读助手 → 对话端点）" };
      }

      const requestId = p.requestId;
      const webContents: WebContents = evt.sender;
      const ac = new AbortController();
      analysisAbortControllers.set(requestId, ac);

      void (async () => {
        try {
          await runAnalysis({
            bookHash: p.bookHash,
            filePath: typeof p.filePath === "string" ? p.filePath : "",
            fileName: typeof p.fileName === "string" ? p.fileName : "",
            fromChapter: p.from,
            count: p.count,
            chapters: p.chapters,
            chat,
            signal: ac.signal,
            showThinking: p.showThinking === true,
            onEvent: (ev: AnalysisEvent) => {
              if (!webContents.isDestroyed()) {
                webContents.send("analysis:event", { requestId, ...ev });
              }
            },
          });
        } catch (e) {
          const aborted = e instanceof ExtractionError && e.code === "ANALYSIS_ABORTED";
          if (!webContents.isDestroyed()) {
            webContents.send("analysis:event", {
              requestId,
              type: aborted ? "aborted" : "error",
              ...(aborted
                ? {}
                : {
                    code: e instanceof Error && "code" in e ? String((e as { code: unknown }).code) : "ANALYSIS_FAILED",
                    message: errMessage(e).slice(0, 500),
                  }),
            });
          }
        } finally {
          analysisAbortControllers.delete(requestId);
        }
      })();

      return { ok: true, requestId };
    },
  );

  ipcMain.handle("analysis:abort", (_evt, requestId: unknown) => {
    if (typeof requestId === "number") {
      analysisAbortControllers.get(requestId)?.abort();
    }
    return { ok: true as const };
  });

  ipcMain.handle("analysis:runs", (_evt, bookHash: unknown) => {
    if (typeof bookHash !== "string") return [];
    try {
      return listAnalysisRuns(bookHash);
    } catch {
      return [];
    }
  });

  ipcMain.handle("analysis:result", (_evt, runId: unknown) => {
    if (typeof runId !== "string") return null;
    try {
      return getAnalysisRun(runId);
    } catch {
      return null;
    }
  });

  ipcMain.handle(
    "analysis:report-markdown",
    (_evt, payloadRaw: unknown): Promise<{ ok: true; markdown: string } | { ok: false; error: string }> => {
      if (!isRecord(payloadRaw)) return Promise.resolve({ ok: false, error: "无效参数" });
      const runId = payloadRaw.runId;
      if (typeof runId !== "string") return Promise.resolve({ ok: false, error: "无效 runId" });
      const run = getAnalysisRun(runId);
      if (!run) return Promise.resolve({ ok: false, error: "拆文记录不存在" });
      try {
        return Promise.resolve({ ok: true, markdown: buildAnalysisReportMarkdown(run) });
      } catch (e) {
        return Promise.resolve({ ok: false, error: errMessage(e) });
      }
    },
  );

  ipcMain.handle(
    "analysis:chat:start",
    async (evt, payloadRaw: unknown): Promise<{ ok: true } | { ok: false; error: string }> => {
      if (!isRecord(payloadRaw)) return { ok: false, error: "无效参数" };
      const p = payloadRaw as unknown as AnalysisChatPayload;
      if (typeof p.requestId !== "number" || typeof p.runId !== "string" || !p.question.trim()) {
        return { ok: false, error: "无效参数（需 requestId/runId/question）" };
      }
      let config: AIConfig;
      try {
        config = await loadAiConfig();
      } catch (e) {
        return { ok: false, error: `AI 配置加载失败：${errMessage(e)}` };
      }
      const chat = readActiveChatEndpoint(config);
      if (!chat.apiKey.trim() || !chat.model.trim()) {
        return { ok: false, error: "未配置对话模型与 Key（设置 → AI 阅读助手 → 对话端点）" };
      }
      const webContents: WebContents = evt.sender;
      void startAnalysisChat({ payload: p, config, webContents }).catch((e) => {
        if (!webContents.isDestroyed()) {
          webContents.send("ai:chat:error", {
            requestId: p.requestId,
            message: errMessage(e).slice(0, 500),
          });
        }
      });
      return { ok: true as const };
    },
  );
}
