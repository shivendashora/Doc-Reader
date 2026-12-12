/**
 * DocumentWorker: handles the backend's requests (see protocol.ts).
 *
 *   ingest -> load the uploaded file, chunk it, embed the chunks and store them
 *             in Chroma, publishing an `ingest_status` event at every step
 *   query  -> retrieve the most similar chunks of the user's files and have the
 *             LLM answer, publishing one `query_result`
 *   delete -> remove a file's chunks from Chroma, publishing one `delete_result`
 */
import type { Where } from "chromadb";
import { formatContext, GroqLLM, NOT_COVERED_REPLY, OUT_OF_SCOPE_REPLY, pageNumber } from "./groqLLM.js";
import { IngestionPipeline, StageError } from "./ingestion.js";
import type { Pipeline } from "./pipeline.js";
import {
  now,
  parseRequest,
  type DeleteRequest,
  type DeleteResult,
  type IngestRequest,
  type IngestStage,
  type IngestStatus,
  type PipelineResponse,
  type QueryRequest,
  type QueryResult,
} from "./protocol.js";

const MAX_HISTORY_TURNS = 10;
const DEFAULT_TOP_K = 5;
const MAX_TOP_K = 20;
// Cosine similarity a passage needs to be passed to the LLM. Deliberately low:
// measured on real questions, specific answerable ones score ~0.3-0.5, broad
// ones ("summarise this") score ~0.0-0.1, the same as off-topic questions. So
// similarity only filters noise; the LLM (with the document summaries) decides
// whether a question is in scope.
const MIN_RELEVANCE = Number(process.env.MIN_RELEVANCE ?? 0.2);
const EXCERPT_CHARS = 400;
// How much of a new document the summary sees: evenly spaced chunks up to this size.
const SUMMARY_SAMPLE_CHARS = 12_000;

/** Evenly spaced chunks from the whole document, so long files are summarised end to end. */
function sampleForSummary(chunks: { pageContent: string }[], maxChars = SUMMARY_SAMPLE_CHARS): string {
  if (chunks.length === 0) return "";
  const perChunk = 1000;
  const count = Math.max(1, Math.min(chunks.length, Math.floor(maxChars / perChunk)));
  const step = chunks.length / count;
  const picked: string[] = [];
  for (let i = 0; i < count; i++) picked.push(chunks[Math.floor(i * step)]!.pageContent.slice(0, perChunk));
  return picked.join("\n\n---\n\n");
}

const excerptOf = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS).trimEnd()}…` : flat;
};

type Publish = (message: PipelineResponse) => Promise<unknown>;

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class DocumentWorker {
  private readonly llm: GroqLLM | null;
  private readonly llmError: string | null = null;
  private readonly ingestion: IngestionPipeline;
  // Ingestion is CPU and memory heavy: run one file at a time, queries keep flowing.
  private ingestQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly pipeline: Pipeline,
    private readonly publish: Publish,
  ) {
    this.ingestion = new IngestionPipeline(pipeline);
    try {
      this.llm = new GroqLLM();
    } catch (e) {
      // Ingestion still works without an LLM; queries report this error.
      this.llm = null;
      this.llmError = errorMessage(e);
      console.warn(`[worker] LLM unavailable, queries will fail: ${this.llmError}`);
    }
  }

  /** The steps every uploaded document goes through, in order. */
  get ingestionSteps(): string[] {
    return ["received", ...this.ingestion.stageNames, "completed"];
  }

  /** True when questions can be answered (GROQ_API_KEY is set). */
  get canAnswer(): boolean {
    return this.llm !== null;
  }

  /** Entry point for every message on the requests channel. */
  async handle(data: unknown): Promise<void> {
    let request;
    try {
      request = parseRequest(data);
    } catch (e) {
      console.error(`[worker] Ignoring malformed request: ${errorMessage(e)} :: ${JSON.stringify(data)}`);
      return;
    }

    switch (request.type) {
      case "ingest": {
        const job = this.ingestQueue.then(() => this.ingest(request));
        this.ingestQueue = job.catch(() => {});
        return job;
      }
      case "query":
        await this.publish(await this.query(request));
        return;
      case "delete":
        await this.publish(await this.delete(request));
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Ingest: the document goes through IngestionPipeline's steps in order
  // -------------------------------------------------------------------------
  private async ingest(req: IngestRequest): Promise<void> {
    const tag = `[ingest ${req.request_id} file=${req.file_id} user=${req.user_id}]`;
    const status = async (stage: IngestStage, message: string, extra: Partial<IngestStatus> = {}) => {
      console.log(`${tag} ${stage}: ${message}`);
      await this.publish({
        type: "ingest_status",
        request_id: req.request_id,
        user_id: req.user_id,
        file_id: req.file_id,
        stage,
        message,
        timestamp: now(),
        ...extra,
      });
    };

    const started = Date.now();
    try {
      await status("received", `Received '${req.file_name}' (${req.file_type}, ${req.size_bytes} bytes)`);
      const job = await this.ingestion.run(req, status);

      // A short overview so people know what's in documents they didn't write.
      // Optional: a failure here never fails the upload.
      let overview: { summary?: string; suggested_questions?: string[] } = {};
      if (this.llm) {
        try {
          await status("storing", "Writing a short summary");
          const result = await this.llm.describeDocument(req.file_name, sampleForSummary(job.chunks));
          if (result) overview = { summary: result.summary, suggested_questions: result.questions };
        } catch (e) {
          console.warn(`${tag} summary skipped: ${errorMessage(e)}`);
        }
      }

      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      await status("completed", `Indexed ${job.chunks.length} chunk(s) from ${job.pages.length} page(s) in ${seconds}s`, {
        page_count: job.pages.length,
        chunk_count: job.chunks.length,
        ...overview,
      });
    } catch (e) {
      const stage = e instanceof StageError ? e.stage : "received";
      console.error(`${tag} failed at ${stage}:`, e instanceof StageError ? e.cause : e);
      await status("failed", `Ingestion failed at the ${stage} step`, { error: errorMessage(e) }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // Query
  // -------------------------------------------------------------------------
  private async query(req: QueryRequest): Promise<QueryResult> {
    const tag = `[query ${req.request_id} user=${req.user_id} conversation=${req.conversation_id}]`;
    const result = (fields: Partial<QueryResult>): QueryResult => ({
      type: "query_result",
      request_id: req.request_id,
      user_id: req.user_id,
      conversation_id: req.conversation_id,
      status: "ok",
      answer: "",
      sources: [],
      timestamp: now(),
      ...fields,
    });

    console.log(`${tag} question=${JSON.stringify(req.question)} files=[${req.file_ids.join(",")}]`);
    try {
      if (req.file_ids.length === 0) {
        return result({ answer: "There are no processed documents to search yet. Upload a document first." });
      }

      const topK = Math.min(Math.max(Math.trunc(req.top_k ?? DEFAULT_TOP_K), 1), MAX_TOP_K);
      const where: Where = {
        $and: [{ user_id: { $eq: req.user_id } }, { file_id: { $in: req.file_ids } }],
      };
      const hits = await this.pipeline.retriever.retrieve(req.question.trim(), topK, MIN_RELEVANCE, where);
      const overviews = (req.documents ?? []).filter((d) => req.file_ids.includes(d.file_id) && d.summary);
      if (hits.length === 0 && overviews.length === 0) {
        console.log(`${tag} no chunks above relevance ${MIN_RELEVANCE} and no summaries`);
        return result({
          answer: "I couldn't find anything about that in your documents. I can only answer questions about what they contain.",
        });
      }

      const sources = hits.map((h) => ({
        file_id: typeof h.metadata.file_id === "number" ? h.metadata.file_id : null,
        file_name: String(h.metadata.file_name ?? h.metadata.source ?? "unknown"),
        page: pageNumber(h.metadata),
        score: Number(h.similarityScore.toFixed(3)),
        excerpt: excerptOf(h.content),
      }));
      console.log(`${tag} retrieved: ${sources.map((s) => `${s.file_name} p.${s.page ?? "?"} (${s.score})`).join("; ")}`);
      if (!this.llm) return result({ status: "error", error: `LLM is not configured: ${this.llmError}`, sources });

      const context = [
        overviews.length
          ? `Document overviews:\n${overviews.map((d) => `[${d.file_name}] ${d.summary}`).join("\n")}`
          : "",
        hits.length ? `Passages:\n${formatContext(hits)}` : "Passages: none of the passages matched this question.",
      ]
        .filter(Boolean)
        .join("\n\n");
      const answer = await this.llm.answerWithHistory(req.question.trim(), context, req.history.slice(-MAX_HISTORY_TURNS));
      // A refusal or "not covered" didn't use the passages: showing them as sources would mislead.
      const usedNoPassages = [OUT_OF_SCOPE_REPLY, NOT_COVERED_REPLY].some((reply) => answer.trim().startsWith(reply));
      console.log(`${tag} answered from ${hits.length} chunk(s)${usedNoPassages ? " (refused / not covered)" : ""}`);
      // Answered from the summaries alone (e.g. "what is this document about?"): cite those.
      const summarySources = overviews.map((d) => ({
        file_id: d.file_id,
        file_name: d.file_name,
        page: null,
        score: 0,
        excerpt: `Summary: ${d.summary}`,
      }));
      return result({ answer, sources: usedNoPassages ? [] : hits.length ? sources : summarySources });
    } catch (e) {
      console.error(`${tag} failed:`, e);
      return result({ status: "error", error: errorMessage(e) });
    }
  }

  // -------------------------------------------------------------------------
  // Delete
  // -------------------------------------------------------------------------
  private async delete(req: DeleteRequest): Promise<DeleteResult> {
    const tag = `[delete ${req.request_id} file=${req.file_id} user=${req.user_id}]`;
    try {
      const deleted = await this.pipeline.vectorStore.deleteWhere({
        $and: [{ user_id: { $eq: req.user_id } }, { file_id: { $eq: req.file_id } }],
      });
      console.log(`${tag} removed ${deleted} chunk(s)`);
      return { type: "delete_result", request_id: req.request_id, user_id: req.user_id, file_id: req.file_id, deleted, timestamp: now() };
    } catch (e) {
      console.error(`${tag} failed:`, e);
      return {
        type: "delete_result",
        request_id: req.request_id,
        user_id: req.user_id,
        file_id: req.file_id,
        deleted: 0,
        error: errorMessage(e),
        timestamp: now(),
      };
    }
  }
}
