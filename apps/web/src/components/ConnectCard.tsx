"use client";

import { Link2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * In-conversation social connect card (blueprint §1,
 * SOCIAL-DESIGN §2.3).
 *
 * Raised by the chat data-part `social-connect-required`,
 * which carries ONLY the intent id. The card live-fetches its
 * state from /api/chat/social-intents, so a card rendered after
 * reload, disconnect, or in another conversation shows the
 * current truth: awaiting connection, account selection,
 * authorized, expired, or consumed. It never claims a
 * connection or a publication that has not been proven
 * server-side, and it has no credential fields — connecting is
 * an OAuth redirect through the connector chassis, nothing
 * else.
 */

interface SocialAccountView {
  id: string;
  label?: string | null;
}

interface ConnectCardView {
  intentId: string;
  platform: string;
  operationClass: string;
  summary: string | null;
  state:
    | "awaiting_connection"
    | "account_selection"
    | "authorized"
    | "consumed"
    | "expired"
    | "cancelled";
  message: string;
  accounts?: SocialAccountView[];
  accountId?: string | null;
  expiresAt: number;
}

export function ConnectCard({ intentId }: { intentId: string }) {
  const [card, setCard] = useState<ConnectCardView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/chat/social-intents?id=${encodeURIComponent(intentId)}`,
        { cache: "no-store" },
      );
      if (!response.ok) return;
      const data = (await response.json()) as { card: ConnectCardView };
      setCard(data.card ?? null);
    } catch {
      // The card is best-effort UI; enforcement lives server-side.
    }
  }, [intentId]);

  useEffect(() => {
    void load();
    timer.current = setInterval(() => void load(), 3_000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [load]);

  const post = useCallback(
    async (action: string, extra?: Record<string, unknown>) => {
      setBusy(action);
      setActionError(null);
      try {
        const response = await fetch("/api/chat/social-intents", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ intentId, action, ...extra }),
        });
        const data = (await response.json().catch(() => ({}))) as {
          url?: string;
          card?: ConnectCardView;
          error?: string;
        };
        if (data.url) {
          window.location.assign(data.url);
          return;
        }
        if (data.card) setCard(data.card);
        if (!response.ok) setActionError(data.error ?? "That did not work. Try again.");
      } catch {
        setActionError("That did not work. Try again.");
      } finally {
        setBusy(null);
      }
    },
    [intentId],
  );

  if (!card) return null;

  const terminal =
    card.state === "consumed" ||
    card.state === "authorized" ||
    card.state === "expired" ||
    card.state === "cancelled";

  return (
    <div className="connect-card" data-state={card.state}>
      <div className="connect-card-header">
        <Link2 aria-hidden size={16} />
        <span>{card.summary ?? `Connect ${card.platform}`}</span>
      </div>
      <p className="connect-card-message">{card.message}</p>
      {actionError && <p className="connect-card-error">{actionError}</p>}
      {card.state === "account_selection" && card.accounts && (
        <div className="connect-card-accounts">
          {card.accounts.map((account) => (
            <button
              key={account.id}
              type="button"
              disabled={busy !== null}
              onClick={() => void post("select_account", { accountId: account.id })}
            >
              {account.label ?? account.id}
            </button>
          ))}
        </div>
      )}
      {!terminal && (
        <div className="connect-card-actions">
          {card.state === "awaiting_connection" && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void post("connect")}
            >
              {busy === "connect" ? "Opening sign-in…" : "Connect"}
            </button>
          )}
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void post("dismiss")}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
