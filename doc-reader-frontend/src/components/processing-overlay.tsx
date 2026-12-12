"use client";

import { useEffect, useRef } from "react";
import { fileExtension, formatBytes, type IngestStage } from "@/lib/api";

export interface UploadJob {
  fileName: string;
  size: number;
  phase: "uploading" | "processing" | "done" | "failed";
  uploadFraction: number;
  fileId?: number;
  stage?: IngestStage;
  message?: string;
  progress?: { done: number; total: number };
  pageCount?: number | null;
  chunkCount?: number | null;
  error?: string;
  reused?: boolean;
}

type StepKey = "upload" | "loading" | "chunking" | "embedding" | "storing";

const STEPS: { key: StepKey; label: string }[] = [
  { key: "upload", label: "Uploading file" },
  { key: "loading", label: "Reading the document" },
  { key: "chunking", label: "Splitting text into chunks" },
  { key: "embedding", label: "Creating embeddings" },
  { key: "storing", label: "Saving to your library" },
];

function currentStep(job: UploadJob): number {
  if (job.phase === "uploading") return 0;
  if (job.phase === "done") return STEPS.length;
  switch (job.stage) {
    case "loading":
      return 1;
    case "chunking":
      return 2;
    case "embedding":
      return 3;
    case "storing":
      return 4;
    case "completed":
      return STEPS.length;
    default:
      return 1; // received / waiting for the pipeline
  }
}

/** One number for the bar, weighted by how long each stage usually takes. */
export function overallPercent(job: UploadJob): number {
  if (job.phase === "done") return 100;
  if (job.phase === "uploading") return Math.round(job.uploadFraction * 10);
  switch (job.stage) {
    case "loading":
      return job.pageCount ? 24 : 16;
    case "chunking":
      return 30;
    case "embedding": {
      const p = job.progress;
      return Math.round(34 + (p && p.total ? (p.done / p.total) * 56 : 0));
    }
    case "storing":
      return 94;
    case "completed":
      return 100;
    default:
      return 12;
  }
}

export function ProcessingOverlay({ job, onClose, onRetry }: {
  job: UploadJob;
  onClose: () => void;
  onRetry: () => void;
}) {
  const percent = overallPercent(job);
  const step = currentStep(job);
  const failedAt = job.phase === "failed" ? step : -1;
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (job.phase === "done" || job.phase === "failed") closeRef.current?.focus();
  }, [job.phase]);

  // Close a finished job on its own after a moment.
  useEffect(() => {
    if (job.phase !== "done") return;
    const t = setTimeout(onClose, 2200);
    return () => clearTimeout(t);
  }, [job.phase, onClose]);

  const ext = fileExtension(job.fileName).toUpperCase() || "FILE";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/15 p-5">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="processing-title"
        className="w-full max-w-[440px] rounded-md border border-line bg-surface shadow-[0_8px_30px_rgba(29,28,26,0.12)]"
      >
        <div className="flex items-start gap-3 border-b border-line px-6 py-5">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded border border-line-strong font-mono text-[10px] font-medium text-muted">
            {ext.slice(0, 4)}
          </span>
          <div className="min-w-0">
            <h2 id="processing-title" className="font-semibold">
              {job.phase === "done"
                ? job.reused
                  ? "Already in your library"
                  : "Ready to go"
                : job.phase === "failed"
                  ? "Couldn't process this file"
                  : "Processing your document"}
            </h2>
            <p className="truncate text-sm text-muted" title={job.fileName}>
              {job.fileName} · {formatBytes(job.size)}
            </p>
          </div>
        </div>

        <div className="px-6 py-5">
          <div className="mb-1.5 flex items-baseline justify-between text-sm">
            <span className="text-muted" aria-live="polite">
              {job.phase === "failed"
                ? "Stopped"
                : job.phase === "done"
                  ? summary(job)
                  : (STEPS[step]?.label ?? "Finishing up")}
            </span>
            <span className="font-mono text-xs text-muted">{percent}%</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-paper"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div
              className={`h-full rounded-full transition-[width] duration-500 ease-out ${job.phase === "failed" ? "bg-danger" : "bg-accent"}`}
              style={{ width: `${Math.max(percent, 2)}%` }}
            />
          </div>

          <ol className="mt-5 space-y-2.5">
            {STEPS.map((s, i) => {
              const state =
                i === failedAt ? "failed" : i < step ? "done" : i === step && job.phase !== "failed" ? "active" : "todo";
              return (
                <li key={s.key} className="flex gap-3 text-sm">
                  <StepMark state={state} />
                  <div className="min-w-0">
                    <span className={state === "todo" ? "text-faint" : state === "failed" ? "text-danger" : ""}>
                      {s.label}
                    </span>
                    {state === "active" && (
                      <span className="block text-xs text-muted">
                        {s.key === "upload" ? `${Math.round(job.uploadFraction * 100)}% sent` : job.message}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          {job.phase === "failed" && (
            <p className="mt-5 rounded border border-danger/25 bg-danger-soft px-3 py-2 text-sm text-danger">
              {job.error ?? "Something went wrong."}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-line px-6 py-4">
          {job.phase === "uploading" || job.phase === "processing" ? (
            <p className="text-xs text-muted">Keep this tab open. You can ask questions as soon as this is done.</p>
          ) : (
            <>
              <span />
              <div className="flex gap-2">
                {job.phase === "failed" && job.fileId !== undefined && (
                  <button
                    onClick={onRetry}
                    className="rounded border border-line-strong px-3.5 py-1.5 text-sm font-medium hover:bg-paper"
                  >
                    Try again
                  </button>
                )}
                <button
                  ref={closeRef}
                  onClick={onClose}
                  className="rounded bg-accent px-3.5 py-1.5 text-sm font-medium text-white hover:bg-accent-hover"
                >
                  {job.phase === "done" ? "Start asking" : "Close"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function summary(job: UploadJob): string {
  const parts: string[] = [];
  if (job.pageCount) parts.push(`${job.pageCount} page${job.pageCount === 1 ? "" : "s"}`);
  if (job.chunkCount) parts.push(`${job.chunkCount} chunks`);
  return parts.length ? parts.join(" · ") : "Done";
}

function StepMark({ state }: { state: "done" | "active" | "todo" | "failed" }) {
  if (state === "done") {
    return (
      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent text-white">
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M2.5 6.2l2.3 2.3 4.7-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="mt-0.5 h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
    );
  }
  if (state === "failed") {
    return (
      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-danger text-white">
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M3.5 3.5l5 5M8.5 3.5l-5 5" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  return <span className="mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 border-line-strong" />;
}
