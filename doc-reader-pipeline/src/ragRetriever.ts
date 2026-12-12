import type { Where } from "chromadb";
import type { EmbeddingManager } from "./embeddingManager.js";
import type { RetrievedDocument } from "./types.js";
import type { VectorStore } from "./vectorStore.js";

/** Handles query-based retrieval from the vector store. */
export class RAGRetriever {
  constructor(
    private readonly vectorStore: VectorStore,
    private readonly embeddingManager: EmbeddingManager,
  ) {}

  /** `where` restricts the search by metadata, e.g. to one user's files. */
  async retrieve(query: string, topK = 5, scoreThreshold = 0, where?: Where): Promise<RetrievedDocument[]> {
    console.log(`Retrieving documents for query: '${query}'`);
    console.log(`Top K: ${topK}, Score threshold: ${scoreThreshold}${where ? `, Filter: ${JSON.stringify(where)}` : ""}`);

    const [queryEmbedding] = await this.embeddingManager.generateEmbeddings([query]);

    try {
      const results = await this.vectorStore.collection.query({
        queryEmbeddings: [queryEmbedding],
        nResults: topK,
        ...(where ? { where } : {}),
      });

      const ids = results.ids[0] ?? [];
      const documents = results.documents[0] ?? [];
      const metadatas = results.metadatas[0] ?? [];
      const distances = results.distances[0] ?? [];

      const retrieved: RetrievedDocument[] = [];
      ids.forEach((id, i) => {
        const distance = distances[i] ?? Number.POSITIVE_INFINITY;
        // The collection uses squared L2 distance; for unit-length embeddings
        // (MiniLM is normalised) d = 2 - 2*cos, so cos = 1 - d/2.
        const similarityScore = 1 - distance / 2;
        if (similarityScore >= scoreThreshold) {
          retrieved.push({
            id,
            content: documents[i] ?? "",
            metadata: metadatas[i] ?? {},
            similarityScore,
            distance,
            rank: i + 1,
          });
        }
      });

      console.log(
        ids.length ? `Retrieved ${retrieved.length} documents (after filtering)` : "No documents found",
      );
      return retrieved;
    } catch (e) {
      console.error(`Error during retrieval: ${e instanceof Error ? e.message : e}`);
      return [];
    }
  }
}
