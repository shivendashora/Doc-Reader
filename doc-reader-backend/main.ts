import "dotenv/config";
import http from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { ZodError } from "zod";
import { initDb } from "./helper/database.js";
import {
  HttpError,
  authenticateUser,
  buildTokenResponse,
  createUser,
  loginFormSchema,
  requireAuth,
  toUserOut,
  userCreateSchema,
} from "./helper/auth-helper.js";
import {
  applyIngestStatus,
  backfillContentHashes,
  confirmVectorDelete,
  deleteUserFile,
  getUploadedFileById,
  getUserFile,
  handleUpload,
  listUserFiles,
  requestIngest,
  requestVectorDelete,
  retryPendingVectorDeletes,
  supersedePreviousVersion,
  toUploadedFileOut,
  uploadDocument,
} from "./helper/file-upload-helper.js";
import {
  deleteUserConversation,
  getUserConversation,
  handleClientMessage,
  handleQueryResult,
  listConversations,
  listMessages,
  toChatMessageOut,
  toConversationOut,
} from "./helper/chat-helper.js";
import { pipeline } from "./helper/pipeline-client.js";
import type { PipelineResponse } from "./helper/pipeline-protocol.js";
import { attachWebSocketServer, notifyUser } from "./helper/websocket.js";

initDb();
await backfillContentHashes();

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false })); // OAuth2 login form

const authRouter = express.Router();

authRouter.post("/signup", async (req, res) => {
  const data = userCreateSchema.parse(req.body);
  const user = await createUser(data);
  res.status(201).json(toUserOut(user));
});

authRouter.post("/login", async (req, res) => {
  const form = loginFormSchema.parse(req.body);
  // OAuth2 password flow: the email is sent in the form's "username" field.
  const user = await authenticateUser(form.username, form.password);
  if (!user) {
    throw new HttpError(401, "Incorrect email or password", { "WWW-Authenticate": "Bearer" });
  }
  res.json(buildTokenResponse(user));
});

authRouter.get("/me", requireAuth, (req, res) => {
  res.json(toUserOut(req.user!));
});

app.use("/auth", authRouter);

// Documents: all routes need a logged-in user.
const filesRouter = express.Router();
filesRouter.use(requireAuth);

// Saves the file, then asks the pipeline to process it. Progress arrives as
// ingest_status events over the WebSocket; GET /files/:id shows the status too.
// Re-uploading a file the user already has (same bytes) reuses the stored copy:
// 200 with "reused": true, and it is only processed again if it had failed.
// A new version of a document (same name, or ?replaces=<file id>) replaces the
// old one as soon as it is ready; until then the old version stays searchable.
filesRouter.post("/upload", uploadDocument, async (req, res) => {
  const replaces = typeof req.query.replaces === "string" ? parseFileId(req.query.replaces) : undefined;
  const { row, reused } = await handleUpload(req.user!.id, req.file, replaces);
  res.status(reused ? 200 : 201).json({ ...toUploadedFileOut(row), reused });
});

// Process a file again (e.g. it failed because the pipeline was down).
filesRouter.post("/:id/ingest", async (req, res) => {
  const row = getUserFile(req.user!.id, parseFileId(req.params.id));
  if (row.status === "pending" || row.status === "processing") {
    throw new HttpError(409, "This file is already being processed");
  }
  res.status(202).json(toUploadedFileOut(await requestIngest(row)));
});

filesRouter.get("/", (req, res) => {
  res.json(listUserFiles(req.user!.id).map(toUploadedFileOut));
});

filesRouter.get("/:id", (req, res) => {
  res.json(toUploadedFileOut(getUserFile(req.user!.id, parseFileId(req.params.id))));
});

filesRouter.delete("/:id", async (req, res) => {
  // Deleting means gone: the file, its chunks and any answers built from it.
  const row = deleteUserFile(req.user!.id, parseFileId(req.params.id), { redactAnswers: true });
  await requestVectorDelete(row);
  res.status(204).end();
});

function parseFileId(raw: string): number {
  return parseId(raw, "File not found");
}

function parseId(raw: string, notFound: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(404, notFound);
  return id;
}

app.use("/files", filesRouter);

// Chat history: questions are asked over the WebSocket (/ws); these read it back.
const chatsRouter = express.Router();
chatsRouter.use(requireAuth);

chatsRouter.get("/", (req, res) => {
  res.json(listConversations(req.user!.id).map(toConversationOut));
});

chatsRouter.get("/:id/messages", (req, res) => {
  const conversation = getUserConversation(req.user!.id, parseId(req.params.id, "Conversation not found"));
  res.json(listMessages(conversation.id).map(toChatMessageOut));
});

chatsRouter.delete("/:id", (req, res) => {
  deleteUserConversation(req.user!.id, parseId(req.params.id, "Conversation not found"));
  res.status(204).end();
});

app.use("/chats", chatsRouter);

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Express 5 forwards thrown/rejected errors here.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.set(err.headers).status(err.status).json({ detail: err.detail });
    return;
  }
  if (err instanceof ZodError) {
    res.status(422).json({
      detail: err.issues.map((i) => ({ loc: ["body", ...i.path], msg: i.message, type: i.code })),
    });
    return;
  }
  // Malformed JSON / form body (body-parser sets type "entity.parse.failed").
  if ((err as { type?: string }).type === "entity.parse.failed") {
    res.status(400).json({ detail: "Request body is not valid JSON" });
    return;
  }
  console.error(err);
  res.status(500).json({ detail: "Internal Server Error" });
});

// ---------------------------------------------------------------------------
// Pipeline responses (Redis) -> database + WebSocket
// ---------------------------------------------------------------------------
pipeline.onResponse((response: PipelineResponse) => {
  switch (response.type) {
    case "ingest_status": {
      const progress = response.progress ? ` [${response.progress.done}/${response.progress.total}]` : "";
      console.log(
        `[pipeline] <- ingest file=${response.file_id} user=${response.user_id} ${response.stage}${progress}: ` +
          (response.error ?? response.message),
      );
      const row = applyIngestStatus(response);
      if (!row) {
        console.warn(`[pipeline] stale ingest event ${response.request_id} for file=${response.file_id}; ignored`);
        // Deleted while it was being processed: the pipeline has just stored its chunks, remove them.
        if (response.stage === "completed" && !getUploadedFileById(response.file_id)) {
          void requestVectorDelete({ id: response.file_id, user_id: response.user_id });
        }
        return;
      }
      notifyUser(row.user_id, {
        type: "ingest_status",
        file: toUploadedFileOut(row),
        stage: response.stage,
        message: response.message,
        ...(response.progress ? { progress: response.progress } : {}),
        ...(response.error ? { error: response.error } : {}),
      });
      // A new version is ready: the old one goes, so answers only come from the newest.
      void supersedePreviousVersion(row).then((removed) => {
        for (const old of removed) {
          notifyUser(row.user_id, { type: "file_removed", file_id: old.id, replaced_by: row.id });
        }
      });
      return;
    }
    case "query_result":
      handleQueryResult(response);
      return;
    case "delete_result":
      console.log(
        `[pipeline] <- delete file=${response.file_id} user=${response.user_id}: ` +
          (response.error ? `failed: ${response.error}` : `removed ${response.deleted} chunk(s)`),
      );
      confirmVectorDelete(response.file_id, response.error);
      return;
  }
});

const PORT = Number(process.env.PORT ?? 8000);
const server = http.createServer(app);
attachWebSocketServer(server, handleClientMessage);

await pipeline.connect();
// Finish deletes the pipeline missed (it was down); keep retrying until they are confirmed.
void retryPendingVectorDeletes();
const retryTimer = setInterval(() => void retryPendingVectorDeletes(), 60_000);
server.listen(PORT, () => {
  console.log(`Doc Reader API listening on http://localhost:${PORT} (WebSocket: ws://localhost:${PORT}/ws)`);
});

const shutdown = async () => {
  clearInterval(retryTimer);
  server.close();
  await pipeline.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);