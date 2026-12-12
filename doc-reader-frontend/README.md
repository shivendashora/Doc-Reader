# Doc Reader — frontend

Next.js + Tailwind UI for doc-reader-backend: sign up, log in, upload documents,
watch them get processed, then ask questions about them.

## Run

```bash
npm install
npm run dev        # http://localhost:3000
```

The backend (`../doc-reader-backend`, port 8000), Redis and the pipeline must be
running for login, uploads and answers to work.

## Configuration

Copy `.env.example` to `.env.local` if the backend isn't on localhost:8000.

| Variable             | Default                   | Used for                                     |
| -------------------- | ------------------------- | -------------------------------------------- |
| `BACKEND_URL`        | `http://localhost:8000`   | REST proxy: `/api/*` → backend (no CORS needed) |
| `NEXT_PUBLIC_WS_URL` | `ws://localhost:8000/ws`  | WebSocket for progress events and answers     |

## How it fits together

- `src/lib/api.ts` — REST calls, token storage, shared types.
- `src/lib/use-socket.ts` — authenticated WebSocket with reconnect.
- `src/app/chat/page.tsx` — state for files, chats and the upload job.
- `src/components/processing-overlay.tsx` — the upload → read → chunk → embed → save
  progress dialog. While it's open the rest of the page is blurred and `inert`.

Upload progress comes from the XHR upload, then from `ingest_status` events
(`loading`, `chunking`, `embedding` with done/total, `storing`, `completed`).
If the socket is down, the dialog polls `GET /files/:id` instead.
