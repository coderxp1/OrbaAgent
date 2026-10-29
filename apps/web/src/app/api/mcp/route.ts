import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { type NextRequest, NextResponse } from "next/server";

// Standard MCP (Model Context Protocol - spec 2024-11-05) JSON-RPC 2.0 implementation
export const dynamic = "force-dynamic";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

const REGISTERED_TOOLS: Array<{ name: string }> = [];

export async function GET(req: NextRequest) {
  // MCP exposes the tool surface and can invoke generation tools, so it is a
  // protected endpoint like the others.
  const { identity, mode } = await resolveRequestIdentity(req);
  const unauthenticated = authorize(identity, mode, req);
  if (unauthenticated) return unauthenticated;

  // Return MCP Discovery & Server Metadata
  return NextResponse.json({
    name: "OrbaAgent MCP Server",
    version: "0.1.0",
    protocolVersion: "2024-11-05",
    transport: "Streamable HTTP (JSON-RPC 2.0)",
    status: "online",
    capabilities: {
      tools: {
        count: REGISTERED_TOOLS.length,
        names: REGISTERED_TOOLS.map((t) => t.name),
      },
      resources: {},
      prompts: {},
    },
    clientConfig: {
      cursor: {
        command: "curl",
        args: ["-s", "-X", "POST", "https://orbaagent.dev/api/mcp"],
      },
    },
  });
}

export async function POST(req: NextRequest) {
  try {
    const { identity, mode } = await resolveRequestIdentity(req);
    const unauthenticated = authorize(identity, mode, req);
    if (unauthenticated) return unauthenticated;

    const body = (await req.json()) as JsonRpcRequest;

    if (!body || body.jsonrpc !== "2.0" || !body.method) {
      return NextResponse.json(
        {
          jsonrpc: "2.0",
          id: body?.id ?? null,
          error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0" },
        },
        { status: 400 },
      );
    }

    const id = body.id ?? null;

    // 1. MCP Protocol Ping
    if (body.method === "ping") {
      return NextResponse.json({
        jsonrpc: "2.0",
        id,
        result: {},
      });
    }

    // 2. MCP Handshake: initialize
    if (body.method === "initialize") {
      return NextResponse.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: "OrbaAgent MCP Server",
            version: "0.1.0",
          },
        },
      });
    }

    // 3. MCP Notification: initialized
    if (body.method === "notifications/initialized") {
      return new NextResponse(null, { status: 204 });
    }

    // 4. MCP Tools Discovery: tools/list
    if (body.method === "tools/list") {
      return NextResponse.json({
        jsonrpc: "2.0",
        id,
        result: {
          tools: REGISTERED_TOOLS,
        },
      });
    }

    // 5. MCP Tool Execution: tools/call
    if (body.method === "tools/call") {
      const toolName = body.params?.name;

      const matchedTool = REGISTERED_TOOLS.find((t) => t.name === toolName);
      if (!matchedTool) {
        return NextResponse.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Tool not found: ${toolName}` },
        });
      }

      return NextResponse.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            { type: "text", text: "NOT_IMPLEMENTED: executable MCP actions are unavailable" },
          ],
        },
      });
    }

    return NextResponse.json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${body.method}` },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: `Internal error: ${msg}` },
      },
      { status: 500 },
    );
  }
}
