// REST client for doc-reader-backend (proxied at /api, see next.config.ts)
// plus the shared types for files, chats and WebSocket events.

export const API_BASE = "/api";
export const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? "ws://localhost:8000/ws";
export const MAX_UPLOAD_MB = 20;
export const ACCEPTED_EXTENSIONS = ["pdf", "docx", "txt", "md"];

// ---------------------------------------------------------------------------
// Types (mirror the backend's output shapes)
// ---------------------------------------------------------------------------
export interface User {
  id: number;
  email: string;
  full_name: string | null;
  created_at: string;
}

export type FileStatus = "pending" | "processing" | "ready" | "failed";
export type IngestStage = "received" | "loading" | "chunking" | "embedding" | "storing" | "completed" | "failed";

export interface DocFile {
  id: number;
  file_name: string;
  file_type: string;
  size_bytes: number;
  uploaded_at: string;
  status: FileStatus;
  status_detail: string | null;
  page_count: number | null;
  chunk_count: number | null;
  processed_at: string | null;
  replaces_file_id: number | null;
  summary: string | null;
  suggested_questions: string[];
}

export interface Conversation {
  id: number;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface Source {
  file_id: number | null;
  file_name: string;
  page: number | null;
  score: number;
  excerpt?: string;
  old_version?: boolean; // answer given before the document was replaced
}

export interface ChatMessage {
  id: number;
  conversation_id: number;
  role: "user" | "assistant";
  content: string;
  status: "complete" | "error";
  request_id: string;
  sources: Source[];
  file_ids: number[];
  error: string | null;
  created_at: string;
}

export interface IngestEvent {
  type: "ingest_status";
  file: DocFile;
  stage: IngestStage;
  message: string;
  progress?: { done: number; total: number };
  error?: string;
}

export type ServerEvent =
  | { type: "connected"; user: User }
  | { type: "query_accepted"; client_id: string | null; request_id: string; conversation_id: number; message: ChatMessage }
  | { type: "answer"; request_id: string; conversation_id: number; message: ChatMessage }
  | IngestEvent
  | { type: "file_removed"; file_id: number; replaced_by: number | null }
  | { type: "error"; detail: unknown; client_id?: string }
  | { type: "pong" };

// ---------------------------------------------------------------------------
// Token storage
// ---------------------------------------------------------------------------
const TOKEN_KEY = "docreader.token";

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  window.localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  window.localStorage.removeItem(TOKEN_KEY);
}

/** Drop the session and go to the login page. */
export function signOut(reason?: "expired"): void {
  clearToken();
  window.location.href = reason ? `/login?${reason}=1` : "/login";
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The backend answers {"detail": string | [{msg}]}; turn it into one readable line. */
export function detailToMessage(detail: unknown, fallback = "Something went wrong"): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const msgs = detail.map((d) => (d && typeof d === "object" && "msg" in d ? String(d.msg) : "")).filter(Boolean);
    if (msgs.length) return msgs.join(". ");
  }
  return fallback;
}

async function readError(res: Response): Promise<ApiError> {
  let message = res.status >= 500 ? "The server is not responding. Is the backend running?" : res.statusText;
  try {
    const body = await res.json();
    message = detailToMessage(body.detail, message);
  } catch {
    /* not JSON */
  }
  return new ApiError(res.status, message);
}

/** Authenticated JSON request. A 401 ends the session. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && typeof init.body === "string") headers.set("Content-Type", "application/json");

  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (res.status === 401) {
    signOut("expired");
    throw new ApiError(401, "Your session has ended. Please log in again.");
  }
  if (!res.ok) throw await readError(res);
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export async function login(email: string, password: string): Promise<void> {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", username: email, password }),
  });
  if (!res.ok) throw await readError(res);
  const data = (await res.json()) as { access_token: string };
  setToken(data.access_token);
}

export async function signup(fullName: string, email: string, password: string): Promise<void> {
  const res = await fetch(`${API_BASE}/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ full_name: fullName || null, email, password }),
  });
  if (!res.ok) throw await readError(res);
}

export type UploadResult = DocFile & { reused: boolean };

/** Upload one document (or a new version of `replacesId`); XHR so the upload itself can report progress. */
export function uploadFile(
  file: File,
  onProgress: (fraction: number) => void,
  replacesId?: number,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/files/upload${replacesId !== undefined ? `?replaces=${replacesId}` : ""}`);
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let body: { detail?: unknown } & Partial<UploadResult> = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status === 401) {
        signOut("expired");
        return reject(new ApiError(401, "Your session has ended."));
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body as UploadResult);
      reject(new ApiError(xhr.status, detailToMessage(body.detail, "Upload failed")));
    };
    xhr.onerror = () => reject(new ApiError(0, "Could not reach the server. Check your connection."));

    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileExtension(name: string): string {
  const i = name.lastIndexOf(".");
  return i === -1 ? "" : name.slice(i + 1).toLowerCase();
}
