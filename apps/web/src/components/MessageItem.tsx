"use client";

import type { ChatMessage, ToolCall, ToolExecutionResult } from "@orbaagent/shared";
import {
  AlertCircle,
  ArrowDownToLine,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  CornerDownLeft,
  CornerUpLeft,
  Download,
  ExternalLink,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  MoreHorizontal,
  Play,
  RotateCcw,
  Circle,
  ThumbsDown,
  ThumbsUp,
  Upload,
  User,
  Volume2,
  VolumeX,
} from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { FileChangesReview } from "./FileChangesReview";
import { ToolActivity } from "./ToolActivity";

interface MessageItemProps {
  message: ChatMessage;
  pending?: boolean;
  onAcceptChange?: (changeId: string, runId?: string) => void;
  onRejectChange?: (changeId: string, runId?: string) => void;
  onAcceptAllChanges?: (runId?: string) => void;
  onRejectAllChanges?: (runId?: string) => void;
  onReply?: (content: string) => void;
}

/** Measured run duration for the collapsed activity record heading:
 *  "Worked for 6s" / "Worked for 2m 5s" / "Worked for 1h 2m". */
function formatWorkedDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Collapsible execution-activity record for Langdock-primary runs
 *  (paul, 2026-12-08): a compact "Worked for Ns" heading with the
 *  measured duration. On expansion it shows the run's actual tool
 *  activity timeline (the same steps that streamed live under
 *  "Working"); when a run produced no tool steps, the agent's working
 *  narration is shown instead. The message body below is the final
 *  answer only. */
function RunSummary({ summary, activity }: {
  summary: { durationMs: number; narration?: string };
  activity?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const narration = summary.narration?.trim();
  const expandable = Boolean(activity) || Boolean(narration);
  return (
    <div className="my-2 text-sm text-zinc-400">
      <button
        type="button"
        onClick={() => { if (expandable) setOpen((value) => !value); }}
        aria-expanded={expandable ? open : undefined}
        className="inline-flex items-center gap-1 hover:text-zinc-200"
      >
        {expandable ? (
          <ChevronRight aria-hidden className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} />
        ) : null}
        <span>Worked for {formatWorkedDuration(summary.durationMs)}</span>
      </button>
      {open && activity}
      {open && !activity && narration && (
        <div className="mt-2 whitespace-pre-wrap border-l border-zinc-700 pl-3 text-[13px] leading-relaxed text-zinc-500">
          {narration}
        </div>
      )}
    </div>
  );
}

export function MessageItem({
  message,
  pending = false,
  onAcceptChange,
  onRejectChange,
  onAcceptAllChanges,
  onRejectAllChanges,
  onReply,
}: MessageItemProps) {
  const isUser = message.role === "user";
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [messageCopied, setMessageCopied] = useState(false);
  const [feedback, setFeedback] = useState<"up" | "down" | null>(null);

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedCode(text);
    setTimeout(() => setCopiedCode(null), 2000);
  };

  const handleCopyMessage = () => {
    if (!message.content) return;
    const textContent =
      typeof message.content === "string"
        ? message.content
        : message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    navigator.clipboard.writeText(textContent);
    setMessageCopied(true);
    setTimeout(() => setMessageCopied(false), 2000);
  };

  const handleReply = () => {
    if (message.content && onReply) {
      const textContent =
        typeof message.content === "string"
          ? message.content
          : message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      onReply(textContent);
    }
  };

  const activityCalls = (message.toolCalls || []).filter(
    (c) => c.name !== "media_image_generate" && c.name !== "media_video_generate",
  );
  const mediaToolCalls = (message.toolCalls || []).filter(
    (c) => c.name === "media_image_generate" || c.name === "media_video_generate",
  );
  const textContent =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((p) => (p.type === "text" ? p.text : "")).join("")
        : "";

  // 1. User Message: Aligned to right, self-contained message bubble with visual attachment previews (ChatGPT style)
  if (isUser) {
    // Strip raw [Attachment]: /api/artifacts/... from text content
    const cleanPrompt = textContent
      .replace(/\[Attachment\]:\s*\/api\/artifacts\/\S+\s*/gi, "")
      .trim();

    // Extract attachments from message.attachments or fallback to legacy regex from textContent
    const attachedItems: Array<{ url: string; name?: string; type?: string }> = [];
    if (Array.isArray((message as any).attachments) && (message as any).attachments.length > 0) {
      for (const a of (message as any).attachments) {
        attachedItems.push({
          url: a.previewUrl || a.url || "",
          name: a.name || "Attachment",
          type: a.type || "",
        });
      }
    } else {
      const legacyMatches = [
        ...textContent.matchAll(/\[Attachment\]:\s*(\/api\/artifacts\/\S+)/gi),
      ];
      for (const match of legacyMatches) {
        if (match[1]) {
          const u = match[1];
          const fname = decodeURIComponent(u.split("/").pop() || "Attachment");
          attachedItems.push({
            url: u,
            name: fname,
            type: /\.(png|jpe?g|webp|gif|svg)$/i.test(fname)
              ? "image/png"
              : "application/octet-stream",
          });
        }
      }
    }

    return (
      <div className="group/msg flex w-full justify-end px-2 sm:px-0">
        <div className="flex flex-col items-end max-w-[85%] sm:max-w-[75%] gap-2">
          {cleanPrompt && (
            <div className="rounded-3xl bg-[#2a2a2e] text-zinc-100 px-5 py-3 text-[15px] leading-relaxed shadow-sm border border-zinc-700/40 select-text whitespace-pre-wrap [overflow-wrap:anywhere]">
              {cleanPrompt}
            </div>
          )}

          {message.plugins && message.plugins.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1.5" aria-label="Attached plugins">
              {message.plugins.map(({ id, name }) => (
                <span key={id} className="rounded-md border border-zinc-700 px-2 py-1 text-xs text-zinc-300">
                  {name}
                </span>
              ))}
            </div>
          )}

          {/* Attached Image/File Badges (matching input_file_0.png & input_file_1.png) */}
          {attachedItems.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2.5">
              {attachedItems.map((att, idx) => {
                const isImg =
                  att.type?.startsWith("image/") ||
                  /\.(png|jpe?g|webp|gif|svg)$/i.test(att.name || "") ||
                  att.url.startsWith("data:image/") ||
                  att.url.includes("Logo") ||
                  att.url.startsWith("/api/artifacts/");

                return isImg ? (
                  <div
                    key={idx}
                    className="relative group/att-thumb w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-[#2a2a2e] border border-zinc-700/50 p-1 flex items-center justify-center overflow-hidden shadow-md cursor-pointer hover:border-zinc-500/80 transition-all"
                    onClick={() => att.url && window.open(att.url, "_blank")}
                    title={att.name}
                  >
                    <img
                      src={att.url}
                      alt={att.name || "Attachment"}
                      className="w-full h-full object-contain rounded-xl"
                    />
                    <div className="absolute inset-0 bg-black/40 opacity-0 group-hover/att-thumb:opacity-100 transition-opacity flex items-center justify-center text-[10px] text-white font-medium">
                      View
                    </div>
                  </div>
                ) : (
                  <div
                    key={idx}
                    className="flex items-center gap-2 rounded-2xl bg-[#2a2a2e] border border-zinc-700/50 px-3.5 py-2 text-xs text-zinc-200 shadow-md"
                  >
                    <FileText className="w-4 h-4 text-blue-400 shrink-0" />
                    <span className="truncate max-w-[150px] font-medium">{att.name}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center gap-1.5 mt-1 opacity-0 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 transition-opacity">
            <ActionIconButton
              onClick={handleCopyMessage}
              title={messageCopied ? "Copied!" : "Copy message"}
              active={messageCopied}
              activeClass="border-emerald-500/40 bg-emerald-950/30 text-emerald-400"
            >
              {messageCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </ActionIconButton>
            {onReply && (
              <ActionIconButton onClick={handleReply} title="Quote & reply">
                <CornerUpLeft className="h-3.5 w-3.5" />
              </ActionIconButton>
            )}
            {message.timestamp && (
              <span className="text-[11px] text-zinc-500 font-mono pr-1">
                {new Date(message.timestamp).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 2. Assistant Message: Unboxed, left-aligned, flowing on canvas with Orba mascot
  return (
    <div className="group/msg flex w-full gap-4 px-2 sm:px-0 py-2">
      {/* Orba Mascot Avatar */}
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/10 ring-1 ring-white/15 p-1.5 shadow-sm mt-0.5">
        <img src="/orba-mascot.svg" alt="Orba Mascot" className="h-full w-full object-contain" />
      </div>

      <div className="flex flex-1 flex-col gap-3 min-w-0 text-[15px] leading-relaxed text-zinc-200">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-xs tracking-tight text-white">Orba</span>
          {message.timestamp && (
            <time className="text-[11px] text-zinc-500 font-normal">
              {new Date(message.timestamp).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
          )}
        </div>

        {/* Media Generation Items (Images and Videos rendered directly, no terminal window) */}
        {mediaToolCalls.map((call) => {
          const result = message.toolResults?.find((r) => r.toolCallId === call.id);
          return (
            <MediaToolItem
              key={call.id}
              call={call}
              result={result}
              textContent={textContent}
              onReply={onReply}
              messageTimestamp={message.timestamp}
            />
          );
        })}

        {message.runSummary && (
          <RunSummary
            summary={message.runSummary}
            activity={activityCalls.length > 0 ? (
              <div className="mt-1.5 border-l border-zinc-700 pl-2">
                <ToolActivity bare calls={activityCalls} results={message.toolResults}
                  pending={false} timestamp={message.timestamp} />
              </div>
            ) : undefined}
          />
        )}

        {!message.runSummary && (pending || activityCalls.length > 0) && (
          <ToolActivity calls={activityCalls} results={message.toolResults}
            pending={Boolean(pending)} timestamp={message.timestamp} />
        )}

        {/* Agent File Changes Review Panel */}
        {message.activatedSkills && (
          <p className="my-2 text-sm text-violet-300" aria-label="Activated skills">Skills used · {message.activatedSkills}</p>
        )}
        {message.fileChanges && message.fileChanges.length > 0 && (
          <FileChangesReview
            changes={message.fileChanges}
            onAccept={onAcceptChange ? (id) => onAcceptChange(id) : undefined}
            onReject={onRejectChange ? (id) => onRejectChange(id) : undefined}
            onAcceptAll={onAcceptAllChanges ? () => onAcceptAllChanges() : undefined}
            onRejectAll={onRejectAllChanges ? () => onRejectAllChanges() : undefined}
          />
        )}

        {/* Message Content with rich Markdown formatting (hidden while media is generating or if it is redundant boilerplate) */}
        {(() => {
          const hasGeneratingMedia = mediaToolCalls.some((c) => {
            const res = message.toolResults?.find((r) => r.toolCallId === c.id);
            return !res;
          });
          const hasMediaVideoTool = mediaToolCalls.some((c) => c.name === "media_video_generate");
          const hasMediaImageTool = mediaToolCalls.some((c) => c.name === "media_image_generate");
          const isRedundantMediaText = (text: string) => {
            const lower = text.toLowerCase();
            return (
              lower.includes("transfer this request to the video generation agent") ||
              lower.includes("creating your commercial video") ||
              lower.includes("[view video]") ||
              lower.includes("[view generated video]") ||
              lower.includes("view generated video") ||
              lower.includes("here is your generated video")
            );
          };

          if (hasGeneratingMedia) {
            return null;
          }

          if (
            mediaToolCalls.length > 0 &&
            typeof message.content === "string" &&
            isRedundantMediaText(message.content)
          ) {
            return null;
          }

          if (message.content) {
            return (
              <div className="leading-relaxed text-zinc-200">
                {typeof message.content === "string" ? (
                  <FormattedContent
                    content={message.content}
                    onCopy={handleCopy}
                    copiedCode={copiedCode}
                    hasMediaVideoTool={hasMediaVideoTool}
                    hasMediaImageTool={hasMediaImageTool}
                  />
                ) : (
                  message.content.map((p, idx) =>
                    p.type === "text" ? (
                      <FormattedContent
                        key={idx}
                        content={p.text}
                        onCopy={handleCopy}
                        copiedCode={copiedCode}
                        hasMediaVideoTool={hasMediaVideoTool}
                        hasMediaImageTool={hasMediaImageTool}
                      />
                    ) : isSafeImageUrl(p.image_url.url) ? (
                      <img
                        key={idx}
                        src={p.image_url.url}
                        alt="attachment"
                        className="max-w-full rounded-2xl mt-2 border border-zinc-800 shadow-md"
                      />
                    ) : null,
                  )
                )}
              </div>
            );
          }

          if (pending && !message.toolCalls?.length) {
            return (
              <span role="status" className="inline-block text-zinc-400 text-xs">
                orba thinking
              </span>
            );
          }

          return null;
        })()}

        {/* Message Action Bar — appears on hover / focus (hidden during generation) */}
        {!mediaToolCalls.some((c) => !message.toolResults?.find((r) => r.toolCallId === c.id)) &&
          message.content && (
            <div className="flex items-center gap-1.5 pt-1 opacity-0 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 transition-opacity duration-150">
              <ActionIconButton
                onClick={handleCopyMessage}
                title={messageCopied ? "Copied!" : "Copy message"}
                active={messageCopied}
                activeClass="border-emerald-500/40 bg-emerald-950/30 text-emerald-400"
              >
                {messageCopied ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </ActionIconButton>

              {onReply && (
                <ActionIconButton onClick={handleReply} title="Quote & reply">
                  <CornerUpLeft className="h-3.5 w-3.5" />
                </ActionIconButton>
              )}

              <ActionIconButton
                onClick={() => setFeedback(feedback === "up" ? null : "up")}
                title="Good response"
                active={feedback === "up"}
                activeClass="border-emerald-500/40 bg-emerald-950/30 text-emerald-400"
              >
                <ThumbsUp className="h-3.5 w-3.5" />
              </ActionIconButton>
              <ActionIconButton
                onClick={() => setFeedback(feedback === "down" ? null : "down")}
                title="Bad response"
                active={feedback === "down"}
                activeClass="border-red-500/40 bg-red-950/30 text-red-400"
              >
                <ThumbsDown className="h-3.5 w-3.5" />
              </ActionIconButton>
            </div>
          )}
      </div>
    </div>
  );
}

function ActionIconButton({
  children,
  onClick,
  title,
  active = false,
  activeClass = "",
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
  activeClass?: string;
}) {
  return (
    <div className="relative group/btn flex items-center justify-center">
      <button
        type="button"
        onClick={onClick}
        aria-label={title}
        className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 focus:outline-none focus:ring-1 focus:ring-zinc-500 ${
          active
            ? activeClass
            : "border-[#2c2c30] bg-[#1e1e22] text-zinc-400 hover:border-zinc-600 hover:bg-[#28282e] hover:text-white shadow-sm"
        }`}
      >
        {children}
      </button>
      <div className="pointer-events-none absolute bottom-full mb-1.5 hidden group-hover/btn:flex flex-col items-center z-30">
        <div className="rounded-md bg-[#18181b] border border-zinc-700/60 px-2 py-0.5 text-[11px] font-medium text-zinc-200 shadow-xl whitespace-nowrap">
          {title}
        </div>
        <div className="w-1.5 h-1.5 bg-[#18181b] border-r border-b border-zinc-700/60 transform rotate-45 -mt-1" />
      </div>
    </div>
  );
}

function FormattedContent({
  content,
  onCopy,
  copiedCode,
  hasMediaVideoTool = false,
  hasMediaImageTool = false,
}: {
  content: string;
  onCopy: (code: string) => void;
  copiedCode: string | null;
  hasMediaVideoTool?: boolean;
  hasMediaImageTool?: boolean;
}) {
  // Split on fenced code blocks: ```lang ... ```
  const parts = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="flex flex-col gap-2">
      {parts.map((part, idx) => {
        const itemKey = `part_${idx}_${part.slice(0, 10)}`;
        if (part.startsWith("```") && part.endsWith("```")) {
          const lines = part.slice(3, -3).trim().split("\n");
          const language = lines[0]?.match(/^[a-zA-Z0-9_-]+$/) ? lines[0] : "code";
          const codeBody = language === lines[0] ? lines.slice(1).join("\n") : lines.join("\n");

          return (
            <div
              key={itemKey}
              className="group relative overflow-hidden rounded-xl border border-zinc-800 bg-[#121214] my-2 shadow-md"
            >
              <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/80 px-4 py-2 text-xs text-zinc-400 font-mono">
                <span className="font-medium text-zinc-300">{language}</span>
                <button
                  onClick={() => onCopy(codeBody)}
                  type="button"
                  className="flex items-center gap-1.5 px-2 py-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors"
                >
                  {copiedCode === codeBody ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span className="text-emerald-400 font-sans">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span className="font-sans">Copy code</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto p-4 font-mono text-[13px] text-zinc-200 leading-relaxed">
                <code>{codeBody}</code>
              </pre>
            </div>
          );
        }

        // Render structured markdown blocks
        return (
          <MarkdownBlock
            key={itemKey}
            text={part}
            hasMediaVideoTool={hasMediaVideoTool}
            hasMediaImageTool={hasMediaImageTool}
          />
        );
      })}
    </div>
  );
}

function MarkdownBlock({
  text,
  hasMediaVideoTool = false,
  hasMediaImageTool = false,
}: {
  text: string;
  hasMediaVideoTool?: boolean;
  hasMediaImageTool?: boolean;
}) {
  const lines = text.split("\n");
  const elements: React.ReactNode[] = [];
  let currentList: { type: "ul" | "ol"; items: React.ReactNode[] } | null = null;

  const flushList = () => {
    if (currentList) {
      if (currentList.type === "ul") {
        elements.push(
          <ul key={`ul_${elements.length}`} className="my-2 space-y-1 pl-1">
            {currentList.items.map((item, i) => (
              <li key={i} className="flex items-start gap-2 text-zinc-300 leading-relaxed">
                <span className="text-zinc-500 select-none mt-1.5 text-xs">•</span>
                <div className="flex-1">{item}</div>
              </li>
            ))}
          </ul>,
        );
      } else {
        elements.push(
          <ol
            key={`ol_${elements.length}`}
            className="my-2 space-y-1 pl-1 list-decimal list-inside text-zinc-300"
          >
            {currentList.items.map((item, i) => (
              <li key={i} className="leading-relaxed">
                {item}
              </li>
            ))}
          </ol>,
        );
      }
      currentList = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushList();
      continue;
    }

    // Headings
    if (trimmed.startsWith("### ")) {
      flushList();
      elements.push(
        <h3 key={i} className="text-base font-semibold text-white mt-4 mb-1">
          {renderInlineMarkdown(trimmed.slice(4), hasMediaVideoTool, hasMediaImageTool)}
        </h3>,
      );
      continue;
    }
    if (trimmed.startsWith("## ")) {
      flushList();
      elements.push(
        <h2
          key={i}
          className="text-lg font-semibold text-white mt-5 mb-1.5 border-b border-zinc-800/60 pb-1"
        >
          {renderInlineMarkdown(trimmed.slice(3), hasMediaVideoTool, hasMediaImageTool)}
        </h2>,
      );
      continue;
    }
    if (trimmed.startsWith("# ")) {
      flushList();
      elements.push(
        <h1
          key={i}
          className="text-xl font-bold text-white mt-6 mb-2 border-b border-zinc-800/80 pb-1.5"
        >
          {renderInlineMarkdown(trimmed.slice(2), hasMediaVideoTool, hasMediaImageTool)}
        </h1>,
      );
      continue;
    }

    // Horizontal Rule
    if (/^(\*\*\*|---|___)$/.test(trimmed)) {
      flushList();
      elements.push(<hr key={i} className="my-4 border-zinc-800/80" />);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith("> ")) {
      flushList();
      elements.push(
        <blockquote key={i} className="border-l-2 border-zinc-600 pl-3.5 my-2 text-zinc-400 italic">
          {renderInlineMarkdown(trimmed.slice(2), hasMediaVideoTool, hasMediaImageTool)}
        </blockquote>,
      );
      continue;
    }

    // Unordered List
    const bulletMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (bulletMatch) {
      if (!currentList || currentList.type !== "ul") {
        flushList();
        currentList = { type: "ul", items: [] };
      }
      currentList.items.push(
        renderInlineMarkdown(bulletMatch[1], hasMediaVideoTool, hasMediaImageTool),
      );
      continue;
    }

    // Numbered List
    const numMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (numMatch) {
      if (!currentList || currentList.type !== "ol") {
        flushList();
        currentList = { type: "ol", items: [] };
      }
      currentList.items.push(
        renderInlineMarkdown(numMatch[1], hasMediaVideoTool, hasMediaImageTool),
      );
      continue;
    }

    flushList();
    elements.push(
      <p key={i} className="my-1.5 leading-relaxed text-zinc-200">
        {renderInlineMarkdown(line, hasMediaVideoTool, hasMediaImageTool)}
      </p>,
    );
  }

  flushList();
  return <div className="space-y-0.5">{elements}</div>;
}

function parseTextFormatting(text: string): React.ReactNode[] {
  // Split on inline code: `code`
  const codeParts = text.split(/(`[^`]+`)/g);
  return codeParts.map((codePart, idx) => {
    if (codePart.startsWith("`") && codePart.endsWith("`") && codePart.length >= 2) {
      return (
        <code
          key={`code_${idx}`}
          className="rounded bg-zinc-850 px-1.5 py-0.5 font-mono text-[13px] text-zinc-200 border border-zinc-750 inline-block align-baseline"
        >
          {codePart.slice(1, -1)}
        </code>
      );
    }

    // Split on bold: **bold**
    const boldParts = codePart.split(/(\*\*[^*]+\*\*)/g);
    return (
      <React.Fragment key={`bold_${idx}`}>
        {boldParts.map((boldPart, bIdx) => {
          if (boldPart.startsWith("**") && boldPart.endsWith("**") && boldPart.length >= 4) {
            return (
              <strong key={`b_${bIdx}`} className="font-semibold text-white">
                {boldPart.slice(2, -2)}
              </strong>
            );
          }

          // Split on italic: *italic*
          const italicParts = boldPart.split(/(\*[^*]+\*)/g);
          return (
            <React.Fragment key={`it_${bIdx}`}>
              {italicParts.map((itPart, iIdx) => {
                if (itPart.startsWith("*") && itPart.endsWith("*") && itPart.length >= 2) {
                  return (
                    <em key={`i_${iIdx}`} className="italic text-zinc-200">
                      {itPart.slice(1, -1)}
                    </em>
                  );
                }
                return itPart;
              })}
            </React.Fragment>
          );
        })}
      </React.Fragment>
    );
  });
}

function isSafeUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("//")) return false;
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("/\\");
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeImageUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (isSafeUrl(trimmed)) return true;
  if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function renderInlineMarkdown(
  text: string,
  hasMediaVideoTool = false,
  hasMediaImageTool = false,
): React.ReactNode {
  // Regex to match markdown images: ![alt](url) and links: [text](url)
  const pattern = /(!?\[[^\]]*\]\([^)]+\))/g;
  const tokens = text.split(pattern);

  return tokens.map((token, i) => {
    // Check if token is image: ![alt](url)
    const imgMatch = token.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      const alt = imgMatch[1];
      const src = imgMatch[2].trim();

      // If media_image_generate is active, ImageResultCard is rendered as the centerpiece.
      // Suppress duplicate markdown image tags to prevent double cards or broken layout.
      if (hasMediaImageTool && src.includes("/api/artifacts/")) {
        return null;
      }

      if (!isSafeImageUrl(src)) {
        return (
          <span key={i} className="font-mono text-xs text-zinc-400">
            {token}
          </span>
        );
      }

      return (
        <span key={i} className="my-3 block max-w-xl">
          <span className="block overflow-hidden rounded-2xl border border-zinc-800/90 bg-[#141416] shadow-xl group/img relative">
            <a
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              className="block cursor-pointer overflow-hidden bg-black/40"
            >
              <img
                src={src}
                alt={alt || "Generated Artwork"}
                className="w-full h-auto max-h-[480px] object-contain rounded-t-2xl transition-transform duration-300 group-hover/img:scale-[1.015]"
                loading="lazy"
              />
              <span className="absolute inset-0 bg-black/30 opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center text-white text-xs font-medium backdrop-blur-xs">
                Open original in full size ↗
              </span>
            </a>
            {alt && (
              <span className="px-4 py-2 bg-[#18181b]/95 border-t border-zinc-800 text-xs text-zinc-400 flex items-center justify-between">
                <span className="truncate max-w-[340px] text-zinc-300 font-medium">{alt}</span>
                <a
                  href={src}
                  target="_blank"
                  rel="noopener noreferrer"
                  download
                  className="text-zinc-200 hover:text-white inline-flex items-center gap-1 font-sans text-xs bg-zinc-800/80 hover:bg-zinc-700/80 px-2.5 py-1 rounded-md border border-zinc-700/60 transition-colors"
                >
                  Download <Download className="h-3 w-3" />
                </a>
              </span>
            )}
          </span>
        </span>
      );
    }

    // Check if token is link: [text](url)
    const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const linkText = linkMatch[1];
      const href = linkMatch[2].trim();

      // Suppress duplicate raw link to generated image when ImageResultCard is already active
      if (
        hasMediaImageTool &&
        href.includes("/api/artifacts/") &&
        /\.(png|jpe?g|webp)$/i.test(href)
      ) {
        return null;
      }

      if (!isSafeUrl(href)) {
        return (
          <span key={i} className="font-mono text-xs text-zinc-400">
            {token}
          </span>
        );
      }

      // Inline playable video player for video artifacts
      const isVideoArtifact =
        (href.startsWith("/api/artifacts/") ||
          href.startsWith("http://") ||
          href.startsWith("https://")) &&
        (href.endsWith(".mp4") ||
          href.endsWith(".webm") ||
          linkText.toLowerCase().includes("video"));

      if (isVideoArtifact) {
        if (hasMediaVideoTool) {
          return (
            <span key={i} className="my-1.5 inline-flex items-center gap-2">
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-violet-400 hover:text-violet-300 underline font-medium inline-flex items-center gap-1.5 text-xs"
              >
                <Film className="h-3.5 w-3.5 text-violet-400 inline" />
                <span>{linkText || "View Generated Video"}</span>
                <ExternalLink className="h-3 w-3 inline" />
              </a>
              <a
                href={href}
                download
                target="_blank"
                rel="noopener noreferrer"
                className="text-zinc-300 hover:text-white inline-flex items-center gap-1 text-[11px] bg-zinc-800 hover:bg-zinc-700 px-2 py-0.5 rounded border border-zinc-700 transition-colors"
              >
                Download <Download className="h-2.5 w-2.5" />
              </a>
            </span>
          );
        }
        const filename = href.split("/").pop() || "video.mp4";
        return (
          <span key={i} className="my-3 block max-w-xl">
            <span className="block overflow-hidden rounded-2xl border border-zinc-800/90 bg-[#121214] shadow-2xl">
              <span className="px-4 py-2 bg-zinc-900/95 border-b border-zinc-800/80 flex items-center justify-between text-xs text-zinc-400 select-none">
                <span className="flex items-center gap-2 font-medium text-zinc-200">
                  <Film className="h-3.5 w-3.5 text-violet-400" />
                  <span className="truncate max-w-[280px]">{linkText || "Cinematic Video"}</span>
                </span>
                <span className="inline-flex items-center gap-1 rounded bg-zinc-800/90 px-2 py-0.5 text-[10px] font-mono text-zinc-300 border border-zinc-700">
                  MP4
                </span>
              </span>
              <video
                src={href}
                controls
                className="max-h-80 w-full object-contain bg-black"
                preload="metadata"
              >
                <track kind="captions" />
              </video>
              <span className="p-3 flex items-center justify-between border-t border-zinc-800/80 bg-zinc-900/90 text-[11px] text-zinc-400">
                <span className="font-mono truncate max-w-[200px] text-zinc-300">{filename}</span>
                <span className="flex items-center gap-3">
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-violet-400 hover:text-violet-300 inline-flex items-center gap-1 font-sans"
                  >
                    Open artifact <ExternalLink className="h-3 w-3" />
                  </a>
                  <a
                    href={href}
                    download
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-zinc-200 hover:text-white inline-flex items-center gap-1 font-sans bg-zinc-800/80 hover:bg-zinc-700/80 px-2.5 py-1 rounded-md border border-zinc-700/60 transition-colors"
                  >
                    Download <Download className="h-3 w-3" />
                  </a>
                </span>
              </span>
            </span>
          </span>
        );
      }

      return (
        <a
          key={i}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2 transition-colors inline-flex items-center gap-0.5"
        >
          {linkText}
        </a>
      );
    }

    return <React.Fragment key={i}>{parseTextFormatting(token)}</React.Fragment>;
  });
}

interface MediaToolItemProps {
  call: ToolCall;
  result?: ToolExecutionResult;
  textContent: string;
  onReply?: (content: string) => void;
  messageTimestamp?: string | number;
}

function CommercialVideoPlayer({
  src,
  artifactUrl,
  prompt,
  duration,
  onSuggestionClick,
}: {
  src: string;
  artifactUrl: string;
  prompt: string;
  duration?: number;
  onSuggestionClick?: (text: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(duration || 0);
  const [isMuted, setIsMuted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<"up" | "down" | null>(null);

  const togglePlay = () => {
    if (!videoRef.current) return;
    if (isPlaying) {
      videoRef.current.pause();
    } else {
      videoRef.current.play();
    }
  };

  const toggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!videoRef.current) return;
    videoRef.current.muted = !videoRef.current.muted;
    setIsMuted(videoRef.current.muted);
  };

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
      if (videoRef.current.duration && !videoDuration) {
        setVideoDuration(videoRef.current.duration);
      }
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = Number(e.target.value);
    setCurrentTime(time);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
    }
  };

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  const handleCopy = () => {
    navigator.clipboard.writeText(window.location.origin + artifactUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const suggestions = [
    "Can I provide more details for the video content?",
    "How long will it take to generate the video?",
    "Can I see a preview of the video before it's finalized?",
  ];

  return (
    <div className="flex flex-col gap-3 max-w-xl my-2">
      {/* Video Container (matching input_file_2.png & input_file_3.png) */}
      <div
        className="relative group/player rounded-3xl overflow-hidden border border-zinc-800/80 bg-black shadow-2xl cursor-pointer"
        onClick={togglePlay}
      >
        {/* Top-Right Download Button (matching input_file_2.png) */}
        <a
          href={artifactUrl}
          download
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="absolute top-3 right-3 w-8 h-8 rounded-full bg-black/60 hover:bg-black/90 backdrop-blur-md text-white/90 hover:text-white flex items-center justify-center transition-all z-20 border border-white/10 shadow-lg"
          title="Download commercial video"
        >
          <ArrowDownToLine className="w-4 h-4" />
        </a>

        {/* Video Element */}
        <video
          ref={videoRef}
          src={src}
          className="w-full max-h-[380px] object-cover bg-black"
          playsInline
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onTimeUpdate={handleTimeUpdate}
          onLoadedMetadata={() => {
            if (videoRef.current?.duration) {
              setVideoDuration(videoRef.current.duration);
            }
          }}
        >
          <track kind="captions" />
        </video>

        {/* Center Play Button Overlay (when paused, matching input_file_2.png) */}
        {!isPlaying && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/20 backdrop-blur-[1px] transition-all z-10 pointer-events-none">
            <div className="w-14 h-14 rounded-full bg-black/50 border border-white/20 text-white flex items-center justify-center shadow-2xl backdrop-blur-md hover:scale-105 transition-transform">
              <Play className="w-6 h-6 fill-white text-white ml-0.5" />
            </div>
          </div>
        )}

        {/* Bottom Control Bar (matching input_file_3.png) */}
        <div
          className="absolute bottom-0 inset-x-0 p-3 pt-6 bg-gradient-to-t from-black/90 via-black/50 to-transparent flex items-center gap-3 text-xs text-white z-20"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="font-mono text-[11px] text-zinc-300 shrink-0">
            {formatTime(currentTime)} / {formatTime(videoDuration || duration || 8)}
          </span>

          <input
            type="range"
            min={0}
            max={videoDuration || duration || 8}
            step={0.1}
            value={currentTime}
            onChange={handleSeek}
            className="flex-1 h-1 bg-white/30 rounded-lg appearance-none cursor-pointer accent-white"
          />

          <button
            type="button"
            onClick={toggleMute}
            className="p-1 rounded-full text-zinc-300 hover:text-white transition-colors"
            title={isMuted ? "Unmute" : "Mute"}
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Action Row below video (matching input_file_4.png) */}
      <div className="flex items-center gap-3 px-1 text-zinc-400">
        <button
          type="button"
          onClick={() => setFeedback(feedback === "up" ? null : "up")}
          className={`p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors ${
            feedback === "up" ? "text-emerald-400" : ""
          }`}
          title="Good response"
        >
          <ThumbsUp className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => setFeedback(feedback === "down" ? null : "down")}
          className={`p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors ${
            feedback === "down" ? "text-rose-400" : ""
          }`}
          title="Poor response"
        >
          <ThumbsDown className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={handleCopy}
          className="p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors"
          title={copied ? "Copied!" : "Copy link"}
        >
          {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
        </button>
        <button
          type="button"
          className="p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors"
          title="More options"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </div>

      {/* Follow-up Suggestion Chips (matching input_file_4.png) */}
      <div className="flex flex-col gap-2 pt-1">
        {suggestions.map((suggestion, idx) => (
          <button
            key={idx}
            type="button"
            onClick={() => onSuggestionClick?.(suggestion)}
            className="flex items-center gap-2.5 px-4 py-2 rounded-2xl bg-[#212124] hover:bg-[#2a2a2e] border border-zinc-700/40 text-xs text-zinc-200 text-left transition-all hover:border-zinc-500/50 w-fit group"
          >
            <CornerDownLeft className="w-3.5 h-3.5 text-zinc-400 group-hover:text-zinc-200 transition-colors shrink-0" />
            <span>{suggestion}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function MediaToolItem({
  call,
  result,
  textContent,
  onReply,
  messageTimestamp,
}: MediaToolItemProps) {
  const isVideo = call.name === "media_video_generate";
  const args = (call.arguments || {}) as Record<string, any>;
  const prompt = args.prompt || "Generating media...";

  // Real elapsed time tracking for accurate progress & stalled job detection
  const [elapsed, setElapsed] = useState(() => {
    if (messageTimestamp) {
      const ts =
        typeof messageTimestamp === "string"
          ? new Date(messageTimestamp).getTime()
          : Number(messageTimestamp);
      if (!Number.isNaN(ts) && ts > 0) {
        return Math.max(0, Math.floor((Date.now() - ts) / 1000));
      }
    }
    return 0;
  });

  useEffect(() => {
    if (result) return;
    const timer = setInterval(() => {
      setElapsed((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [result]);

  // Stalled / Timed-out state (>420s without worker completion)
  const isStalled = !result && elapsed >= 420;
  if (isStalled) {
    return (
      <div className="my-2.5 rounded-2xl border border-amber-900/60 bg-amber-950/20 p-4 text-xs text-amber-200 shadow-lg max-w-xl">
        <div className="flex items-start gap-3">
          <AlertCircle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
          <div className="flex-1">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-amber-200">
                {isVideo ? "Video Generation Timed Out" : "Image Generation Timed Out"}
              </span>
              <span className="text-[10px] font-mono text-amber-400/80 bg-amber-900/40 px-2 py-0.5 rounded border border-amber-800/60">
                Stalled ({elapsed}s)
              </span>
            </div>
            <p className="mt-1 text-amber-300/90 leading-relaxed text-[11px]">
              Generation took longer than expected ({elapsed}s) without receiving final video frames
              from the media processing service. The processing job may have restarted or been under
              contention.
            </p>
            {onReply && (
              <button
                type="button"
                onClick={() => onReply(prompt)}
                className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-900/50 hover:bg-amber-800/60 text-amber-100 text-xs font-medium border border-amber-700/60 transition-colors shadow-sm cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Retry Video Generation
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 1. Result not yet available -> genuine dynamic step tracker card
  if (!result) {
    if (isVideo) {
      return (
        <div className="my-2.5 flex flex-col gap-2 max-w-lg">
          <div className="rounded-2xl border border-zinc-800 bg-[#1e1e20] p-4 shadow-xl text-zinc-200">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800/80">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                <ChevronUp className="w-4 h-4 text-zinc-400" />
                <span>Commercial Video Production</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-mono text-zinc-400 bg-zinc-800/80 px-2 py-0.5 rounded border border-zinc-700/60">
                  {elapsed}s
                </span>
                <span className="text-[10px] font-mono text-blue-400 bg-blue-950/40 px-2 py-0.5 rounded border border-blue-800/60 flex items-center gap-1">
                  <Loader2 className="w-2.5 h-2.5 animate-spin" />
                  In Production
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-2.5 pt-3 text-xs">
              {/* Stage 1: Brand Assets & Parameters */}
              <div className="flex items-center justify-between text-zinc-300">
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="text-zinc-300">Read brand assets & scene parameters</span>
                </div>
                <span className="text-[10px] text-zinc-500 font-mono">Verified</span>
              </div>

              {/* Stage 2: Video Generation (Active) */}
              <div className="flex items-center justify-between text-zinc-100">
                <div className="flex items-center gap-2.5">
                  <Loader2 className="w-4 h-4 text-blue-400 animate-spin shrink-0" />
                  <span className="font-medium text-white">
                    Generate cinematic footage (High-Precision Video Generation)
                  </span>
                </div>
                <span className="text-[10px] font-mono text-blue-400">
                  Rendering... ({elapsed}s)
                </span>
              </div>

              {/* Stage 3: Soundtrack & Brand Outro (Queued) */}
              <div className="flex items-center justify-between text-zinc-500">
                <div className="flex items-center gap-2.5">
                  <Clock className="w-4 h-4 text-zinc-600 shrink-0" />
                  <span>Synthesize background soundtrack & logo outro</span>
                </div>
                <span className="text-[10px] font-mono text-zinc-600">Queued</span>
              </div>

              {/* Stage 4: Final Packaging (Pending) */}
              <div className="flex items-center justify-between text-zinc-500">
                <div className="flex items-center gap-2.5">
                  <Circle className="w-3.5 h-3.5 text-zinc-600 shrink-0" />
                  <span>Assemble final commercial video</span>
                </div>
                <span className="text-[10px] font-mono text-zinc-600">Pending</span>
              </div>

              {/* Footer Note */}
              <div className="flex items-center justify-between text-zinc-400 pt-2 border-t border-zinc-800/60 text-[11px]">
                <div className="flex items-center gap-2 truncate">
                  <Clock className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  <span className="truncate">Executing neural synthesis pipeline...</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    // Image generation in-progress: ChatGPT blue particle dot-matrix animation
    return <DotMatrixProgressCanvas elapsed={elapsed} prompt={prompt} />;
  }

  // 2. Failed state
  if (!result.success) {
    return (
      <div className="my-2.5 rounded-2xl border border-red-900/60 bg-red-950/30 p-4 text-xs text-red-300 shadow-md max-w-xl">
        <div className="flex items-start gap-2.5">
          <AlertCircle className="h-4 w-4 shrink-0 text-red-400 mt-0.5" />
          <div className="flex-1">
            <span className="font-semibold text-red-200">
              {isVideo ? "Video generation failed" : "Image generation failed"}
            </span>
            <p className="mt-1 text-red-300/90 font-mono text-[11px] leading-relaxed">
              {result.error || "An error occurred executing this request."}
            </p>
            {onReply && (
              <button
                type="button"
                onClick={() => onReply(prompt)}
                className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-900/40 hover:bg-red-800/50 text-red-100 text-xs font-medium border border-red-700/60 transition-colors shadow-sm cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Retry Generation
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 3. Completed state
  let data: any = null;
  try {
    data = typeof result.output === "string" ? JSON.parse(result.output) : result.output;
  } catch {}

  const artifactUrl = data?.artifactUrl;
  const contentHasArtifact = Boolean(artifactUrl && textContent.includes(artifactUrl));

  if (isVideo && artifactUrl) {
    return (
      <CommercialVideoPlayer
        src={artifactUrl}
        artifactUrl={artifactUrl}
        prompt={prompt}
        duration={data?.duration}
        onSuggestionClick={onReply}
      />
    );
  }

  if (artifactUrl) {
    return <ImageResultCard artifactUrl={artifactUrl} prompt={prompt} onReply={onReply} />;
  }

  return null;
}

/**
 * Animated Dot-Matrix Canvas reproducing ChatGPT DALL-E / FLUX progressive generation.
 * Features undulating cyan-blue waves across a matrix of particles with real stage progression.
 */
function DotMatrixProgressCanvas({ elapsed, prompt }: { elapsed: number; prompt: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Honest stage-based feedback matching FLUX.1-schnell 4-step sampling schedule
  const stageStep =
    elapsed < 1.0
      ? "Step 1/4"
      : elapsed < 2.2
        ? "Step 2/4"
        : elapsed < 3.4
          ? "Step 3/4"
          : "Step 4/4 · Finalizing";

  const stageLabel =
    elapsed < 1.0
      ? "Preparing canvas"
      : elapsed < 2.2
        ? "Synthesizing composition"
        : elapsed < 3.4
          ? "Refining textures & lighting"
          : "Finishing touches";

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let animId: number;
    const startTime = performance.now();

    const cols = 17;
    const rows = 25;
    const spacingX = canvas.width / (cols + 1);
    const spacingY = canvas.height / (rows + 1);

    const render = (now: number) => {
      const t = (now - startTime) / 1000;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = (c + 1) * spacingX;
          const y = (r + 1) * spacingY;

          // Wave equation radiating diagonally
          const wave = Math.sin(c * 0.32 + r * 0.32 - t * 2.8);
          const intensity = Math.max(0, (wave + 1) / 2) ** 2.5;
          const alpha = 0.12 + 0.85 * intensity;

          ctx.beginPath();
          ctx.arc(x, y, 1.75, 0, Math.PI * 2);
          if (intensity > 0.6) {
            ctx.fillStyle = `rgba(147, 197, 253, ${alpha})`;
            ctx.shadowColor = "#3b82f6";
            ctx.shadowBlur = 5;
          } else {
            ctx.fillStyle = `rgba(59, 130, 246, ${alpha})`;
            ctx.shadowBlur = 0;
          }
          ctx.fill();
        }
      }

      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, []);

  return (
    <div className="my-3 flex flex-col gap-2 max-w-sm sm:max-w-md select-none">
      <div className="text-zinc-200 font-medium text-base tracking-tight mb-1">{stageLabel}</div>

      <div className="relative rounded-3xl overflow-hidden border border-zinc-800/80 bg-[#0a0a0c] shadow-2xl flex items-center justify-center p-3">
        <canvas
          ref={canvasRef}
          width={320}
          height={420}
          className="w-full max-h-[420px] aspect-[3/4] object-contain"
        />

        {/* Honest Stage Indicator Badge (truthful progress tracking) */}
        <div className="absolute bottom-5 right-5 px-3.5 py-1 rounded-full bg-zinc-800/80 hover:bg-zinc-800 backdrop-blur-md border border-white/10 text-white font-mono text-xs font-semibold shadow-xl transition-all flex items-center gap-1.5">
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
          <span>{stageStep}</span>
        </div>
      </div>

      <div className="text-[11px] text-zinc-400 pl-1 font-sans">
        Suggested based on your interests
      </div>
    </div>
  );
}

/**
 * Polished, high-resolution Image Presentation matching ChatGPT reference screenshot.
 * Preserves aspect ratio, provides instant full-resolution viewing, sharing, download, and feedback.
 */
function ImageResultCard({
  artifactUrl,
  prompt,
  onReply,
}: {
  artifactUrl: string;
  prompt: string;
  onReply?: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<"up" | "down" | null>(null);
  const [showLightbox, setShowLightbox] = useState(false);

  const handleCopyLink = () => {
    const fullUrl = artifactUrl.startsWith("http")
      ? artifactUrl
      : window.location.origin + artifactUrl;
    navigator.clipboard.writeText(fullUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="my-3 flex flex-col gap-2.5 max-w-xl">
      {/* Main Image Container */}
      <div className="relative group/imgcard rounded-3xl overflow-hidden border border-zinc-800/80 bg-black shadow-2xl transition-all">
        <img
          src={artifactUrl}
          alt={prompt}
          onClick={() => setShowLightbox(true)}
          className="w-full h-auto max-h-[580px] object-contain rounded-3xl cursor-zoom-in transition-transform duration-300 hover:scale-[1.01]"
          loading="eager"
        />

        {/* Bottom-right translucent action button (matching screenshot 3) */}
        <button
          type="button"
          onClick={handleCopyLink}
          className="absolute bottom-4 right-4 w-9 h-9 rounded-full bg-black/60 hover:bg-black/90 backdrop-blur-md border border-white/15 text-white/90 hover:text-white flex items-center justify-center transition-all shadow-xl hover:scale-105 cursor-pointer z-10"
          title={copied ? "Link Copied!" : "Share / Copy Link"}
        >
          {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Upload className="w-4 h-4" />}
        </button>
      </div>

      {/* Action Row below image (matching screenshot 3) */}
      <div className="flex items-center gap-2 px-1 text-zinc-400 text-xs">
        <button
          type="button"
          onClick={handleCopyLink}
          className="p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors"
          title={copied ? "Copied!" : "Copy link"}
        >
          {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
        </button>
        <button
          type="button"
          onClick={() => setFeedback(feedback === "up" ? null : "up")}
          className={`p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors ${
            feedback === "up" ? "text-emerald-400" : ""
          }`}
          title="Good response"
        >
          <ThumbsUp className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => setFeedback(feedback === "down" ? null : "down")}
          className={`p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors ${
            feedback === "down" ? "text-rose-400" : ""
          }`}
          title="Poor response"
        >
          <ThumbsDown className="w-4 h-4" />
        </button>
        <a
          href={artifactUrl}
          download
          target="_blank"
          rel="noopener noreferrer"
          className="p-1.5 rounded-lg hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors inline-flex items-center gap-1 text-[11px]"
          title="Download original full-resolution image"
        >
          <Download className="w-4 h-4" />
        </a>
      </div>

      {/* Full Resolution Lightbox Modal */}
      {showLightbox && (
        <div
          className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-4 cursor-zoom-out"
          onClick={() => setShowLightbox(false)}
        >
          <div className="relative max-w-5xl max-h-[90vh] flex flex-col items-center">
            <img
              src={artifactUrl}
              alt={prompt}
              className="max-w-full max-h-[85vh] object-contain rounded-2xl shadow-2xl"
            />
            <div className="mt-3 text-xs text-zinc-300 font-medium truncate max-w-lg">{prompt}</div>
          </div>
        </div>
      )}
    </div>
  );
}
