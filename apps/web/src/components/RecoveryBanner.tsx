"use client";

import { CheckCircle2, Loader2, RotateCcw, WifiOff, X } from "lucide-react";
import type { MediaRecoveryState } from "./useAgentChat";

interface RecoveryBannerProps {
  recovery: MediaRecoveryState;
  onRetry: () => void;
  onDismiss: () => void;
}

/**
 * Connection-lost / recovering state for durable media jobs. Shown instead of
 * the red error banner while the browser polls the server for the result of a
 * generation that outlived the chat connection.
 */
export function RecoveryBanner({ recovery, onRetry, onDismiss }: RecoveryBannerProps) {
  const recovering = recovery.status === "recovering";
  const recovered = recovery.status === "recovered";
  const tone = recovered
    ? "border-emerald-900/40 bg-emerald-950/30 text-emerald-100"
    : recovering
      ? "border-amber-900/40 bg-amber-950/30 text-amber-100"
      : "border-red-900/40 bg-red-950/30 text-red-200";
  return (
    <div
      aria-live="polite"
      className={`flex items-center justify-between gap-4 border-y px-6 py-2.5 text-xs ${tone}`}
    >
      <div className="flex items-center gap-2 overflow-hidden">
        {recovered ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
        ) : recovering ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-400" />
        ) : (
          <WifiOff className="h-4 w-4 shrink-0 text-red-400" />
        )}
        <span className="truncate">
          <strong className="font-mono uppercase">
            [{recovering ? "RECOVERING" : recovery.status.toUpperCase()}]
          </strong>{" "}
          {recovery.message}
          {recovering && recovery.attempts > 0 ? ` (check ${recovery.attempts})` : ""}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {!recovering && !recovered && (
          <button
            onClick={onRetry}
            type="button"
            className="flex items-center gap-1.5 rounded-md border border-red-800 bg-red-950 px-3 py-1 font-medium text-red-300 transition-colors hover:bg-red-900"
          >
            <RotateCcw className="h-3 w-3" />
            Retry
          </button>
        )}
        <button
          onClick={onDismiss}
          type="button"
          aria-label="Dismiss"
          className="rounded-md p-1 opacity-70 transition-opacity hover:opacity-100"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
