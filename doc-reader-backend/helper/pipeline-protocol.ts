/**
 * Messages exchanged with doc-reader-pipeline over Redis pub/sub.
 * Keep in step with doc-reader-pipeline/src/protocol.ts.
 *
 *   backend  --PUBLISH doc-reader:requests-->   pipeline   (IngestRequest | QueryRequest | DeleteRequest)
 *   backend  <--PUBLISH doc-reader:responses--  pipeline   (IngestStatus | QueryResult | DeleteResult)
 *
 * Every request carries a `request_id`; every response echoes it.
 */

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface IngestRequest {
  type: "ingest";
  request_id: string;
  user_id: number;
  file_id: number;
  file_name: string;
  file_path: string; // absolute path on disk
  file_type: string;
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
  file_ids: number[];
  history: ChatTurn[];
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

export type IngestStage = "received" | "loading" | "chunking" | "embedding" | "storing" | "completed" | "failed";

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

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Narrow a decoded message to a known response, or null. */
export function asPipelineResponse(data: unknown): PipelineResponse | null {
  if (!isObj(data) || typeof data.request_id !== "string" || !Number.isInteger(data.user_id)) return null;
  if (data.type === "ingest_status" || data.type === "query_result" || data.type === "delete_result") {
    return data as unknown as PipelineResponse;
  }
  return null;
}
