import { currentUser, isSameOriginRequest, json, readConfig, saveConnectionSnapshot, validatePublicEndpoint, logEvent } from "../_lib";

async function readRpc(response: Response, expectedId: number): Promise<any> {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) return response.json();
  if (!contentType.includes("text/event-stream") || !response.body) {
    const preview = (await response.text()).slice(0, 240);
    throw new Error(`Unsupported MCP response (${contentType || "unknown content type"})${preview ? `: ${preview}` : ""}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try { const message = JSON.parse(data); if (message?.id === expectedId) return message; } catch { /* ignore non-JSON SSE data */ }
      }
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => undefined); }
  throw new Error(`MCP SSE stream ended without JSON-RPC response id ${expectedId}.`);
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  if (!isSameOriginRequest(request)) return json({ error: "Cross-origin requests are not allowed." }, 403);
  const user = await currentUser(request);
  if (!user) { logEvent("warn", "connect.unauthorized"); return json({ error: "Your session expired. Please sign in again." }, 401); }
  const config = await readConfig(user.id);
  if (!config) { logEvent("warn", "connect.no_endpoint", { userId: user.id }); return json({ error: "No endpoint configured." }, 400); }
  if (!await validatePublicEndpoint(config.endpoint)) return json({ error: "Saved endpoint is no longer considered a safe public HTTPS destination. Update the endpoint and try again." }, 400);
  const endpointHost = new URL(config.endpoint).host;
  logEvent("info", "connect.started", { userId: user.id, endpointHost });
  try {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const initialize = await fetch(config.endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "localbridge-gateway", version: "0.2.0" } } }), signal: AbortSignal.timeout(20000), redirect: "manual" });
    if (!initialize.ok) { logEvent("error", "connect.initialize_failed", { userId: user.id, endpointHost, status: initialize.status }); return json({ error: `Remote MCP initialize failed: HTTP ${initialize.status}` }, 502); }
    const sessionId = initialize.headers.get("mcp-session-id");
    const protocol = initialize.headers.get("mcp-protocol-version") || "2025-06-18";
    const initializedResult = await readRpc(initialize, 1);
    if (initializedResult?.error) return json({ error: initializedResult.error.message || "MCP initialize error" }, 502);
    if (!initializedResult?.result) return json({ error: "Remote MCP initialize response did not contain a result." }, 502);
    const commonHeaders = { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}), "mcp-protocol-version": protocol };
    const initialized = await fetch(config.endpoint, { method: "POST", headers: commonHeaders, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal: AbortSignal.timeout(12000), redirect: "manual" });
    if (!initialized.ok && initialized.status !== 202) return json({ error: `MCP initialized notification failed: HTTP ${initialized.status}` }, 502);
    const toolsResponse = await fetch(config.endpoint, { method: "POST", headers: commonHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }), signal: AbortSignal.timeout(20000), redirect: "manual" });
    if (!toolsResponse.ok) return json({ error: `tools/list failed: HTTP ${toolsResponse.status}` }, 502);
    const toolsResult = await readRpc(toolsResponse, 2);
    if (toolsResult?.error) return json({ error: toolsResult.error.message || "tools/list failed" }, 502);
    const tools = toolsResult?.result?.tools;
    if (!Array.isArray(tools)) return json({ error: "Remote server did not return tools/list." }, 502);
    await saveConnectionSnapshot(user.id, tools);
    logEvent("info", "connect.success", { userId: user.id, endpointHost, toolCount: tools.length, durationMs: Date.now() - startedAt });
    return json({ configured: true, connected: true, endpointHost, toolCount: tools.length });
  } catch (error) {
    logEvent("error", "connect.failed", { userId: user.id, endpointHost, durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message : "Unknown error" });
    return json({ error: error instanceof Error ? error.message : "Remote MCP connection failed" }, 502);
  }
}
