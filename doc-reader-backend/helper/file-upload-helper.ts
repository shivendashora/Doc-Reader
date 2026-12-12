// Document upload helpers: multer setup (saves to disk), and saving / reading
// the uploaded_files rows that map each file to the user who uploaded it.
import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { HttpError, toIsoUtc } from "./auth-helper.js";
import { db, type FileStatus, type UploadedFileRow } from "./database.js";
import { pipeline, PipelineUnavailableError } from "./pipeline-client.js";
import type { IngestRequest, IngestStatus } from "./pipeline-protocol.js";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
export const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR ?? "./uploads");
export const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 20);

/** Allowed extensions and the MIME types browsers commonly send for them. */
export const ALLOWED_FILE_TYPES: Record<string, string[]> = {
  pdf: ["application/pdf"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  // No legacy .doc: the pipeline can't read it, so refuse it at upload instead of failing later.
  txt: ["text/plain"],
  md: ["text/markdown", "text/x-markdown", "text/plain"],
};
// Some browsers/clients send this for any file; the extension check still applies.
const GENERIC_MIME = "application/octet-stream";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
export function getFileType(fileName: string): string {
  return path.extname(fileName).slice(1).toLowerCase();
}

export interface UploadedFileOut {
  id: number;
  user_id: number;
  file_name: string;
  file_type: string;
  mime_type: string;
  size_bytes: number;
  file_path: string;
  uploaded_at: string;
  status: FileStatus;
  status_detail: string | null;
  page_count: number | null;
  chunk_count: number | null;
  processed_at: string | null;
  replaces_file_id: number | null;
  summary: string | null;
  suggested_questions: string[];
}

export function toUploadedFileOut(row: UploadedFileRow): UploadedFileOut {
  return {
    id: row.id,
    user_id: row.user_id,
    file_name: row.original_name,
    file_type: row.file_type,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    file_path: row.file_path,
    uploaded_at: toIsoUtc(row.created_at),
    status: row.status,
    status_detail: row.status_detail,
    page_count: row.page_count,
    chunk_count: row.chunk_count,
    processed_at: row.processed_at ? toIsoUtc(row.processed_at) : null,
    replaces_file_id: row.replaces_file_id,
    summary: row.summary,
    suggested_questions: row.suggested_questions ? (JSON.parse(row.suggested_questions) as string[]) : [],
  };
}

// ---------------------------------------------------------------------------
// Multer: stores files at uploads/<userId>/<random>.<ext>
// ---------------------------------------------------------------------------
const storage = multer.diskStorage({
  destination(req, _file, cb) {
    const dir = path.join(UPLOAD_DIR, String(req.user!.id));
    fs.mkdir(dir, { recursive: true }, (err) => cb(err ?? null, dir));
  },
  filename(_req, file, cb) {
    cb(null, `${crypto.randomUUID()}.${getFileType(file.originalname)}`);
  },
});

const multerUpload = multer({
  storage,
  // Decode file names as UTF-8 (multer defaults to latin1, which garbles e.g. "Résumé").
  defParamCharset: "utf8",
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    const allowedMimes = ALLOWED_FILE_TYPES[getFileType(file.originalname)];
    if (!allowedMimes || !(allowedMimes.includes(file.mimetype) || file.mimetype === GENERIC_MIME)) {
      cb(
        new HttpError(
          415,
          `Unsupported file type. Allowed: ${Object.keys(ALLOWED_FILE_TYPES).join(", ")}`,
        ),
      );
      return;
    }
    cb(null, true);
  },
}).single("file");

/**
 * Middleware: accepts one document in the multipart field "file".
 * Must run after requireAuth (files are stored per user).
 */
export function uploadDocument(req: Request, res: Response, next: NextFunction): void {
  multerUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return next(new HttpError(413, `File is too large (max ${MAX_UPLOAD_MB} MB)`));
      }
      return next(new HttpError(400, `Upload error: ${err.message}`));
    }
    next(err);
  });
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
/** SHA-256 of a file's bytes (hex). */
export async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * The user's existing copy of a file with these bytes, if any. When there are
 * several, prefer one that is indexed, then one being processed, then the newest.
 */
export function findUserFileByHash(userId: number, contentHash: string): UploadedFileRow | undefined {
  return db
    .prepare(
      `SELECT * FROM uploaded_files
        WHERE user_id = ? AND content_hash = ?
        ORDER BY CASE status WHEN 'ready' THEN 0 WHEN 'processing' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
                 id DESC
        LIMIT 1`,
    )
    .get(userId, contentHash) as UploadedFileRow | undefined;
}

function toRelativePath(absolutePath: string): string {
  return path.relative(process.cwd(), absolutePath).split(path.sep).join("/");
}

export interface UploadResult {
  row: UploadedFileRow;
  /** True when the user already had this file and the existing record was used. */
  reused: boolean;
}

/**
 * The file a new upload replaces: the one named by `replacesId` (the user chose
 * "upload new version"), else the user's newest file with the same name.
 */
export function findPreviousVersion(userId: number, fileName: string, replacesId?: number): UploadedFileRow | undefined {
  if (replacesId !== undefined) return getUserFile(userId, replacesId);
  return db
    .prepare(
      `SELECT * FROM uploaded_files
        WHERE user_id = ? AND original_name = ? COLLATE NOCASE
        ORDER BY id DESC LIMIT 1`,
    )
    .get(userId, fileName) as UploadedFileRow | undefined;
}

/**
 * Call once the upload has finished. If the user already uploaded a file with
 * the same bytes (e.g. a retry after the connection dropped), the new copy is
 * discarded and the existing record and stored file are used:
 *   - ready / pending / processing: returned as is (no duplicate chunks in the vector store)
 *   - failed: processed again from the stored file
 * Otherwise the file is recorded as new and sent to the pipeline. A new version
 * of an existing document (same name, or `replacesId`) records which file it
 * replaces; the old one is deleted once the new one is ready (see supersedePreviousVersion).
 */
export async function handleUpload(
  userId: number,
  file: Express.Multer.File | undefined,
  replacesId?: number,
): Promise<UploadResult> {
  if (!file) throw new HttpError(400, 'No file uploaded. Send it in the "file" form field.');
  let previous: UploadedFileRow | undefined;
  try {
    previous = findPreviousVersion(userId, file.originalname, replacesId);
  } catch (err) {
    fs.rm(file.path, { force: true }, () => {});
    throw err;
  }

  let contentHash: string;
  try {
    contentHash = await hashFile(file.path);
  } catch (err) {
    fs.rm(file.path, { force: true }, () => {});
    throw err;
  }

  const existing = findUserFileByHash(userId, contentHash);
  if (existing) {
    if (fs.existsSync(path.resolve(existing.file_path))) {
      fs.rm(file.path, { force: true }, () => {});
    } else {
      // The stored copy is gone from disk: keep the new upload as its file.
      db.prepare("UPDATE uploaded_files SET stored_name = ?, file_path = ? WHERE id = ?").run(
        file.filename,
        toRelativePath(file.path),
        existing.id,
      );
      return { row: await requestIngest(getUploadedFileById(existing.id)!), reused: true };
    }
    const row = existing.status === "failed" ? await requestIngest(existing) : existing;
    return { row, reused: true };
  }

  const row = saveUploadedFile(userId, file, contentHash, previous?.id ?? null);
  return { row: await requestIngest(row), reused: false };
}

/**
 * Records a new upload against the user.
 * If the insert fails the file is removed from disk so nothing is orphaned.
 */
export function saveUploadedFile(
  userId: number,
  file: Express.Multer.File,
  contentHash: string,
  replacesFileId: number | null = null,
): UploadedFileRow {
  try {
    const result = db
      .prepare(
        `INSERT INTO uploaded_files
           (user_id, original_name, stored_name, file_path, file_type, mime_type, size_bytes, content_hash, replaces_file_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        file.originalname,
        file.filename,
        toRelativePath(file.path),
        getFileType(file.originalname),
        file.mimetype,
        file.size,
        contentHash,
        replacesFileId,
      );
    return getUploadedFileById(Number(result.lastInsertRowid))!;
  } catch (err) {
    fs.rm(file.path, { force: true }, () => {});
    throw err;
  }
}

/** Fill in content_hash for files uploaded before it existed (runs at startup). */
export async function backfillContentHashes(): Promise<void> {
  const rows = db.prepare("SELECT id, file_path FROM uploaded_files WHERE content_hash IS NULL").all() as {
    id: number;
    file_path: string;
  }[];
  for (const row of rows) {
    const absolute = path.resolve(row.file_path);
    if (!fs.existsSync(absolute)) continue;
    const contentHash = await hashFile(absolute);
    db.prepare("UPDATE uploaded_files SET content_hash = ? WHERE id = ?").run(contentHash, row.id);
  }
}

export function getUploadedFileById(id: number): UploadedFileRow | undefined {
  return db.prepare("SELECT * FROM uploaded_files WHERE id = ?").get(id) as UploadedFileRow | undefined;
}

/** A user's file, or 404 (also when the file belongs to someone else). */
export function getUserFile(userId: number, fileId: number): UploadedFileRow {
  const row = db
    .prepare("SELECT * FROM uploaded_files WHERE id = ? AND user_id = ?")
    .get(fileId, userId) as UploadedFileRow | undefined;
  if (!row) throw new HttpError(404, "File not found");
  return row;
}

export function listUserFiles(userId: number): UploadedFileRow[] {
  return db
    .prepare("SELECT * FROM uploaded_files WHERE user_id = ? ORDER BY created_at DESC, id DESC")
    .all(userId) as UploadedFileRow[];
}

export const REDACTED_ANSWER_NOTE = "This answer was removed because it came from a document you deleted.";

/**
 * Deletes the row and the file on disk. Returns the deleted row.
 * With `redactAnswers`, chat answers built from this file are emptied too, so
 * nothing taken from a deleted document stays visible.
 */
export function deleteUserFile(userId: number, fileId: number, { redactAnswers = false } = {}): UploadedFileRow {
  const row = getUserFile(userId, fileId);
  db.transaction(() => {
    if (redactAnswers) redactAnswersFromFile(userId, row.id);
    db.prepare("DELETE FROM uploaded_files WHERE id = ?").run(row.id);
  })();
  fs.rm(path.resolve(row.file_path), { force: true }, () => {});
  return row;
}

/** Empty every answer of this user that cited the file. Returns how many were changed. */
export function redactAnswersFromFile(userId: number, fileId: number): number {
  return db
    .prepare(
      `UPDATE chat_messages
          SET content = '', sources = '[]', status = 'error', error = ?
        WHERE role = 'assistant'
          AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)
          AND sources IS NOT NULL
          AND EXISTS (SELECT 1 FROM json_each(chat_messages.sources) WHERE json_extract(value, '$.file_id') = ?)`,
    )
    .run(REDACTED_ANSWER_NOTE, userId, fileId).changes;
}

/**
 * Answers that cited the old version now cite the new one, marked old_version,
 * so they are labelled in the chat and removed if the document is deleted later.
 */
function relinkAnswersToNewVersion(userId: number, oldId: number, newId: number): void {
  const rows = db
    .prepare(
      `SELECT id, sources FROM chat_messages
        WHERE role = 'assistant' AND sources IS NOT NULL
          AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)
          AND EXISTS (SELECT 1 FROM json_each(chat_messages.sources) WHERE json_extract(value, '$.file_id') = ?)`,
    )
    .all(userId, oldId) as { id: number; sources: string }[];
  const update = db.prepare("UPDATE chat_messages SET sources = ? WHERE id = ?");
  for (const r of rows) {
    const sources = (JSON.parse(r.sources) as { file_id: number | null }[]).map((s) =>
      s.file_id === oldId ? { ...s, file_id: newId, old_version: true } : s,
    );
    update.run(JSON.stringify(sources), r.id);
  }
}

/**
 * Once a new version is ready, delete the file(s) it replaces (row, disk and
 * chunks), so answers can only come from the newest version. Returns the removed rows.
 */
export async function supersedePreviousVersion(row: UploadedFileRow): Promise<UploadedFileRow[]> {
  if (row.status !== "ready" || row.replaces_file_id === null) return [];
  const old = getUploadedFileById(row.replaces_file_id);
  db.prepare("UPDATE uploaded_files SET replaces_file_id = NULL WHERE id = ?").run(row.id);
  if (!old || old.user_id !== row.user_id || old.id === row.id) return [];

  // Anything queued to replace the old file now replaces this one instead.
  db.prepare("UPDATE uploaded_files SET replaces_file_id = ? WHERE replaces_file_id = ?").run(row.id, old.id);
  relinkAnswersToNewVersion(row.user_id, old.id, row.id);
  const removed = deleteUserFile(old.user_id, old.id);
  await requestVectorDelete(removed);
  console.log(`[files] file=${row.id} replaced older version file=${old.id} ('${old.original_name}')`);
  return [removed];
}

// ---------------------------------------------------------------------------
// Pipeline processing status
// ---------------------------------------------------------------------------
/** The message that asks the pipeline to load, chunk, embed and store a file. */
export function buildIngestRequest(row: UploadedFileRow): IngestRequest {
  return {
    type: "ingest",
    request_id: crypto.randomUUID(),
    user_id: row.user_id,
    file_id: row.id,
    file_name: row.original_name,
    file_path: path.resolve(row.file_path),
    file_type: row.file_type,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    uploaded_at: toIsoUtc(row.created_at),
  };
}

/** Record that an ingest request was sent; events from older requests are ignored from now on. */
export function markIngestRequested(fileId: number, requestId: string): UploadedFileRow {
  db.prepare(
    `UPDATE uploaded_files
        SET status = 'pending', status_detail = 'Waiting for the pipeline', ingest_request_id = ?,
            page_count = NULL, chunk_count = NULL, processed_at = NULL
      WHERE id = ?`,
  ).run(requestId, fileId);
  return getUploadedFileById(fileId)!;
}

export function markIngestFailed(fileId: number, detail: string): UploadedFileRow {
  db.prepare("UPDATE uploaded_files SET status = 'failed', status_detail = ? WHERE id = ?").run(detail, fileId);
  return getUploadedFileById(fileId)!;
}

/**
 * Apply a pipeline ingest event to the file row. Returns the updated row, or
 * null if the event is stale (file deleted, or a newer ingest was requested).
 */
export function applyIngestStatus(event: IngestStatus): UploadedFileRow | null {
  const row = getUploadedFileById(event.file_id);
  if (!row || row.user_id !== event.user_id || row.ingest_request_id !== event.request_id) return null;

  const status: FileStatus =
    event.stage === "completed" ? "ready" : event.stage === "failed" ? "failed" : "processing";
  const detail = event.stage === "failed" ? (event.error ?? event.message) : event.message;
  const questions = Array.isArray(event.suggested_questions)
    ? event.suggested_questions.filter((q) => typeof q === "string" && q.trim()).slice(0, 5)
    : [];
  db.prepare(
    `UPDATE uploaded_files
        SET status = ?, status_detail = ?,
            page_count = COALESCE(?, page_count), chunk_count = COALESCE(?, chunk_count),
            summary = COALESCE(?, summary), suggested_questions = COALESCE(?, suggested_questions),
            processed_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE processed_at END
      WHERE id = ?`,
  ).run(
    status,
    detail,
    event.page_count ?? null,
    event.chunk_count ?? null,
    typeof event.summary === "string" && event.summary.trim() ? event.summary.trim() : null,
    questions.length ? JSON.stringify(questions) : null,
    status === "ready" ? 1 : 0,
    row.id,
  );
  return getUploadedFileById(row.id)!;
}

/** Ids of the user's files that are indexed and can be searched. */
export function listReadyFileIds(userId: number): number[] {
  return (
    db.prepare("SELECT id FROM uploaded_files WHERE user_id = ? AND status = 'ready'").all(userId) as { id: number }[]
  ).map((r) => r.id);
}

/**
 * Ask the pipeline to process a file. Never throws: if the pipeline can't be
 * reached the file is marked failed (retry with POST /files/:id/ingest).
 */
export async function requestIngest(row: UploadedFileRow): Promise<UploadedFileRow> {
  const request = buildIngestRequest(row);
  let updated = markIngestRequested(row.id, request.request_id);
  try {
    await pipeline.send(request);
  } catch (err) {
    const detail =
      err instanceof PipelineUnavailableError ? err.message : `Could not reach the document pipeline: ${(err as Error).message}`;
    console.error(`[files] file=${row.id} ingest not sent: ${detail}`);
    updated = markIngestFailed(row.id, detail);
  }
  return updated;
}

/**
 * Ask the pipeline to drop a deleted file's chunks. The request is recorded
 * first and only cleared when the pipeline confirms (see confirmVectorDelete),
 * so chunks are removed even if the pipeline is down right now.
 */
export async function requestVectorDelete(file: { id: number; user_id: number }): Promise<void> {
  db.prepare(
    `INSERT INTO pending_vector_deletes (file_id, user_id) VALUES (?, ?)
       ON CONFLICT (file_id) DO NOTHING`,
  ).run(file.id, file.user_id);
  await sendVectorDelete(file.id, file.user_id);
}

async function sendVectorDelete(fileId: number, userId: number): Promise<void> {
  db.prepare("UPDATE pending_vector_deletes SET attempts = attempts + 1 WHERE file_id = ?").run(fileId);
  try {
    await pipeline.send({ type: "delete", request_id: crypto.randomUUID(), user_id: userId, file_id: fileId });
  } catch (err) {
    const message = (err as Error).message;
    db.prepare("UPDATE pending_vector_deletes SET last_error = ? WHERE file_id = ?").run(message, fileId);
    console.error(`[files] file=${fileId} chunks not deleted yet (will retry): ${message}`);
  }
}

/** The pipeline's answer to a delete request. */
export function confirmVectorDelete(fileId: number, error?: string): void {
  if (error) {
    db.prepare("UPDATE pending_vector_deletes SET last_error = ? WHERE file_id = ?").run(error, fileId);
    return;
  }
  db.prepare("DELETE FROM pending_vector_deletes WHERE file_id = ?").run(fileId);
}

/** Send every delete the pipeline hasn't confirmed yet (runs at startup and periodically). */
export async function retryPendingVectorDeletes(): Promise<void> {
  const rows = db.prepare("SELECT file_id, user_id FROM pending_vector_deletes").all() as {
    file_id: number;
    user_id: number;
  }[];
  for (const r of rows) await sendVectorDelete(r.file_id, r.user_id);
}
