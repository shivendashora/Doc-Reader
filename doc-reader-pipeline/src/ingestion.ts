/**
 * Ingestion as an ordered list of steps. Every uploaded document goes through
 * them one after another, each step reading what the previous one produced:
 *
 *   1. LoadStep   file on disk   -> pages        (text per page)
 *   2. ChunkStep  pages          -> chunks       (overlapping text chunks)
 *   3. EmbedStep  chunks         -> embeddings   (one vector per chunk)
 *   4. StoreStep  chunks+vectors -> Chroma       (replacing the file's old chunks)
 *
 * Each step reports progress through `report`, which the worker turns into
 * `ingest_status` messages for the backend. A failure is wrapped in a
 * StageError naming the step it happened in.
 */
import path from "node:path";
import type { Where } from "chromadb";
import { splitDocuments } from "./chunking.js";
import { config } from "./config.js";
import { loadFile } from "./documentLoader.js";
import type { EmbeddingManager } from "./embeddingManager.js";
import type { Pipeline } from "./pipeline.js";
import type { IngestRequest, IngestStage, IngestStatus } from "./protocol.js";
import type { Document } from "./types.js";
import type { VectorStore } from "./vectorStore.js";

/** The document as it moves through the steps; each step fills in its part. */
export interface IngestJob {
  readonly request: IngestRequest;
  filePath: string;
  pages: Document[];
  chunks: Document[];
  embeddings: number[][];
  replacedChunks: number;
}

export type StageReporter = (stage: IngestStage, message: string, extra?: Partial<IngestStatus>) => Promise<void>;

export interface IngestStep {
  readonly stage: IngestStage;
  run(job: IngestJob, report: StageReporter): Promise<void>;
}

/** Thrown when a step fails; `stage` says which one. */
export class StageError extends Error {
  constructor(
    readonly stage: IngestStage,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "StageError";
  }
}

const fileFilter = (req: IngestRequest): Where => ({
  $and: [{ user_id: { $eq: req.user_id } }, { file_id: { $eq: req.file_id } }],
});

// ---------------------------------------------------------------------------
// Step 1: load
// ---------------------------------------------------------------------------
export class LoadStep implements IngestStep {
  readonly stage = "loading" as const;

  constructor(private readonly uploadsRoot: string = config.uploadsRoot) {}

  async run(job: IngestJob, report: StageReporter): Promise<void> {
    const req = job.request;
    job.filePath = this.resolveUploadPath(req.file_path);
    await report(this.stage, `Loading '${req.file_name}'`);

    const meta = { user_id: req.user_id, file_id: req.file_id, file_name: req.file_name };
    job.pages = await loadFile(job.filePath, req.file_type, meta);
    if (job.pages.length === 0) {
      throw new Error("No text could be extracted from the file (a scanned PDF needs OCR, which is not supported)");
    }
    await report(this.stage, `Loaded ${job.pages.length} page(s)`, { page_count: job.pages.length });
  }

  /** The backend sends absolute paths; only read files inside the upload folder. */
  private resolveUploadPath(filePath: string): string {
    const resolved = path.resolve(filePath);
    const rel = path.relative(this.uploadsRoot, resolved);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Refusing to read ${resolved}: it is outside UPLOADS_ROOT (${this.uploadsRoot})`);
    }
    return resolved;
  }
}

// ---------------------------------------------------------------------------
// Step 2: chunk
// ---------------------------------------------------------------------------
export class ChunkStep implements IngestStep {
  readonly stage = "chunking" as const;

  constructor(
    private readonly chunkSize: number = config.chunkSize,
    private readonly chunkOverlap: number = config.chunkOverlap,
  ) {}

  async run(job: IngestJob, report: StageReporter): Promise<void> {
    await report(this.stage, `Splitting into ${this.chunkSize}-character chunks`);
    job.chunks = await splitDocuments(job.pages, this.chunkSize, this.chunkOverlap);
    await report(this.stage, `Created ${job.chunks.length} chunk(s)`, {
      page_count: job.pages.length,
      chunk_count: job.chunks.length,
    });
  }
}

// ---------------------------------------------------------------------------
// Step 3: embed
// ---------------------------------------------------------------------------
export class EmbedStep implements IngestStep {
  readonly stage = "embedding" as const;

  constructor(private readonly embeddingManager: EmbeddingManager) {}

  async run(job: IngestJob, report: StageReporter): Promise<void> {
    const total = job.chunks.length;
    await report(this.stage, `Generating embeddings for ${total} chunk(s)`, { progress: { done: 0, total } });
    job.embeddings = await this.embeddingManager.generateEmbeddings(
      job.chunks.map((c) => c.pageContent),
      (done, all) => report(this.stage, `Embedded ${done}/${all} chunk(s)`, { progress: { done, total: all } }),
    );
  }
}

// ---------------------------------------------------------------------------
// Step 4: store
// ---------------------------------------------------------------------------
export class StoreStep implements IngestStep {
  readonly stage = "storing" as const;

  constructor(private readonly vectorStore: VectorStore) {}

  async run(job: IngestJob, report: StageReporter): Promise<void> {
    const req = job.request;
    // Re-ingesting a file replaces its old chunks instead of duplicating them.
    job.replacedChunks = await this.vectorStore.deleteWhere(fileFilter(req));
    await report(
      this.stage,
      `Storing ${job.chunks.length} chunk(s) in '${this.vectorStore.collectionName}'` +
        (job.replacedChunks ? ` (replacing ${job.replacedChunks} old chunk(s))` : ""),
    );
    const ids = job.chunks.map((_, i) => `u${req.user_id}_f${req.file_id}_c${i}`);
    await this.vectorStore.addDocuments(job.chunks, job.embeddings, ids);
  }
}

// ---------------------------------------------------------------------------
// The pipeline: run the steps in order
// ---------------------------------------------------------------------------
export class IngestionPipeline {
  readonly steps: readonly IngestStep[];

  constructor(pipeline: Pipeline) {
    this.steps = [
      new LoadStep(),
      new ChunkStep(),
      new EmbedStep(pipeline.embeddingManager),
      new StoreStep(pipeline.vectorStore),
    ];
  }

  get stageNames(): IngestStage[] {
    return this.steps.map((s) => s.stage);
  }

  /** Pass one document through every step. Throws StageError on the first failure. */
  async run(request: IngestRequest, report: StageReporter): Promise<IngestJob> {
    const job: IngestJob = { request, filePath: "", pages: [], chunks: [], embeddings: [], replacedChunks: 0 };
    const tag = `[ingest ${request.request_id} file=${request.file_id}]`;

    for (const [i, step] of this.steps.entries()) {
      console.log(`${tag} -- step ${i + 1}/${this.steps.length}: ${step.stage}`);
      try {
        await step.run(job, report);
      } catch (e) {
        throw new StageError(step.stage, e);
      }
    }
    return job;
  }
}
