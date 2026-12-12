import { splitDocuments } from "./chunking.js";
import { config } from "./config.js";
import { structureDocuments } from "./documentLoader.js";
import { EmbeddingManager } from "./embeddingManager.js";
import { formatContext, GroqLLM, pageNumber } from "./groqLLM.js";
import { RAGRetriever } from "./ragRetriever.js";
import { VectorStore } from "./vectorStore.js";

export interface Pipeline {
  embeddingManager: EmbeddingManager;
  vectorStore: VectorStore;
  retriever: RAGRetriever;
}

export interface Answer {
  question: string;
  answer: string;
  sources: { source: string; page: number | null; score: number }[];
}

/** Wire up the embedding model, Chroma collection and retriever. */
export async function createPipeline(collectionName: string = config.collectionName): Promise<Pipeline> {
  const embeddingManager = new EmbeddingManager();
  const vectorStore = await new VectorStore(embeddingManager, collectionName).initialize();
  const retriever = new RAGRetriever(vectorStore, embeddingManager);
  return { embeddingManager, vectorStore, retriever };
}

/** Load the PDFs, embed them (whole pages by default, or chunks) and store them. */
export async function ingestDocuments(
  { embeddingManager, vectorStore }: Pipeline,
  { useChunks = false }: { useChunks?: boolean } = {},
): Promise<number> {
  const pages = await structureDocuments(config.dataDir);
  if (pages.length === 0) {
    console.warn(`No PDFs found under ${config.dataDir}; nothing to ingest.`);
    return 0;
  }
  const docs = useChunks ? await splitDocuments(pages) : pages;
  const embeddings = await embeddingManager.generateEmbeddings(docs.map((d) => d.pageContent));
  await vectorStore.addDocuments(docs, embeddings);
  return docs.length;
}

/** Only ingest when the collection is empty, so re-runs never duplicate documents. */
export async function ensureIngested(p: Pipeline): Promise<void> {
  if ((await p.vectorStore.count()) === 0) await ingestDocuments(p);
}

/** Retrieve context for a question and have the LLM answer it. Null if nothing relevant. */
export async function answerQuestion(
  { retriever }: Pipeline,
  llm: GroqLLM,
  question: string,
  topK = 5,
): Promise<Answer | null> {
  const results = await retriever.retrieve(question, topK);
  if (results.length === 0) return null;

  const answer = await llm.generateResponse(question, formatContext(results));
  return {
    question,
    answer,
    sources: results.map((r) => ({
      source: String(r.metadata.source ?? "unknown"),
      page: pageNumber(r.metadata),
      score: Number(r.similarityScore.toFixed(3)),
    })),
  };
}
