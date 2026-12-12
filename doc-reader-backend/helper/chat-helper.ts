// Chat: conversations and messages in SQLite, questions sent to the pipeline,
// answers stored and pushed to the user's WebSocket connections.
//
// Client -> server (WebSocket, JSON):
//   {"type": "query", "question": "...", "conversation_id"?: 1, "file_ids"?: [3, 4], "client_id"?: "abc"}
//   {"type": "ping"}
// Server -> client:
//   {"type": "connected", "user": {...}}
//   {"type": "query_accepted", "client_id", "request_id", "conversation_id", "message": {...user message}}
//   {"type": "answer", "request_id", "conversation_id", "message": {...assistant message}}
//   {"type": "ingest_status", "file": {...file}, "stage", "message", "progress"?}
//   {"type": "error", "detail", "client_id"?}
//   {"type": "pong"}
import "dotenv/config";
import crypto from "node:crypto";
import { z } from "zod";
import { HttpError, toIsoUtc } from "./auth-helper.js";
import { db, type ChatMessageRow, type ConversationRow, type UserRow } from "./database.js";
import { listReadyFileIds } from "./file-upload-helper.js";
import { pipeline, PipelineUnavailableError } from "./pipeline-client.js";
import type { ChatTurn, DocumentOverview, QueryResult, Source } from "./pipeline-protocol.js";
import { notifyUser } from "./websocket.js";

const QUERY_TIMEOUT_MS = Number(process.env.QUERY_TIMEOUT_SECONDS ?? 120) * 1000;
const HISTORY_MESSAGES = 10;
const TITLE_LENGTH = 80;

// ---------------------------------------------------------------------------
// Schemas and output shapes
// ---------------------------------------------------------------------------
const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("query"),
    question: z.string().trim().min(1).max(4000),
    conversation_id: z.number().int().positive().optional(),
    file_ids: z.array(z.number().int().positive()).max(100).optional(),
    client_id: z.string().max(100).optional(), // echoed back so the client can match replies
  }),
  z.object({ type: z.literal("ping") }),
]);
type ClientQuery = Extract<z.infer<typeof clientMessageSchema>, { type: "query" }>;

export interface ConversationOut {
  id: number;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessageOut {
  id: number;
  conversation_id: number;
  role: "user" | "assistant";
  content: string;
  status: "complete" | "error";
  request_id: string;
  sources: Source[];
  file_ids: number[];
  error: string | null;
  created_at: string;
}

export const toConversationOut = (row: ConversationRow): ConversationOut => ({
  id: row.id,
  title: row.title,
  created_at: toIsoUtc(row.created_at),
  updated_at: toIsoUtc(row.updated_at),
});

export const toChatMessageOut = (row: ChatMessageRow): ChatMessageOut => ({
  id: row.id,
  conversation_id: row.conversation_id,
  role: row.role,
  content: row.content,
  status: row.status,
  request_id: row.request_id,
  sources: row.sources ? (JSON.parse(row.sources) as Source[]) : [],
  file_ids: row.file_ids ? (JSON.parse(row.file_ids) as number[]) : [],
  error: row.error,
  created_at: toIsoUtc(row.created_at),
});

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
export function listConversations(userId: number): ConversationRow[] {
  return db
    .prepare("SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, id DESC")
    .all(userId) as ConversationRow[];
}

/** A user's conversation, or 404 (also when it belongs to someone else). */
export function getUserConversation(userId: number, conversationId: number): ConversationRow {
  const row = db
    .prepare("SELECT * FROM conversations WHERE id = ? AND user_id = ?")
    .get(conversationId, userId) as ConversationRow | undefined;
  if (!row) throw new HttpError(404, "Conversation not found");
  return row;
}

export function listMessages(conversationId: number): ChatMessageRow[] {
  return db
    .prepare("SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY id ASC")
    .all(conversationId) as ChatMessageRow[];
}

export function deleteUserConversation(userId: number, conversationId: number): void {
  const row = getUserConversation(userId, conversationId);
  db.prepare("DELETE FROM conversations WHERE id = ?").run(row.id);
}

function createConversation(userId: number, firstQuestion: string): ConversationRow {
  const title = firstQuestion.length > TITLE_LENGTH ? `${firstQuestion.slice(0, TITLE_LENGTH - 1)}…` : firstQuestion;
  const result = db.prepare("INSERT INTO conversations (user_id, title) VALUES (?, ?)").run(userId, title);
  return db.prepare("SELECT * FROM conversations WHERE id = ?").get(result.lastInsertRowid) as ConversationRow;
}

/** The last few completed turns before a question, oldest first, as LLM chat history. */
function recentHistory(conversationId: number): ChatTurn[] {
  const rows = db
    .prepare(
      `SELECT role, content FROM chat_messages
        WHERE conversation_id = ? AND status = 'complete'
        ORDER BY id DESC LIMIT ?`,
    )
    .all(conversationId, HISTORY_MESSAGES) as ChatTurn[];
  return rows.reverse();
}

function insertMessage(fields: {
  conversation_id: number;
  role: "user" | "assistant";
  content: string;
  request_id: string;
  status?: "complete" | "error";
  sources?: Source[];
  file_ids?: number[];
  error?: string | null;
}): ChatMessageRow | null {
  const result = db
    .prepare(
      `INSERT INTO chat_messages (conversation_id, role, content, status, request_id, sources, file_ids, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (request_id, role) DO NOTHING`,
    )
    .run(
      fields.conversation_id,
      fields.role,
      fields.content,
      fields.status ?? "complete",
      fields.request_id,
      fields.sources ? JSON.stringify(fields.sources) : null,
      fields.file_ids ? JSON.stringify(fields.file_ids) : null,
      fields.error ?? null,
    );
  if (result.changes === 0) return null; // this request already has that message
  db.prepare("UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(fields.conversation_id);
  return db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(result.lastInsertRowid) as ChatMessageRow;
}

// ---------------------------------------------------------------------------
// Query flow
// ---------------------------------------------------------------------------
const pendingTimeouts = new Map<string, NodeJS.Timeout>();

/** Handle one message from a WebSocket client (see the protocol at the top). */
export async function handleClientMessage(user: UserRow, raw: unknown): Promise<unknown> {
  const parsed = clientMessageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(
      422,
      parsed.error.issues.map((i) => ({ loc: i.path, msg: i.message })),
    );
  }
  const message = parsed.data;
  if (message.type === "ping") return { type: "pong" };
  return startQuery(user, message);
}

/** Store the question, send it to the pipeline and acknowledge it; the answer arrives later. */
async function startQuery(user: UserRow, query: ClientQuery): Promise<unknown> {
  const fileIds = resolveFileIds(user.id, query.file_ids);
  const conversation = query.conversation_id
    ? getUserConversation(user.id, query.conversation_id)
    : createConversation(user.id, query.question);

  const requestId = crypto.randomUUID();
  const history = recentHistory(conversation.id); // read before the new question is stored
  const userMessage = insertMessage({
    conversation_id: conversation.id,
    role: "user",
    content: query.question,
    request_id: requestId,
    file_ids: fileIds,
  })!;
  console.log(
    `[chat] user=${user.id} conversation=${conversation.id} request=${requestId} ` +
      `files=[${fileIds.join(",")}] question=${JSON.stringify(query.question)}`,
  );

  const accepted = {
    type: "query_accepted",
    client_id: query.client_id ?? null,
    request_id: requestId,
    conversation_id: conversation.id,
    message: toChatMessageOut(userMessage),
  };

  try {
    await pipeline.send({
      type: "query",
      request_id: requestId,
      user_id: user.id,
      conversation_id: conversation.id,
      question: query.question,
      file_ids: fileIds,
      history,
      documents: documentOverviews(user.id, fileIds),
    });
  } catch (err) {
    const detail = err instanceof PipelineUnavailableError ? err.message : "Could not reach the document pipeline.";
    if (!(err instanceof PipelineUnavailableError)) console.error(`[chat] request=${requestId} send failed:`, err);
    // Acknowledge first so the client has the question, then deliver the failure as the answer.
    setImmediate(() => failQuery(user.id, conversation.id, requestId, detail));
    return accepted;
  }

  pendingTimeouts.set(
    requestId,
    setTimeout(
      () => failQuery(user.id, conversation.id, requestId, `No answer from the pipeline within ${QUERY_TIMEOUT_MS / 1000}s.`),
      QUERY_TIMEOUT_MS,
    ),
  );
  return accepted;
}

/** Files to search: the requested ones (must be the user's and ready), or all the user's ready files. */
function resolveFileIds(userId: number, requested: number[] | undefined): number[] {
  const ready = listReadyFileIds(userId);
  if (!requested || requested.length === 0) {
    if (ready.length === 0) {
      throw new HttpError(409, "None of your documents are ready yet. Upload one and wait for it to be processed.");
    }
    return ready;
  }
  const readySet = new Set(ready);
  const notReady = [...new Set(requested)].filter((id) => !readySet.has(id));
  if (notReady.length) {
    throw new HttpError(400, `These files were not found or are not processed yet: ${notReady.join(", ")}`);
  }
  return [...new Set(requested)];
}

/** Name and summary of each searched file (lets the LLM answer "what is this document about?"). */
function documentOverviews(userId: number, fileIds: number[]): DocumentOverview[] {
  if (fileIds.length === 0) return [];
  return db
    .prepare(
      `SELECT id AS file_id, original_name AS file_name, summary FROM uploaded_files
        WHERE user_id = ? AND id IN (${fileIds.map(() => "?").join(",")})`,
    )
    .all(userId, ...fileIds) as DocumentOverview[];
}

/** Store an error answer for a request (unless it already has an answer) and tell the user. */
function failQuery(userId: number, conversationId: number, requestId: string, detail: string): void {
  clearTimeout(pendingTimeouts.get(requestId));
  pendingTimeouts.delete(requestId);
  const row = insertMessage({
    conversation_id: conversationId,
    role: "assistant",
    content: "",
    status: "error",
    request_id: requestId,
    error: detail,
  });
  if (!row) return;
  console.warn(`[chat] request=${requestId} failed: ${detail}`);
  notifyUser(userId, { type: "answer", request_id: requestId, conversation_id: conversationId, message: toChatMessageOut(row) });
}

/** A query_result from the pipeline: store the answer and push it to the user. */
export function handleQueryResult(result: QueryResult): void {
  clearTimeout(pendingTimeouts.get(result.request_id));
  pendingTimeouts.delete(result.request_id);

  // Trust the stored question, not the echoed ids: it says which user and conversation asked.
  const question = db
    .prepare(
      `SELECT m.conversation_id, c.user_id FROM chat_messages m
         JOIN conversations c ON c.id = m.conversation_id
        WHERE m.request_id = ? AND m.role = 'user'`,
    )
    .get(result.request_id) as { conversation_id: number; user_id: number } | undefined;
  if (!question || question.user_id !== result.user_id) {
    console.warn(`[chat] Ignoring answer for unknown request ${result.request_id}`);
    return;
  }

  const row = insertMessage({
    conversation_id: question.conversation_id,
    role: "assistant",
    content: result.answer ?? "",
    status: result.status === "ok" ? "complete" : "error",
    request_id: result.request_id,
    sources: Array.isArray(result.sources) ? result.sources : [],
    error: result.status === "ok" ? null : (result.error ?? "Unknown pipeline error"),
  });
  if (!row) {
    console.warn(`[chat] request=${result.request_id} already answered (late reply after timeout?); ignored`);
    return;
  }

  const out = toChatMessageOut(row);
  console.log(
    `[chat] <- answer request=${result.request_id} conversation=${question.conversation_id} status=${result.status}` +
      (out.error ? ` error=${JSON.stringify(out.error)}` : "") +
      `\n${out.content}\n` +
      `   sources: ${out.sources.map((s) => `${s.file_name} p.${s.page ?? "?"} (${s.score})`).join("; ") || "none"}`,
  );
  const delivered = notifyUser(question.user_id, {
    type: "answer",
    request_id: result.request_id,
    conversation_id: question.conversation_id,
    message: out,
  });
  console.log(`[chat] answer delivered to ${delivered} connection(s) of user=${question.user_id}`);
}
