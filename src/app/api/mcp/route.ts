import { NextRequest, NextResponse } from "next/server";
import { authenticateApiKey, apiError, corsHeaders } from "@/lib/api-auth";
import {
  handleJsonRpcMessage,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@/server/mcp/server";

/**
 * Validate the Origin header per MCP Streamable HTTP security baseline
 * (protects local/LAN servers against DNS rebinding from untrusted web pages).
 * Non-browser MCP clients (Hermes, CLI tools, curl) omit Origin and are allowed.
 */
function isOriginAllowed(request: NextRequest): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const reqUrl = new URL(request.url);
    if (originUrl.host === reqUrl.host) return true;
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;
    if (siteUrl && originUrl.host === new URL(siteUrl).host) return true;
    return false;
  } catch {
    return false;
  }
}

function mcpResponseHeaders(protocolVersion: string) {
  return {
    ...corsHeaders,
    "MCP-Protocol-Version": protocolVersion,
  };
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

/**
 * GET /api/mcp
 * Stateless Streamable HTTP does not open unsolicited server-initiated SSE streams.
 */
export async function GET(request: NextRequest) {
  if (!isOriginAllowed(request)) {
    return apiError("Forbidden origin.", 403);
  }
  const authResult = await authenticateApiKey(request, {
    requiredScope: "read",
    requireMcp: true,
  });
  if (!authResult.ok) return authResult.response;
  return new Response(null, {
    status: 405,
    headers: { ...corsHeaders, Allow: "POST, DELETE, OPTIONS" },
  });
}

/**
 * DELETE /api/mcp
 * Stateless endpoint — acknowledge session termination cleanly.
 */
export async function DELETE(request: NextRequest) {
  if (!isOriginAllowed(request)) {
    return apiError("Forbidden origin.", 403);
  }
  const authResult = await authenticateApiKey(request, {
    requiredScope: "read",
    requireMcp: true,
  });
  if (!authResult.ok) return authResult.response;
  return new Response(null, { status: 204, headers: corsHeaders });
}

/**
 * POST /api/mcp
 * Streamable HTTP MCP JSON-RPC 2.0 endpoint (opt-in per API key).
 */
export async function POST(request: NextRequest) {
  if (!isOriginAllowed(request)) {
    return apiError("Forbidden origin.", 403);
  }

  const authResult = await authenticateApiKey(request, {
    requiredScope: "read",
    requireMcp: true,
  });
  if (!authResult.ok) return authResult.response;

  const requestedHeaderVersion = request.headers.get("MCP-Protocol-Version");
  if (
    requestedHeaderVersion &&
    !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
      requestedHeaderVersion
    )
  ) {
    return apiError(
      `Unsupported MCP-Protocol-Version '${requestedHeaderVersion}'. Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}`,
      400
    );
  }
  const responseVersion = requestedHeaderVersion || LATEST_PROTOCOL_VERSION;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      },
      { status: 400, headers: mcpResponseHeaders(responseVersion) }
    );
  }

  const accept = request.headers.get("Accept") || "application/json";
  const wantsSseOnly =
    accept.includes("text/event-stream") &&
    !accept.includes("application/json") &&
    !accept.includes("*/*");

  // Support both single requests and JSON-RPC batch arrays
  if (Array.isArray(body)) {
    const responses = (
      await Promise.all(
        body.map((item) => handleJsonRpcMessage(authResult.user, item))
      )
    ).filter((r): r is NonNullable<typeof r> => r !== null);

    if (responses.length === 0) {
      return new Response(null, {
        status: 202,
        headers: mcpResponseHeaders(responseVersion),
      });
    }
    return NextResponse.json(responses, {
      status: 200,
      headers: mcpResponseHeaders(responseVersion),
    });
  }

  const response = await handleJsonRpcMessage(authResult.user, body);
  if (response === null) {
    return new Response(null, {
      status: 202,
      headers: mcpResponseHeaders(responseVersion),
    });
  }

  if (wantsSseOnly) {
    const sseBody = `event: message\ndata: ${JSON.stringify(response)}\n\n`;
    return new Response(sseBody, {
      status: 200,
      headers: {
        ...mcpResponseHeaders(responseVersion),
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }

  return NextResponse.json(response, {
    status: 200,
    headers: mcpResponseHeaders(responseVersion),
  });
}
