"use client";

import { useEffect, useState } from "react";

/**
 * Extension pairing hand-off page (EXTENSION-AUTH-DECISION M4).
 *
 * This page's only job is the code hand-off. The pairing code arrives
 * in the URL fragment (`#code=…&target=…`) — never the query string,
 * so it reaches no server log, proxy or Referer header — and is sent
 * to exactly the extension ID the finish step bound into its digest:
 * the `target` fragment parameter, which finish took from the same
 * digested finish URL. The page holds no state, renders no product
 * UI, and the code it forwards is useless without the verifier that
 * never left the extension's service worker.
 */

interface ChromeRuntimeLike {
  sendMessage?: (
    extensionId: string,
    message: unknown,
    callback?: (response: unknown) => void,
  ) => void;
}

export default function ExtensionCallbackPage() {
  const [status, setStatus] = useState("Handing the pairing code to the Orba extension…");

  useEffect(() => {
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const code = fragment.get("code");
    const target = fragment.get("target");
    if (!code || !target) {
      setStatus("This pairing link is incomplete. Start pairing again from the Orba extension.");
      return;
    }
    const runtime = (globalThis as { chrome?: { runtime?: ChromeRuntimeLike } }).chrome?.runtime;
    if (!runtime?.sendMessage) {
      setStatus(
        "The Orba extension did not answer. Make sure it is installed, then start pairing again.",
      );
      return;
    }
    try {
      runtime.sendMessage(target, { type: "orba.grant", code }, () => {
        setStatus("Pairing code delivered. You can close this tab and return to Orba.");
      });
    } catch {
      setStatus(
        "The Orba extension did not answer. Make sure it is installed, then start pairing again.",
      );
    }
  }, []);

  return (
    <main
      style={{ fontFamily: "system-ui, sans-serif", padding: "3rem 1.5rem", textAlign: "center" }}
    >
      <h1 style={{ fontSize: "1.25rem", fontWeight: 600 }}>Orba extension pairing</h1>
      <output style={{ display: "block" }}>{status}</output>
    </main>
  );
}
