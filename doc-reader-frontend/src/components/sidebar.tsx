"use client";

import { useState } from "react";
import { formatBytes, type Conversation, type DocFile, type User } from "@/lib/api";

interface SidebarProps {
  user: User | null;
  files: DocFile[];
  selectedFileIds: number[];
  onToggleFile: (id: number) => void;
  onUpload: () => void;
  onUploadVersion: (id: number) => void;
  onDeleteFile: (id: number) => void;
  onRetryFile: (id: number) => void;
  conversations: Conversation[];
  activeConversationId: number | null;
  onSelectConversation: (id: number) => void;
  onNewChat: () => void;
  onDeleteConversation: (id: number) => void;
  onSignOut: () => void;
}

export function Sidebar(props: SidebarProps) {
  const { user, files, conversations } = props;

  return (
    <aside className="flex h-full w-full flex-col border-r border-line bg-paper">
      <div className="flex items-center justify-between px-5 pb-3 pt-5">
        <span className="text-[16px] font-semibold tracking-tight">Doc Reader</span>
      </div>

      <div className="flex-1 overflow-y-auto px-3 pb-4">
        {/* Documents */}
        <section className="mt-2">
          <div className="mb-1.5 flex items-center justify-between px-2">
            <h2 className="text-xs font-medium uppercase tracking-wider text-muted">Documents</h2>
            <span className="text-xs text-faint">{files.length || ""}</span>
          </div>
          <button
            onClick={props.onUpload}
            className="mb-2 flex w-full items-center justify-center gap-2 rounded border border-dashed border-line-strong bg-surface px-3 py-2 text-sm font-medium text-ink hover:border-accent hover:text-accent"
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.75">
              <path d="M8 3v10M3 8h10" strokeLinecap="round" />
            </svg>
            Upload document
          </button>

          {files.length === 0 ? (
            <p className="px-2 py-1 text-sm text-faint">No documents yet.</p>
          ) : (
            <ul className="space-y-px">
              {files.map((f) => (
                <FileRow
                  key={f.id}
                  file={f}
                  checked={props.selectedFileIds.includes(f.id)}
                  onToggle={() => props.onToggleFile(f.id)}
                  onDelete={() => props.onDeleteFile(f.id)}
                  onRetry={() => props.onRetryFile(f.id)}
                  onNewVersion={() => props.onUploadVersion(f.id)}
                  replacing={f.replaces_file_id !== null ? files.find((o) => o.id === f.replaces_file_id) : undefined}
                />
              ))}
            </ul>
          )}
          {files.some((f) => f.status === "ready") && (
            <p className="mt-2 px-2 text-xs leading-snug text-faint">
              Tick documents to ask about only those. Leave all unticked to search everything.
            </p>
          )}
        </section>

        {/* Conversations */}
        <section className="mt-6">
          <div className="mb-1.5 flex items-center justify-between px-2">
            <h2 className="text-xs font-medium uppercase tracking-wider text-muted">Chats</h2>
            <button onClick={props.onNewChat} className="text-xs font-medium text-accent hover:underline">
              New chat
            </button>
          </div>
          {conversations.length === 0 ? (
            <p className="px-2 py-1 text-sm text-faint">Your questions will show up here.</p>
          ) : (
            <ul className="space-y-px">
              {conversations.map((c) => (
                <ConversationRow
                  key={c.id}
                  conversation={c}
                  active={c.id === props.activeConversationId}
                  onSelect={() => props.onSelectConversation(c.id)}
                  onDelete={() => props.onDeleteConversation(c.id)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{user?.full_name || user?.email || " "}</p>
          {user?.full_name && <p className="truncate text-xs text-muted">{user.email}</p>}
        </div>
        <button onClick={props.onSignOut} className="shrink-0 text-xs text-muted hover:text-ink">
          Log out
        </button>
      </div>
    </aside>
  );
}

function FileRow({ file, checked, onToggle, onDelete, onRetry, onNewVersion, replacing }: {
  file: DocFile;
  checked: boolean;
  onToggle: () => void;
  onDelete: () => void;
  onRetry: () => void;
  onNewVersion: () => void;
  replacing?: DocFile;
}) {
  const [confirming, setConfirming] = useState(false);
  const [open, setOpen] = useState(false);
  const ready = file.status === "ready";
  const busy = file.status === "pending" || file.status === "processing";

  let meta: React.ReactNode = `${file.file_type.toUpperCase()} · ${formatBytes(file.size_bytes)}`;
  if (ready && file.page_count) meta = `${file.file_type.toUpperCase()} · ${file.page_count} pg`;
  if (busy) meta = <span className="text-accent">Processing…</span>;
  if (file.status === "failed")
    meta = (
      <span className="text-danger">
        Failed ·{" "}
        <button onClick={onRetry} className="underline underline-offset-2 hover:no-underline">
          retry
        </button>
      </span>
    );

  if (confirming) {
    return (
      <li className="rounded bg-danger-soft px-2 py-2 text-sm">
        <p className="text-danger">Delete “{file.file_name}”?</p>
        <p className="mt-0.5 text-xs text-danger/80">The file, its index and any answers that used it are removed for good.</p>
        <span className="mt-1.5 flex gap-3">
          <button onClick={onDelete} className="font-medium text-danger hover:underline">
            Delete
          </button>
          <button onClick={() => setConfirming(false)} className="text-muted hover:text-ink">
            Cancel
          </button>
        </span>
      </li>
    );
  }

  return (
    <li className={`group rounded px-2 py-1.5 ${open ? "bg-surface" : "hover:bg-surface"}`}>
      <div className="flex items-start gap-2.5">
        <input
          type="checkbox"
          aria-label={`Ask about ${file.file_name}`}
          checked={checked}
          disabled={!ready}
          onChange={onToggle}
          className="mt-1 h-3.5 w-3.5 shrink-0 accent-accent disabled:opacity-30"
        />
        <button onClick={() => setOpen((o) => !o)} className="min-w-0 flex-1 text-left" aria-expanded={open}>
          <p className="truncate text-sm" title={file.file_name}>
            {file.file_name}
          </p>
          <p className="text-xs text-muted">{meta}</p>
        </button>
        <button
          onClick={() => setConfirming(true)}
          aria-label={`Delete ${file.file_name}`}
          className="mt-0.5 shrink-0 rounded p-0.5 text-faint opacity-0 hover:text-danger focus:opacity-100 group-hover:opacity-100"
        >
          <TrashIcon />
        </button>
      </div>

      {busy && replacing && (
        <p className="ml-6 mt-1 text-xs text-muted">Replaces the older version when done.</p>
      )}

      {open && (
        <div className="ml-6 mt-1.5 space-y-2 pb-1">
          {file.summary ? (
            <p className="text-xs leading-relaxed text-muted">{file.summary}</p>
          ) : ready ? (
            <p className="text-xs text-faint">No summary for this document.</p>
          ) : null}
          {ready && (
            <button onClick={onNewVersion} className="text-xs font-medium text-accent hover:underline">
              Upload new version
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function ConversationRow({ conversation, active, onSelect, onDelete }: {
  conversation: Conversation;
  active: boolean;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  if (confirming) {
    return (
      <li className="flex items-center justify-between gap-2 rounded bg-danger-soft px-2 py-2 text-sm">
        <span className="text-danger">Delete this chat?</span>
        <span className="flex shrink-0 gap-2">
          <button onClick={onDelete} className="font-medium text-danger hover:underline">
            Delete
          </button>
          <button onClick={() => setConfirming(false)} className="text-muted hover:text-ink">
            Cancel
          </button>
        </span>
      </li>
    );
  }

  return (
    <li className={`group flex items-center rounded ${active ? "bg-surface shadow-[inset_2px_0_0_var(--color-accent)]" : "hover:bg-surface"}`}>
      <button onClick={onSelect} className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-sm" title={conversation.title}>
        {conversation.title}
      </button>
      <button
        onClick={() => setConfirming(true)}
        aria-label="Delete chat"
        className="mr-1.5 shrink-0 rounded p-0.5 text-faint opacity-0 hover:text-danger focus:opacity-100 group-hover:opacity-100"
      >
        <TrashIcon />
      </button>
    </li>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
