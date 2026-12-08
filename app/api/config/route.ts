import { clearConnectionSnapshot, currentUser, isSameOriginRequest, json, validatePublicEndpoint, writeConfig, logEvent } from "../_lib";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return json({ error: "Cross-origin requests are not allowed." }, 403);
  const user = await currentUser(request);
  if (!user) { logEvent("warn", "config.unauthorized"); return json({ error: "Your session expired. Please sign in again." }, 401); }
  const body = await request.json().catch(() => null) as { endpoint?: unknown; accessToken?: unknown; disconnect?: boolean } | null;
  if (body?.disconnect) {
    await Promise.all([writeConfig(user.id, null), clearConnectionSnapshot(user.id)]);
    logEvent("info", "config.disconnected", { userId: user.id });
    return json({ configured: false, connected: false, tools: [] });
  }
  if (!body || typeof body.endpoint !== "string" || !await validatePublicEndpoint(body.endpoint)) return json({ error: "Endpoint must be a public HTTPS URL on port 443. Private, local, reserved, or unresolvable hosts are blocked." }, 400);
  const endpoint = new URL(body.endpoint);
  if (typeof body.accessToken === "string" && body.accessToken.trim()) endpoint.searchParams.set("access_token", body.accessToken.trim());
  await Promise.all([writeConfig(user.id, { endpoint: endpoint.toString(), updatedAt: new Date().toISOString() }), clearConnectionSnapshot(user.id)]);
  logEvent("info", "config.saved", { userId: user.id, endpointHost: endpoint.host });
  return json({ configured: true, connected: false, endpointHost: endpoint.host, tools: [] });
}
