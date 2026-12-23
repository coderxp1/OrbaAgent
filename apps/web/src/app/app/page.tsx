"use client";

import { VideoReviewDialog } from "@/components/VideoReview";
import type { ChatPlugin } from "@/lib/chat-plugins";
import { type ChatConnector, chatApps } from "@/lib/connector-directory";
import type { ChatMessage } from "@orbaagent/shared";
import {
  AlertCircle,
  Archive,
  ArrowUp,
  BookOpen,
  Bot,
  Calendar,
  Compass,
  FileText,
  Grid,
  HelpCircle,
  Home,
  LayoutGrid,
  Library,
  Link2,
  Loader2,
  Menu,
  MessageSquare,
  Mic,
  MoreHorizontal,
  Network,
  Paperclip,
  PenSquare,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Square,
  Table,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccountUsageCard } from "../../components/AccountUsageCard";
import { AgentsModal } from "../../components/AgentsModal";
import {
  AsanaIcon,
  BoxIcon,
  GitHubIcon,
  GmailIcon,
  GoogleCalendarIcon,
  GoogleDriveIcon,
  LinearIcon,
  NotionIcon,
  OutlookCalendarIcon,
  OutlookIcon,
  SalesforceIcon,
  SharePointIcon,
  SlackIcon,
  TeamsIcon,
} from "../../components/AppIcons";
import { ApprovalPicker } from "../../components/ApprovalPicker";
import { type AttachedFile, AttachmentMenu } from "../../components/AttachmentMenu";
import { ConnectionsModal } from "../../components/ConnectionsModal";
import ConnectorDirectory from "../../components/ConnectorDirectory";
import { ContextPanel } from "../../components/ContextPanel";
import { ErrorBanner } from "../../components/ErrorBanner";
import { HelpModal } from "../../components/HelpModal";
import { IntelligencePicker } from "../../components/IntelligencePicker";
import { LibraryModal } from "../../components/LibraryModal";
import { MessageItem } from "../../components/MessageItem";
import { PermissionCard } from "../../components/PermissionCard";
import { PluginChips, PluginsPicker } from "../../components/PluginsPicker";
import { ProjectImportDialog } from "../../components/ProjectImportDialog";
import { ProjectWorkspace } from "../../components/ProjectWorkspace";
import { RecoveryBanner } from "../../components/RecoveryBanner";
import { SkillRegistrationCard } from "../../components/SkillRegistrationCard";
import { githubConnectedFromConnectionsResponse } from "../../components/connectionState";
import { pendingRecovery } from "../../components/mediaRecovery";
import { subscribeRefetchOnReturn } from "../../components/refetchOnReturn";
import { useAgentChat } from "../../components/useAgentChat";
import { syncAccountPreferences } from "../../lib/preferences";

const appShortcutClass =
  "relative shrink-0 rounded-sm focus-visible:ring-2 focus-visible:ring-blue-400 hover:bg-white/10 active:bg-blue-400/25 motion-safe:transition-transform motion-safe:hover:scale-110 motion-safe:active:scale-90";

export default function WorkspacePage() {
  // Conversation deep links (paul, 2026-12-09): /app?c=<session id>
  // opens that conversation directly, so a copied link lands on the
  // exact chat — the basis for the conversation toolbar's copy-link
  // action and for sharing benchmark results. The id format is
  // validated; anything else starts a fresh conversation.
  const [currentSessionId, setCurrentSessionId] = useState<string>(() => {
    if (typeof window !== "undefined") {
      const linked = new URLSearchParams(window.location.search).get("c");
      if (linked && /^session_[0-9]{13}$/.test(linked)) return linked;
    }
    return `session_${Date.now()}`;
  });
  const deepLinkRef = useRef<string | null>(
    typeof window !== "undefined" &&
      /^session_[0-9]{13}$/.test(new URLSearchParams(window.location.search).get("c") ?? "")
      ? new URLSearchParams(window.location.search).get("c")
      : null,
  );
  const [importOpen, setImportOpen] = useState(false);
  const [approvalMode, setApprovalMode] = useState<"standard" | "read-only">("standard");
  const {
    messages,
    isGenerating,
    error,
    activeActivity,
    recovery,
    sendMessage,
    cancelGeneration,
    retryLastMessage,
    clearChat,
    loadMessages,
    refreshHistory,
    reviewFileChange,
    dismissRecovery,
  } = useAgentChat(approvalMode, currentSessionId);

  interface ChatSession {
    id: string;
    title: string;
    updatedAt: string;
    messages: ChatMessage[];
    pinned?: boolean;
    archived?: boolean;
    titleOverride?: string | null;
  }

  const sessionTitle = (s: ChatSession) => s.titleOverride?.trim() || s.title;

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  // Conversation toolbar state (pin / rename / archive / share).
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [videoReviewOpen, setVideoReviewOpen] = useState(false);
  const [inputPrompt, setInputPrompt] = useState<string>("");
  const [selectedPlugins, setSelectedPlugins] = useState<ChatPlugin[]>([]);
  const approvalPicker = <ApprovalPicker value={approvalMode} onChange={setApprovalMode} />;
  const pluginChips = (
    <PluginChips
      selected={selectedPlugins}
      remove={(id) => setSelectedPlugins((current) => current.filter((plugin) => plugin.id !== id))}
    />
  );
  const intelligencePicker = <IntelligencePicker conversationId={currentSessionId} />;
  const pluginsPicker = (
    <PluginsPicker
      selected={selectedPlugins}
      select={(plugin) =>
        setSelectedPlugins((current) =>
          current.some(({ id }) => id === plugin.id) ? current : [...current, plugin],
        )
      }
    />
  );
  const [accountLabel, setAccountLabel] = useState("Workspace");
  const [accountPlan, setAccountPlan] = useState<string | null>(null);
  const [showAppsBar, setShowAppsBar] = useState<boolean>(true);
  const [isConnectionsOpen, setIsConnectionsOpen] = useState<boolean>(false);
  const [connectorApp, setConnectorApp] = useState<ChatConnector | null | undefined>(undefined);
  const connectorDialog = useRef<HTMLDialogElement>(null);

  // GitHub connection states
  const [gitHubConnected, setGitHubConnected] = useState<boolean>(false);

  // Modals state
  const [isHelpOpen, setIsHelpOpen] = useState<boolean>(false);
  const [isAgentsOpen, setIsAgentsOpen] = useState<boolean>(false);
  const [isLibraryOpen, setIsLibraryOpen] = useState<boolean>(false);

  // Attachments & Speech state
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
  const folderChips = [
    ...new Map(
      attachedFiles.flatMap(({ folder }) => (folder ? [[folder.id, folder] as const] : [])),
    ).values(),
  ].map((folder) => (
    <button
      key={folder.id}
      type="button"
      aria-label={`Remove folder ${folder.name}`}
      title={`${folder.name} · Files are shared with Orba when you send`}
      onClick={() =>
        setAttachedFiles((files) => files.filter((file) => file.folder?.id !== folder.id))
      }
      className="inline-flex max-w-48 items-center gap-1.5 rounded-full border border-zinc-700 px-2.5 py-1 text-xs text-zinc-200"
    >
      <span className="truncate">{folder.name}</span>
      <span aria-hidden>×</span>
    </button>
  ));
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voicePreview, setVoicePreview] = useState("");
  const [isListening, setIsListening] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const speechRecognitionRef = useRef<any>(null);

  // Mobile sidebar state
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState<boolean>(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Refresh the local preferences mirror from the account profile so
  // Settings → Preferences choices made on another device (or in the
  // Desktop app) apply here: composer send behavior and the default
  // agent for new conversations.
  useEffect(() => {
    void syncAccountPreferences();
  }, []);

  // Load saved sessions on mount. If the most recent session still owns a
  // pending media job (the page was refreshed or the app was reopened while a
  // generation was recovering), restore it so recovery resumes automatically.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-time restore on mount
  useEffect(() => {
    try {
      const stored = localStorage.getItem("orba_recent_sessions");
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          setSessions(parsed);
          const latest = parsed[0] as ChatSession | undefined;
          if (latest && Array.isArray(latest.messages) && pendingRecovery(latest.messages)) {
            setCurrentSessionId(latest.id);
            loadMessages(latest.messages, latest.id);
          }
        }
      }
    } catch {}
  }, []);

  async function pushConversationToServer(session: ChatSession) {
    try {
      await fetch("/api/chat/conversations", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversation: {
            id: session.id,
            title: session.title,
            messages: session.messages,
            updatedAt: Date.parse(session.updatedAt) || Date.now(),
          },
        }),
      });
    } catch {}
  }

  // Account-scoped conversation sync (paul, 2026-12-08): conversations
  // belong to the account, not to this browser. On mount, merge the
  // server's conversations with the local cache (newest updatedAt wins
  // per conversation) and upload any local-only conversations, so the
  // same account sees the same history in every browser.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/chat/conversations");
        if (!res.ok) return;
        const data = (await res.json()) as {
          conversations?: Array<{
            id: string;
            title: string;
            messages: ChatMessage[];
            updatedAt: number;
            pinned?: boolean;
            archived?: boolean;
            titleOverride?: string | null;
          }>;
        };
        const remote = (data.conversations ?? []).map((c) => ({
          id: c.id,
          title: c.title,
          updatedAt: new Date(c.updatedAt).toISOString(),
          messages: c.messages,
          pinned: c.pinned ?? false,
          archived: c.archived ?? false,
          titleOverride: c.titleOverride ?? null,
        })) as ChatSession[];
        if (cancelled) return;
        setSessions((prev) => {
          const byId = new Map<string, ChatSession>();
          for (const session of [...prev, ...remote]) {
            const existing = byId.get(session.id);
            if (!existing || session.updatedAt > existing.updatedAt) byId.set(session.id, session);
          }
          // Toolbar metadata is server-authoritative: whenever
          // the account store has this conversation, its pin /
          // archive / rename state wins over the local cache.
          const remoteById = new Map(remote.map((c) => [c.id, c]));
          for (const [id, session] of byId) {
            const remoteSession = remoteById.get(id);
            if (remoteSession) {
              byId.set(id, {
                ...session,
                pinned: remoteSession.pinned ?? false,
                archived: remoteSession.archived ?? false,
                titleOverride: remoteSession.titleOverride ?? null,
              });
            }
          }
          const merged = [...byId.values()]
            .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
            .slice(0, 30);
          try {
            localStorage.setItem("orba_recent_sessions", JSON.stringify(merged));
          } catch {}
          // Upload local-only conversations so they become account state.
          const remoteIds = new Set(remote.map((c) => c.id));
          for (const session of prev) {
            if (!remoteIds.has(session.id)) void pushConversationToServer(session);
          }
          return merged;
        });
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pending permission approvals per conversation (cycle 126,
  // R6): a card created while the user is in another conversation
  // — or away entirely — shows as a badge on the list entry for
  // as long as it stays decidable (24 h), instead of being
  // discoverable only inside the open conversation.
  const [pendingApprovals, setPendingApprovals] = useState<Record<string, number>>({});
  useEffect(() => {
    let cancelled = false;
    const loadCounts = async () => {
      try {
        const res = await fetch("/api/chat/permissions?counts=1", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { counts?: Record<string, number> };
        if (!cancelled && data.counts) setPendingApprovals(data.counts);
      } catch {
        // Best-effort UI; enforcement and the cards live server-side.
      }
    };
    void loadCounts();
    const timer = setInterval(() => void loadCounts(), 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // Stability backlog item 7: records written out-of-band (a
  // permission dispatch's outcome note, a background run that
  // finished while this tab was away) used to render only after a
  // reload or a new turn, because an open page never re-ran the
  // history fold. Two triggers fold them in now: the user
  // returning to the page (focus / visibility / pageshow), and
  // this conversation's pending-permission count changing in the
  // poll above — a decision was made, and the dispatcher posts
  // its outcome as a journal note. The count-change fold runs
  // immediately and once more after a short delay, because the
  // dispatch the decision triggers posts its note a moment after
  // the count moves; the fold's own dedupe makes the second pass
  // a no-op when the note already landed.
  const refreshHistoryRef = useRef(refreshHistory);
  useEffect(() => {
    refreshHistoryRef.current = refreshHistory;
  }, [refreshHistory]);
  useEffect(() => subscribeRefetchOnReturn(() => refreshHistoryRef.current()), []);
  const activeCountRef = useRef<{ session: string; count: number } | null>(null);
  useEffect(() => {
    const count = pendingApprovals[currentSessionId] ?? 0;
    const previous = activeCountRef.current;
    activeCountRef.current = { session: currentSessionId, count };
    if (!previous || previous.session !== currentSessionId || previous.count === count) return;
    refreshHistoryRef.current();
    const timer = setTimeout(() => refreshHistoryRef.current(), 3_500);
    return () => clearTimeout(timer);
  }, [pendingApprovals, currentSessionId]);

  // Sync active conversation to sessions history
  useEffect(() => {
    if (messages.length === 0) return;
    const firstUser = messages.find((m) => m.role === "user");
    const firstText = firstUser
      ? typeof firstUser.content === "string"
        ? firstUser.content
        : Array.isArray(firstUser.content)
          ? firstUser.content.map((p) => (p.type === "text" ? p.text : "")).join("")
          : "Conversation"
      : "Conversation";
    const title =
      firstText
        .trim()
        .replace(/^\[Attachment\]:[^\n]+\n*/g, "")
        .slice(0, 36) || "Conversation";

    setSessions((prev) => {
      const existingIdx = prev.findIndex((s) => s.id === currentSessionId);
      const existingSession = existingIdx >= 0 ? prev[existingIdx] : undefined;
      const updated: ChatSession = {
        id: currentSessionId,
        title,
        updatedAt: new Date().toISOString(),
        messages,
        // Toolbar metadata survives message syncs untouched.
        pinned: existingSession?.pinned ?? false,
        archived: existingSession?.archived ?? false,
        titleOverride: existingSession?.titleOverride ?? null,
      };
      let next: ChatSession[];
      if (existingIdx >= 0) {
        next = [...prev];
        next[existingIdx] = updated;
      } else {
        next = [updated, ...prev].slice(0, 30);
      }
      try {
        localStorage.setItem("orba_recent_sessions", JSON.stringify(next));
      } catch {}
      // Mirror the active conversation to the account store (debounced
      // per conversation by the updatedAt monotonic guard server-side).
      const active = next.find((session) => session.id === currentSessionId);
      if (active) void pushConversationToServer(active);
      return next;
    });
  }, [messages, currentSessionId]);

  const handleSelectSession = (session: ChatSession) => {
    setCurrentSessionId(session.id);
    loadMessages(session.messages, session.id);
    setIsMobileSidebarOpen(false);
  };

  // Keep the address bar pointing at the open conversation, so the
  // link is always copyable and lands back here (replaceState: no
  // history spam while switching chats).
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("c") !== currentSessionId) {
      url.searchParams.set("c", currentSessionId);
      window.history.replaceState(null, "", url);
    }
  }, [currentSessionId]);

  // Resolve a deep link once the account's conversations are
  // loaded: open the linked conversation's messages. A linked
  // conversation older than the recent-30 window is fetched from
  // the account store directly.
  useEffect(() => {
    const linkedId = deepLinkRef.current;
    if (!linkedId || messages.length > 0) return;
    const known = sessions.find((session) => session.id === linkedId);
    if (known) {
      deepLinkRef.current = null;
      loadMessages(known.messages, known.id);
      return;
    }
    if (sessions.length === 0) return; // account list not loaded yet
    deepLinkRef.current = null;
    void (async () => {
      try {
        const res = await fetch("/api/chat/conversations");
        if (!res.ok) return;
        const data = (await res.json()) as {
          conversations?: Array<{
            id: string;
            title: string;
            messages: ChatMessage[];
            updatedAt: number;
            pinned?: boolean;
            archived?: boolean;
            titleOverride?: string | null;
          }>;
        };
        const found = (data.conversations ?? []).find((c) => c.id === linkedId);
        if (!found) return;
        const session: ChatSession = {
          id: found.id,
          title: found.title,
          updatedAt: new Date(found.updatedAt).toISOString(),
          messages: found.messages,
          pinned: found.pinned ?? false,
          archived: found.archived ?? false,
          titleOverride: found.titleOverride ?? null,
        };
        setSessions((prev) => [session, ...prev.filter((s) => s.id !== session.id)]);
        loadMessages(session.messages, session.id);
      } catch {}
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, messages.length]);

  const handleDeleteSession = (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    void fetch(`/api/chat/conversations?id=${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    }).catch(() => {});
    setSessions((prev) => {
      const next = prev.filter((s) => s.id !== sessionId);
      try {
        localStorage.setItem("orba_recent_sessions", JSON.stringify(next));
      } catch {}
      return next;
    });
    if (currentSessionId === sessionId) {
      clearChat();
      setSelectedPlugins([]);
      setCurrentSessionId(`session_${Date.now()}`);
    }
  };

  // Conversation toolbar actions (paul, 2026-12-08): pin,
  // rename, archive and share are account state, persisted on
  // the server through the conversations PATCH — they follow the
  // user across browsers, and the message sync never overwrites
  // them.
  const patchSessionMeta = (
    session: ChatSession,
    patch: { pinned?: boolean; archived?: boolean; titleOverride?: string | null },
  ) => {
    setSessions((prev) => {
      const next = prev.map((s) => (s.id === session.id ? { ...s, ...patch } : s));
      try {
        localStorage.setItem("orba_recent_sessions", JSON.stringify(next));
      } catch {}
      return next;
    });
    void fetch("/api/chat/conversations", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: session.id, ...patch }),
    }).catch(() => {});
  };

  const copySessionLink = (session: ChatSession) => {
    const link = `${window.location.origin}/app?c=${session.id}`;
    void navigator.clipboard?.writeText(link).catch(() => {});
    setCopiedId(session.id);
    window.setTimeout(
      () => setCopiedId((current) => (current === session.id ? null : current)),
      2000,
    );
  };

  const commitRename = (session: ChatSession) => {
    const draft = renameDraft.trim();
    setRenamingId(null);
    if (draft === (session.titleOverride ?? "")) return;
    patchSessionMeta(session, { titleOverride: draft === "" ? null : draft });
  };

  const handleStartNewChat = useCallback(() => {
    setCurrentSessionId(`session_${Date.now()}`);
    clearChat();
    setSelectedPlugins([]);
    setInputPrompt("");
    setAttachedFiles([]);
    setIsMobileSidebarOpen(false);
    textareaRef.current?.focus();
  }, [clearChat]);

  // Fetch initial connection state
  useEffect(() => {
    fetch("/api/user/profile", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((profile) => {
        setAccountLabel(profile?.displayName || profile?.email || "Workspace");
        setAccountPlan(profile?.plan ?? null);
      })
      .catch(() => {});
  }, []);

  const refreshConnectionState = useCallback(() => {
    fetch("/api/connections")
      .then((res) => res.json())
      .then((data) => {
        setGitHubConnected(githubConnectedFromConnectionsResponse(data));
      })
      .catch(() => {});
  }, []);

  // Fetch the connection state on mount and whenever the connections
  // surfaces close (a connect/disconnect inside them is reflected
  // without a reload).
  useEffect(() => {
    if (isConnectionsOpen || connectorApp !== undefined) return;
    refreshConnectionState();
  }, [isConnectionsOpen, connectorApp, refreshConnectionState]);

  // WS10 sidebar sync: a disconnect performed outside this page's own
  // surfaces — Settings in another tab, or this page restored from
  // the back/forward cache after leaving it — changes none of this
  // page's state, so the close-triggered fetch above never re-ran and
  // the "Apps & Connectors" GitHub label stayed stale until a full
  // reload (Candidate 1 acceptance, check 3 caveat). Refetch on
  // return, the same trigger the history fold above already uses.
  const refreshConnectionStateRef = useRef(refreshConnectionState);
  useEffect(() => {
    refreshConnectionStateRef.current = refreshConnectionState;
  }, [refreshConnectionState]);
  useEffect(() => subscribeRefetchOnReturn(() => refreshConnectionStateRef.current()), []);

  useLayoutEffect(() => {
    const dialog = connectorDialog.current;
    if (connectorApp !== undefined && dialog && !dialog.open) dialog.showModal();
  }, [connectorApp]);

  const isNearBottomRef = useRef<boolean>(true);
  const prevMessagesLengthRef = useRef(messages.length);

  const handleScroll = useCallback(() => {
    if (!scrollRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
    isNearBottomRef.current = scrollHeight - scrollTop - clientHeight < 150;
  }, []);

  useEffect(() => {
    if (!scrollRef.current) return;
    const isNewMessage = messages.length > prevMessagesLengthRef.current;
    prevMessagesLengthRef.current = messages.length;

    // Only auto-scroll when a new message is added or during active generation if the user hasn't scrolled up
    if (isNewMessage || (isGenerating && isNearBottomRef.current)) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isGenerating]);

  // Keyboard shortcut Ctrl+O for New chat
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        handleStartNewChat();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleStartNewChat]);

  const handleSend = async (draft = inputPrompt) => {
    if ((!draft.trim() && attachedFiles.length === 0) || isGenerating || isUploading) return;
    if (attachedFiles.length > 32) {
      setUploadError(
        "Chat accepts up to 32 files per message. Remove a folder or some files and try again.",
      );
      return;
    }
    const text = draft.trim();
    const filesToUpload = attachedFiles.filter((a) => (a as any).file);
    if (filesToUpload.length > 0) {
      setIsUploading(true);
      setUploadError(null);
      const form = new FormData();
      const bundle = `bundle_${Date.now()}`;
      form.set("bundle", bundle);
      for (const att of filesToUpload) {
        // @ts-ignore
        const f: File = (att as any).file;
        form.append("files", f);
        form.append("relativePaths", att.relativePath ?? "");
      }
      try {
        const res = await fetch("/api/uploads", { method: "POST", body: form });
        if (res.ok) {
          const data = await res.json();
          const structured = (data.artifacts || []).map((a: any, idx: number) => ({
            artifactId: a.id,
            name: a.name,
            type: a.type,
            size: a.size,
            relPath: a.relPath,
            url: a.url,
            file: (filesToUpload[idx] as any)?.file,
            previewUrl: (filesToUpload[idx] as any)?.previewUrl || a.url,
          }));
          setIsUploading(false);
          sendMessage(text, structured, selectedPlugins);
          setSelectedPlugins([]);
          setInputPrompt("");
          setAttachedFiles([]);
          return;
        }
        setIsUploading(false);
        setUploadError("Attachment upload failed. Please verify the file and try again.");
        return;
      } catch {
        setIsUploading(false);
        setUploadError("Attachment upload failed due to a network error. Click retry to resend.");
        return;
      }
    }
    setIsUploading(false);
    setInputPrompt("");
    setAttachedFiles([]);
    sendMessage(text, undefined, selectedPlugins);
    setSelectedPlugins([]);
  };

  const voiceInput = useRef({ inputPrompt, handleSend });
  useEffect(() => {
    voiceInput.current = { inputPrompt, handleSend };
  });

  useEffect(
    () => () => {
      const recognition = speechRecognitionRef.current;
      speechRecognitionRef.current = null;
      recognition?.abort();
    },
    [],
  );

  const toggleListening = () => {
    if (speechRecognitionRef.current) {
      speechRecognitionRef.current.stop();
      return;
    }
    if (isGenerating || isUploading) return;

    const browser = window as Window & { SpeechRecognition?: any; webkitSpeechRecognition?: any };
    const SpeechRecognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
    setVoiceError(null);
    if (!SpeechRecognition) {
      setVoiceError("Voice input is unavailable in this browser. Open Orba in Chrome or Edge.");
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = navigator.language || "en-US";
    const finish = () => {
      if (speechRecognitionRef.current !== recognition) return;
      speechRecognitionRef.current = null;
      setIsListening(false);
      setVoicePreview("");
    };
    recognition.onresult = (event: any) => {
      if (speechRecognitionRef.current !== recognition) return;
      const result = event.results[event.resultIndex];
      const transcript = result?.[0]?.transcript?.trim();
      if (!transcript) return;
      if (!result.isFinal) {
        setVoicePreview(transcript);
        return;
      }
      finish();
      const { inputPrompt, handleSend } = voiceInput.current;
      const spokenDraft = [inputPrompt.trim(), transcript].filter(Boolean).join(" ");
      setInputPrompt(spokenDraft);
      void handleSend(spokenDraft);
    };
    recognition.onerror = (event: { error: string }) => {
      if (speechRecognitionRef.current !== recognition) return;
      finish();
      if (event.error === "aborted") return;
      setVoiceError(
        event.error === "not-allowed" || event.error === "service-not-allowed"
          ? "Microphone access was blocked. Allow microphone access in your browser and try again."
          : event.error === "audio-capture"
            ? "No microphone is available. Check your input device and try again."
            : event.error === "no-speech"
              ? "No speech was detected. Try speaking again."
              : "Speech recognition is unavailable right now. Check your connection and try again.",
      );
    };
    recognition.onend = finish;
    speechRecognitionRef.current = recognition;
    try {
      recognition.start();
      setIsListening(true);
    } catch {
      finish();
      setVoiceError(
        "Could not start the microphone. Check your browser permissions and try again.",
      );
    }
  };

  const voiceStatus = (
    <>
      {voicePreview && <p className="px-1 text-xs text-zinc-400">{voicePreview}</p>}
      {voiceError && (
        <p role="alert" className="px-1 text-xs text-red-300">
          {voiceError}
        </p>
      )}
    </>
  );

  const renderAttachmentPreviews = () => {
    if (attachedFiles.length === 0 && !uploadError) return null;

    return (
      <div className="flex flex-col gap-2 pb-2.5 border-b border-[#292929]/80">
        {uploadError && (
          <div className="flex items-center justify-between gap-2 p-2 rounded-xl bg-red-950/40 border border-red-800/60 text-xs text-red-200">
            <div className="flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{uploadError}</span>
            </div>
            <button
              type="button"
              onClick={() => handleSend()}
              className="px-2 py-0.5 rounded-lg bg-red-900/60 hover:bg-red-800 text-[11px] font-medium text-white transition-colors"
            >
              Retry
            </button>
          </div>
        )}

        {attachedFiles.length > 0 && (
          <div className="flex flex-wrap gap-2.5">
            {attachedFiles
              .filter((file) => !file.folder)
              .map((file) => {
                const isImg =
                  file.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name);
                const previewSrc =
                  (file as any).previewUrl ||
                  ((file as any).file ? URL.createObjectURL((file as any).file) : null);

                return (
                  <div
                    key={file.id}
                    className="group/att relative flex items-center gap-2 p-1.5 pr-2.5 rounded-xl bg-[#28282c] border border-zinc-700/60 shadow-md transition-all hover:border-zinc-500/60"
                  >
                    {isImg && previewSrc ? (
                      <div className="relative w-12 h-12 rounded-lg overflow-hidden bg-black/40 border border-zinc-700/40 shrink-0">
                        <img
                          src={previewSrc}
                          alt={file.name}
                          className="w-full h-full object-cover"
                        />
                      </div>
                    ) : (
                      <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-zinc-800 border border-zinc-700/50 text-blue-400 shrink-0">
                        <FileText className="w-5 h-5" />
                      </div>
                    )}

                    <div className="flex flex-col min-w-0 pr-1">
                      <span
                        className="text-xs font-medium text-zinc-200 truncate max-w-[130px]"
                        title={file.name}
                      >
                        {file.name}
                      </span>
                      <span className="text-[10px] text-zinc-400 font-mono">
                        {isUploading
                          ? "Uploading..."
                          : file.size > 0
                            ? file.size > 1024 * 1024
                              ? `${(file.size / (1024 * 1024)).toFixed(1)} MB`
                              : `${Math.round(file.size / 1024)} KB`
                            : "Ready"}
                      </span>
                    </div>

                    <button
                      onClick={() => {
                        setAttachedFiles((prev) => prev.filter((f) => f.id !== file.id));
                        setUploadError(null);
                      }}
                      type="button"
                      className="p-1 rounded-full text-zinc-400 hover:text-white hover:bg-zinc-700/80 transition-colors"
                      title="Remove attachment"
                      aria-label="Remove attachment"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
          </div>
        )}
      </div>
    );
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const openAppConnection = (appName: ChatConnector | null) => {
    setConnectorApp(appName);
  };

  // Sidebar ordering: pinned conversations first, then most
  // recent; archived ones hide behind the toggle.
  const visibleSessions = sessions
    .filter((s) => showArchived || !s.archived)
    .slice()
    .sort(
      (a, b) =>
        Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
        (a.updatedAt < b.updatedAt ? 1 : -1),
    );
  const archivedCount = sessions.filter((s) => s.archived).length;

  return (
    <div className="orba-chat-shell fixed inset-0 flex min-h-0 min-w-0 w-full max-w-full bg-[#111111] text-[#ededed] font-sans antialiased overflow-hidden select-none">
      {/* Mobile Sidebar Overlay Backdrop */}
      {isMobileSidebarOpen && (
        <button
          type="button"
          aria-label="Close navigation overlay"
          onClick={() => setIsMobileSidebarOpen(false)}
          className="fixed inset-0 bg-black/70 backdrop-blur-xs z-40 md:hidden animate-in fade-in duration-200 border-none cursor-default"
        />
      )}

      {/* =========================================================================
          LEFT SIDEBAR (Matching media_1791118043558.png)
      ========================================================================= */}
      <aside
        className={`orba-chat-drawer fixed inset-y-0 left-0 z-50 w-72 bg-[#141414] border-r border-[#242424] flex flex-col justify-between h-full p-3.5 transition-transform duration-300 md:static md:w-64 md:translate-x-0 ${
          isMobileSidebarOpen
            ? "translate-x-0 shadow-2xl"
            : "invisible -translate-x-full md:visible md:translate-x-0"
        }`}
      >
        <div className="flex flex-col gap-4 overflow-y-auto pr-1">
          {/* Workspace Header */}
          <div className="flex items-center justify-between px-1.5 py-1">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="w-5 h-5 rounded bg-[#2b2b2b] text-white text-xs font-bold flex items-center justify-center">
                {accountLabel.slice(0, 1).toUpperCase()}
              </div>
              <span
                title={accountLabel}
                className="truncate text-xs font-semibold text-zinc-200 tracking-tight"
              >
                {accountLabel}
              </span>
            </div>
            <button
              onClick={() => setIsMobileSidebarOpen(false)}
              type="button"
              className="md:hidden p-1 text-zinc-400 hover:text-white rounded-md hover:bg-zinc-800 transition-colors"
              title="Close sidebar"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Top Quick Actions Row */}
          <div className="flex items-center justify-between px-1">
            <button
              onClick={() => {
                clearChat();
                setSelectedPlugins([]);
                setInputPrompt("");
                setAttachedFiles([]);
              }}
              type="button"
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#242424] text-xs font-medium text-white shadow-sm"
            >
              <Home className="w-3.5 h-3.5" />
              <span>Home</span>
            </button>
            <div className="flex items-center gap-1 text-zinc-400">
              <button
                onClick={() => textareaRef.current?.focus()}
                type="button"
                className="p-1.5 hover:text-white rounded-md hover:bg-zinc-800 transition-colors"
                title="Focus Chat"
              >
                <MessageSquare className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={toggleListening}
                type="button"
                className={`p-1.5 rounded-md transition-colors ${
                  isListening
                    ? "text-red-400 bg-red-950/80 animate-pulse"
                    : "hover:text-white hover:bg-zinc-800"
                }`}
                title={isListening ? "Stop listening" : "Speak and send"}
              >
                <Mic className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setIsLibraryOpen(true)}
                type="button"
                className="p-1.5 hover:text-white rounded-md hover:bg-zinc-800 transition-colors"
                title="Discover Templates"
              >
                <Compass className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setIsLibraryOpen(true)}
                type="button"
                className="p-1.5 hover:text-white rounded-md hover:bg-zinc-800 transition-colors"
                title="Search Library"
              >
                <Search className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <a
            href="/app/projects"
            className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-zinc-300 hover:bg-zinc-800 hover:text-white focus-visible:outline focus-visible:outline-2"
          >
            <BookOpen className="h-4 w-4" aria-hidden="true" />
            <span>Projects</span>
          </a>

          <a
            href="/app/settings/skills"
            className="mx-1 mb-2 flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-zinc-400 hover:bg-white/5 hover:text-white"
          >
            <Settings className="h-4 w-4" aria-hidden="true" />
            <span>Settings</span>
          </a>

          <a
            href="/app/settings/permissions"
            className="mx-1 mb-2 flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-zinc-400 hover:bg-white/5 hover:text-white"
          >
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            <span>Permissions</span>
          </a>

          <AccountUsageCard isGenerating={isGenerating} accountPlan={accountPlan} />

          {/* New Chat Primary Button */}
          <div className="px-1">
            <button
              onClick={handleStartNewChat}
              type="button"
              className="flex items-center justify-between w-full px-3 py-2 rounded-xl bg-[#202023] hover:bg-[#28282d] border border-zinc-700/60 text-xs font-semibold text-white shadow-sm transition-all group/new"
            >
              <div className="flex items-center gap-2">
                <Plus className="w-4 h-4 text-violet-400 group-hover/new:rotate-90 transition-transform" />
                <span>New chat</span>
              </div>
              <span className="text-[10px] text-zinc-400 font-mono bg-zinc-900 px-1.5 py-0.5 rounded border border-zinc-750">
                Ctrl+O
              </span>
            </button>
          </div>

          {/* Recent Conversations History */}
          <div className="flex flex-col gap-1 pt-1">
            <div className="flex items-center justify-between px-2 text-[11px] font-semibold text-zinc-500">
              <span>Recent chats</span>
              {sessions.length > 0 && (
                <span className="text-[10px] text-zinc-600 font-mono">{sessions.length}</span>
              )}
            </div>
            {sessions.length === 0 ? (
              <div className="px-2 py-2 text-[11px] text-zinc-600 italic">No past chats yet</div>
            ) : (
              <div className="flex flex-col gap-0.5 max-h-56 overflow-y-auto no-scrollbar">
                {visibleSessions.map((s, index) => {
                  const isActive = currentSessionId === s.id && messages.length > 0;
                  const menuOpen = menuSessionId === s.id;
                  const menuUp = index >= visibleSessions.length - 2 && visibleSessions.length > 2;
                  return (
                    <div
                      key={s.id}
                      onClick={() => handleSelectSession(s)}
                      className={`group/sess relative flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${
                        isActive
                          ? "bg-[#25252a] text-white font-medium border border-zinc-700/60 shadow-xs"
                          : "text-zinc-400 hover:text-zinc-200 hover:bg-[#1a1a1d]"
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate min-w-0">
                        <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-70 text-violet-400" />
                        {s.pinned && (
                          <Pin className="w-3 h-3 shrink-0 text-zinc-400" aria-label="Pinned" />
                        )}
                        {renamingId === s.id ? (
                          <input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") commitRename(s);
                              if (e.key === "Escape") setRenamingId(null);
                            }}
                            onBlur={() => commitRename(s)}
                            className="w-full min-w-0 rounded bg-zinc-900 px-1 py-0.5 text-[12px] text-white outline-none ring-1 ring-zinc-600"
                            aria-label="Rename chat"
                          />
                        ) : (
                          <span className="truncate text-[12px]">{sessionTitle(s)}</span>
                        )}
                        {pendingApprovals[s.id] ? (
                          <span
                            className="shrink-0 rounded-full bg-amber-500/20 px-1.5 py-px text-[10px] font-semibold text-amber-300"
                            title="Permission waiting for your decision"
                            aria-label={`${pendingApprovals[s.id]} permission request(s) waiting for your decision`}
                          >
                            {pendingApprovals[s.id]}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center shrink-0">
                        {copiedId === s.id && (
                          <span className="mr-1 text-[10px] text-emerald-400">Link copied</span>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenuSessionId(menuOpen ? null : s.id);
                          }}
                          type="button"
                          className="opacity-0 group-hover/sess:opacity-100 p-1 hover:text-white rounded transition-opacity"
                          title="Chat options"
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                        >
                          <MoreHorizontal className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={(e) => handleDeleteSession(s.id, e)}
                          type="button"
                          className="opacity-0 group-hover/sess:opacity-100 p-1 hover:text-red-400 rounded transition-opacity"
                          title="Delete chat"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                      {menuOpen && (
                        <div
                          role="menu"
                          className={`absolute right-1 z-30 w-44 rounded-xl border border-zinc-700 bg-[#202024] p-1 shadow-2xl ${menuUp ? "bottom-full mb-1" : "top-full mt-1"}`}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-200 hover:bg-white/5"
                            onClick={() => {
                              copySessionLink(s);
                              setMenuSessionId(null);
                            }}
                          >
                            <Link2 className="w-3.5 h-3.5" /> Copy link
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-200 hover:bg-white/5"
                            onClick={() => {
                              patchSessionMeta(s, { pinned: !s.pinned });
                              setMenuSessionId(null);
                            }}
                          >
                            <Pin className="w-3.5 h-3.5" /> {s.pinned ? "Unpin" : "Pin"}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-200 hover:bg-white/5"
                            onClick={() => {
                              setRenameDraft(s.titleOverride ?? "");
                              setRenamingId(s.id);
                              setMenuSessionId(null);
                            }}
                          >
                            <Pencil className="w-3.5 h-3.5" /> Rename
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-200 hover:bg-white/5"
                            onClick={() => {
                              patchSessionMeta(s, { archived: !s.archived });
                              setMenuSessionId(null);
                            }}
                          >
                            <Archive className="w-3.5 h-3.5" />{" "}
                            {s.archived ? "Unarchive" : "Archive"}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
                {archivedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowArchived((value) => !value)}
                    className="px-2.5 py-1 text-left text-[11px] text-zinc-500 hover:text-zinc-300"
                  >
                    {showArchived ? "Hide archived" : `Show archived (${archivedCount})`}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Navigation Items */}
          <div className="flex flex-col gap-0.5">
            <button
              onClick={() => setIsAgentsOpen(true)}
              type="button"
              className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-[#1f1f1f] transition-colors"
            >
              <Bot className="w-3.5 h-3.5 text-amber-400" />
              <span>Add agents</span>
            </button>

            <button
              onClick={() => {
                setInputPrompt(
                  "Draft executive AI Meeting Notes for our project status sync: Include Agenda, Key Decisions, Action Items with Owners, and Next Milestones.",
                );
                textareaRef.current?.focus();
              }}
              type="button"
              className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-[#1f1f1f] transition-colors"
            >
              <Calendar className="w-3.5 h-3.5 text-zinc-400" />
              <span>Try AI Meeting Notes</span>
            </button>

            <button
              onClick={() => setIsLibraryOpen(true)}
              type="button"
              className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-[#1f1f1f] transition-colors"
            >
              <Library className="w-3.5 h-3.5 text-zinc-400" />
              <span>Library</span>
            </button>

            <button
              onClick={() => {
                setIsConnectionsOpen(true);
              }}
              type="button"
              className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-[#1f1f1f] transition-colors"
            >
              <Grid className="w-3.5 h-3.5 text-blue-400" />
              <span>Connections</span>
            </button>

            <button
              onClick={() => setIsHelpOpen(true)}
              type="button"
              className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-[#1f1f1f] transition-colors"
            >
              <HelpCircle className="w-3.5 h-3.5 text-zinc-400" />
              <span>Help</span>
            </button>

            <button
              onClick={() => {
                if (window.confirm("Clear this workspace conversation?")) {
                  clearChat();
                  setSelectedPlugins([]);
                  setInputPrompt("");
                  setAttachedFiles([]);
                }
              }}
              type="button"
              className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white hover:bg-[#1f1f1f] transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5 text-zinc-400" />
              <span>Trash</span>
            </button>
          </div>
        </div>

        {/* Bottom Sidebar Action Bar */}
        <div className="pt-2 border-t border-[#242424] flex items-center justify-between gap-1">
          <button
            onClick={() => {
              clearChat();
              setSelectedPlugins([]);
              setInputPrompt("");
              setAttachedFiles([]);
              textareaRef.current?.focus();
            }}
            type="button"
            className="flex-1 flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[#202020] hover:bg-[#282828] text-xs font-medium text-zinc-300 transition-colors"
          >
            <span>New chat</span>
            <span className="text-[10px] text-zinc-500 font-mono">Ctrl+O</span>
          </button>
          <button
            onClick={() => textareaRef.current?.focus()}
            type="button"
            className="p-1.5 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-800 transition-colors"
            title="Focus input"
          >
            <PenSquare className="w-4 h-4" />
          </button>
          <button
            onClick={() => setIsAgentsOpen(true)}
            type="button"
            className="p-1.5 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-800 transition-colors"
            title="Workforce Agents"
          >
            <Users className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* =========================================================================
          MAIN WORKSPACE VIEW (Matching media_1791118043558.png)
      ========================================================================= */}
      <main className="orba-chat-main flex-1 flex flex-col h-full overflow-hidden relative bg-[#131313] min-w-0">
        {/* Mobile Header Bar */}
        <div className="flex md:hidden items-center justify-between px-3.5 py-2.5 bg-[#141414] border-b border-[#242424] shrink-0">
          <button
            onClick={() => setIsMobileSidebarOpen(true)}
            type="button"
            className="p-1.5 text-zinc-300 hover:text-white rounded-lg hover:bg-zinc-800 transition-colors"
            title="Open navigation menu"
          >
            <Menu className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-2">
            <img src="/orba-mascot.svg" alt="Orba" className="w-5 h-5" />
            <span className="font-bold text-sm text-white tracking-tight">Orba</span>
          </div>
          <button
            onClick={() => {
              clearChat();
              setSelectedPlugins([]);
              setInputPrompt("");
            }}
            type="button"
            className="p-1.5 text-zinc-300 hover:text-white rounded-lg hover:bg-zinc-800 transition-colors"
            title="New chat"
          >
            <Plus className="w-5 h-5" />
          </button>
        </div>

        {/* Messages Feed or Center Hero */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="orba-chat-scroll flex-1 overflow-y-auto p-3 sm:p-8 min-h-0 min-w-0 overflow-x-clip overscroll-y-contain [touch-action:pan-y_pinch-zoom]"
        >
          {messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center min-h-[75vh] max-w-2xl mx-auto text-center px-4">
              {/* Mascot Logo (Exact brand mascot circle) */}
              <div className="mb-6 relative">
                <div className="w-16 h-16 rounded-full bg-white flex items-center justify-center shadow-2xl shadow-white/10 ring-1 ring-white/20">
                  <img
                    src="/orba-mascot.svg"
                    alt="Orba Mascot"
                    className="w-12 h-12 object-contain"
                  />
                </div>
              </div>

              {/* Headline */}
              <h1 className="text-3xl font-semibold tracking-tight text-white mb-8">
                How can I help you today?
              </h1>

              {/* Center Input Card (Matching Mockup) */}
              <div className="orba-chat-card w-full rounded-2xl bg-[#1e1e1e] border border-[#2e2e2e] shadow-xl text-left mb-6">
                <div className="p-4 flex flex-col gap-3">
                  {/* Attached Files Visual Previews */}
                  {renderAttachmentPreviews()}

                  {pluginChips}
                  {voiceStatus}
                  <textarea
                    ref={textareaRef}
                    rows={2}
                    value={inputPrompt}
                    onChange={(e) => setInputPrompt(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder="Ask Orba AI"
                    className="w-full min-w-0 bg-transparent text-base sm:text-sm text-zinc-100 placeholder-zinc-500 resize-none focus:outline-none"
                  />

                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <AttachmentMenu
                        onImportProject={() => setImportOpen(true)}
                        onCreateVideo={() => setVideoReviewOpen(true)}
                        onAttachFiles={(files) => setAttachedFiles((prev) => [...prev, ...files])}
                        onInsertSnippet={(s) =>
                          setInputPrompt((prev) => (prev ? `${prev}\n${s}` : s))
                        }
                        onStartVoiceNote={toggleListening}
                      />
                      {pluginsPicker}
                      {folderChips}
                    </div>

                    <div className="flex items-center gap-2">
                      {intelligencePicker}
                      <button
                        onClick={toggleListening}
                        type="button"
                        className={`p-1.5 rounded-lg transition-colors flex items-center gap-1.5 ${
                          isListening
                            ? "bg-red-950/80 border border-red-500/50 text-red-400 animate-pulse"
                            : "text-zinc-400 hover:text-white hover:bg-zinc-800"
                        }`}
                        title={isListening ? "Listening... click to stop" : "Speak and send"}
                      >
                        <Mic className="w-4 h-4" />
                        {isListening && (
                          <span className="text-[10px] font-mono uppercase tracking-wider text-red-300">
                            REC
                          </span>
                        )}
                      </button>
                      {isGenerating ? (
                        <button
                          onClick={cancelGeneration}
                          type="button"
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-750 border border-zinc-700 text-xs font-medium text-white transition-all shadow-sm"
                        >
                          <Square className="w-2.5 h-2.5 fill-white" />
                          <span>Stop</span>
                        </button>
                      ) : (
                        <button
                          onClick={() => handleSend()}
                          disabled={
                            (!inputPrompt.trim() && attachedFiles.length === 0) || isGenerating
                          }
                          type="button"
                          className={`w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-sm ${
                            (inputPrompt.trim() || attachedFiles.length > 0) && !isGenerating
                              ? "bg-white text-black hover:bg-zinc-200"
                              : "bg-[#27272a] text-zinc-600 cursor-not-allowed"
                          }`}
                        >
                          <ArrowUp className="w-4 h-4 stroke-[2.5]" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {!showAppsBar && <div className="px-4 pb-2">{approvalPicker}</div>}
                {showAppsBar && (
                  <div className="bg-[#181818] border-t border-[#292929] px-4 py-2.5 flex items-center justify-between text-xs rounded-b-2xl">
                    {approvalPicker}
                    <div className="orba-chat-connector-strip hidden min-w-0 items-center gap-2.5 overflow-x-auto no-scrollbar touch-pan-x py-0.5 sm:flex">
                      <button
                        onClick={() => openAppConnection("slack")}
                        type="button"
                        aria-label={chatApps.slack.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Slack"
                      >
                        <SlackIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("gmail")}
                        type="button"
                        aria-label={chatApps.gmail.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Gmail"
                      >
                        <GmailIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("google_calendar")}
                        type="button"
                        aria-label={chatApps.google_calendar.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Google Calendar"
                      >
                        <GoogleCalendarIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("outlook_calendar")}
                        type="button"
                        aria-label={chatApps.outlook_calendar.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Outlook Calendar"
                      >
                        <OutlookCalendarIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("google_drive")}
                        type="button"
                        aria-label={chatApps.google_drive.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Google Drive"
                      >
                        <GoogleDriveIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("teams")}
                        type="button"
                        aria-label={chatApps.teams.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Microsoft Teams"
                      >
                        <TeamsIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("outlook")}
                        type="button"
                        aria-label={chatApps.outlook.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Outlook"
                      >
                        <OutlookIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("sharepoint")}
                        type="button"
                        aria-label={chatApps.sharepoint.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="SharePoint & OneDrive"
                      >
                        <SharePointIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("asana")}
                        type="button"
                        aria-label={chatApps.asana.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Asana"
                      >
                        <AsanaIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("box")}
                        type="button"
                        aria-label={chatApps.box.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Box"
                      >
                        <BoxIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("github")}
                        type="button"
                        aria-label={chatApps.github.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title={gitHubConnected ? "GitHub (connected)" : "GitHub"}
                      >
                        <GitHubIcon className="w-4 h-4" />
                        {gitHubConnected && (
                          <span className="absolute -top-1 -right-1 w-2 h-2 bg-emerald-400 rounded-full ring-2 ring-[#1a1a1a]" />
                        )}
                      </button>
                      <button
                        onClick={() => openAppConnection("linear")}
                        type="button"
                        aria-label={chatApps.linear.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Linear"
                      >
                        <LinearIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("notion")}
                        type="button"
                        aria-label={chatApps.notion.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Notion"
                      >
                        <NotionIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => openAppConnection("salesforce")}
                        type="button"
                        aria-label={chatApps.salesforce.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Salesforce"
                      >
                        <SalesforceIcon className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => setShowAppsBar(false)}
                        type="button"
                        className="text-zinc-500 hover:text-zinc-300 ml-1 transition-colors shrink-0"
                        title="Dismiss"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 4 Action Pills below Input Card */}
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  onClick={() =>
                    sendMessage(
                      "Generate an executive slide presentation outline for this project.",
                    )
                  }
                  type="button"
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#1b1b1b] border border-[#2b2b2b] hover:bg-[#252525] text-xs font-medium text-zinc-300 hover:text-white transition-colors"
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Create Slides</span>
                </button>

                <button
                  onClick={() =>
                    sendMessage(
                      "Create a financial / metrics tracking spreadsheet model for this project.",
                    )
                  }
                  type="button"
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#1b1b1b] border border-[#2b2b2b] hover:bg-[#252525] text-xs font-medium text-zinc-300 hover:text-white transition-colors"
                >
                  <Table className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Spreadsheets</span>
                </button>

                <button
                  onClick={() =>
                    sendMessage(
                      "Conduct in-depth technical research on latest architectural best practices.",
                    )
                  }
                  type="button"
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#1b1b1b] border border-[#2b2b2b] hover:bg-[#252525] text-xs font-medium text-zinc-300 hover:text-white transition-colors"
                >
                  <BookOpen className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Research</span>
                </button>

                <button
                  onClick={() =>
                    sendMessage(
                      "Visualize the full system architecture with components, flow, and dependencies.",
                    )
                  }
                  type="button"
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#1b1b1b] border border-[#2b2b2b] hover:bg-[#252525] text-xs font-medium text-zinc-300 hover:text-white transition-colors"
                >
                  <Network className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Visualize</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="max-w-3xl mx-auto flex flex-col gap-6 pb-32 w-full">
              {messages.map((msg: ChatMessage, index) => (
                <MessageItem
                  key={msg.id || Math.random().toString()}
                  message={msg}
                  pending={isGenerating && index === messages.length - 1}
                  onAcceptChange={(changeId, runId) => reviewFileChange("accept", changeId, runId)}
                  onRejectChange={(changeId, runId) => reviewFileChange("reject", changeId, runId)}
                  onAcceptAllChanges={(runId) => reviewFileChange("accept_all", undefined, runId)}
                  onRejectAllChanges={(runId) => reviewFileChange("reject_all", undefined, runId)}
                  onReply={(content) => {
                    const quoted = content
                      .split("\n")
                      .map((l) => `> ${l}`)
                      .join("\n");
                    setInputPrompt((prev) => (prev ? `${prev}\n\n${quoted}\n` : `${quoted}\n`));
                    textareaRef.current?.focus();
                  }}
                />
              ))}
            </div>
          )}
        </div>

        {/* Error Banner */}
        {recovery ? (
          <RecoveryBanner
            recovery={recovery}
            onRetry={retryLastMessage}
            onDismiss={dismissRecovery}
          />
        ) : (
          error && <ErrorBanner error={error} onRetry={retryLastMessage} />
        )}

        {/* Permission cards: an agent's sensitive step pauses here
            until the user decides (paul, 2026-12-08). */}
        {messages.length > 0 && (
          <PermissionCard key={`perm-${currentSessionId}`} conversationId={currentSessionId} />
        )}

        {/* Skill registration cards: an agent-authored draft skill
            registers only when the user approves it here. */}
        {messages.length > 0 && (
          <SkillRegistrationCard
            key={`skillreg-${currentSessionId}`}
            conversationId={currentSessionId}
          />
        )}

        {/* Fixed Bottom Input when Conversation is Active */}
        {messages.length > 0 && (
          <div className="p-4 bg-gradient-to-t from-[#131313] via-[#131313] to-transparent">
            <div className="max-w-3xl mx-auto">
              <div className="w-full rounded-3xl bg-[#18181b]/95 border border-zinc-800/80 shadow-2xl backdrop-blur-xl focus-within:border-zinc-700 focus-within:ring-1 focus-within:ring-zinc-700/50 transition-all">
                <div className="p-3.5 flex flex-col gap-2">
                  {/* Attached Files Visual Previews */}
                  {renderAttachmentPreviews()}

                  {pluginChips}
                  {voiceStatus}
                  <textarea
                    rows={2}
                    value={inputPrompt}
                    onChange={(e) => setInputPrompt(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder="Reply to Orba AI..."
                    className="w-full min-w-0 bg-transparent text-base sm:text-sm text-zinc-100 placeholder-zinc-500 resize-none focus:outline-none"
                  />

                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <AttachmentMenu
                        onImportProject={() => setImportOpen(true)}
                        onCreateVideo={() => setVideoReviewOpen(true)}
                        onAttachFiles={(files) => setAttachedFiles((prev) => [...prev, ...files])}
                        onInsertSnippet={(s) =>
                          setInputPrompt((prev) => (prev ? `${prev}\n${s}` : s))
                        }
                        onStartVoiceNote={toggleListening}
                      />
                      {pluginsPicker}
                      {folderChips}
                      {approvalPicker}
                    </div>

                    <div className="flex items-center gap-2">
                      {intelligencePicker}
                      <button
                        onClick={toggleListening}
                        type="button"
                        className={`p-1.5 rounded-lg transition-colors flex items-center gap-1.5 ${
                          isListening
                            ? "bg-red-950/80 border border-red-500/50 text-red-400 animate-pulse"
                            : "text-zinc-400 hover:text-white hover:bg-zinc-800"
                        }`}
                        title={isListening ? "Listening... click to stop" : "Speak and send"}
                      >
                        <Mic className="w-4 h-4" />
                        {isListening && (
                          <span className="text-[10px] font-mono uppercase tracking-wider text-red-300">
                            REC
                          </span>
                        )}
                      </button>

                      {isGenerating ? (
                        <button
                          onClick={cancelGeneration}
                          type="button"
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-750 border border-zinc-700 text-xs font-medium text-white transition-all shadow-sm"
                        >
                          <Square className="w-2.5 h-2.5 fill-white" />
                          <span>Stop</span>
                        </button>
                      ) : (
                        <button
                          onClick={() => handleSend()}
                          disabled={
                            (!inputPrompt.trim() && attachedFiles.length === 0) || isGenerating
                          }
                          type="button"
                          className={`w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-sm ${
                            (inputPrompt.trim() || attachedFiles.length > 0) && !isGenerating
                              ? "bg-white text-black hover:bg-zinc-200"
                              : "bg-[#27272a] text-zinc-600 cursor-not-allowed"
                          }`}
                        >
                          <ArrowUp className="w-4 h-4 stroke-[2.5]" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Sub-bar in chat view */}
                {showAppsBar && (
                  <div className="bg-[#181818] border-t border-[#292929] px-3.5 py-2 hidden flex-wrap items-center justify-between gap-2 text-xs sm:flex">
                    <span className="text-zinc-500 text-[11px]">Apps &amp; Connectors</span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => openAppConnection("github")}
                        type="button"
                        aria-label={chatApps.github.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title={gitHubConnected ? "GitHub (connected)" : "GitHub"}
                      >
                        <GitHubIcon className="w-3.5 h-3.5" />
                        {gitHubConnected && (
                          <span className="absolute -top-1 -right-1 w-1.5 h-1.5 bg-emerald-400 rounded-full ring-1 ring-[#181818]" />
                        )}
                      </button>
                      <button
                        onClick={() => openAppConnection("slack")}
                        type="button"
                        aria-label={chatApps.slack.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Slack"
                      >
                        <SlackIcon className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => openAppConnection("linear")}
                        type="button"
                        aria-label={chatApps.linear.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Linear"
                      >
                        <LinearIcon className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => openAppConnection("google_drive")}
                        type="button"
                        aria-label={chatApps.google_drive.name}
                        aria-haspopup="dialog"
                        className={appShortcutClass}
                        title="Google Drive"
                      >
                        <GoogleDriveIcon className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => openAppConnection(null)}
                        type="button"
                        aria-haspopup="dialog"
                        className="text-blue-400 text-[11px] hover:underline ml-2 shrink-0"
                      >
                        All apps...
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </main>
      {importOpen && (
        <ProjectImportDialog
          key={currentSessionId}
          conversation={currentSessionId}
          close={() => setImportOpen(false)}
        />
      )}
      {messages.length > 0 && (
        <ProjectWorkspace
          key={currentSessionId}
          conversation={currentSessionId}
          busy={isGenerating}
        />
      )}
      {messages.length > 0 && (
        <ContextPanel
          key={`context-${currentSessionId}`}
          conversation={currentSessionId}
          messages={messages}
          busy={isGenerating}
        />
      )}

      {/* =========================================================================
          CONNECTIONS SETTINGS MODAL
      ========================================================================= */}
      {videoReviewOpen && (
        <VideoReviewDialog initialBrief={inputPrompt} onClose={() => setVideoReviewOpen(false)} />
      )}
      <ConnectionsModal isOpen={isConnectionsOpen} onClose={() => setIsConnectionsOpen(false)} />
      {connectorApp !== undefined && (
        <dialog
          ref={connectorDialog}
          aria-label="Orba Connectors"
          onClose={(event) => {
            if (!event.currentTarget.open) setConnectorApp(undefined);
          }}
          className="m-auto max-h-[85dvh] min-h-40 w-[calc(100%-1.5rem)] max-w-4xl overflow-y-auto rounded-2xl border border-[#303033] bg-[#111112] text-zinc-100 backdrop:bg-black/30"
        >
          <ConnectorDirectory
            {...(connectorApp ? { initialApp: chatApps[connectorApp] } : {})}
            onClose={() => connectorDialog.current?.close()}
          />
        </dialog>
      )}

      {/* =========================================================================
          WORKFORCE HELP & SHORTCUTS MODAL
      ========================================================================= */}
      <HelpModal isOpen={isHelpOpen} onClose={() => setIsHelpOpen(false)} />

      {/* =========================================================================
          MULTI-AGENT WORKFORCE ROSTER MODAL
      ========================================================================= */}
      <AgentsModal
        isOpen={isAgentsOpen}
        onClose={() => setIsAgentsOpen(false)}
        onSelectAgent={(agentName) => {
          setInputPrompt((draft) => `Approach this as a ${agentName}: ${draft}`);
          textareaRef.current?.focus();
        }}
      />

      {/* =========================================================================
          WORKFLOW TEMPLATES LIBRARY MODAL
      ========================================================================= */}
      <LibraryModal
        isOpen={isLibraryOpen}
        onClose={() => setIsLibraryOpen(false)}
        onSelectPrompt={(prompt) => {
          setInputPrompt(prompt);
          textareaRef.current?.focus();
        }}
      />
    </div>
  );
}
