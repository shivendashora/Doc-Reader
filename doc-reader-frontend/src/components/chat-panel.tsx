"use client";

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ACCEPTED_EXTENSIONS, MAX_UPLOAD_MB, type ChatMessage, type Source } from "@/lib/api";
import type { SocketStatus } from "@/lib/use-socket";

/** A question that has been sent but not yet acknowledged by the server. */
export interface DraftMessage {
  localId: string;
  content: string;
  state: "sending" | "failed";
  error?: string;
}

interface ChatPanelProps {
  title: string;
  messages: ChatMessage[];
  drafts: DraftMessage[];
  waiting: boolean;
  readyCount: number;
  hasAnyFiles: boolean;
  scopeLabel: string;
  suggestions: string[];
  socketStatus: SocketStatus;
  onSend: (question: string) => void;
  onUpload: () => void;
  onDropFile: (file: File) => void;
  onOpenSidebar: () => void;
}

export function ChatPanel(props: ChatPanelProps) {
  const { messages, drafts, waiting, readyCount, socketStatus } = props;
  const [text, setText] = useState("");
  const [dragging, setDragging] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Keep the newest message in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, drafts.length, waiting]);

  // Grow the textarea with its content, up to a limit.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text]);

  const canAsk = readyCount > 0 && socketStatus === "open" && !waiting;
  let disabledReason: string | null = null;
  if (readyCount === 0) disabledReason = "Upload a document first";
  else if (socketStatus !== "open") disabledReason = "Connecting to the server…";

  function submit(e?: FormEvent) {
    e?.preventDefault();
    const q = text.trim();
    if (!q || !canAsk) return;
    props.onSend(q);
    setText("");
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  const empty = messages.length === 0 && drafts.length === 0;

  return (
    <section
      className="relative flex h-full min-w-0 flex-1 flex-col bg-surface"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer.files[0];
        if (file) props.onDropFile(file);
      }}
    >
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-5">
        <button onClick={props.onOpenSidebar} className="-ml-1 rounded p-1 text-muted hover:text-ink md:hidden" aria-label="Open menu">
          <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.75">
            <path d="M2.5 4h11M2.5 8h11M2.5 12h11" strokeLinecap="round" />
          </svg>
        </button>
        <h1 className="min-w-0 flex-1 truncate text-[15px] font-medium">{props.title}</h1>
        <ConnectionBadge status={socketStatus} />
      </header>

      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[720px] px-5 py-8">
          {empty ? (
            <EmptyState
              readyCount={readyCount}
              hasAnyFiles={props.hasAnyFiles}
              onUpload={props.onUpload}
              suggestions={props.suggestions}
              canAsk={canAsk}
              onAsk={props.onSend}
            />
          ) : (
            <div className="space-y-7">
              {messages.map((m) => (m.role === "user" ? <Question key={m.id} text={m.content} /> : <Answer key={m.id} message={m} />))}
              {drafts.map((d) => (
                <div key={d.localId}>
                  <Question text={d.content} faded={d.state === "sending"} />
                  {d.state === "failed" && (
                    <p className="mt-2 text-right text-sm text-danger">Not sent: {d.error}</p>
                  )}
                </div>
              ))}
              {waiting && <Thinking />}
            </div>
          )}
        </div>
      </div>

      <div className="shrink-0 border-t border-line bg-surface px-5 pb-5 pt-3">
        <form onSubmit={submit} className="mx-auto w-full max-w-[720px]">
          <div className="mb-1.5 flex items-center justify-between text-xs text-muted">
            <span>{readyCount > 0 ? props.scopeLabel : " "}</span>
            <span className="hidden sm:inline">Enter to send · Shift + Enter for a new line</span>
          </div>
          <div className="flex items-end gap-2 rounded-md border border-line-strong bg-surface px-3 py-2 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15">
            <textarea
              ref={inputRef}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={disabledReason ?? "Ask a question about your documents"}
              disabled={readyCount === 0}
              maxLength={4000}
              className="max-h-[180px] flex-1 resize-none bg-transparent py-1 text-[15px] outline-none placeholder:text-faint disabled:cursor-not-allowed"
            />
            <button
              type="submit"
              disabled={!canAsk || !text.trim()}
              className="shrink-0 rounded bg-accent px-3.5 py-1.5 text-sm font-medium text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-line-strong"
            >
              Ask
            </button>
          </div>
        </form>
      </div>

      {dragging && (
        <div className="pointer-events-none absolute inset-3 z-10 flex items-center justify-center rounded-md border-2 border-dashed border-accent bg-accent-soft/90">
          <p className="font-medium text-accent">Drop to upload</p>
        </div>
      )}
    </section>
  );
}

function EmptyState({ readyCount, hasAnyFiles, onUpload, suggestions, canAsk, onAsk }: {
  readyCount: number;
  hasAnyFiles: boolean;
  onUpload: () => void;
  suggestions: string[];
  canAsk: boolean;
  onAsk: (question: string) => void;
}) {
  if (readyCount > 0) {
    return (
      <div className="pt-16">
        <div className="text-center">
          <p className="text-lg font-medium">What would you like to know?</p>
          <p className="mx-auto mt-2 max-w-sm text-sm text-muted">
            Ask anything about {readyCount === 1 ? "your document" : `your ${readyCount} documents`}. Answers point back to the
            passages they came from.
          </p>
        </div>
        {suggestions.length > 0 && (
          <div className="mx-auto mt-8 max-w-md">
            <p className="mb-2 text-xs font-medium uppercase tracking-wider text-muted">You could ask</p>
            <ul className="divide-y divide-line rounded-md border border-line">
              {suggestions.map((q) => (
                <li key={q}>
                  <button
                    onClick={() => onAsk(q)}
                    disabled={!canAsk}
                    className="w-full px-4 py-2.5 text-left text-sm hover:bg-paper disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {q}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="pt-12">
      <button
        onClick={onUpload}
        className="block w-full rounded-md border-2 border-dashed border-line-strong px-6 py-14 text-center hover:border-accent hover:bg-accent-soft/40"
      >
        <span className="block text-lg font-medium">{hasAnyFiles ? "None of your documents are ready" : "Upload your first document"}</span>
        <span className="mt-2 block text-sm text-muted">Click to choose a file, or drag one anywhere here.</span>
        <span className="mt-4 block font-mono text-xs text-faint">
          {ACCEPTED_EXTENSIONS.map((e) => e.toUpperCase()).join(" · ")} — up to {MAX_UPLOAD_MB} MB
        </span>
      </button>
    </div>
  );
}

function Question({ text, faded }: { text: string; faded?: boolean }) {
  return (
    <div className={`flex justify-end ${faded ? "opacity-60" : ""}`}>
      <p className="max-w-[85%] whitespace-pre-wrap rounded-md bg-paper px-4 py-2.5">{text}</p>
    </div>
  );
}

function Answer({ message }: { message: ChatMessage }) {
  if (message.status === "error" && message.error?.startsWith("This answer was removed")) {
    return <p className="text-sm italic text-faint">{message.error}</p>;
  }
  if (message.status === "error") {
    return (
      <div className="rounded border border-danger/25 bg-danger-soft px-4 py-3 text-sm text-danger">
        Couldn&apos;t get an answer. {message.error}
      </div>
    );
  }
  return (
    <div>
      <div className="answer">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{cleanAnswer(message.content)}</ReactMarkdown>
      </div>
      <Sources sources={message.sources} />
    </div>
  );
}

/**
 * Remove inline citations the model sometimes writes ("[report.pdf, page 2]",
 * "【report.pdf, page 2】"): sources are already listed under each answer.
 */
export function cleanAnswer(text: string): string {
  return text
    .replace(/\s*【[^】]*】/g, "")
    .replace(/\s*\[[^\]\n]*\.(?:pdf|docx?|txt|md)(?:,\s*(?:page|p\.)\s*[\d\s,–-]+)?\]/gi, "")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

function Sources({ sources }: { sources: Source[] }) {
  const [open, setOpen] = useState<number | null>(null);
  if (sources.length === 0) return null;
  const active = open !== null ? sources[open] : undefined;
  return (
    <div className="mt-3 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-0.5 text-faint">Sources</span>
        {sources.map((s, i) => (
          <button
            key={i}
            onClick={() => setOpen(open === i ? null : i)}
            aria-expanded={open === i}
            disabled={!s.excerpt}
            title={s.excerpt ? "Show the passage" : undefined}
            className={`rounded border px-2 py-0.5 ${
              open === i ? "border-accent bg-accent-soft text-accent" : "border-line text-muted enabled:hover:border-line-strong"
            }`}
          >
            {s.file_name}
            {s.page !== null && <span className={open === i ? "" : "text-faint"}> · p. {s.page}</span>}
            {s.old_version && <span className={open === i ? "" : "text-faint"}> · older version</span>}
          </button>
        ))}
      </div>
      {active?.excerpt && (
        <blockquote className="mt-2 border-l-2 border-accent/40 bg-paper px-3 py-2 leading-relaxed text-muted">
          {active.excerpt}
        </blockquote>
      )}
    </div>
  );
}

function Thinking() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted">
      <span className="flex gap-1">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-faint" />
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-faint [animation-delay:150ms]" />
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-faint [animation-delay:300ms]" />
      </span>
      Reading your documents…
    </div>
  );
}

function ConnectionBadge({ status }: { status: SocketStatus }) {
  if (status === "open") return null;
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted">
      <span className={`h-1.5 w-1.5 rounded-full ${status === "connecting" ? "animate-pulse bg-amber-500" : "bg-danger"}`} />
      {status === "connecting" ? "Connecting" : "Offline, retrying"}
    </span>
  );
}
