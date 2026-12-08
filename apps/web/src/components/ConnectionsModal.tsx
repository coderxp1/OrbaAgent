"use client";

import type { IntegrationName, IntegrationStatus } from "@orbaagent/shared";
import {
  Activity,
  AlertCircle,
  ArrowRight,
  BarChart2,
  Bell,
  Bot,
  Calendar,
  Check,
  ChevronRight,
  DownloadCloud,
  ExternalLink,
  Grid,
  Mail,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sliders,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";
import {
  AsanaIcon,
  BoxIcon,
  GitHubIcon,
  GmailIcon,
  GoogleCalendarIcon,
  GoogleDriveIcon,
  LinearIcon,
  NotionIcon,
  OutlookIcon,
  SalesforceIcon,
  SharePointIcon,
  SlackIcon,
  TeamsIcon,
} from "./AppIcons";

import {
  AccountProfileView,
  AiSettingsView,
  AnalyticsView,
  GeneralWorkspaceView,
  ImportView,
  MailCalendarView,
  McpSettingsView,
  PlatformConnectionView,
  MeetingNotesView,
  NotificationsView,
  PeopleView,
  PreferencesView,
} from "./SettingsViews";

interface ConnectionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialApp?: string | null;
}

interface AppCardInfo {
  id: IntegrationName;
  name: string;
  category: string;
  icon: React.ReactNode;
}

type SettingsNavId =
  | "connections"
  | "account"
  | "preferences"
  | "notifications"
  | "mail_calendar"
  | "general"
  | "people"
  | "analytics"
  | "import"
  | "ai_settings"
  | "meeting_notes"
  | "mcp"
  | "platform_connection";

const appReads: Partial<Record<IntegrationName, string>> = {
  github: "List your repositories",
  slack: "Search workspace messages",
  notion: "Find shared pages",
  google_calendar: "List calendar events",
  teams: "List chats",
  outlook: "List messages",
  salesforce: "Search records",
  asana: "List projects",
  atlassian: "Search Jira issues",
  box: "Search files",
  gmail: "Find emails",
  google_drive: "List and filter files",
  linear: "Search issues",
  sharepoint: "Look up a site by ID",
};
const APPS: AppCardInfo[] = [
  { id: "slack", name: "Slack", category: "AI connector", icon: <SlackIcon className="w-8 h-8" /> },
  {
    id: "notion",
    name: "Notion",
    category: "AI connector",
    icon: <NotionIcon className="w-8 h-8" />,
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    category: "AI connector",
    icon: <GoogleCalendarIcon className="w-8 h-8" />,
  },
  {
    id: "teams",
    name: "Microsoft Teams",
    category: "AI connector",
    icon: <TeamsIcon className="w-8 h-8" />,
  },
  {
    id: "outlook",
    name: "Outlook",
    category: "AI connector",
    icon: <OutlookIcon className="w-8 h-8" />,
  },
  {
    id: "salesforce",
    name: "Salesforce",
    category: "AI connector",
    icon: <SalesforceIcon className="w-8 h-8" />,
  },
  { id: "asana", name: "Asana", category: "AI connector", icon: <AsanaIcon className="w-8 h-8" /> },
  {
    id: "atlassian",
    name: "Atlassian",
    category: "AI connector",
    icon: <SharePointIcon className="w-8 h-8" />,
  },
  { id: "box", name: "Box", category: "AI connector", icon: <BoxIcon className="w-8 h-8" /> },
  {
    id: "github",
    name: "GitHub",
    category: "AI connector",
    icon: <GitHubIcon className="w-8 h-8" />,
  },
  { id: "gmail", name: "Gmail", category: "AI connector", icon: <GmailIcon className="w-8 h-8" /> },
  {
    id: "google_drive",
    name: "Google Drive",
    category: "AI connector",
    icon: <GoogleDriveIcon className="w-8 h-8" />,
  },
  {
    id: "linear",
    name: "Linear",
    category: "AI connector",
    icon: <LinearIcon className="w-8 h-8" />,
  },
  {
    id: "sharepoint",
    name: "SharePoint & OneDrive",
    category: "AI connector",
    icon: <SharePointIcon className="w-8 h-8" />,
  },
];

export function ConnectionsModal({ isOpen, onClose, initialApp }: ConnectionsModalProps) {
  const [activeNav, setActiveNav] = useState<SettingsNavId>("connections");
  const [userName, setUserName] = useState("Account");
  const [selectedApp, setSelectedApp] = useState<AppCardInfo | null>(null);
  const [activeTab, setActiveTab] = useState<"discover" | "installed" | "manage">("discover");
  const [activeFilter, setActiveFilter] = useState<string>("AI connector");
  type ConnectionState = IntegrationStatus & { configured?: boolean };
  const [connections, setConnections] = useState<Record<string, ConnectionState>>({});
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");

  // Diagnostic verification state
  const [verifying, setVerifying] = useState<boolean>(false);
  const [verifyResult, setVerifyResult] = useState<{
    success: boolean;
    status: string;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;

    // Load user profile
    fetch("/api/user/profile")
      .then((r) => r.json())
      .then((data) => {
        if (data?.displayName || data?.email) setUserName(data.displayName || data.email);
      })
      .catch(() => {});

    if (initialApp) {
      const match = APPS.find(
        (a) => a.id === initialApp || a.name.toLowerCase() === initialApp.toLowerCase(),
      );
      if (match) {
        setSelectedApp(match);
        setActiveNav("connections");
      }
    } else {
      setSelectedApp(null);
    }

    // Fetch live connections from server
    const fetchConnections = async () => {
      setIsLoading(true);
      try {
        const res = await fetch("/api/connections");
        if (res.ok) {
          const data = await res.json();
          const map: Record<string, ConnectionState> = {};
          for (const item of data.integrations || []) {
            map[item.name] = item;
          }
          setConnections(map);
        }
      } catch (e) {
        console.error("Failed to load connections", e);
      } finally {
        setIsLoading(false);
      }
    };
    fetchConnections();
  }, [isOpen, initialApp]);

  if (!isOpen) return null;

  const handleToggleConnection = async (app: AppCardInfo) => {
    setActionLoading(true);
    setVerifyResult(null);
    try {
      const connected = connections[app.id]?.connected;
      const response = await fetch("/api/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ app: app.id, action: connected ? "disconnect" : "connect" }),
      });
      const data = await response.json();
      if (!response.ok)
        throw new Error(
          data.status === "CREDENTIAL_STORE_UNAVAILABLE"
            ? "An administrator must configure account connections for this deployment."
            : data.error || "Connection failed.",
        );
      if (data.url) {
        window.location.assign(data.url);
        return;
      }
      setConnections((prev) => ({
        ...prev,
        [app.id]: { name: app.id, displayName: app.name, configured: true, connected: false },
      }));
    } catch (error) {
      setVerifyResult({
        success: false,
        status: "Connection unavailable",
        message: error instanceof Error ? error.message : "Try again.",
      });
    } finally {
      setActionLoading(false);
    }
  };
  const handleRunDiagnostic = async (appId: string) => {
    setVerifying(true);
    setVerifyResult(null);
    try {
      const res = await fetch("/api/connections/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: appId }),
      });
      const data = await res.json();
      setVerifyResult(data);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setVerifyResult({
        success: false,
        status: "ERROR",
        message: `Diagnostic request failed: ${msg}`,
      });
    } finally {
      setVerifying(false);
    }
  };

  const filteredApps = APPS.filter((app) => {
    const matchesSearch =
      app.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (appReads[app.id] || "").toLowerCase().includes(searchQuery.toLowerCase());
    if (!matchesSearch) return false;
    if (activeTab === "installed") {
      return Boolean(connections[app.id]?.connected);
    }
    return true;
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-2 sm:p-4 animate-in fade-in duration-200">
      <div className="relative flex flex-col md:flex-row w-full max-w-5xl h-[92vh] sm:h-[85vh] max-h-[760px] bg-[#191919] text-[#e0e0e0] rounded-2xl shadow-2xl border border-[#2b2b2b] overflow-hidden">
        {/* Close Button top-right */}
        <button
          onClick={onClose}
          type="button"
          aria-label="Close settings"
          className="absolute top-4 right-4 z-20 p-1.5 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-800 transition-colors"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Global Modal Left Navigation Pane */}
        <div className="hidden md:flex w-64 bg-[#141414] border-r border-[#262626] p-4 flex-col justify-between shrink-0">
          <div className="overflow-y-auto">
            {/* Search Bar top */}
            <div className="relative mb-5">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2.5" />
              <input
                type="text"
                placeholder="Search settings"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-[#1e1e1e] border border-blue-500/40 rounded-lg pl-8 pr-12 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <span className="absolute right-2 top-2 text-[9px] bg-zinc-800 text-zinc-400 px-1 py-0.5 rounded font-mono">
                Beta
              </span>
            </div>

            {/* Account Section */}
            <div className="mb-4">
              <div className="text-[11px] font-semibold text-zinc-500 px-2.5 mb-1">Account</div>
              <button
                type="button"
                onClick={() => {
                  setActiveNav("account");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "account"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-300 hover:bg-zinc-800/50"
                }`}
              >
                <div className="w-4 h-4 rounded bg-gradient-to-tr from-blue-600 to-indigo-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                  {userName.slice(0, 1).toUpperCase()}
                </div>
                <span className="truncate">{userName}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("preferences");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "preferences"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Sliders className="w-3.5 h-3.5 shrink-0" />
                <span>Preferences</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("notifications");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "notifications"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Bell className="w-3.5 h-3.5 shrink-0" />
                <span>Notifications</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("mail_calendar");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "mail_calendar"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Mail className="w-3.5 h-3.5 shrink-0" />
                <span>Mail &amp; Calendar</span>
              </button>
            </div>

            {/* Workspace Section */}
            <div className="mb-4">
              <div className="text-[11px] font-semibold text-zinc-500 px-2.5 mb-1">Workspace</div>
              <button
                type="button"
                onClick={() => {
                  setActiveNav("general");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "general"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Settings className="w-3.5 h-3.5 shrink-0" />
                <span>General</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("people");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "people"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Users className="w-3.5 h-3.5 shrink-0" />
                <span>People</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("analytics");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "analytics"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <BarChart2 className="w-3.5 h-3.5 shrink-0" />
                <span>Analytics</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("import");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "import"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <DownloadCloud className="w-3.5 h-3.5 shrink-0" />
                <span>Import</span>
              </button>
            </div>

            {/* Features Section */}
            <div>
              <div className="text-[11px] font-semibold text-zinc-500 px-2.5 mb-1">Features</div>
              <button
                type="button"
                onClick={() => {
                  setActiveNav("ai_settings");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "ai_settings"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <span>Orba AI</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("meeting_notes");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "meeting_notes"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Calendar className="w-3.5 h-3.5 shrink-0" />
                <span>Meeting notes</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("connections");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "connections"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <Grid className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                <span>Connections</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveNav("mcp");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "mcp"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
                <span>Orba MCP</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveNav("platform_connection");
                  setSelectedApp(null);
                  setVerifyResult(null);
                }}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                  activeNav === "platform_connection"
                    ? "bg-zinc-800/90 text-white font-semibold"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
                <span>Platform connection</span>
              </button>
            </div>
          </div>

          <div className="pt-3 border-t border-zinc-800/60 text-[11px] text-zinc-500">
            Orba v0.1.0 • Phase 1
          </div>
        </div>

        {/* Main Content Area */}
        <div className="flex-1 overflow-hidden flex flex-col">
          {/* Mobile Back / Destination switcher */}
          <div className="md:hidden p-3 bg-[#141414] border-b border-[#262626] flex items-center justify-between">
            <span className="text-xs font-semibold text-white capitalize">
              {activeNav.replace("_", " ")}
            </span>
            <button
              onClick={() => {
                setActiveNav("connections");
                setSelectedApp(null);
              }}
              className="text-xs text-blue-400"
            >
              All Sections
            </button>
          </div>

          {/* Render selected app detail */}
          {activeNav === "connections" && selectedApp ? (
            <div className="flex-1 p-4 sm:p-8 overflow-y-auto flex flex-col justify-between min-w-0">
              <div>
                <button
                  onClick={() => {
                    setSelectedApp(null);
                    setVerifyResult(null);
                  }}
                  type="button"
                  className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white mb-4 transition-colors"
                >
                  <ChevronRight className="w-4 h-4 rotate-180" />
                  <span>Back to connections</span>
                </button>

                <div className="flex items-center justify-between mb-4">
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-xl bg-zinc-800/80">{selectedApp.icon}</div>
                    <div>
                      <h3 className="text-xl font-bold text-white">{selectedApp.name}</h3>
                      <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                        <ShieldCheck className="w-3 h-3 text-emerald-400" /> Orba Verified AI
                        Connector
                      </span>
                    </div>
                  </div>
                  <div>
                    <span
                      className={`px-2.5 py-1 rounded-full text-xs font-semibold ${
                        connections[selectedApp.id]?.connected
                          ? "bg-emerald-950/80 text-emerald-300 border border-emerald-800/50"
                          : "bg-zinc-800 text-zinc-400"
                      }`}
                    >
                      {connections[selectedApp.id]?.connected
                        ? "Installed & Active"
                        : connections[selectedApp.id]?.configured === false
                          ? "Setup required"
                          : "Not connected"}
                    </span>
                  </div>
                </div>

                <p className="text-xs text-zinc-300 leading-relaxed mb-5">
                  {connections[selectedApp.id]?.configured === false
                    ? "This connector needs an administrator to configure provider authorization."
                    : "Authorize your account to use this connector in chat."}
                </p>

                {/* Capability & Use cases */}
                <div className="mb-6 p-4 rounded-xl bg-[#141414] border border-zinc-800 space-y-3">
                  <h5 className="text-sm font-semibold">Available action</h5>
                  <p className="text-xs text-zinc-300">{appReads[selectedApp.id]}</p>
                </div>

                {/* Live Diagnostic Verification Box */}
                {verifyResult && (
                  <div
                    className={`p-4 rounded-xl border mb-6 text-xs transition-all ${
                      verifyResult.success
                        ? "bg-emerald-950/40 border-emerald-800/60 text-emerald-300"
                        : "bg-amber-950/40 border-amber-800/60 text-amber-200"
                    }`}
                  >
                    <div className="flex items-center gap-2 font-semibold mb-1">
                      {verifyResult.success ? (
                        <Check className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : (
                        <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                      )}
                      <span>Status: {verifyResult.status}</span>
                    </div>
                    <p className="leading-relaxed">{verifyResult.message}</p>
                  </div>
                )}
              </div>

              {/* Action buttons footer */}
              <div className="pt-6 border-t border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => handleRunDiagnostic(selectedApp.id)}
                  disabled={verifying || !connections[selectedApp.id]?.connected}
                  className="flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 transition-colors border border-zinc-700"
                >
                  {verifying ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Activity className="w-3.5 h-3.5 text-blue-400" />
                  )}
                  <span>Check account authorization</span>
                </button>

                <div className="flex items-center gap-3">
                  <button
                    onClick={() => handleToggleConnection(selectedApp)}
                    disabled={actionLoading || connections[selectedApp.id]?.configured === false}
                    type="button"
                    className={`flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-xs transition-all shadow-md ${
                      connections[selectedApp.id]?.connected
                        ? "bg-red-500/10 text-red-400 hover:bg-red-500/20 border border-red-500/30"
                        : "bg-blue-600 hover:bg-blue-500 text-white shadow-blue-900/30"
                    }`}
                  >
                    {actionLoading ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : connections[selectedApp.id]?.connected ? (
                      <span>Disconnect integration</span>
                    ) : (
                      <span>Connect my account</span>
                    )}
                  </button>
                </div>
              </div>
            </div>
          ) : activeNav === "connections" ? (
            /* Connections Grid */
            <div className="flex-1 p-4 sm:p-8 overflow-y-auto min-w-0">
              <h2 className="text-2xl font-bold text-white mb-2">Connections</h2>
              <p className="text-xs text-zinc-400 max-w-2xl leading-relaxed mb-4">
                Connect an account to read its workspace content in Orba.
              </p>
              <a
                href="/app/integrations/marketplace"
                className="mb-4 inline-flex text-sm text-blue-300 hover:underline"
              >
                Browse Orba Connectors
              </a>

              <div className="text-xs text-zinc-400 mb-6 flex items-center gap-1.5">
                <span>Configure Orba for an MCP client.</span>
                <span
                  onClick={() => setActiveNav("mcp")}
                  className="text-blue-400 hover:underline cursor-pointer flex items-center gap-1"
                >
                  Orba MCP <ArrowRight className="w-3 h-3" />
                </span>
              </div>

              {/* Main Tabs (Discover, Installed, Manage) */}
              <div className="flex items-center gap-2 border-b border-zinc-800 pb-3 mb-6">
                <button
                  onClick={() => setActiveTab("discover")}
                  type="button"
                  className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                    activeTab === "discover"
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Discover
                </button>
                <button
                  onClick={() => setActiveTab("installed")}
                  type="button"
                  className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                    activeTab === "installed"
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Installed ({Object.values(connections).filter((c) => c.connected).length})
                </button>
                <button
                  onClick={() => setActiveTab("manage")}
                  type="button"
                  className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                    activeTab === "manage"
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Manage
                </button>
              </div>

              {/* Section Header */}
              <div className="mb-4">
                <h3 className="text-sm font-semibold text-white">Discover connections</h3>
                <p className="text-xs text-zinc-500">
                  Explore available connections for your workspace
                </p>
              </div>

              {/* Filter Chips Bar */}
              <div className="flex flex-wrap items-center gap-2 mb-6">
                {[
                  "MCP",
                  "AI connector",
                  "Preview",
                  "Public",
                  "Database sync",
                  "Automation action",
                  "DLP",
                  "SIEM",
                ].map((filter) => (
                  <button
                    key={filter}
                    onClick={() => setActiveFilter(filter)}
                    type="button"
                    className={`px-3 py-1 rounded-full text-xs transition-colors ${
                      activeFilter === filter
                        ? "bg-zinc-800 text-white font-medium"
                        : "text-zinc-400 hover:text-zinc-200 bg-transparent hover:bg-zinc-800/40"
                    }`}
                  >
                    {filter}
                  </button>
                ))}
              </div>

              {/* Apps Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                {filteredApps.map((app) => {
                  const isConnected = Boolean(connections[app.id]?.connected);
                  return (
                    <button
                      type="button"
                      key={app.id}
                      onClick={() => {
                        setSelectedApp(app);
                        setVerifyResult(null);
                      }}
                      className="group flex w-full text-left items-center justify-between p-4 rounded-xl bg-[#141414] border border-[#262626] hover:border-zinc-700 hover:bg-[#1a1a1a] transition-all cursor-pointer"
                    >
                      <div className="flex items-center gap-3 overflow-hidden">
                        <div className="p-1 rounded-lg shrink-0">{app.icon}</div>
                        <span className="text-xs font-medium text-zinc-200 group-hover:text-white truncate">
                          {app.name}
                        </span>
                      </div>
                      {isConnected ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-950/60 border border-emerald-800/40 text-emerald-400">
                          Active
                        </span>
                      ) : (
                        <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-zinc-400 transition-colors" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            /* Dedicated Settings Views for all 11 destinations */
            <div className="flex-1 p-4 sm:p-8 overflow-y-auto min-w-0">
              {activeNav === "account" && <AccountProfileView onProfileChange={setUserName} />}
              {activeNav === "preferences" && <PreferencesView />}
              {activeNav === "notifications" && <NotificationsView />}
              {activeNav === "mail_calendar" && (
                <MailCalendarView
                  onConnect={(id) => {
                    setSelectedApp(APPS.find((a) => a.id === id) || null);
                    setVerifyResult(null);
                    setActiveNav("connections");
                  }}
                />
              )}
              {activeNav === "general" && <GeneralWorkspaceView />}
              {activeNav === "people" && <PeopleView />}
              {activeNav === "analytics" && <AnalyticsView />}
              {activeNav === "import" && <ImportView />}
              {activeNav === "ai_settings" && <AiSettingsView />}
              {activeNav === "meeting_notes" && <MeetingNotesView />}
              {activeNav === "mcp" && <McpSettingsView />}
              {activeNav === "platform_connection" && <PlatformConnectionView />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
