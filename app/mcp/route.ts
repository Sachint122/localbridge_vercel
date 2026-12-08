import { json, kv, readConfig, validatePublicEndpoint, verifyMcpAccessToken, logEvent } from "../api/_lib";

type Session = { remoteSessionId?: string; protocolVersion?: string; createdAt: number; lastPersistedAt?: number };
async function relay(request: Request): Promise<Response> {
  const accessToken = new URL(request.url).searchParams.get("access_token") || "";
  const userId = await verifyMcpAccessToken(accessToken);
  if (!userId) { logEvent("warn", "mcp.auth_failed", { method: request.method }); return json({ error: "Unauthorized MCP client: valid, unexpired personal JWT required" }, 401); }
  const config = await readConfig(userId);
  if (!config) { logEvent("warn", "mcp.no_endpoint", { userId, method: request.method }); return json({ error: "No remote MCP endpoint configured for this user" }, 503); }
  if (!await validatePublicEndpoint(config.endpoint)) return json({ error: "Configured remote MCP endpoint is blocked because it is not a safe public HTTPS destination." }, 400);
  const endpointHost = new URL(config.endpoint).host;
  const incomingSession = request.headers.get("mcp-session-id");
  if (incomingSession && (incomingSession.length > 256 || !/^[\x21-\x7E]+$/.test(incomingSession))) return json({ error: "Invalid MCP session identifier." }, 400);
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > 1_048_576) return json({ error: "MCP request body exceeds the 1 MB limit." }, 413);
  const sessionKey = (id: string) => `user:${userId}:session:${id}`;
  let session: Session | null = incomingSession ? await kv().get(sessionKey(incomingSession)).then(v => v ? JSON.parse(v) as Session : null) : null;
  const headers = new Headers({ accept: request.headers.get("accept") || "application/json, text/event-stream" });
  for (const name of ["content-type", "mcp-protocol-version", "last-event-id"]) { const value = request.headers.get(name); if (value) headers.set(name, value); }
  if (session?.remoteSessionId) headers.set("mcp-session-id", session.remoteSessionId);
  let body: string | undefined;
  if (request.method === "POST") {
    body = await request.text();
    if (new TextEncoder().encode(body).byteLength > 1_048_576) return json({ error: "MCP request body exceeds the 1 MB limit." }, 413);
    try {
      const message = JSON.parse(body);
      if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") return json({ error: "Expected a JSON-RPC 2.0 request." }, 400);
      if (message.method === "initialize") session = { createdAt: Date.now() };
    } catch { return json({ error: "Invalid JSON-RPC body" }, 400); }
  }
  try {
    const upstream = await fetch(config.endpoint, { method: request.method, headers, body, signal: AbortSignal.timeout(55000), redirect: "manual" });
    const remoteId = upstream.headers.get("mcp-session-id");
    const protocol = upstream.headers.get("mcp-protocol-version");
    const responseHeaders = new Headers();
    for (const name of ["content-type", "cache-control", "last-event-id", "retry-after", "mcp-protocol-version"]) { const value = upstream.headers.get(name); if (value) responseHeaders.set(name, value); }
    if (request.method === "POST" && session) {
      const nextRemoteSessionId = remoteId || session.remoteSessionId;
      const nextProtocolVersion = protocol || session.protocolVersion;
      const now = Date.now();
      const refreshDue = now - (session.lastPersistedAt ?? session.createdAt) >= 6 * 60 * 60 * 1000;
      const sessionChanged = !incomingSession || nextRemoteSessionId !== session.remoteSessionId || nextProtocolVersion !== session.protocolVersion || refreshDue;
      if (nextRemoteSessionId && sessionChanged) {
        session.remoteSessionId = nextRemoteSessionId; session.protocolVersion = nextProtocolVersion; session.lastPersistedAt = now;
        const publicSessionId = incomingSession || crypto.randomUUID();
        await kv().put(sessionKey(publicSessionId), JSON.stringify(session), { expirationTtl: 86400 });
        responseHeaders.set("mcp-session-id", publicSessionId);
      }
    }
    if (upstream.status === 405 || upstream.status === 501) responseHeaders.set("allow", upstream.headers.get("allow") || "POST, GET, DELETE");
    logEvent(upstream.ok ? "info" : "warn", "mcp.upstream_response", { userId, method: request.method, endpointHost, status: upstream.status });
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch (error) {
    logEvent("error", "mcp.transport_failed", { userId, method: request.method, endpointHost, error: error instanceof Error ? error.message : "Unknown error" });
    return json({ error: error instanceof Error ? error.message : "Remote MCP transport error" }, 502);
  }
}
export const GET = relay;
export const POST = relay;
export const DELETE = relay;
