/**
 * Messages exchanged with the backend over Redis pub/sub.
 * Keep in step with doc-reader-backend/helper/pipeline-protocol.ts.
 *
 *   backend  --PUBLISH doc-reader:requests-->   pipeline   (IngestRequest | QueryRequest | DeleteRequest)
 *   backend  <--PUBLISH doc-reader:responses--  pipeline   (IngestStatus | QueryResult | DeleteResult)
 *
 * Every request carries a `request_id`; every response echoes it, so the
 * backend can match answers to the request (and the user) that caused them.
 */
import type { ChatTurn } from "./groqLLM.js";

export interface IngestRequest {
  type: "ingest";
  request_id: string;
  user_id: number;
  file_id: number;
  file_name: string; // name the user uploaded
  file_path: string; // absolute path on disk
  file_type: string; // extension: pdf, docx, txt, md
  mime_type: string;
  size_bytes: number;
  uploaded_at: string;
}

export interface QueryRequest {
  type: "query";
  request_id: string;
  user_id: number;
  conversation_id: number;
  question: string;
  file_ids: number[]; // search only these files (all belong to user_id)
  history: ChatTurn[]; // earlier turns, oldest first
  top_k?: number;  /** The searched files with their summaries, for questions about a document as a whole. */
  documents?: DocumentOverview[];
}

export interface DocumentOverview {
  file_id: number;
  file_name: string;
  summary: string | null;
}

export interface DeleteRequest {
  type: "delete";
  request_id: string;
  user_id: number;
  file_id: number;
}

export type PipelineRequest = IngestRequest | QueryRequest | DeleteRequest;

export type IngestStage =
  | "received"
  | "loading"
  | "chunking"
  | "embedding"
  | "storing"
  | "completed"
  | "failed";

export interface IngestStatus {
  type: "ingest_status";
  request_id: string;
  user_id: number;
  file_id: number;
  stage: IngestStage;
  message: string;
  progress?: { done: number; total: number };
  page_count?: number;
  chunk_count?: number;
  /** Sent with "completed": a short overview of the document and questions it can answer. */
  summary?: string;
  suggested_questions?: string[];
  error?: string;
  timestamp: string;
}

export interface Source {
  file_id: number | null;
  file_name: string;
  page: number | null;
  score: number;
  /** The start of the passage the answer was built from, so people can check it. */
  excerpt?: string;
  /** Set on answers given before this document was replaced by a newer version. */
  old_version?: boolean;
}

export interface QueryResult {
  type: "query_result";
  request_id: string;
  user_id: number;
  conversation_id: number;
  status: "ok" | "error";
  answer: string;
  sources: Source[];
  error?: string;
  timestamp: string;
}

export interface DeleteResult {
  type: "delete_result";
  request_id: string;
  user_id: number;
  file_id: number;
  deleted: number;
  error?: string;
  timestamp: string;
}

export type PipelineResponse = IngestStatus | QueryResult | DeleteResult;

// ---------------------------------------------------------------------------
// Validation (requests come from another process: check before trusting them)
// ---------------------------------------------------------------------------
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

/** Returns the request, or throws with the reason it is malformed. */
export function parseRequest(data: unknown): PipelineRequest {
  if (!isObj(data)) throw new Error("Request must be a JSON object");
  if (!isStr(data.request_id)) throw new Error("request_id is required");
  if (!isId(data.user_id)) throw new Error("user_id must be a positive integer");

  switch (data.type) {
    case "ingest":
      if (!isId(data.file_id)) throw new Error("file_id must be a positive integer");
      if (!isStr(data.file_path)) throw new Error("file_path is required");
      if (!isStr(data.file_type)) throw new Error("file_type is required");
      if (!isStr(data.file_name)) throw new Error("file_name is required");
      return data as unknown as IngestRequest;
    case "query": {
      if (!isId(data.conversation_id)) throw new Error("conversation_id must be a positive integer");
      if (!isStr(data.question) || !data.question.trim()) throw new Error("question is required");
      if (!Array.isArray(data.file_ids) || !data.file_ids.every(isId)) {
        throw new Error("file_ids must be an array of positive integers");
      }
      const history = Array.isArray(data.history) ? data.history : [];
      const cleanHistory = history.filter(
        (t): t is ChatTurn =>
          isObj(t) && (t.role === "user" || t.role === "assistant") && typeof t.content === "string",
      );
      const documents = (Array.isArray(data.documents) ? data.documents : []).filter(
        (d): d is DocumentOverview =>
          isObj(d) && isId(d.file_id) && isStr(d.file_name) && (d.summary === null || typeof d.summary === "string"),
      );
      return { ...(data as unknown as QueryRequest), history: cleanHistory, documents };
    }
    case "delete":
      if (!isId(data.file_id)) throw new Error("file_id must be a positive integer");
      return data as unknown as DeleteRequest;
    default:
      throw new Error(`Unknown request type '${String(data.type)}'`);
  }
}

export const now = () => new Date().toISOString();
