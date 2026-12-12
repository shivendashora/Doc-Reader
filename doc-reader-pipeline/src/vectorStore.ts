import { randomUUID } from "node:crypto";
import { ChromaClient, type Collection, type Where } from "chromadb";
import { config } from "./config.js";
import type { EmbeddingManager } from "./embeddingManager.js";
import type { Document } from "./types.js";

const ADD_BATCH_SIZE = 100;

/**
 * ChromaDB-backed vector store. Unlike Python's PersistentClient, the JS client
 * talks to a Chroma server: start one with `npm run chroma` (serves ./data/db).
 */
export class VectorStore {
  private readonly client: ChromaClient;
  private _collection: Collection | null = null;

  constructor(
    private readonly embeddingManager: EmbeddingManager,
    readonly collectionName: string = config.collectionName,
    readonly chromaUrl: string = config.chromaUrl,
  ) {
    const url = new URL(chromaUrl);
    const ssl = url.protocol === "https:";
    this.client = new ChromaClient({
      host: url.hostname,
      port: Number(url.port || (ssl ? 443 : 8000)),
      ssl,
    });
  }

  async initialize(): Promise<this> {
    try {
      await this.client.heartbeat();
      this._collection = await this.client.getOrCreateCollection({
        name: this.collectionName,
        metadata: { description: "PDF document embeddings for RAG" },
        embeddingFunction: this.embeddingManager,
      });
      console.log(`Vector store initialized. Collection: ${this.collectionName}`);
      console.log(`Existing documents in collection: ${await this.count()}`);
      return this;
    } catch (e) {
      console.error(
        `Error initializing vector store at ${this.chromaUrl}: ${e instanceof Error ? e.message : e}\n` +
          "Is the Chroma server running? Start it with: npm run chroma (needs Docker)",
      );
      throw e;
    }
  }

  get collection(): Collection {
    if (!this._collection) throw new Error("Vector store not initialized. Call initialize() first.");
    return this._collection;
  }

  count(): Promise<number> {
    return this.collection.count();
  }

  /** Delete the collection and create it again, empty. */
  async reset(): Promise<void> {
    try {
      await this.client.deleteCollection({ name: this.collectionName });
      console.log(`Deleted collection ${this.collectionName}`);
    } catch {
      // collection did not exist
    }
    await this.initialize();
  }

  /** Delete every record matching a metadata filter; returns how many were removed. */
  async deleteWhere(where: Where): Promise<number> {
    const existing = await this.collection.get({ where, include: [] });
    if (existing.ids.length === 0) return 0;
    await this.collection.delete({ ids: existing.ids });
    return existing.ids.length;
  }

  /** Number of records matching a metadata filter. */
  async countWhere(where: Where): Promise<number> {
    return (await this.collection.get({ where, include: [] })).ids.length;
  }

  /**
   * Store documents with their embeddings. Pass `ids` for stable record ids
   * (e.g. per uploaded file), otherwise random ones are generated.
   */
  async addDocuments(documents: Document[], embeddings: number[][], ids?: string[]): Promise<void> {
    if (documents.length !== embeddings.length) {
      throw new Error("Number of documents must match number of embeddings");
    }
    if (ids && ids.length !== documents.length) {
      throw new Error("Number of ids must match number of documents");
    }
    console.log(`Adding ${documents.length} documents to vector store...`);

    const recordIds = ids ?? documents.map((_, i) => `doc_${randomUUID().replace(/-/g, "").slice(0, 8)}_${i}`);
    const metadatas = documents.map((doc, i) => ({
      ...doc.metadata,
      doc_index: i,
      content_length: doc.pageContent.length,
    }));

    try {
      for (let start = 0; start < documents.length; start += ADD_BATCH_SIZE) {
        const end = start + ADD_BATCH_SIZE;
        await this.collection.add({
          ids: recordIds.slice(start, end),
          embeddings: embeddings.slice(start, end),
          metadatas: metadatas.slice(start, end),
          documents: documents.slice(start, end).map((d) => d.pageContent),
        });
      }
      console.log(`Successfully added ${documents.length} documents to vector store`);
      console.log(`Total documents in collection: ${await this.count()}`);
    } catch (e) {
      console.error(`Error adding documents to vector store: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
  }
}
