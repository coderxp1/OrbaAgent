const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { mkdtemp, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { _electron } = require("../../services/agent-runtime/node_modules/playwright");

test("Electron UI signs in, streams authenticated chat, opens Projects and signs out", async () => {
  const calls = [];
  let billing = "trial";
  let permissionDecision = null;
  let lastChatBody = null;
  const fixtureId = "session_1700000000000";
  let challenge;
  const grant = "A".repeat(43);
  const server = createServer(async (req, res) => {
    calls.push(req.url);
    const authenticated = req.headers.cookie?.includes("orba-test=1");
    if (req.url === "/api/auth/desktop/redeem") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { code, verifier } = JSON.parse(body);
      if (
        code !== grant ||
        createHash("sha256").update(verifier).digest("base64url") !== challenge
      ) {
        res.writeHead(401);
        return res.end("{}");
      }
      res.setHeader("Set-Cookie", "orba-test=1; HttpOnly; Path=/");
      return res.end('{"success":true}');
    }
    if (req.url === "/api/auth/login") {
      res.setHeader("Set-Cookie", "orba-test=1; HttpOnly; Path=/");
      return res.end('{"success":true}');
    }
    if (!authenticated) {
      res.statusCode = 401;
      return res.end("{}");
    }
    if (req.url === "/api/billing/status")
      return res.end(
        JSON.stringify({
          state: billing,
          allowed: billing !== "expired",
          canManage: billing === "paid",
        }),
      );
    if (req.url === "/api/billing/portal" && req.method === "POST" && billing === "paid")
      return res.end('{"url":"https://billing.stripe.com/p/session/fixture"}');
    if (req.url === "/api/billing/checkout") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { plan, interval } = JSON.parse(body);
      if (plan !== "pro" || interval !== "yearly") {
        res.writeHead(400);
        return res.end("{}");
      }
      return res.end('{"url":"https://checkout.stripe.com/c/pay/fixture"}');
    }
    if (req.url === "/api/auth/me") return res.end('{"authenticated":true}');
    if (req.url === "/api/chat/conversations" && req.method === "GET")
      return res.end(
        JSON.stringify({
          conversations: [
            {
              id: fixtureId,
              title: "Server fixture chat",
              pinned: false,
              archived: false,
              titleOverride: null,
              updatedAt: 1700000000000,
              messages: [
                { role: "user", content: "server question" },
                { role: "assistant", content: "server answer" },
                {
                  role: "assistant",
                  content:
                    "Here is your report: [report.pdf](/api/artifacts/test/bundle/report.pdf)",
                },
              ],
            },
          ],
        }),
      );
    if (req.url === "/api/chat/conversations" && (req.method === "PUT" || req.method === "PATCH")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      return res.end(
        JSON.stringify({
          conversation: { id: parsed.conversation?.id ?? parsed.id, updatedAt: Date.now() },
        }),
      );
    }
    if (req.url.startsWith("/api/chat/permissions") && req.method === "GET") {
      const pending = {
        id: "perm-1",
        tool: "project_run_command",
        summary: "npm test",
        status: permissionDecision ? "allowed" : "pending",
        decision: permissionDecision,
        createdAt: 1700000000000,
        decidedAt: permissionDecision ? 1700000001000 : null,
        runState: "ended",
        expiresAt: 1700086400000,
        dispatchStatus: permissionDecision ? "executed" : null,
        dispatchOutcome: permissionDecision ? "The stored action ran once and completed." : null,
      };
      const expired = {
        id: "perm-expired",
        tool: "project_patch_file",
        summary: "edit README.md",
        status: "expired",
        decision: null,
        createdAt: 1699900000000,
        decidedAt: null,
        runState: "ended",
        expiresAt: 1699986400000,
        dispatchStatus: null,
        dispatchOutcome: null,
      };
      return res.end(
        JSON.stringify({
          requests:
            new URL(req.url, "http://x").searchParams.get("c") === fixtureId
              ? [pending, expired]
              : [],
        }),
      );
    }
    if (req.url === "/api/chat/permissions" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      if (parsed.requestId !== "perm-1") {
        res.writeHead(404);
        return res.end("{}");
      }
      permissionDecision = parsed.decision;
      return res.end(
        JSON.stringify({
          request: { id: "perm-1", status: "allowed", decision: permissionDecision },
        }),
      );
    }
    if (req.url.startsWith("/api/chat/runs")) {
      const runs =
        new URL(req.url, "http://x").searchParams.get("conversationId") === fixtureId
          ? [
              {
                runId: "run-fixture",
                traceId: "trace-fixture",
                status: "completed",
                text: "recovered run text",
                createdAt: 1700000000000,
                finishedAt: 1700000002000,
                result: { durationMs: 2000, agentLabel: "Orba Pro" },
                trace: {
                  tools: [
                    { name: "mcp_orba_execution_engine_project_run_command", success: true },
                    { name: "mcp_github_list_issues", success: true },
                  ],
                },
              },
            ]
          : [];
      return res.end(JSON.stringify({ runs }));
    }
    if (req.url.startsWith("/api/worker-projects/delivery")) {
      if (new URL(req.url, "http://x").searchParams.get("conversation") !== fixtureId) {
        res.writeHead(404);
        return res.end();
      }
      return res.end(
        JSON.stringify({
          project: "fixture-project",
          currentPreview: "version-1",
          versions: [
            {
              id: "version-1",
              created: 1700000000000,
              reviewStatus: "reviewed",
              reviewSource: "technical",
              current: true,
            },
          ],
        }),
      );
    }
    if (req.url.startsWith("/api/chat/assets"))
      return res.end(
        JSON.stringify({
          media:
            new URL(req.url, "http://x").searchParams.get("c") === fixtureId
              ? [
                  {
                    name: "pixel.png",
                    kind: "image",
                    url: `/api/chat/asset?c=${fixtureId}&n=pixel.png`,
                    size: 68,
                    modifiedAt: 1700000000000,
                  },
                ]
              : [],
        }),
      );
    if (req.url.startsWith("/api/chat/asset?")) {
      res.setHeader("content-type", "image/png");
      return res.end(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0z8AAAAASUVORK5CYII=",
          "base64",
        ),
      );
    }
    if (req.url === "/app/projects") return res.end("Projects fixture");
    if (req.url === "/app/settings/skills") return res.end("Skills fixture");
    if (req.url === "/app/settings/agents") return res.end("Agents fixture");
    if (req.url === "/app/settings/permissions") return res.end("Permissions fixture");
    if (req.url === "/app/integrations/mcp") return res.end("MCP connections fixture");
    if (req.url === "/app/integrations/platform-connection")
      return res.end("Platform connection fixture");
    if (req.url === "/api/artifacts/test/bundle/report.pdf") {
      res.setHeader("content-type", "application/pdf");
      return res.end("%PDF-1.4 fixture document");
    }
    if (req.url === "/app/integrations/marketplace")
      return res.end(
        '<h1>Connector marketplace</h1><a href="https://connect.composio.dev/link/fixture">Authorize provider</a>',
      );
    if (req.url === "/api/auth/logout") {
      res.setHeader("Set-Cookie", "orba-test=; Max-Age=0; Path=/");
      res.writeHead(204);
      return res.end();
    }
    if (req.url === "/api/artifacts/test/bundle/pixel.png") {
      res.setHeader("content-type", "image/png");
      return res.end(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0z8AAAAASUVORK5CYII=",
          "base64",
        ),
      );
    }
    if (req.url === "/api/chat") {
      let body = "";
      for await (const chunk of req) body += chunk;
      lastChatBody = JSON.parse(body);
      if (lastChatBody.messages.at(-1).content !== "test prompt") {
        res.writeHead(400);
        return res.end();
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(': keepalive\n\ndata: {"type":"text_delta","textDel');
      const result = {
        type: "tool_call_result",
        toolResult: {
          name: "media_image_generate",
          success: true,
          output: { artifactUrl: "/api/artifacts/test/bundle/pixel.png" },
        },
      };
      const steps = [
        {
          type: "agent_activity",
          activity: { step: "Activated installed skills", details: "Web research" },
        },
        { type: "file_changes_detected", changes: [{ path: "src/report.md", status: "created" }] },
        {
          type: "tool_call_start",
          toolCall: {
            id: "list-1",
            name: "artifact_list",
            arguments: { secret: "private fixture value" },
          },
        },
        {
          type: "tool_call_result",
          toolResult: {
            toolCallId: "list-1",
            name: "artifact_list",
            success: true,
            output: "private fixture result",
          },
        },
        {
          type: "tool_call_result",
          toolResult: { toolCallId: "inspect-2", name: "capabilities_inspect", success: false },
        },
        { type: "tool_call_start", toolCall: { id: "read-3", name: "read_connected_app" } },
        result,
      ];
      setImmediate(() =>
        res.end(
          `ta":"hello"}\n\n${steps.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
        ),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const profile = await mkdtemp(path.join(tmpdir(), "orba-desktop-test-"));
  let app;
  try {
    app = await _electron.launch({
      executablePath: process.env.ORBA_TEST_ELECTRON || require("electron"),
      args: [...(process.env.ORBA_TEST_PACKAGED ? [] : [__dirname]), `--user-data-dir=${profile}`],
      env: { ...process.env, ORBA_DESKTOP_BACKEND: `http://127.0.0.1:${port}` },
    });
    const page = await app.firstWindow();
    await app.evaluate(({ shell }) => {
      shell.openExternal = async (url) => {
        globalThis.testExternalUrl = url;
      };
    });
    await page.getByRole("button", { name: "Continue with Google" }).click();
    let browserUrl;
    for (let i = 0; i < 60 && !browserUrl; i++) {
      browserUrl = await app.evaluate(() => globalThis.testExternalUrl);
      if (!browserUrl) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const oauth = new URL(browserUrl);
    assert.equal(oauth.pathname, "/api/auth/oauth/google");
    const handoff = new URL(oauth.searchParams.get("next"), oauth.origin);
    challenge = handoff.searchParams.get("challenge");
    assert.equal(
      (
        await fetch(
          `http://127.0.0.1:${handoff.searchParams.get("port")}/orba-callback?code=${grant}`,
        )
      ).status,
      200,
    );
    await page.locator("#chat-input").waitFor();
    await page.locator("#chat-view").getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator("#email").waitFor();
    await page.locator("#email").fill("tester@example.invalid");
    await page.locator("#password").fill("fixture");
    await page.getByText("Sign in", { exact: true }).click();
    // Server conversations are the source of truth: the fixture
    // conversation loads into the sidebar, opening it shows the server
    // transcript, folds in the run that finished while Desktop was
    // closed, and surfaces its pending permission card.
    await page.getByText("Server fixture chat", { exact: true }).waitFor({ timeout: 8000 });
    await page.getByText("Server fixture chat", { exact: true }).click();
    await page.getByText("server answer", { exact: true }).waitFor({ timeout: 8000 });
    await page.getByText("recovered run text", { exact: true }).waitFor({ timeout: 8000 });
    await page.getByText("npm test", { exact: true }).waitFor({ timeout: 8000 });
    const permissionRequests = await page.evaluate((id) => window.orba.permissions(id), fixtureId);
    assert.deepEqual(
      permissionRequests.map((r) => ({
        id: r.id,
        runState: r.runState,
        expiresAt: r.expiresAt,
        dispatchStatus: r.dispatchStatus,
        dispatchOutcome: r.dispatchOutcome,
      })),
      [
        {
          id: "perm-1",
          runState: "ended",
          expiresAt: 1700086400000,
          dispatchStatus: null,
          dispatchOutcome: null,
        },
        {
          id: "perm-expired",
          runState: "ended",
          expiresAt: 1699986400000,
          dispatchStatus: null,
          dispatchOutcome: null,
        },
      ],
    );
    // The fixture request belongs to an ended run: Desktop must not
    // claim the agent is paused, and must say that allowing it will
    // dispatch the stored action once. The expired fixture request
    // renders as expired, never as another actionable card.
    await page
      .getByText(
        "This run has ended. If you allow it, Orba will dispatch the stored action once and report the result here.",
        { exact: true },
      )
      .waitFor({ timeout: 8000 });
    assert.equal(
      await page
        .getByText("The agent is paused on this step. Nothing runs until you decide.", {
          exact: true,
        })
        .count(),
      0,
    );
    await page
      .getByText("Expired — this was not decided in time, so it did not run: edit README.md", {
        exact: true,
      })
      .waitFor({ timeout: 8000 });
    await page.getByRole("button", { name: "Allow once", exact: true }).click();
    for (let attempt = 0; attempt < 50 && permissionDecision !== "allow_once"; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(permissionDecision, "allow_once");
    await page
      .getByText("The stored action ran once and completed.", { exact: false })
      .waitFor({ timeout: 8000 });
    // Contextual panel: derived only from this conversation's real
    // records — the run journal's agent attribution and trace tools,
    // the project delivery versions, the delivered image and the
    // document linked from an answer.
    await page.locator("#context-toggle").waitFor({ timeout: 8000 });
    await page.locator("#context-toggle").click();
    const panel = page.locator("#context-pane");
    await panel.getByText("Orba Pro", { exact: true }).waitFor({ timeout: 8000 });
    await panel.getByText("Orba Execution Engine", { exact: true }).waitFor();
    await panel.getByText("GitHub", { exact: true }).waitFor();
    await panel.getByText(/Website version/).waitFor();
    await panel.getByText(/Technical review passed/).waitFor();
    await panel.getByText("pixel.png", { exact: true }).waitFor();
    await panel.getByText("report.pdf", { exact: true }).waitFor();
    const docDestination = path.join(profile, "report.pdf");
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, docDestination);
    await panel.getByText("report.pdf", { exact: true }).click();
    let docBytes;
    for (let attempt = 0; attempt < 50 && !docBytes; attempt++) {
      try {
        docBytes = await readFile(docDestination);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.equal(docBytes?.subarray(0, 4).toString(), "%PDF");
    await page.locator("#context-toggle").click();
    await page.locator('[title="New Chat"]').click();
    await page.locator("#profile-select").selectOption("max");
    await page.locator("#reasoning-select").selectOption("high");
    await page.locator("#chat-input").fill("test prompt", { timeout: 8000 });
    await page.getByText("Send", { exact: true }).click();
    await page.getByText("hello", { exact: true }).waitFor({ timeout: 8000 });
    assert.deepEqual(lastChatBody.intelligence, {
      profile: "max",
      reasoning: "high",
      context: "automatic",
    });
    assert.equal(lastChatBody.modelId, "auto");
    assert.match(lastChatBody.trace.conversationId, /^session_[0-9]{13}$/);
    assert.notEqual(lastChatBody.trace.conversationId, fixtureId);
    await page
      .getByText("Check workspace artifacts · Succeeded", { exact: true })
      .waitFor({ timeout: 8000 });
    await page
      .getByText("Inspect available capabilities · Failed", { exact: true })
      .waitFor({ timeout: 8000 });
    await page
      .getByText("Read from a connected app · No result recorded", { exact: true })
      .waitFor({ timeout: 8000 });
    assert.equal(await page.getByText(/private fixture/).count(), 0);
    await page.waitForFunction(
      () => document.querySelector('img[alt="Generated image"]')?.naturalWidth === 1,
      null,
      { timeout: 8000 },
    );
    if (process.env.ORBA_TEST_SCREENSHOT)
      await page.screenshot({ path: process.env.ORBA_TEST_SCREENSHOT });
    const destination = path.join(profile, "preview.png");
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, destination);
    await page.getByText("Download", { exact: true }).click();
    let downloaded;
    for (let attempt = 0; attempt < 50 && !downloaded; attempt++) {
      try {
        downloaded = await readFile(destination);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.equal(downloaded?.readUInt32BE(0), 0x89504e47);
    // The live turn's own panel records: the skills activation and
    // the file change the stream reported appear in the panel.
    await page.locator("#context-toggle").waitFor({ timeout: 8000 });
    await page.locator("#context-toggle").click();
    const livePanel = page.locator("#context-pane");
    await livePanel.getByText("Web research", { exact: true }).waitFor({ timeout: 8000 });
    await livePanel.getByText("src/report.md", { exact: true }).waitFor();
    await page.locator("#context-toggle").click();
    // Workspace windows for the settings and integrations areas open
    // the real Web routes in the app's cookie partition.
    for (const [area, text, pathname] of [
      ["settings", "Skills fixture", "/app/settings/skills"],
      ["agents", "Agents fixture", "/app/settings/agents"],
      ["permissions", "Permissions fixture", "/app/settings/permissions"],
      ["integrations", "MCP connections fixture", "/app/integrations/mcp"],
      ["platform", "Platform connection fixture", "/app/integrations/platform-connection"],
    ]) {
      const opened = app.waitForEvent("window");
      await page.evaluate((a) => window.orba.workspace(a), area);
      const win = await opened;
      await win.getByText(text).waitFor({ timeout: 8000 });
      assert.match(win.url(), new RegExp(`${pathname.replace(/\//g, "\\/")}$`));
      await win.close();
    }
    const next = app.waitForEvent("window");
    await page.locator("[title=History]").click();
    const projects = await next;
    await projects.getByText("Projects fixture").waitFor();
    await projects.close();
    const marketplaceWindow = app.waitForEvent("window");
    await page.evaluate(() => window.orba.workspace("marketplace"));
    const marketplace = await marketplaceWindow;
    await marketplace.getByRole("heading", { name: "Connector marketplace" }).waitFor();
    await marketplace.getByText("Authorize provider").click({ noWaitAfter: true });
    let connectorUrl;
    for (let attempt = 0; attempt < 30; attempt++) {
      connectorUrl = await app.evaluate(() => globalThis.testExternalUrl);
      if (connectorUrl?.startsWith("https://connect.composio.dev/")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(connectorUrl, "https://connect.composio.dev/link/fixture");
    assert.match(marketplace.url(), /\/app\/integrations\/marketplace$/);
    await marketplace.close();
    billing = "expired";
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("Pro yearly", { exact: true }).waitFor();
    assert.equal(await page.locator("#chat-input").isVisible(), false);
    assert.match(
      await page.evaluate(() => window.orba.chat([], "check").catch((err) => err.message)),
      /subscription/,
    );
    await page.getByText("Pro yearly", { exact: true }).click();
    await page
      .getByText("Complete checkout in your browser, then return to Orba.", { exact: true })
      .waitFor();
    assert.equal(
      await app.evaluate(() => globalThis.testExternalUrl),
      "https://checkout.stripe.com/c/pay/fixture",
    );
    billing = "paid";
    await page.getByText("Check access", { exact: true }).click();
    await page.locator("#chat-input").waitFor();
    await page.locator("#billing-manage-active").click();
    let portalUrl;
    for (let attempt = 0; attempt < 30; attempt++) {
      portalUrl = await app.evaluate(() => globalThis.testExternalUrl);
      if (portalUrl?.startsWith("https://billing.stripe.com/")) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(portalUrl, "https://billing.stripe.com/p/session/fixture");
    await page.locator("#chat-view").getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator("#email").waitFor();
    assert.ok(calls.includes("/api/auth/logout"));
    assert.equal(await page.evaluate(() => window.orba.me().catch(() => false)), false);
  } catch (error) {
    console.error(error.message);
    throw error;
  } finally {
    if (app) await app.close();
    server.closeAllConnections();
    server.close();
  }
});
