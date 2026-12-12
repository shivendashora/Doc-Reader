/**
 * Build the vector database from the PDFs under data/.
 *
 *   npm run ingest                    # embed whole pages (same as the Python pipeline)
 *   npm run ingest -- --chunks        # embed 1000-char chunks instead
 *   npm run ingest -- --reset         # delete the collection first, then rebuild
 */
import { parseArgs } from "node:util";
import { createPipeline, ingestDocuments } from "../pipeline.js";

const { values } = parseArgs({
  options: {
    chunks: { type: "boolean", default: false },
    reset: { type: "boolean", default: false },
  },
});

const pipeline = await createPipeline();

if (values.reset) {
  await pipeline.vectorStore.reset();
} else if ((await pipeline.vectorStore.count()) > 0) {
  console.log("Collection already has documents; pass --reset to rebuild it.");
  process.exit(0);
}

await ingestDocuments(pipeline, { useChunks: values.chunks });
