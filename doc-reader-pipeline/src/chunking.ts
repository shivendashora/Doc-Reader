import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import type { Document } from "./types.js";

/** Split documents into overlapping chunks, keeping each page's metadata. */
export async function splitDocuments(
  documents: Document[],
  chunkSize = 1000,
  chunkOverlap = 200,
): Promise<Document[]> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize,
    chunkOverlap,
    separators: ["\n\n", "\n", " ", ""],
  });

  const chunks: Document[] = [];
  for (const doc of documents) {
    const pieces = await splitter.splitText(doc.pageContent);
    pieces.forEach((text, i) =>
      chunks.push({
        pageContent: text,
        metadata: { ...doc.metadata, chunk_index: i, chunk_count: pieces.length },
      }),
    );
  }

  console.log(`Split ${documents.length} documents into ${chunks.length} chunks`);
  return chunks;
}
