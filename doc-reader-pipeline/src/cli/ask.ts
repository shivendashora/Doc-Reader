/**
 * Ask questions about the documents (builds the database first if it is empty).
 *
 *   npm run ask -- "What are the seven elements of an effective compliance program?"
 *   npm run ask                       # interactive: blank line to quit
 */
import readline from "node:readline/promises";
import { GroqLLM } from "../groqLLM.js";
import { answerQuestion, createPipeline, ensureIngested } from "../pipeline.js";

const pipeline = await createPipeline();
await ensureIngested(pipeline);
const llm = new GroqLLM();

async function ask(question: string, topK = 5): Promise<void> {
  const result = await answerQuestion(pipeline, llm, question, topK);
  if (!result) {
    console.log("No relevant documents found for this question.");
    return;
  }
  console.log(`\nAnswer:\n${result.answer}`);
  console.log("\nSources:");
  for (const s of result.sources) {
    console.log(`  - ${s.source} (page ${s.page ?? "?"}), score ${s.score.toFixed(3)}`);
  }
}

const question = process.argv.slice(2).join(" ").trim();
if (question) {
  await ask(question);
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const q = (await rl.question("\nQuestion (blank to quit): ")).trim();
    if (!q) break;
    await ask(q);
  }
  rl.close();
}
