/** 拆文结果持久化：复用 AI 向量库 vector.sqlite（WAL，多连接安全）。
 * analysis_runs 存运行元信息 + 完整结果 JSON（单一真源）；
 * analysis_range_chapters 存被拆范围的章节原文，供接地聊天检索。 */

import Database from "better-sqlite3";
import { vectorDbFilePath } from "../infra/paths";
import type { AnalysisChapterInput, AnalysisRun } from "@shared/analysisTypes";

let db: Database.Database | null = null;

function ensureDb(): Database.Database {
  if (db) return db;
  const file = vectorDbFilePath();
  db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS analysis_runs (
      run_id TEXT PRIMARY KEY,
      book_hash TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      from_chapter INTEGER NOT NULL,
      to_chapter INTEGER NOT NULL,
      total_chars INTEGER NOT NULL,
      window_chars INTEGER NOT NULL,
      overlap_chars INTEGER NOT NULL,
      model TEXT NOT NULL,
      schema_version TEXT NOT NULL DEFAULT '1.0.0',
      status TEXT NOT NULL DEFAULT 'done',
      created_at TEXT NOT NULL,
      finished_at TEXT,
      coverage_json TEXT NOT NULL DEFAULT '{}',
      warnings_json TEXT NOT NULL DEFAULT '[]',
      result_json TEXT,
      error_message TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_analysis_runs_book ON analysis_runs(book_hash, created_at);

    CREATE TABLE IF NOT EXISTS analysis_range_chapters (
      run_id TEXT NOT NULL,
      chapter_index INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      PRIMARY KEY (run_id, chapter_index)
    );
  `);
  return db;
}

export function ensureAnalysisTables(): void {
  ensureDb();
}

export function saveAnalysisRun(run: AnalysisRun, rangeChapters: AnalysisChapterInput[]): void {
  const database = ensureDb();
  database
    .prepare(
      `INSERT OR REPLACE INTO analysis_runs
       (run_id, book_hash, file_path, file_name, from_chapter, to_chapter, total_chars,
        window_chars, overlap_chars, model, schema_version, status, created_at, finished_at,
        coverage_json, warnings_json, result_json, error_message)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      run.runId,
      run.bookHash,
      run.filePath,
      run.fileName,
      run.fromChapter,
      run.toChapter,
      run.totalChars,
      run.result?.analysisParams.windowChars ?? 6000,
      run.result?.analysisParams.overlapChars ?? 800,
      run.model,
      "1.0.0",
      run.status,
      run.createdAt,
      null,
      JSON.stringify(run.result?.coverage ?? {}),
      JSON.stringify(run.result?.warnings ?? []),
      run.result ? JSON.stringify(run.result) : null,
      run.errorMessage ?? null,
    );
  if (rangeChapters.length > 0) {
    const insert = database.prepare(
      `INSERT OR REPLACE INTO analysis_range_chapters (run_id, chapter_index, title, text) VALUES (?,?,?,?)`,
    );
    const tx = database.transaction((rows: AnalysisChapterInput[]) => {
      for (const c of rows) insert.run(run.runId, c.index, c.title, c.text);
    });
    tx(rangeChapters);
  }
}

export function updateAnalysisRunStatus(
  runId: string,
  status: "done" | "failed",
  errorMessage?: string,
): void {
  ensureDb()
    .prepare(`UPDATE analysis_runs SET status=?, finished_at=?, error_message=? WHERE run_id=?`)
    .run(status, new Date().toISOString(), errorMessage ?? null, runId);
}

function rowToRun(row: Record<string, unknown>): AnalysisRun {
  return {
    runId: String(row.run_id),
    bookHash: String(row.book_hash),
    filePath: String(row.file_path),
    fileName: String(row.file_name),
    fromChapter: Number(row.from_chapter),
    toChapter: Number(row.to_chapter),
    totalChars: Number(row.total_chars),
    model: String(row.model),
    status: row.status === "failed" ? "failed" : "done",
    createdAt: String(row.created_at),
    result: row.result_json ? (JSON.parse(String(row.result_json)) as AnalysisRun["result"]) : null,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
  };
}

export function getAnalysisRun(runId: string): AnalysisRun | null {
  const row = ensureDb()
    .prepare(`SELECT * FROM analysis_runs WHERE run_id=?`)
    .get(runId) as Record<string, unknown> | undefined;
  return row ? rowToRun(row) : null;
}

export function listAnalysisRuns(bookHash: string, limit = 20): Array<Omit<AnalysisRun, "result">> {
  const rows = ensureDb()
    .prepare(`SELECT * FROM analysis_runs WHERE book_hash=? ORDER BY created_at DESC LIMIT ?`)
    .all(bookHash, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const run = rowToRun(row);
    const { result: _result, ...meta } = run;
    void _result;
    return meta;
  });
}

export function loadRangeChapters(runId: string): AnalysisChapterInput[] {
  const rows = ensureDb()
    .prepare(`SELECT chapter_index, title, text FROM analysis_range_chapters WHERE run_id=? ORDER BY chapter_index`)
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    index: Number(r.chapter_index),
    title: String(r.title ?? ""),
    text: String(r.text ?? ""),
  }));
}

export function deleteAnalysisRunsForBook(bookHash: string): number {
  const database = ensureDb();
  const runIds = database
    .prepare(`SELECT run_id FROM analysis_runs WHERE book_hash=?`)
    .all(bookHash)
    .map((r) => (r as { run_id: string }).run_id);
  if (runIds.length === 0) return 0;
  const tx = database.transaction((ids: string[]) => {
    const delChapters = database.prepare(`DELETE FROM analysis_range_chapters WHERE run_id=?`);
    for (const id of ids) delChapters.run(id);
  });
  tx(runIds);
  const del = database.prepare(`DELETE FROM analysis_runs WHERE book_hash=?`);
  return del.run(bookHash).changes;
}
