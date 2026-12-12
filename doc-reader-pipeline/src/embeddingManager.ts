import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import type { EmbeddingFunction } from "chromadb";
import { config } from "./config.js";

// HF_HUB_OFFLINE=1: use only the locally cached model, skip Hugging Face network checks.
if (process.env.HF_HUB_OFFLINE === "1") env.allowRemoteModels = false;

// pipeline()'s overloads are too complex for tsc to resolve cheaply; pin the one we use.
const createExtractor = pipeline as unknown as (
  task: "feature-extraction",
  model: string,
  options?: { dtype?: string },
) => Promise<FeatureExtractionPipeline>;

/**
 * Generates sentence embeddings locally with Transformers.js.
 * Mean pooling + L2 normalisation, exactly like sentence-transformers' MiniLM,
 * so vectors are unit length. Also usable as Chroma's embedding function.
 */
export class EmbeddingManager implements EmbeddingFunction {
  private extractor: FeatureExtractionPipeline | null = null;
  private loading: Promise<FeatureExtractionPipeline> | null = null;
  dimension: number | null = null;

  constructor(
    readonly modelName: string = config.embeddingModel,
    private readonly batchSize = 32,
  ) {}

  /** Load the model (downloaded and cached on first use). Safe to call more than once. */
  async load(): Promise<FeatureExtractionPipeline> {
    if (this.extractor) return this.extractor;
    this.loading ??= (async () => {
      console.log(`Loading embedding model: ${this.modelName}`);
      try {
        const extractor = await createExtractor("feature-extraction", this.modelName, { dtype: "fp32" });
        this.extractor = extractor;
        return extractor;
      } catch (e) {
        this.loading = null;
        console.error(`Error loading model ${this.modelName}: ${e instanceof Error ? e.message : e}`);
        throw e;
      }
    })();
    return this.loading;
  }

  /** `onProgress(done, total)` is called after each batch. */
  async generateEmbeddings(
    texts: string[],
    onProgress?: (done: number, total: number) => void | Promise<void>,
  ): Promise<number[][]> {
    const extractor = await this.load();
    const showProgress = texts.length > this.batchSize;
    if (showProgress) console.log(`Generating embeddings for ${texts.length} texts...`);

    const embeddings: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const output = await extractor(batch, { pooling: "mean", normalize: true });
      embeddings.push(...(output.tolist() as number[][]));
      const done = Math.min(start + this.batchSize, texts.length);
      if (showProgress) console.log(`  ${done}/${texts.length}`);
      await onProgress?.(done, texts.length);
    }

    this.dimension = embeddings[0]?.length ?? this.dimension;
    if (showProgress) console.log(`Generated embeddings with shape: [${embeddings.length}, ${this.dimension}]`);
    return embeddings;
  }

  /** Chroma EmbeddingFunction interface. */
  generate(texts: string[]): Promise<number[][]> {
    return this.generateEmbeddings(texts);
  }
}
