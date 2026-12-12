/**
 * Pipeline entry point: `npm start`.
 *
 * Starts everything the pipeline needs, one step at a time:
 *   1. Chroma        vector database (started with Docker if it is down)
 *   2. Redis         message broker shared with the backend (likewise)
 *   3. Vector store  the uploads collection, plus the embedding model
 *   4. Worker        ingestion steps, retrieval and the LLM
 *   5. Listener      subscribes to the backend's requests channel
 *
 * Then every document the backend uploads goes through the ingestion steps in
 * order (see ingestion.ts), one document at a time:
 *   received -> loading -> chunking -> embedding -> storing -> completed
 * Questions and deletions are answered as they arrive (see worker.ts).
 */
import { existsSync } from "node:fs";
import { config } from "./config.js";
import { createPipeline } from "./pipeline.js";
import { RedisPubSubService } from "./redisPubSub.js";
import { ensureChroma, ensureRedis } from "./services.js";
import { DocumentWorker } from "./worker.js";

const TOTAL_STEPS = 5;
const startupStep = (n: number, text: string) => console.log(`\n[startup ${n}/${TOTAL_STEPS}] ${text}`);

async function main(): Promise<void> {
  console.log("Starting doc-reader pipeline");

  startupStep(1, `Chroma vector database (${config.chromaUrl})`);
  await ensureChroma();

  startupStep(2, `Redis message broker (${config.redisUrl})`);
  await ensureRedis();

  startupStep(3, `Vector store '${config.uploadsCollectionName}' and embedding model`);
  const pipeline = await createPipeline(config.uploadsCollectionName);
  await pipeline.embeddingManager.load(); // load now so the first upload doesn't wait for it

  startupStep(4, "Document worker");
  let worker: DocumentWorker;
  const service = new RedisPubSubService(config.redisListenChannel, config.redisPublishChannel, async (_channel, data) => {
    await worker.handle(data);
    return null; // the worker publishes its own responses
  });
  worker = new DocumentWorker(pipeline, (message) => service.publish(message));
  console.log(`Ingestion steps: ${worker.ingestionSteps.join(" -> ")}`);
  console.log(`Questions: ${worker.canAnswer ? `answered with ${config.groqModel}` : "DISABLED (set GROQ_API_KEY in .env)"}`);
  console.log(`Reading uploads from ${config.uploadsRoot}${existsSync(config.uploadsRoot) ? "" : " (folder does not exist yet)"}`);

  startupStep(5, "Listening for requests");
  await service.connect();
  await service.listen();

  console.log(
    `\nPipeline ready. Requests: '${config.redisListenChannel}', responses: '${config.redisPublishChannel}'. Ctrl+C to stop.`,
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${signal} received, shutting down (Chroma and Redis keep running)...`);
    await service.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e) => {
  console.error(`\nPipeline failed to start: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
