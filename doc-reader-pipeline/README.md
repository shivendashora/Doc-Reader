# Clinic SOP RAG

Ask plain-English questions about clinic standard operating procedures, practice policies and compliance guidance, and get answers grounded in the source PDFs, with citations to the file and page.

## The problem

Outpatient clinics run on a large body of written procedure: appointment and scheduling policies, financial and billing policies, referral and test-tracking procedures, and federal compliance guidance such as the HHS OIG compliance program guidance. These documents are:

- **Scattered** across many PDFs from different organisations (AAP, OIG, NOSORH, ACR and others).
- **Long and dense.** The OIG General Compliance Program Guidance alone runs to dozens of pages.
- **Hard to search.** Keyword search misses answers phrased differently from the question ("after-hours appointments" vs. "extended hours of care").

Front-desk staff, practice managers and compliance officers need a quick, reliable answer to questions like *"What are our extended hours?"* or *"What are the seven elements of an effective compliance program?"*, and they need to know **which document the answer came from** so they can check it.

A general-purpose chatbot isn't enough: it doesn't know a specific practice's policies and may produce confident but wrong answers.

## The solution

This project is a **Retrieval-Augmented Generation (RAG)** pipeline written in **TypeScript** (Node.js):

1. **Ingest:** load every PDF under `data/` and split it into pages (or 1000-character chunks).
2. **Embed:** turn each page into a 384-dimensional vector with the `all-MiniLM-L6-v2` model, run locally with Transformers.js.
3. **Store:** save the vectors, the text and the metadata (source file, page, title) in a **ChromaDB** vector database.
4. **Retrieve:** embed the user's question the same way and fetch the most similar pages.
5. **Generate:** send the question and the retrieved pages to an LLM hosted on **Groq**. The LLM is told to answer **only from that context**, cite `[file, page N]`, and say so when the documents don't contain the answer.

```
 PDFs ──► unpdf loader ──► MiniLM embeddings ──► ChromaDB
                                                     │
 Question ──► MiniLM embedding ──► similarity search ┘
                                        │
                              top-k pages + metadata
                                        │
                                        ▼
                         Groq LLM (grounded prompt) ──► Answer + sources
```

Questions can be asked from the command line or over **Redis pub/sub**, so other services (such as the backend) can use the pipeline.

### Example

```
> npm run ask -- "What is the policy for extended hours of care?"

Answer:
The practice offers extended after-work and weekend hours:
- Monday – Friday: 8 am – 9 pm
- Saturday: 8 am – 2 pm
For care outside these hours, patients should refer to the "After Hours Phone
Calls and Web Messaging" policy ...  [Extended-Hours-of-Care.pdf, page 1]

Sources:
  - data/aap_policy_templates/Extended-Hours-of-Care.pdf (page 1), score 0.766
  - data/aap_policy_templates/PT_MP_Appointment_Policy.pdf (page 1), score 0.540
  ...
```

## Document corpus

31 publicly available PDFs (256 pages), listed with their origins in [data/SOURCES.md](data/SOURCES.md):

| Folder | Content |
|---|---|
| `aap_policy_templates/` | American Academy of Pediatrics practice policy templates (appointments, billing, referrals, test tracking, team huddles, …) |
| `oig_compliance/` | HHS OIG compliance program guidance: general (2023), physician practices, third-party billing, clinical labs |
| `nosorh_rhc/` | NOSORH Rural Health Clinic scheduling and staffing guides |
| `acr_ultrasound/` | American College of Radiology ultrasound quality-control and accreditation requirements |
| `aapc_coding_alerts/` | AAPC coding alert on OIG guidance for physician practices |
| `ttuhsc_el_paso/` | TTUHSC El Paso patient access centre policy |

## Project structure

| File | Purpose | Library |
|---|---|---|
| `src/main.ts` | **Entry point (`npm start`)**: starts Chroma, Redis, the model and the worker in order, then listens for the backend. | |
| `src/services.ts` | Checks Chroma and Redis, and starts them with `docker compose` when they are local and down. | `redis` |
| `src/ingestion.ts` | `IngestionPipeline`: the ordered steps every uploaded document goes through (`LoadStep` → `ChunkStep` → `EmbedStep` → `StoreStep`). | |
| `src/config.ts` | Settings read from `.env`, with defaults. | `dotenv` |
| `src/types.ts` | Shared `Document`, `Metadata` and `RetrievedDocument` types. | |
| `src/documentLoader.ts` | Loads every PDF under `data/`, one document per page, with source, page and title metadata. | `unpdf` |
| `src/chunking.ts` | Splits documents into overlapping chunks (1000 characters, 200 overlap). | `@langchain/textsplitters` |
| `src/embeddingManager.ts` | `EmbeddingManager`: local MiniLM embeddings (mean pooling, normalised), in batches. Also serves as Chroma's embedding function. | `@huggingface/transformers` |
| `src/vectorStore.ts` | `VectorStore`: ChromaDB collection (create, add in batches, count, reset). | `chromadb` |
| `src/ragRetriever.ts` | `RAGRetriever`: similarity search with score threshold. | |
| `src/groqLLM.ts` | `GroqLLM` (grounded answers) and `formatContext` (labels context with file and page). | `groq-sdk` |
| `src/pipeline.ts` | Wires everything together: `createPipeline`, `ingestDocuments`, `ensureIngested`, `answerQuestion`. | |
| `src/redisPubSub.ts` | `RedisPubSubService`: listens on one channel, runs a handler, publishes the result to another. | `redis` |
| `src/cli/ingest.ts` | `npm run ingest`: builds the vector database. | |
| `src/cli/ask.ts` | `npm run ask`: answers a question, or runs interactively. | |
| `src/cli/inspectDb.ts` | `npm run inspect`: exports the database to `data/collection_export.csv`. | |
| `src/protocol.ts` | Message types exchanged with the backend, and request validation. | |
| `src/worker.ts` | `DocumentWorker`: routes the backend's requests: ingest (through `IngestionPipeline`), query and delete. | `mammoth` (docx) |
| `data/` | Source PDFs and `SOURCES.md`. The vector database is written to `data/db/`, which git ignores. | |

## Setup

Requires **Node.js 20+**.

```powershell
npm install
```

Copy `.env.example` to `.env` and set a Groq API key (free at https://console.groq.com/keys). Every other setting is optional:

```
GROQ_API_KEY=gsk_your_key_here
# optional, defaults to openai/gpt-oss-20b
GROQ_MODEL=openai/gpt-oss-20b
```

Chroma and Redis run in Docker, so **Docker Desktop must be running**. `npm start` starts them itself when they are down:

- **Chroma** runs from this project's `docker-compose.yml` (container `doc-reader-chroma`) on port 8001, because the backend API uses 8000. It stores its data in `data/db/`. The `chromadb` npm CLI does not support Windows x64, which is why Docker is used.
- **Redis** is the `doc-reader-redis` container from `../doc-reader-backend/docker-compose.yml` (port 6379), shared with the backend.

To manage Chroma by hand: `npm run chroma` / `npm run chroma:stop`.

## Running the pipeline

```powershell
npm start
```

This is the one command that runs the pipeline. It starts everything in order and then waits for the backend:

```
[startup 1/5] Chroma vector database   -> started with Docker if it is down
[startup 2/5] Redis message broker     -> likewise
[startup 3/5] Vector store and embedding model
[startup 4/5] Document worker          -> Ingestion steps: received -> loading -> chunking -> embedding -> storing -> completed
[startup 5/5] Listening for requests
Pipeline ready.
```

Each uploaded document then goes through the ingestion steps one after another, one document at a time. Each step reports to the backend as it goes:

| Step | Class | Input → output |
|---|---|---|
| 1. loading | `LoadStep` | file in `UPLOADS_ROOT` → pages of text (pdf, docx, txt, md) |
| 2. chunking | `ChunkStep` | pages → overlapping chunks (`CHUNK_SIZE` / `CHUNK_OVERLAP`) |
| 3. embedding | `EmbedStep` | chunks → 384-dimensional vectors, with progress |
| 4. storing | `StoreStep` | chunks + vectors → Chroma (replacing the file's old chunks) |

If a step fails, the document stops there and the backend gets `failed` with the step name and the reason. Questions and deletions are handled as they arrive, even while a document is being ingested. Ctrl+C stops the pipeline; Chroma and Redis keep running. `npm run dev` does the same as `npm start` and restarts when code changes; `npm run pubsub` is an alias for `npm start`.

## Other commands (SOP corpus in `data/`)

```powershell
# Build the vector database (whole pages)
npm run ingest

# Rebuild it, for example after adding PDFs; --chunks stores 1000-character chunks instead of pages
npm run ingest -- --reset
npm run ingest -- --reset --chunks

# Ask a single question
npm run ask -- "What are the seven elements of an effective compliance program?"

# Interactive mode: ask several questions, blank line to quit
npm run ask
```

`npm run ask` also builds the database on its first run if it is empty. Later runs reuse it and go straight to answering.

The embedding model is downloaded from Hugging Face on first use and cached. Optional: set `$env:HF_HUB_OFFLINE = "1"` afterwards to use only the cached copy.

### Messages exchanged with the backend

The worker (`src/worker.ts`) serves the backend. It listens on `doc-reader:requests` and publishes to `doc-reader:responses`. The message contract is in `src/protocol.ts`, with a copy in `doc-reader-backend/helper/pipeline-protocol.ts`. Every request carries a `request_id`, and every response echoes it.

| Request (backend → pipeline) | What the worker does | Response(s) (pipeline → backend) |
|---|---|---|
| `{"type":"ingest", request_id, user_id, file_id, file_name, file_path, file_type, ...}` | Loads the file (pdf, docx, txt, md), splits it into chunks, embeds them and stores them in the `user_documents` collection, tagged with `user_id`, `file_id` and `file_name`. Re-ingesting a file replaces its chunks. Ingests run one at a time. | one `ingest_status` per step: `received`, `loading`, `chunking`, `embedding` (with `progress`), `storing`, then `completed` or `failed` |
| `{"type":"query", request_id, user_id, conversation_id, question, file_ids, history}` | Searches only that user's chunks from `file_ids`, then asks the Groq LLM with the conversation history | one `query_result` with `{status, answer, sources, error?}` |
| `{"type":"delete", request_id, user_id, file_id}` | Removes the file's chunks | one `delete_result` with `{deleted}` |

The worker only reads files under `UPLOADS_ROOT` (default `../doc-reader-backend/uploads`). Ingestion works without `GROQ_API_KEY`, but queries then return `status: "error"`.

### Inspecting the database

```powershell
npm run inspect                  # export all records to data/collection_export.csv
npm run inspect -- --limit 20    # export only the first 20
npm run inspect -- --show 3      # also print 3 records in the terminal
```

You can also open `data/db/chroma.sqlite3` with a SQLite viewer. Metadata lives in the `embedding_metadata` table, one row per field, and the page text is stored under the key `chroma:document`.

### Other scripts

```powershell
npm run typecheck   # type-check without emitting
npm run build       # compile to dist/
```

## Design notes and issues solved

- **Answers grounded in the documents.** The prompt restricts the LLM to the retrieved context and requires citations. When the context doesn't cover a question, the model says so instead of guessing, which matters for compliance-related answers.
- **No repeated embedding.** Ingestion only runs when the collection is empty (or with `--reset`, which deletes it first), so re-running never re-embeds or duplicates documents.
- **Same embeddings as sentence-transformers.** Transformers.js runs the ONNX build of `all-MiniLM-L6-v2` with mean pooling and L2 normalisation, which is what sentence-transformers does. Everything runs locally; nothing but the question and retrieved text leaves the machine.
- **Correct similarity scores.** ChromaDB's default distance is squared L2, not cosine. Because MiniLM produces unit-length vectors, `L2² = 2 − 2·cos`, so the retriever converts with `similarity = 1 − distance / 2`. This gives true cosine similarity, which makes the score threshold meaningful. If the collection is rebuilt with cosine space, change this to `1 − distance`.
- **Current Groq model.** The default is `openai/gpt-oss-20b`, because Groq retired older models such as `gemma2-9b-it` and `llama-3.3-70b-versatile`. Override it with `GROQ_MODEL`.
- **Flat metadata.** Chroma only accepts string, number and boolean metadata values, so chunks record `chunk_index` and `chunk_count` instead of LangChain's nested `loc` object.
- **Secrets stay local.** The API key is read from `.env`, which is git-ignored, and is never printed.

## Limitations and next steps

- **Page-level retrieval by default.** `npm run ingest` stores whole pages (256 entries). `--chunks` stores the 1000-character chunks instead (about 990), which should improve precision on long pages that cover many topics.
- **Cosine collection.** When rebuilding, consider creating the collection with cosine distance.
- **No conversation memory.** Each question is answered on its own.
- **Interface.** Command line and Redis only for now. A web interface and structured report filling (such as incident reports or audit checklists) are planned extensions.

## Disclaimer

This is a learning and demonstration project built on public sample policies and government guidance. It is not legal, compliance or medical advice. **Do not send patient data (PHI) to it.** Questions and retrieved text go to Groq's hosted API, and HIPAA-regulated use would need a provider covered by a Business Associate Agreement, or a locally hosted model.
