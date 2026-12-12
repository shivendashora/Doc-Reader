"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatPanel, type DraftMessage } from "@/components/chat-panel";
import { ProcessingOverlay, type UploadJob } from "@/components/processing-overlay";
import { Sidebar } from "@/components/sidebar";
import {
  ACCEPTED_EXTENSIONS,
  api,
  detailToMessage,
  fileExtension,
  getToken,
  MAX_UPLOAD_MB,
  signOut,
  uploadFile,
  type ChatMessage,
  type Conversation,
  type DocFile,
  type IngestEvent,
  type ServerEvent,
  type User,
} from "@/lib/api";
import { useHasToken } from "@/lib/use-client";
import { useSocket } from "@/lib/use-socket";

export default function ChatPage() {
  const router = useRouter();
  const hasToken = useHasToken();

  useEffect(() => {
    if (!getToken()) router.replace("/login");
  }, [router]);

  return hasToken ? <ChatApp /> : null;
}

/** Fold a pipeline event into the upload job. */
function applyIngest(job: UploadJob, ev: IngestEvent): UploadJob {
  const phase = ev.stage === "completed" ? "done" : ev.stage === "failed" ? "failed" : "processing";
  return {
    ...job,
    phase,
    uploadFraction: 1,
    stage: ev.stage,
    message: ev.message,
    progress: ev.progress ?? (ev.stage === job.stage ? job.progress : undefined),
    pageCount: ev.file.page_count,
    chunkCount: ev.file.chunk_count,
    error: phase === "failed" ? (ev.error ?? ev.message) : undefined,
  };
}

function upsertFile(files: DocFile[], file: DocFile): DocFile[] {
  const i = files.findIndex((f) => f.id === file.id);
  if (i === -1) return [file, ...files];
  const next = files.slice();
  next[i] = file;
  return next;
}

function addMessage(messages: ChatMessage[], message: ChatMessage): ChatMessage[] {
  return messages.some((m) => m.id === message.id) ? messages : [...messages, message];
}

function ChatApp() {
  const [user, setUser] = useState<User | null>(null);
  const [files, setFiles] = useState<DocFile[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [drafts, setDrafts] = useState<DraftMessage[]>([]);
  const [pending, setPending] = useState<Record<string, number>>({}); // request_id -> conversation_id
  const [selected, setSelected] = useState<number[]>([]);
  const [job, setJob] = useState<UploadJob | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const versionFor = useRef<number | null>(null); // file the picked file is a new version of
  const filesRef = useRef<DocFile[]>([]);
  const activeIdRef = useRef<number | null>(null);
  const skipFetchFor = useRef<number | null>(null);
  const draftConversation = useRef(new Map<string, number | null>()); // client_id -> conversation it was asked in
  const ingestBuffer = useRef(new Map<number, IngestEvent>()); // latest event per file id
  const resumedJob = useRef(false);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  const refreshConversations = useCallback(() => {
    api<Conversation[]>("/chats").then(setConversations).catch(() => {});
  }, []);

  // ---------------------------------------------------------------------------
  // Initial load
  // ---------------------------------------------------------------------------
  useEffect(() => {
    api<User>("/auth/me").then(setUser).catch(() => {});
    api<DocFile[]>("/files")
      .then((list) => {
        setFiles(list);
        // Picked up mid-processing (e.g. after a refresh): show its progress again.
        const inFlight = list.find((f) => f.status === "pending" || f.status === "processing");
        if (inFlight && !resumedJob.current) {
          resumedJob.current = true;
          setJob((j) =>
            j ?? {
              fileName: inFlight.file_name,
              size: inFlight.size_bytes,
              phase: "processing",
              uploadFraction: 1,
              fileId: inFlight.id,
              stage: inFlight.status === "pending" ? "received" : "loading",
              message: inFlight.status_detail ?? undefined,
            },
          );
        }
      })
      .catch((e) => setToast((e as Error).message));
    refreshConversations();
  }, [refreshConversations]);

  // Load the open conversation's messages.
  // (The list is cleared where activeId changes: selectConversation / newChat.)
  useEffect(() => {
    if (activeId === null) return;
    if (skipFetchFor.current === activeId) {
      skipFetchFor.current = null;
      return;
    }
    let cancelled = false;
    api<ChatMessage[]>(`/chats/${activeId}/messages`)
      .then((list) => {
        if (!cancelled) setMessages((current) => list.reduce(addMessage, current));
      })
      .catch((e) => !cancelled && setToast((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  // ---------------------------------------------------------------------------
  // WebSocket events
  // ---------------------------------------------------------------------------
  const onEvent = useCallback(
    (ev: ServerEvent) => {
      switch (ev.type) {
        case "ingest_status": {
          setFiles((list) => upsertFile(list, ev.file));
          ingestBuffer.current.set(ev.file.id, ev);
          setJob((j) => (j && j.fileId === ev.file.id && j.phase !== "done" ? applyIngest(j, ev) : j));
          return;
        }
        case "file_removed": {
          const old = filesRef.current.find((f) => f.id === ev.file_id);
          setFiles((list) => list.filter((f) => f.id !== ev.file_id));
          setSelected((sel) => {
            const next = sel.filter((x) => x !== ev.file_id);
            // Keep asking about the document if its old version was ticked.
            return ev.replaced_by !== null && sel.includes(ev.file_id) ? [...next, ev.replaced_by] : next;
          });
          if (ev.replaced_by !== null && old) {
            setToast(`Replaced the older version of “${old.file_name}”. Answers now come from the new one.`);
          }
          return;
        }
        case "query_accepted": {
          const clientId = ev.client_id ?? "";
          const askedIn = draftConversation.current.get(clientId);
          draftConversation.current.delete(clientId);
          setDrafts((d) => d.filter((x) => x.localId !== clientId));
          setPending((p) => ({ ...p, [ev.request_id]: ev.conversation_id }));

          // A brand-new chat: open it, without refetching what we already have.
          if (askedIn === null && activeIdRef.current === null) {
            skipFetchFor.current = ev.conversation_id;
            activeIdRef.current = ev.conversation_id;
            setActiveId(ev.conversation_id);
            setMessages([ev.message]);
          } else if (ev.conversation_id === activeIdRef.current) {
            setMessages((m) => addMessage(m, ev.message));
          }
          refreshConversations();
          return;
        }
        case "answer": {
          setPending((p) => {
            const next = { ...p };
            delete next[ev.request_id];
            return next;
          });
          if (ev.conversation_id === activeIdRef.current) setMessages((m) => addMessage(m, ev.message));
          refreshConversations();
          return;
        }
        case "error": {
          const detail = detailToMessage(ev.detail);
          if (ev.client_id && draftConversation.current.has(ev.client_id)) {
            draftConversation.current.delete(ev.client_id);
            setDrafts((d) => d.map((x) => (x.localId === ev.client_id ? { ...x, state: "failed", error: detail } : x)));
          } else {
            setToast(detail);
          }
          return;
        }
      }
    },
    [refreshConversations],
  );

  const { status: socketStatus, send } = useSocket(onEvent);

  // Without the socket there are no progress events: poll the file instead.
  useEffect(() => {
    if (!job || job.phase !== "processing" || job.fileId === undefined || socketStatus === "open") return;
    const id = job.fileId;
    const timer = setInterval(async () => {
      try {
        const f = await api<DocFile>(`/files/${id}`);
        setFiles((list) => upsertFile(list, f));
        setJob((j) => {
          if (!j || j.fileId !== id || j.phase !== "processing") return j;
          if (f.status === "ready") return { ...j, phase: "done", pageCount: f.page_count, chunkCount: f.chunk_count };
          if (f.status === "failed") return { ...j, phase: "failed", error: f.status_detail ?? "Processing failed" };
          return { ...j, message: f.status_detail ?? j.message };
        });
      } catch {
        /* keep trying */
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [job, socketStatus]);

  // Toasts fade on their own.
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------
  function pickFile(replacesId: number | null = null) {
    versionFor.current = replacesId;
    fileInputRef.current?.click();
  }

  async function startUpload(file: File, replacesId?: number) {
    if (job) return;
    const ext = fileExtension(file.name);
    if (!ACCEPTED_EXTENSIONS.includes(ext)) {
      setToast(`“${file.name}” isn't supported. Use ${ACCEPTED_EXTENSIONS.map((e) => e.toUpperCase()).join(", ")}.`);
      return;
    }
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      setToast(`That file is over ${MAX_UPLOAD_MB} MB.`);
      return;
    }

    setSidebarOpen(false);
    ingestBuffer.current.clear();
    const base: UploadJob = { fileName: file.name, size: file.size, phase: "uploading", uploadFraction: 0 };
    setJob(base);

    try {
      const res = await uploadFile(
        file,
        (fraction) => setJob((j) => (j && j.phase === "uploading" ? { ...j, uploadFraction: fraction } : j)),
        replacesId,
      );
      setFiles((list) => upsertFile(list, res));

      const withId: UploadJob = { ...base, fileId: res.id, uploadFraction: 1, reused: res.reused };
      const early = ingestBuffer.current.get(res.id); // events can beat the HTTP response
      if (early) setJob(applyIngest(withId, early));
      else if (res.status === "ready")
        setJob({ ...withId, phase: "done", pageCount: res.page_count, chunkCount: res.chunk_count });
      else if (res.status === "failed")
        setJob({ ...withId, phase: "failed", error: res.status_detail ?? "Processing failed" });
      else setJob({ ...withId, phase: "processing", stage: "received", message: res.status_detail ?? undefined });
    } catch (e) {
      setJob({ ...base, phase: "failed", error: (e as Error).message });
    }
  }

  async function retryFile(id: number) {
    const file = files.find((f) => f.id === id);
    if (!file) return;
    const next: UploadJob = {
      fileName: file.file_name,
      size: file.size_bytes,
      phase: "processing",
      uploadFraction: 1,
      fileId: id,
      stage: "received",
      message: "Waiting for the pipeline",
    };
    setJob(next);
    try {
      const f = await api<DocFile>(`/files/${id}/ingest`, { method: "POST" });
      setFiles((list) => upsertFile(list, f));
      if (f.status === "failed") setJob({ ...next, phase: "failed", error: f.status_detail ?? "Processing failed" });
    } catch (e) {
      setJob({ ...next, phase: "failed", error: (e as Error).message });
    }
  }

  async function deleteFile(id: number) {
    try {
      await api(`/files/${id}`, { method: "DELETE" });
      setFiles((list) => list.filter((f) => f.id !== id));
      setSelected((s) => s.filter((x) => x !== id));
    } catch (e) {
      setToast((e as Error).message);
    }
  }

  async function deleteConversation(id: number) {
    try {
      await api(`/chats/${id}`, { method: "DELETE" });
      setConversations((list) => list.filter((c) => c.id !== id));
      if (activeId === id) newChat();
    } catch (e) {
      setToast((e as Error).message);
    }
  }

  function selectConversation(id: number) {
    if (id !== activeId) setMessages([]);
    setDrafts([]);
    setActiveId(id);
    setSidebarOpen(false);
  }

  function newChat() {
    setMessages([]);
    setDrafts([]);
    setActiveId(null);
    setSidebarOpen(false);
  }

  function ask(question: string) {
    const localId = crypto.randomUUID();
    draftConversation.current.set(localId, activeId);
    setDrafts((d) => [...d.filter((x) => x.state !== "failed"), { localId, content: question, state: "sending" }]);
    const ok = send({
      type: "query",
      question,
      client_id: localId,
      ...(activeId !== null ? { conversation_id: activeId } : {}),
      ...(selected.length ? { file_ids: selected } : {}),
    });
    if (!ok) {
      draftConversation.current.delete(localId);
      setDrafts((d) => d.map((x) => (x.localId === localId ? { ...x, state: "failed", error: "not connected to the server" } : x)));
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  const readyFiles = files.filter((f) => f.status === "ready");
  const selectedReady = selected.filter((id) => readyFiles.some((f) => f.id === id));
  const scopeLabel = selectedReady.length
    ? `Asking about ${selectedReady.length} selected document${selectedReady.length === 1 ? "" : "s"}`
    : `Asking about all ${readyFiles.length} document${readyFiles.length === 1 ? "" : "s"}`;
  const waiting =
    drafts.some((d) => d.state === "sending") || Object.values(pending).some((conv) => conv === activeId);
  const busy = job !== null;
  // A few example questions from the documents being asked about, one from each in turn.
  const scopeFiles = selectedReady.length ? readyFiles.filter((f) => selectedReady.includes(f.id)) : readyFiles;
  const suggestions: string[] = [];
  for (let i = 0; i < 3 && suggestions.length < 4; i++) {
    for (const f of scopeFiles) {
      const q = f.suggested_questions[i];
      if (q && suggestions.length < 4 && !suggestions.includes(q)) suggestions.push(q);
    }
  }
  const title = conversations.find((c) => c.id === activeId)?.title ?? "New chat";

  const closeJob = useCallback(() => setJob(null), []);

  const sidebar = (
    <Sidebar
      user={user}
      files={files}
      selectedFileIds={selected}
      onToggleFile={(id) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))}
      onUpload={() => pickFile()}
      onUploadVersion={(id) => pickFile(id)}
      onDeleteFile={deleteFile}
      onRetryFile={retryFile}
      conversations={conversations}
      activeConversationId={activeId}
      onSelectConversation={selectConversation}
      onNewChat={newChat}
      onDeleteConversation={deleteConversation}
      onSignOut={() => signOut()}
    />
  );

  return (
    <>
      <div
        inert={busy}
        aria-hidden={busy}
        className={`flex h-full transition-[filter] duration-200 ${busy ? "pointer-events-none select-none blur-[3px]" : ""}`}
      >
        <div className="hidden w-[280px] shrink-0 md:block">{sidebar}</div>

        {sidebarOpen && (
          <div className="fixed inset-0 z-40 flex md:hidden">
            <div className="w-[85%] max-w-[300px] shadow-xl">{sidebar}</div>
            <button className="flex-1 bg-ink/20" aria-label="Close menu" onClick={() => setSidebarOpen(false)} />
          </div>
        )}

        <ChatPanel
          title={title}
          messages={messages}
          drafts={drafts}
          waiting={waiting}
          readyCount={readyFiles.length}
          hasAnyFiles={files.length > 0}
          scopeLabel={scopeLabel}
          suggestions={suggestions}
          socketStatus={socketStatus}
          onSend={ask}
          onUpload={() => pickFile()}
          onDropFile={(file) => startUpload(file)}
          onOpenSidebar={() => setSidebarOpen(true)}
        />
      </div>

      <input
        ref={fileInputRef}
        type="file"
        hidden
        accept={ACCEPTED_EXTENSIONS.map((e) => `.${e}`).join(",")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          const replacesId = versionFor.current ?? undefined;
          versionFor.current = null;
          e.target.value = "";
          if (file) startUpload(file, replacesId);
        }}
      />

      {job && <ProcessingOverlay job={job} onClose={closeJob} onRetry={() => job.fileId && retryFile(job.fileId)} />}

      {toast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-[60] max-w-[90vw] -translate-x-1/2 rounded border border-line bg-ink px-4 py-2.5 text-sm text-white shadow-lg"
        >
          {toast}
        </div>
      )}
    </>
  );
}
