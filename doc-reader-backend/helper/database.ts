// SQLite database setup (better-sqlite3): users, uploaded_files, conversations
// and chat_messages tables.
import "dotenv/config";
import Database from "better-sqlite3";

const SQLITE_PATH = process.env.SQLITE_PATH ?? "./doc_reader.db";

export const db = new Database(SQLITE_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

/** Row as stored in the `users` table. */
export interface UserRow {
  id: number;
  email: string;
  full_name: string | null;
  hashed_password: string;
  created_at: string;
}

/** Row as stored in the `uploaded_files` table. */
export interface UploadedFileRow {
  id: number;
  user_id: number;
  original_name: string; // name the user uploaded
  stored_name: string; // unique name on disk
  file_path: string; // path on disk, relative to the project root
  file_type: string; // extension, e.g. "pdf"
  mime_type: string;
  size_bytes: number;
  created_at: string;
  // Processing by doc-reader-pipeline (load -> chunk -> embed -> store).
  status: FileStatus;
  status_detail: string | null; // latest step message, or the error
  page_count: number | null;
  chunk_count: number | null;
  ingest_request_id: string | null; // newest ingest request; older events are ignored
  processed_at: string | null;
  content_hash: string | null; // SHA-256 of the file bytes; finds re-uploads of the same file
  replaces_file_id: number | null; // older version this upload replaces once it is ready
  summary: string | null; // short overview written by the pipeline after indexing
  suggested_questions: string | null; // JSON array of example questions
}

export type FileStatus = "pending" | "processing" | "ready" | "failed";

/** Row as stored in the `conversations` table. */
export interface ConversationRow {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
  updated_at: string;
}

/** Row as stored in the `chat_messages` table. */
export interface ChatMessageRow {
  id: number;
  conversation_id: number;
  role: "user" | "assistant";
  content: string;
  status: "complete" | "error";
  request_id: string; // links a question to its answer
  sources: string | null; // JSON array of sources (assistant messages)
  file_ids: string | null; // JSON array of files searched (user messages)
  error: string | null;
  created_at: string;
}

export function initDb(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      email           VARCHAR(255) NOT NULL UNIQUE,
      full_name       VARCHAR(255),
      hashed_password VARCHAR(255) NOT NULL,
      created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS ix_users_email ON users (email);

    CREATE TABLE IF NOT EXISTS uploaded_files (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      original_name VARCHAR(255) NOT NULL,
      stored_name   VARCHAR(255) NOT NULL UNIQUE,
      file_path     VARCHAR(1024) NOT NULL,
      file_type     VARCHAR(20) NOT NULL,
      mime_type     VARCHAR(255) NOT NULL,
      size_bytes    INTEGER NOT NULL,
      created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS ix_uploaded_files_user_id ON uploaded_files (user_id);

    CREATE TABLE IF NOT EXISTS conversations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      title      VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS ix_conversations_user_id ON conversations (user_id);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
      role            VARCHAR(20) NOT NULL CHECK (role IN ('user', 'assistant')),
      content         TEXT NOT NULL,
      status          VARCHAR(20) NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'error')),
      request_id      VARCHAR(64) NOT NULL,
      sources         TEXT,
      file_ids        TEXT,
      error           TEXT,
      created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS ix_chat_messages_conversation_id ON chat_messages (conversation_id);
    -- One question and at most one answer per request.
    CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_messages_request_role ON chat_messages (request_id, role);
  `);

  // uploaded_files existed before pipeline processing: add the new columns in place.
  addColumnsIfMissing("uploaded_files", {
    status: "VARCHAR(20) NOT NULL DEFAULT 'pending'",
    status_detail: "TEXT",
    page_count: "INTEGER",
    chunk_count: "INTEGER",
    ingest_request_id: "VARCHAR(64)",
    processed_at: "DATETIME",
    content_hash: "VARCHAR(64)",
    replaces_file_id: "INTEGER",
    summary: "TEXT",
    suggested_questions: "TEXT",
  });
  db.exec("CREATE INDEX IF NOT EXISTS ix_uploaded_files_user_hash ON uploaded_files (user_id, content_hash)");

  // Deleted files whose chunks the pipeline has not confirmed removing yet
  // (it was down, or failed). Retried until it succeeds.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_vector_deletes (
      file_id    INTEGER PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function addColumnsIfMissing(table: string, columns: Record<string, string>): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
  );
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}
