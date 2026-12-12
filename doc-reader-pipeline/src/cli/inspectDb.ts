/**
 * Export the Chroma collection (ids, documents, metadata, embeddings) to CSV for viewing.
 *
 *   npm run inspect                   # export everything to data/collection_export.csv
 *   npm run inspect -- --limit 20     # export only the first 20 rows
 *   npm run inspect -- --show 3       # also print the first 3 rows in the terminal
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "../config.js";
import { EmbeddingManager } from "../embeddingManager.js";
import { VectorStore } from "../vectorStore.js";

const OUT_FILE = path.join(config.dataDir, "collection_export.csv");

const { values } = parseArgs({
  options: {
    limit: { type: "string" },
    show: { type: "string", default: "0" },
  },
});
const limit = values.limit ? Number(values.limit) : undefined;
const show = Number(values.show);

const csvField = (value: unknown): string => {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// The model is never loaded here: reading stored rows needs no embedding.
const store = await new VectorStore(new EmbeddingManager()).initialize();
const total = await store.count();
console.log(`Collection '${store.collectionName}': ${total} records`);
if (total === 0) {
  console.log("Collection is empty. Run `npm run ingest` first.");
  process.exit(0);
}

const data = await store.collection.get({
  limit,
  include: ["documents", "metadatas", "embeddings"],
});

const metadatas = data.metadatas.map((m) => m ?? {});
const metadataKeys = [...new Set(metadatas.flatMap((m) => Object.keys(m)))].sort();
const header = ["id", "document_text", ...metadataKeys, "embedding_dim", "embedding"];

const rows = data.ids.map((id, i) => {
  const meta = metadatas[i] as Record<string, unknown>;
  const embedding = (data.embeddings[i] ?? []).map((x) => Number(x.toFixed(6)));
  return [
    id,
    data.documents[i] ?? "",
    ...metadataKeys.map((k) => meta[k] ?? ""),
    embedding.length,
    JSON.stringify(embedding),
  ];
});

const csv = [header, ...rows].map((row) => row.map(csvField).join(",")).join("\r\n");
await writeFile(OUT_FILE, csv + "\r\n", "utf-8");
console.log(`Wrote ${rows.length} rows to ${OUT_FILE}`);

for (let i = 0; i < Math.min(show, data.ids.length); i++) {
  const emb = data.embeddings[i] ?? [];
  console.log("\n" + "-".repeat(80));
  console.log(`id:        ${data.ids[i]}`);
  console.log(`metadata:  ${JSON.stringify(metadatas[i])}`);
  console.log(`text:      ${JSON.stringify((data.documents[i] ?? "").slice(0, 300))}...`);
  console.log(`embedding: dim=${emb.length} first 8=${JSON.stringify(emb.slice(0, 8).map((x) => Number(x.toFixed(4))))}`);
}
