/* Real Hub component + fixture API: functional acceptance, not production E2E.
 * Run from repository root. Uses existing Playwright and Vite's esbuild dependency.
 */
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { createRequire } = require("node:module");
const root = process.cwd();
const runtimeRequire = createRequire(path.join(root, "services/agent-runtime/package.json"));
const vitestRequire = createRequire(require.resolve("vitest", { paths: [root] }));
const { build } = createRequire(vitestRequire.resolve("vite"))("esbuild");
const { chromium } = runtimeRequire("playwright");
(async () => {
  const bundle = await build({
    stdin: {
      contents:
        'import {createRoot} from "react-dom/client"; import Page from "./src/app/app/integrations/mcp/page.tsx"; createRoot(document.getElementById("root")).render(<Page/>);',
      resolveDir: path.join(root, "apps/web"),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", req.url === "/app.js" ? "text/javascript" : "text/html");
    res.end(
      req.url === "/app.js"
        ? bundle.outputFiles[0].text
        : '<!doctype html><html lang="en"><meta charset="utf-8"><title>Hub browser fixture</title><div id="root"></div><script src="/app.js"></script></html>',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const state = { connections: [], administrator: true, oauthConfigs: [] };
    const operations = [];
    await page.route("**/api/integrations/mcp**", async (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        const b = request.postDataJSON();
        operations.push(b);
        if (b.operation === "create")
          state.connections.push({
            ...b,
            id: "fixture",
            enabled: true,
            disconnected: false,
            tools: [],
            approvals: {},
          });
        const c = state.connections[0];
        if (b.operation === "discover")
          c.tools = [
            {
              name: "read_only",
              description: "Read-only fixture tool",
              digest: "a".repeat(64),
              inputSchema: { type: "object" },
            },
          ];
        if (b.operation === "tool-state") c.disabledTools = b.enabled ? [] : [b.tool];
        if (b.operation === "approve") c.approvals[b.tool] = { digest: b.digest, cost: b.cost };
        if (b.operation === "state") {
          c.enabled = b.state === "enabled";
          c.disconnected = b.state === "disconnected";
        }
        if (b.operation === "grants") {
          c.users = b.users;
          c.agents = b.agents;
        }
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          request.url().includes("action=history") ? { executions: [], audit: [] } : state,
        ),
      });
    });
    page.on("dialog", (dialog) => dialog.accept());
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByText("No connections available to your account.").waitFor();
    await page.getByLabel("Server URL").fill("https://mcp.example.com/mcp");
    await page.getByLabel(/^Allowed agent IDs/).fill("orba-web-chat");
    await button("Create connection").click();
    await button("Test connection").click();
    await page.getByText("Read-only fixture tool", { exact: true }).waitFor();
    await button("Approve as non-billable").click();
    await page.getByText(/Approved.*non-billable/).waitFor();
    await button("Disable tool").click();
    await button("Enable tool").click();
    await page.getByText("User and agent grants", { exact: true }).click();
    await page.getByLabel("Agent IDs", { exact: true }).fill("orba-web-chat, secondary");
    await button("Save grants").click();
    await button("Disable").click();
    await button("Enable").waitFor();
    assert(await button("Test connection").isDisabled());
    await button("Enable").click();
    await button("History").click();
    await page.getByRole("heading", { name: "Execution history and audit" }).waitFor();
    await button("Disconnect").click();
    await page.waitForFunction(() =>
      document.querySelector("article")?.textContent.includes("Disconnected"),
    );
    assert(await button("Test connection").isDisabled());
    state.administrator = false;
    await page.reload();
    await page.getByText("Read-only fixture tool", { exact: true }).waitFor();
    assert.equal(await button("Approve as non-billable").count(), 0);
    assert.equal(
      await page.locator('select[name="scope"] option[value="organization"]').count(),
      0,
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(
      operations.map((x) => x.operation),
      ["create", "discover", "approve", "tool-state", "tool-state", "grants", "state", "state", "state"],
    );
    assert.equal(operations[2].digest, "a".repeat(64));
    assert.deepEqual(operations[5].agents, ["orba-web-chat", "secondary"]);
    console.log(
      JSON.stringify({
        result: "passed",
        browser: browser.version(),
        mode: "real React component, fixture API",
        checks: [
          "create",
          "discover",
          "fingerprint approval",
          "grants",
          "disable",
          "enable",
          "history",
          "disconnect",
          "non-admin controls",
          "no browser errors",
        ],
      }),
    );
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
