import type { Metadata } from "chromadb";

/** Chroma's metadata type: flat string/number/boolean values (or arrays of them). */
export type { Metadata };

/** One page (or chunk) of a source document. */
export interface Document {
  pageContent: string;
  metadata: Metadata;
}

export interface RetrievedDocument {
  id: string;
  content: string;
  metadata: Metadata;
  similarityScore: number;
  distance: number;
  rank: number;
}
