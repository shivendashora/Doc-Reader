import "dotenv/config";
import path from "node:path";

const num = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Settings shared by every part of the pipeline; override any of them in .env. */
export const config = {
  dataDir: process.env.DATA_DIR ?? "./data",
  chromaUrl: process.env.CHROMA_URL ?? "http://localhost:8001",
  collectionName: process.env.CHROMA_COLLECTION ?? "clinic_sops",
  // Collection for documents users upload through the backend (kept apart from the SOP corpus).
  uploadsCollectionName: process.env.CHROMA_UPLOADS_COLLECTION ?? "user_documents",
  // The worker only reads files under this folder (the backend's upload folder).
  uploadsRoot: path.resolve(process.env.UPLOADS_ROOT ?? "../doc-reader-backend/uploads"),
  chunkSize: num(process.env.CHUNK_SIZE, 1000),
  chunkOverlap: num(process.env.CHUNK_OVERLAP, 200),
  // ONNX build of sentence-transformers/all-MiniLM-L6-v2 (same model as the Python pipeline)
  embeddingModel: process.env.EMBEDDING_MODEL ?? "Xenova/all-MiniLM-L6-v2",
  groqModel: process.env.GROQ_MODEL ?? "openai/gpt-oss-20b",
  groqApiKey: process.env.GROQ_API_KEY,
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379/0",
  redisListenChannel: process.env.REDIS_LISTEN_CHANNEL ?? "doc-reader:requests",
  redisPublishChannel: process.env.REDIS_PUBLISH_CHANNEL ?? "doc-reader:responses",
};
